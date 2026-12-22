CREATE TYPE "public"."draft_status" AS ENUM('pending', 'publishing', 'published');--> statement-breakpoint
CREATE TABLE "drafted_announcements" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "drafted_announcements_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"draft_message_id" text NOT NULL,
	"bot_message_id" text,
	"author_id" text NOT NULL,
	"source_channel_id" text NOT NULL,
	"status" "draft_status" DEFAULT 'pending' NOT NULL,
	"announcement_message_id" text,
	"target_channel_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "drafted_announcements_draft_message_id_unique" UNIQUE("draft_message_id")
);
--> statement-breakpoint
CREATE TABLE "logged_announcements" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "logged_announcements_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"draft_id" bigint NOT NULL,
	"approver_id" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "logged_announcements" ADD CONSTRAINT "logged_announcements_draft_id_drafted_announcements_id_fk" FOREIGN KEY ("draft_id") REFERENCES "public"."drafted_announcements"("id") ON DELETE no action ON UPDATE no action;