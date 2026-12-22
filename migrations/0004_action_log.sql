CREATE TABLE "action_log" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "action_log_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"actor_id" text NOT NULL,
	"action" text NOT NULL,
	"target_id" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
-- Keep announcement approvals recorded before the shared action log existed.
INSERT INTO "action_log" ("actor_id", "action", "target_id", "created_at")
SELECT "approver_id", 'announcement.approve', "draft_id"::text, "created_at"
FROM "logged_announcements";
--> statement-breakpoint
DROP TABLE "logged_announcements";
