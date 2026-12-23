// One-time codes for /register (#19): a 6-digit code emailed to prove someone can read an inbox.
// Codes are stored only as keyed hashes, one per Discord account. A code is deleted once used,
// or once seen expired or locked; the #45 data cleanup deletes any expired code left over.

import { randomInt } from "node:crypto";
import { and, eq, gt, gte, lt, lte, ne, or, sql } from "drizzle-orm";

import type { Database } from "../core/db.ts";
import { chicagoDate } from "../core/scheduler.ts";
import { codeEmailsToAddress, registrationDays, verificationCodes } from "../core/schema.ts";

import { keyedHash } from "./keyed_hash.ts";

const CODE_LIFETIME_MS = 10 * 60_000;
const MAX_WRONG_CODES = 5;
// The daily limits on code emails, in Chicago days. Change them here only.
const CODE_EMAILS_PER_ACCOUNT_PER_DAY = 5;
const CODE_EMAILS_PER_ADDRESS_PER_DAY = 5;

export interface CodeRecipient {
  readonly discordUserId: string;
  // The keyed hash of the email the code is sent to, given back once the code is entered.
  readonly emailHash: string;
  // False when the email is not on the paid list: the code then never works, but is answered
  // exactly like a paid member's.
  readonly eligible: boolean;
}

export type IssuedCode =
  | { readonly status: "issued"; readonly code: string }
  // Which limit refused its first send of the day, so officers hear of each once; null after.
  | { readonly status: "limit"; readonly firstRefusal: "account" | "address" | null };

export type CodeCheck =
  | { readonly result: "correct"; readonly emailHash: string }
  // `too_many` is also the answer for the wrong code that reaches the limit.
  | { readonly result: "wrong"; readonly triesLeft: number }
  | { readonly result: "too_many" | "expired" | "none" };

function randomCode(): string {
  return String(randomInt(1_000_000)).padStart(6, "0");
}

function hashCode(key: CryptoKey, discordUserId: string, code: string): Promise<string> {
  // Prefixed so a code never hashes like an email or MavID.
  return keyedHash(key, `code:${discordUserId}:${code}`);
}

// The account's code, if it can no longer be used.
function deadCode(discordUserId: string, now: Date) {
  return and(
    eq(verificationCodes.discordUserId, discordUserId),
    or(
      lte(verificationCodes.expiresAt, now),
      gte(verificationCodes.wrongAttempts, MAX_WRONG_CODES),
    ),
  );
}

// Counts one send against a daily limit. A count goes one past the limit, so the first refused
// send can be told from later ones; a count already past it is left alone.
type Counted = "sent" | "first_refusal" | "refused";

function counted(rows: readonly { sent: number }[], limit: number): Counted {
  const [row] = rows;
  if (!row) {
    return "refused";
  }
  return row.sent <= limit ? "sent" : "first_refusal";
}

// Counts a code email against the account's and the address's daily limits, then saves a new
// code, replacing any earlier one. The caller emails the returned code; it is not kept anywhere
// else. Paid and unpaid addresses count alike. A send the address limit refuses still counts
// against the account, so one account can't keep trying a full inbox.
export async function issueCode(
  db: Database,
  key: CryptoKey,
  recipient: CodeRecipient,
  now: Date,
): Promise<IssuedCode> {
  const code = randomCode();
  const codeHash = await hashCode(key, recipient.discordUserId, code);
  const expiresAt = new Date(now.getTime() + CODE_LIFETIME_MS);
  const day = chicagoDate(now);
  return db.transaction(async (tx) => {
    // A refused send also clears a code that can no longer be used.
    const refuse = async (firstRefusal: "account" | "address" | null): Promise<IssuedCode> => {
      await tx.delete(verificationCodes).where(deadCode(recipient.discordUserId, now));
      return { status: "limit", firstRefusal };
    };
    const byAccount = counted(
      await tx
        .insert(registrationDays)
        .values({ discordUserId: recipient.discordUserId, day, codesSent: 1 })
        .onConflictDoUpdate({
          target: [registrationDays.discordUserId, registrationDays.day],
          set: { codesSent: sql`${registrationDays.codesSent} + 1` },
          setWhere: lte(registrationDays.codesSent, CODE_EMAILS_PER_ACCOUNT_PER_DAY),
        })
        .returning({ sent: registrationDays.codesSent }),
      CODE_EMAILS_PER_ACCOUNT_PER_DAY,
    );
    if (byAccount !== "sent") {
      return refuse(byAccount === "first_refusal" ? "account" : null);
    }
    const byAddress = counted(
      await tx
        .insert(codeEmailsToAddress)
        .values({ emailHash: recipient.emailHash, day, sent: 1 })
        .onConflictDoUpdate({
          target: [codeEmailsToAddress.emailHash, codeEmailsToAddress.day],
          set: { sent: sql`${codeEmailsToAddress.sent} + 1` },
          setWhere: lte(codeEmailsToAddress.sent, CODE_EMAILS_PER_ADDRESS_PER_DAY),
        })
        .returning({ sent: codeEmailsToAddress.sent }),
      CODE_EMAILS_PER_ADDRESS_PER_DAY,
    );
    if (byAddress !== "sent") {
      return refuse(byAddress === "first_refusal" ? "address" : null);
    }
    await tx
      .insert(verificationCodes)
      .values({ ...recipient, codeHash, expiresAt })
      .onConflictDoUpdate({
        target: verificationCodes.discordUserId,
        set: {
          emailHash: recipient.emailHash,
          codeHash,
          eligible: recipient.eligible,
          wrongAttempts: 0,
          expiresAt,
        },
      });
    return { status: "issued", code };
  });
}

// Each step is one statement, so two checks at once can't both use the same code.
export async function checkCode(
  db: Database,
  key: CryptoKey,
  discordUserId: string,
  code: string,
  now: Date,
): Promise<CodeCheck> {
  const codeHash = await hashCode(key, discordUserId, code);
  const usable = and(
    eq(verificationCodes.discordUserId, discordUserId),
    gt(verificationCodes.expiresAt, now),
    lt(verificationCodes.wrongAttempts, MAX_WRONG_CODES),
  );
  const [used] = await db
    .delete(verificationCodes)
    .where(
      and(usable, eq(verificationCodes.codeHash, codeHash), eq(verificationCodes.eligible, true)),
    )
    .returning({ emailHash: verificationCodes.emailHash });
  if (used) {
    return { result: "correct", emailHash: used.emailHash };
  }
  const [counted] = await db
    .update(verificationCodes)
    .set({ wrongAttempts: sql`${verificationCodes.wrongAttempts} + 1` })
    // A not-eligible code counts every try as wrong, even the right code.
    .where(
      and(
        usable,
        or(ne(verificationCodes.codeHash, codeHash), eq(verificationCodes.eligible, false)),
      ),
    )
    .returning({ wrongAttempts: verificationCodes.wrongAttempts });
  if (counted && counted.wrongAttempts < MAX_WRONG_CODES) {
    return { result: "wrong", triesLeft: MAX_WRONG_CODES - counted.wrongAttempts };
  }
  // Not usable: locked by this or an earlier wrong code, expired, or missing.
  const [dead] = await db
    .delete(verificationCodes)
    .where(deadCode(discordUserId, now))
    .returning({ expiresAt: verificationCodes.expiresAt });
  if (!dead) {
    return { result: "none" };
  }
  return { result: dead.expiresAt <= now ? "expired" : "too_many" };
}
