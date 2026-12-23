// The steps of /register (#19), without Discord. An email gets the same answer in Discord whether
// or not it has paid: only its inbox learns which, by the code or by a "not on the list" email.

import { recordAction } from "../core/action_logger.ts";
import { type EmailConfig, isEmailAddress } from "../core/config.ts";
import type { Database } from "../core/db.ts";

import { EmailSendError, sendEmail } from "./email_sender.ts";
import { importHashKey } from "./keyed_hash.ts";
import { findLink, linkAccount } from "./links.ts";
import { hashMemberId, isPaidEmailHash, paidMemberFirstName } from "./paid_members.ts";
import { checkCode, issueCode } from "./verification.ts";

export interface RegisterSettings {
  readonly hashKey: string;
  // The paid-member sheet's school year, whose names become nicknames.
  readonly schoolYear: string;
  readonly email: EmailConfig;
  // How to reach SASE, for the email to someone not on the paid list.
  readonly contact: string;
}

// What happened at a step of /register.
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
  },
  already_linked: {
    reply: () => ({ content: "You're already registered as a SASE paid member." }),
  },
  code_limit: {
    reply: () => ({
      content:
        "That's the most codes that can be sent today. Press Get help to reach an officer, or " +
        "try again tomorrow.",
      buttons: ["help"],
    }),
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
  code_sent: { reply: () => CHECK_EMAIL },
  not_on_paid_list: { reply: () => CHECK_EMAIL },
  email_failed: {
    reply: () => ({
      content: "Couldn't send the email. Try again in a few minutes.",
      buttons: ["help"],
    }),
    log: "Couldn't send a /register email",
  },
  linked: {
    reply: () => ({ content: "You're registered! You now have the SASE paid-member role." }),
  },
  role_not_given: {
    reply: () => ({
      content: "You're registered, but I couldn't give you the paid-member role. Press Get help.",
      buttons: ["help"],
    }),
  },
  wrong_code: {
    reply: ({ triesLeft }) => ({
      content: `That code isn't right, ${triesLeft === 1 ? "1 try" : `${triesLeft} tries`} left.`,
      buttons: ["code", "help"],
    }),
  },
  code_expired: {
    reply: () => ({
      content: "That code expired. Run /register to get a new one.",
      buttons: ["help"],
    }),
  },
  too_many_wrong_codes: {
    reply: () => ({
      content:
        "Too many wrong codes. Run /register to get a new code, or press Get help to reach an officer.",
      buttons: ["help"],
    }),
    action: () => "registry.too_many_codes",
    notice: (userId) => `<@${userId}> entered 5 wrong /register codes.`,
  },
  no_code: {
    reply: () => ({ content: "There's no code waiting for you. Run /register to get one." }),
  },
  duplicate: {
    reply: () => ({
      content:
        "That email is already registered to another Discord account. An officer has been told.",
      buttons: ["help"],
    }),
    action: () => "registry.duplicate",
    notice: (userId, { linkedTo }) =>
      `<@${userId}> verified an email already registered to <@${linkedTo}>.`,
  },
};

export interface DescribedOutcome {
  readonly reply: Reply;
  // Saved in the action log.
  readonly action?: string;
  // For the officers' action-log channel.
  readonly notice?: string;
  readonly log?: string;
}

// Generic inside so each outcome reaches its own entry in OUTCOMES.
export function describeOutcome(outcome: RegisterOutcome, userId: string): DescribedOutcome;
export function describeOutcome<K extends OutcomeKind>(
  outcome: OutcomeOf<K>,
  userId: string,
): DescribedOutcome {
  const info: OutcomeInfo<K> = OUTCOMES[outcome.kind];
  return {
    reply: info.reply(outcome),
    action: info.action?.(outcome),
    notice: info.notice?.(userId, outcome),
    log: info.log,
  };
}

// The one place outcomes are saved: in the action log, for those officers must see.
async function settle<K extends OutcomeKind>(
  db: Database,
  discordUserId: string,
  outcome: OutcomeOf<K>,
): Promise<RegisterOutcome> {
  const info: OutcomeInfo<K> = OUTCOMES[outcome.kind];
  const action = info.action?.(outcome);
  if (action) {
    await recordAction(db, { actorId: discordUserId, action, targetId: discordUserId });
  }
  return outcome;
}

// After a link, when Discord refused the paid-member role.
export function recordRoleNotGiven(db: Database, discordUserId: string): Promise<RegisterOutcome> {
  const outcome: RegisterOutcome = { kind: "role_not_given" };
  return settle(db, discordUserId, outcome);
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
  return settle(db, discordUserId, outcome);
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
  return settle(db, discordUserId, outcome);
}
