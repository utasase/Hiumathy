// One-time codes for /register (#19): a 6-digit code emailed to prove someone can read an inbox.
// Codes are stored only as keyed hashes, one per Discord account. A code is deleted once used,
// or once seen expired or locked; the #45 data cleanup deletes any expired code left over.

import { randomInt } from "node:crypto";
import { and, eq, gt, gte, lt, lte, ne, or, sql } from "drizzle-orm";

import type { Database } from "../core/db.ts";
import { verificationCodes } from "../core/schema.ts";

import { keyedHash } from "./keyed_hash.ts";

const CODE_LIFETIME_MS = 10 * 60_000;
const MAX_WRONG_CODES = 5;

export interface CodeRecipient {
  readonly discordUserId: string;
  // The keyed hash of the email the code is sent to, given back once the code is entered.
  readonly emailHash: string;
  // False when the email is not on the paid list: the code then never works, but is answered
  // exactly like a paid member's.
  readonly eligible: boolean;
}

export type IssuedCode = { readonly status: "issued"; readonly code: string };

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

// Saves a new code, replacing any earlier one. The caller emails the returned code; it is not
// kept anywhere else.
export async function issueCode(
  db: Database,
  key: CryptoKey,
  recipient: CodeRecipient,
  now: Date,
): Promise<IssuedCode> {
  const code = randomCode();
  const codeHash = await hashCode(key, recipient.discordUserId, code);
  const expiresAt = new Date(now.getTime() + CODE_LIFETIME_MS);
  await db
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
