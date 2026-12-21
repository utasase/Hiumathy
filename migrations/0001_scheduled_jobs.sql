CREATE TABLE "scheduled_jobs" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"kind" text NOT NULL,
	"key" text NOT NULL,
	"series" text,
	"run_at" timestamp with time zone NOT NULL,
	"details" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"repeat" text,
	"status" text DEFAULT 'pending' NOT NULL,
	CONSTRAINT "scheduled_jobs_key_unique" UNIQUE("key"),
	CONSTRAINT "scheduled_jobs_status_check" CHECK ("scheduled_jobs"."status" IN ('pending', 'running', 'done', 'failed', 'missed')),
	CONSTRAINT "scheduled_jobs_repeat_check" CHECK ("scheduled_jobs"."repeat" IN ('daily', 'weekly'))
);
--> statement-breakpoint
CREATE INDEX "scheduled_jobs_status_run_at_idx" ON "scheduled_jobs" USING btree ("status","run_at");