// The steps of /register (#19), without Discord. An email gets the same answer in Discord whether
// or not it has paid: only its inbox learns which, by the code or by a "not on the list" email.

import { and, eq } from "drizzle-orm";

import { recordAction } from "../core/action_logger.ts";
import type { EmailConfig } from "../core/config.ts";
import type { Database } from "../core/db.ts";
import { errorType, type Logger } from "../core/logger.ts";
import { chicagoDate } from "../core/scheduler.ts";
import { registrationDays } from "../core/schema.ts";

import { EmailSendError, sendEmail } from "./email_sender.ts";
import { importHashKey } from "./keyed_hash.ts";
import { findLink, linkAccount } from "./links.ts";
import { hashMemberId, isPaidEmailHash, paidMemberFirstName } from "./paid_members.ts";
import { checkCode, issueCode } from "./verification.ts";

const EMAIL_ADDRESS = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export interface RegisterSettings {
  readonly hashKey: string;
  // The paid-member sheet's school year, whose names become nicknames.
  readonly schoolYear: string;
  readonly email: EmailConfig;
  // How to reach SASE, for the email to someone not on the paid list.
  readonly contact: string;
}

// What happened at a step of /register. The latest one each day is saved for Get help.
export type RegisterOutcome =
  | {
      readonly kind:
        | "invalid_email"
        | "already_linked"
        | "code_sent"
        | "not_on_paid_list"
        | "email_failed"
        | "code_expired"
        | "too_many_wrong_codes"
        | "no_code"
        | "role_not_given";
    }
  // Which limit refused its first send of the day, so officers hear of each once; null after.
  | { readonly kind: "code_limit"; readonly firstRefusal: "account" | "address" | null }
  | { readonly kind: "wrong_code"; readonly triesLeft: number }
  | { readonly kind: "linked"; readonly firstName: string | null }
  | { readonly kind: "duplicate"; readonly linkedTo: string };

type OutcomeKind = RegisterOutcome["kind"];
type OutcomeOf<K extends OutcomeKind> = Extract<RegisterOutcome, { kind: K }>;

export type ReplyButton = "start" | "code" | "help";

export interface Reply {
  readonly content: string;
  readonly buttons?: readonly ReplyButton[];
}

interface OutcomeInfo<K extends OutcomeKind> {
  // What the member sees, only ever in their own private reply.
  readonly reply: (outcome: OutcomeOf<K>) => Reply;
  // How officers see it as the last step when the member asks for help.
  readonly lastStep: string;
  // Saved in the action log and posted to officers, when they return something.
  readonly action?: (outcome: OutcomeOf<K>) => string | undefined;
  readonly notice?: (userId: string, outcome: OutcomeOf<K>) => string | undefined;
  // Logged as an error, with no details.
  readonly log?: string;
}

const CHECK_EMAIL: Reply = {
  content: "Check your email, then press Enter code.",
  buttons: ["code", "help"],
};

const OUTCOMES: { readonly [K in OutcomeKind]: OutcomeInfo<K> } = {
  invalid_email: {
    reply: () => ({
      content: "That doesn't look like an email address. Use the email you paid SASE dues with.",
      buttons: ["start", "help"],
    }),
    lastStep: "typed something that isn't an email address",
  },
  already_linked: {
    reply: () => ({ content: "You're already registered as a SASE paid member." }),
    lastStep: "already registered",
  },
  code_limit: {
    reply: () => ({
      content:
        "That's the most codes that can be sent today. Press Get help to reach an officer, or " +
        "try again tomorrow.",
      buttons: ["help"],
    }),
    lastStep: "reached the daily limit of code emails",
    action: ({ firstRefusal }) => (firstRefusal ? "registry.code_limit" : undefined),
    notice: (userId, { firstRefusal }) => {
      if (firstRefusal === "account") {
        return `<@${userId}> reached the daily limit of /register code emails.`;
      }
      if (firstRefusal === "address") {
        return `<@${userId}> hit the daily limit of code emails to one address.`;
      }
      return undefined;
    },
  },
  // The same reply for both, so Discord never shows who paid.
  code_sent: { reply: () => CHECK_EMAIL, lastStep: "code emailed" },
  not_on_paid_list: { reply: () => CHECK_EMAIL, lastStep: "not on this year's paid list" },
  email_failed: {
    reply: () => ({
      content: "Couldn't send the email. Try again in a few minutes.",
      buttons: ["help"],
    }),
    lastStep: "the email couldn't be sent",
    log: "Couldn't send a /register email",
  },
  linked: {
    reply: () => ({ content: "You're registered! You now have the SASE paid-member role." }),
    lastStep: "registered",
  },
  role_not_given: {
    reply: () => ({
      content: "You're registered, but I couldn't give you the paid-member role. Press Get help.",
      buttons: ["help"],
    }),
    lastStep: "registered, but the paid-member role couldn't be given",
  },
  wrong_code: {
    reply: ({ triesLeft }) => ({
      content: `That code isn't right, ${triesLeft === 1 ? "1 try" : `${triesLeft} tries`} left.`,
      buttons: ["code", "help"],
    }),
    lastStep: "wrong code",
  },
  code_expired: {
    reply: () => ({
      content: "That code expired. Run /register to get a new one.",
      buttons: ["help"],
    }),
    lastStep: "code expired",
  },
  too_many_wrong_codes: {
    reply: () => ({
      content:
        "Too many wrong codes. Run /register to get a new code, or press Get help to reach an officer.",
      buttons: ["help"],
    }),
    lastStep: "too many wrong codes",
    action: () => "registry.too_many_codes",
    notice: (userId) => `<@${userId}> entered 5 wrong /register codes.`,
  },
  no_code: {
    reply: () => ({ content: "There's no code waiting for you. Run /register to get one." }),
    lastStep: "entered a code with none sent",
  },
  duplicate: {
    reply: () => ({
      content:
        "That email is already registered to another Discord account. An officer has been told.",
      buttons: ["help"],
    }),
    lastStep: "email already registered to another Discord account",
    action: () => "registry.duplicate",
    notice: (userId, { linkedTo }) =>
      `<@${userId}> verified an email already registered to <@${linkedTo}>.`,
  },
};

interface Described {
  readonly reply: Reply;
  readonly action: string | undefined;
  readonly notice: string | undefined;
  readonly log: string | undefined;
}

function describe<K extends OutcomeKind>(outcome: OutcomeOf<K>, userId: string): Described {
  const info: OutcomeInfo<K> = OUTCOMES[outcome.kind];
  return {
    reply: info.reply(outcome),
    action: info.action?.(outcome),
    notice: info.notice?.(userId, outcome),
    log: info.log,
  };
}

export interface DescribedOutcome {
  readonly reply: Reply;
  // For the officers' action-log channel.
  readonly notice?: string;
  readonly log?: string;
}

export function describeOutcome(outcome: RegisterOutcome, userId: string): DescribedOutcome {
  const { reply, notice, log } = describe(outcome, userId);
  return {
    reply,
    ...(notice !== undefined ? { notice } : {}),
    ...(log !== undefined ? { log } : {}),
  };
}

function isOutcomeKind(value: string): value is OutcomeKind {
  return Object.hasOwn(OUTCOMES, value);
}

export function isEmailAddress(email: string): boolean {
  return EMAIL_ADDRESS.test(email.trim());
}

// The one place outcomes are saved: as the day's last step, and in the action log for those
// officers must see.
async function settle(
  db: Database,
  discordUserId: string,
  now: Date,
  outcome: RegisterOutcome,
): Promise<RegisterOutcome> {
  await db
    .insert(registrationDays)
    .values({ discordUserId, day: chicagoDate(now), lastOutcome: outcome.kind })
    .onConflictDoUpdate({
      target: [registrationDays.discordUserId, registrationDays.day],
      set: { lastOutcome: outcome.kind },
    });
  const { action } = describe(outcome, discordUserId);
  if (action) {
    await recordAction(db, { actorId: discordUserId, action, targetId: discordUserId });
  }
  return outcome;
}

// After a link, when Discord refused the paid-member role.
export function recordRoleNotGiven(
  db: Database,
  discordUserId: string,
  now: Date,
): Promise<RegisterOutcome> {
  return settle(db, discordUserId, now, { kind: "role_not_given" });
}

// When /register finds a lapsed member still holding the paid-member role and removes it.
export async function recordLapsedRoleRemoved(db: Database, discordUserId: string): Promise<void> {
  await recordAction(db, {
    actorId: discordUserId,
    action: "registry.lapsed_role_removed",
    targetId: discordUserId,
  });
}

export type Membership =
  | { readonly status: "not_linked" }
  | { readonly status: "active" | "lapsed"; readonly linkedAt: Date };

// A linked account is active only while its email is on the paid list for today.
export async function membershipOf(
  db: Database,
  discordUserId: string,
  now: Date,
): Promise<Membership> {
  const link = await findLink(db, discordUserId);
  if (!link) {
    return { status: "not_linked" };
  }
  const active = await isPaidEmailHash(db, link.emailHash, now);
  return { status: active ? "active" : "lapsed", linkedAt: link.linkedAt };
}

function codeEmail(code: string) {
  return {
    subject: "Your SASE registration code",
    text:
      `Your SASE Discord registration code is ${code}. It expires in 10 minutes.\n\n` +
      "Press Enter code in Discord and type it in. If you didn't ask for this, ignore this email.",
  };
}

function notOnListEmail(contact: string) {
  return {
    subject: "Your SASE registration",
    text:
      "Someone used this email with /register in the UTA SASE Discord server. This email isn't " +
      "on this year's SASE paid-member list, so it can't be registered.\n\n" +
      `If you paid or want to pay, reach SASE here:\n${contact}\n\n` +
      "You can also press Get help in Discord and an officer will reach out.\n\n" +
      "If you didn't ask for this, ignore this email.",
  };
}

async function sendRegistrationEmail(
  db: Database,
  settings: RegisterSettings,
  discordUserId: string,
  email: string,
  now: Date,
): Promise<RegisterOutcome> {
  // A lapsed member may verify again, replacing their old link.
  if ((await membershipOf(db, discordUserId, now)).status === "active") {
    return { kind: "already_linked" };
  }
  if (!isEmailAddress(email)) {
    return { kind: "invalid_email" };
  }
  const key = await importHashKey(settings.hashKey);
  const emailHash = await hashMemberId(key, { email });
  const eligible = await isPaidEmailHash(db, emailHash, now);
  const issued = await issueCode(db, key, { discordUserId, emailHash, eligible }, now);
  if (issued.status === "limit") {
    return { kind: "code_limit", firstRefusal: issued.firstRefusal };
  }
  const message = eligible ? codeEmail(issued.code) : notOnListEmail(settings.contact);
  try {
    await sendEmail(settings.email, { to: email, ...message });
  } catch (err) {
    if (err instanceof EmailSendError) {
      return { kind: "email_failed" };
    }
    throw err;
  }
  return { kind: eligible ? "code_sent" : "not_on_paid_list" };
}

// The email typed into the form is used here and then dropped: only its hash is saved.
export async function startRegistration(
  db: Database,
  settings: RegisterSettings,
  discordUserId: string,
  typedEmail: string,
  now: Date,
): Promise<RegisterOutcome> {
  const email = typedEmail.trim().toLowerCase();
  const outcome = await sendRegistrationEmail(db, settings, discordUserId, email, now);
  return settle(db, discordUserId, now, outcome);
}

async function linkWithCode(
  db: Database,
  settings: RegisterSettings,
  discordUserId: string,
  code: string,
  now: Date,
): Promise<RegisterOutcome> {
  const key = await importHashKey(settings.hashKey);
  const check = await checkCode(db, key, discordUserId, code, now);
  switch (check.result) {
    case "wrong":
      return { kind: "wrong_code", triesLeft: check.triesLeft };
    case "expired":
      return { kind: "code_expired" };
    case "none":
      return { kind: "no_code" };
    case "too_many":
      return { kind: "too_many_wrong_codes" };
    case "correct":
      break;
  }
  const linked = await linkAccount(db, discordUserId, check.emailHash, now);
  if (linked.status === "duplicate") {
    return { kind: "duplicate", linkedTo: linked.linkedTo };
  }
  const firstName = await paidMemberFirstName(db, check.emailHash, settings.schoolYear);
  return { kind: "linked", firstName };
}

// The code typed into the form is used here and then dropped. The nickname is the first name on
// the paid list, so nothing the member typed is kept between the two forms.
export async function finishRegistration(
  db: Database,
  settings: RegisterSettings,
  discordUserId: string,
  typedCode: string,
  now: Date,
): Promise<RegisterOutcome> {
  const outcome = await linkWithCode(db, settings, discordUserId, typedCode.trim(), now);
  return settle(db, discordUserId, now, outcome);
}

export type HelpResult = "sent" | "already";

// Once a day per account, so the button can't flood the officers' channel. The day's request is
// claimed first so two presses can't both post, and given back if anything fails before the post
// went out. Logged as the member's own action.
export async function requestHelp(
  db: Database,
  logger: Logger,
  discordUserId: string,
  now: Date,
  post: (content: string) => Promise<void>,
): Promise<HelpResult> {
  const day = chicagoDate(now);
  const [claimed] = await db
    .insert(registrationDays)
    .values({ discordUserId, day, helpRequested: true })
    .onConflictDoUpdate({
      target: [registrationDays.discordUserId, registrationDays.day],
      set: { helpRequested: true },
      setWhere: eq(registrationDays.helpRequested, false),
    })
    .returning({ lastOutcome: registrationDays.lastOutcome });
  if (!claimed) {
    return "already";
  }
  try {
    const last = claimed.lastOutcome;
    const lastStep =
      last === null
        ? ""
        : ` Last step: ${isOutcomeKind(last) ? OUTCOMES[last].lastStep : "unknown"}.`;
    await post(`<@${discordUserId}> needs help registering.${lastStep}`);
  } catch (err) {
    await db
      .update(registrationDays)
      .set({ helpRequested: false })
      .where(and(eq(registrationDays.discordUserId, discordUserId), eq(registrationDays.day, day)));
    throw err;
  }
  // Officers already have the request, so a failure here must not tell the member it failed.
  try {
    await recordAction(db, {
      actorId: discordUserId,
      action: "registry.help",
      targetId: discordUserId,
    });
  } catch (err) {
    logger.error("Couldn't log a /register help request", { error: errorType(err) });
  }
  return "sent";
}
