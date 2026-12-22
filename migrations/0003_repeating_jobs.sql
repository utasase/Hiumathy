CREATE TYPE "public"."job_repeat" AS ENUM('daily', 'weekly');--> statement-breakpoint
ALTER TABLE "scheduled_jobs" ADD COLUMN "series" text;--> statement-breakpoint
ALTER TABLE "scheduled_jobs" ADD COLUMN "repeat" "job_repeat";