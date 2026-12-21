// Drizzle table definitions. Each feature issue adds its tables here, then runs
// `bun run db:generate` to create the matching SQL migration in migrations/.
import { sql } from "drizzle-orm";
import { bigserial, check, index, jsonb, pgTable, text, timestamp } from "drizzle-orm/pg-core";

export const JOB_STATUSES = ["pending", "running", "done", "failed", "missed"] as const;

export const JOB_REPEATS = ["daily", "weekly"] as const;
export type JobRepeat = (typeof JOB_REPEATS)[number];

export type JobDetails = Record<string, unknown>;

// For a CHECK constraint built from the same list the column type uses, so the two can't drift.
function sqlList(values: readonly string[]) {
  return sql.raw(values.map((value) => `'${value}'`).join(", "));
}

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
    repeat: text("repeat", { enum: JOB_REPEATS }),
    status: text("status", { enum: JOB_STATUSES }).notNull().default("pending"),
  },
  (table) => [
    index("scheduled_jobs_status_run_at_idx").on(table.status, table.runAt),
    check("scheduled_jobs_status_check", sql`${table.status} IN (${sqlList(JOB_STATUSES)})`),
    check("scheduled_jobs_repeat_check", sql`${table.repeat} IN (${sqlList(JOB_REPEATS)})`),
  ],
);
