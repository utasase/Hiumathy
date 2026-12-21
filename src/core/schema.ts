// Drizzle table definitions. Each feature issue adds its tables here, then runs
// `bun run db:generate` to create the matching SQL migration in migrations/.
// `bun run db:migrate` to create the tables based from migrations/

import { bigint, pgEnum, pgTable, text, timestamp } from "drizzle-orm/pg-core";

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

export const loggedAnnouncements = pgTable("logged_announcements", {
  id: bigint("id", { mode: "number" }).primaryKey().generatedAlwaysAsIdentity(),
  draftId: bigint("draft_id", { mode: "number" })
    .notNull()
    .references(() => draftedAnnouncements.id),
  approverId: text("approver_id").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
});
