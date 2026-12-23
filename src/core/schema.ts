// Drizzle table definitions. Each feature issue adds its tables here, then runs
// `bun run db:generate` to create the matching SQL migration in migrations/.
// `bun run db:migrate` to create the tables based from migrations/

import { sql } from "drizzle-orm";
import {
  bigint,
  bigserial,
  boolean,
  check,
  date,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  primaryKey,
  text,
  timestamp,
} from "drizzle-orm/pg-core";

export const jobStatus = pgEnum("job_status", ["pending", "running", "done", "failed", "missed"]);

export const jobRepeat = pgEnum("job_repeat", ["daily", "weekly"]);
export type JobRepeat = (typeof jobRepeat.enumValues)[number];

export type JobDetails = Record<string, unknown>;

export const scheduledJobs = pgTable(
  "scheduled_jobs",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    kind: text("kind").notNull(),
    // Stops the same job being added twice, e.g. `announcement:42` or `standings:2026-10-19`.
    key: text("key").notNull().unique(),
    // Shared by every run of a repeating job, e.g. `meeting-reminder:group-7`. Null for one-offs.
    series: text("series"),
    runAt: timestamp("run_at", { withTimezone: true }).notNull(),
    details: jsonb("details").$type<JobDetails>().notNull().default({}),
    repeat: jobRepeat("repeat"),
    status: jobStatus("status").notNull().default("pending"),
  },
  (table) => [index("scheduled_jobs_status_run_at_idx").on(table.status, table.runAt)],
);

export const draftStatus = pgEnum("draft_status", ["pending", "publishing", "published"]);

export const draftedAnnouncements = pgTable("drafted_announcements", {
  id: bigint("id", { mode: "number" }).primaryKey().generatedAlwaysAsIdentity(),
  draftMessageId: text("draft_message_id").notNull().unique(),
  botMessageId: text("bot_message_id"),
  authorId: text("author_id").notNull(),
  sourceChannelId: text("source_channel_id").notNull(),
  status: draftStatus("status").notNull().default("pending"),
  announcementMessageId: text("announcement_message_id"), // null until published
  targetChannelId: text("target_channel_id"), // null until published
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
});

// Every officer action, e.g. `announcement.approve` on a draft. Holds Discord user IDs, so it
// must be in the #45 data cleanup.
export const actionLog = pgTable("action_log", {
  id: bigint("id", { mode: "number" }).primaryKey().generatedAlwaysAsIdentity(),
  actorId: text("actor_id").notNull(),
  action: text("action").notNull(),
  // The database ID of the row acted on.
  targetId: text("target_id").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
});

// Where officers turned the AI off (#9): a channel ID, or `all` for the whole server. No row means
// on. Holds only channel IDs, so it is not personal data and stays out of the #45 cleanup.
export const aiOff = pgTable("ai_off", {
  scope: text("scope").primaryKey(),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
});

export const membershipKind = pgEnum("membership_kind", ["semester", "year"]);
export type MembershipKind = (typeof membershipKind.enumValues)[number];

// The paid-member sheet (#18), replaced for its school year on each sync. Holds names, so it
// must be in the #45 data cleanup. Emails and MavIDs are stored only as keyed hashes.
export const paidMembers = pgTable(
  "paid_members",
  {
    id: bigint("id", { mode: "number" }).primaryKey().generatedAlwaysAsIdentity(),
    schoolYear: text("school_year").notNull(),
    emailHash: text("email_hash"),
    mavIdHash: text("mav_id_hash"),
    name: text("name").notNull(),
    membership: membershipKind("membership").notNull(),
    // Null when the sheet's DATE cell is blank or unreadable.
    paidOn: date("paid_on", { mode: "string" }),
    // The days, in Chicago, the membership counts for: its semester or its school year.
    coversFrom: date("covers_from", { mode: "string" }).notNull(),
    coversUntil: date("covers_until", { mode: "string" }).notNull(),
  },
  (table) => [
    index("paid_members_school_year_idx").on(table.schoolYear),
    index("paid_members_email_hash_idx").on(table.emailHash),
    index("paid_members_mav_id_hash_idx").on(table.mavIdHash),
    check(
      "paid_members_has_identifier",
      sql`${table.emailHash} IS NOT NULL OR ${table.mavIdHash} IS NOT NULL`,
    ),
  ],
);

// The one-time code /register (#19) emailed to a Discord account, at most one per account. The
// code and the email it was sent to are stored only as keyed hashes. An email that is not on the
// paid list gets a row too, with `eligible` false, so checking a code never shows whether someone
// paid. Rows are deleted once used, locked or seen expired; the #45 data cleanup deletes the rest.
export const verificationCodes = pgTable("verification_codes", {
  discordUserId: text("discord_user_id").primaryKey(),
  emailHash: text("email_hash").notNull(),
  codeHash: text("code_hash").notNull(),
  eligible: boolean("eligible").notNull(),
  wrongAttempts: integer("wrong_attempts").notNull().default(0),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
});

// Each Discord account's /register activity on one day in Chicago: codes emailed (for the daily
// limit), the latest outcome (for officers, when the member asks for help) and whether they
// asked. The #45 data cleanup deletes days before today.
export const registrationDays = pgTable(
  "registration_days",
  {
    discordUserId: text("discord_user_id").notNull(),
    day: date("day", { mode: "string" }).notNull(),
    codesSent: integer("codes_sent").notNull().default(0),
    lastOutcome: text("last_outcome"),
    helpRequested: boolean("help_requested").notNull().default(false),
  },
  (table) => [primaryKey({ columns: [table.discordUserId, table.day] })],
);

// How many codes were emailed to each address (as its keyed hash) on each day in Chicago, so
// several Discord accounts can't flood one inbox. The #45 data cleanup deletes days before today.
export const codeEmailsToAddress = pgTable(
  "code_emails_to_address",
  {
    emailHash: text("email_hash").notNull(),
    day: date("day", { mode: "string" }).notNull(),
    sent: integer("sent").notNull(),
  },
  (table) => [primaryKey({ columns: [table.emailHash, table.day] })],
);

// A Discord account linked to a paid member's email hash by /register. One account per member.
// The #45 data cleanup deletes a link once no kept paid-member list has its email (normally a
// year or more after the membership ends).
export const registryLinks = pgTable("registry_links", {
  discordUserId: text("discord_user_id").primaryKey(),
  emailHash: text("email_hash").notNull().unique(),
  linkedAt: timestamp("linked_at", { withTimezone: true }).defaultNow().notNull(),
});
