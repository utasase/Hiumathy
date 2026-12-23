CREATE TABLE "registry_links" (
	"discord_user_id" text PRIMARY KEY NOT NULL,
	"email_hash" text NOT NULL,
	"linked_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "registry_links_email_hash_unique" UNIQUE("email_hash")
);
