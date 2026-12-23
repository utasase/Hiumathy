CREATE TABLE "code_emails_to_address" (
	"email_hash" text NOT NULL,
	"day" date NOT NULL,
	"sent" integer NOT NULL,
	CONSTRAINT "code_emails_to_address_email_hash_day_pk" PRIMARY KEY("email_hash","day")
);
--> statement-breakpoint
CREATE TABLE "registration_days" (
	"discord_user_id" text NOT NULL,
	"day" date NOT NULL,
	"codes_sent" integer DEFAULT 0 NOT NULL,
	"last_outcome" text,
	"help_requested" boolean DEFAULT false NOT NULL,
	CONSTRAINT "registration_days_discord_user_id_day_pk" PRIMARY KEY("discord_user_id","day")
);
--> statement-breakpoint
CREATE TABLE "registry_links" (
	"discord_user_id" text PRIMARY KEY NOT NULL,
	"email_hash" text NOT NULL,
	"linked_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "registry_links_email_hash_unique" UNIQUE("email_hash")
);
--> statement-breakpoint
CREATE TABLE "verification_codes" (
	"discord_user_id" text PRIMARY KEY NOT NULL,
	"email_hash" text NOT NULL,
	"code_hash" text NOT NULL,
	"eligible" boolean NOT NULL,
	"wrong_attempts" integer DEFAULT 0 NOT NULL,
	"expires_at" timestamp with time zone NOT NULL
);
