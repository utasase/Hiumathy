// The steps of /register (#19), without Discord. An email gets the same answer in Discord whether
// or not it has paid: only its inbox learns which, by the code or by a "not on the list" email.

import { recordAction } from "../core/action_logger.ts";
import { type EmailConfig, isEmailAddress } from "../core/config.ts";
import type { Database } from "../core/db.ts";

import { EmailSendError, sendEmail } from "./email_sender.ts";
import { importHashKey } from "./keyed_hash.ts";
import { hashMemberId, isPaidEmailHash } from "./paid_members.ts";
import { issueCode } from "./verification.ts";

export interface RegisterSettings {
  readonly hashKey: string;
  readonly email: EmailConfig;
  // How to reach SASE, for the email to someone not on the paid list.
  readonly contact: string;
}

// What happened at a step of /register.
export type RegisterOutcome =
  | { readonly kind: "invalid_email" | "code_sent" | "not_on_paid_list" | "email_failed" }
  // Which limit refused its first send of the day, so officers hear of each once; null after.
  | { readonly kind: "code_limit"; readonly firstRefusal: "account" | "address" | null };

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
