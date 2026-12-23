CREATE TYPE "public"."membership_kind" AS ENUM('semester', 'year');--> statement-breakpoint
CREATE TABLE "paid_members" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "paid_members_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"school_year" text NOT NULL,
	"email_hash" text,
	"mav_id_hash" text,
	"name" text NOT NULL,
	"membership" "membership_kind" NOT NULL,
	"paid_on" date,
	"covers_from" date NOT NULL,
	"covers_until" date NOT NULL,
	CONSTRAINT "paid_members_has_identifier" CHECK ("paid_members"."email_hash" IS NOT NULL OR "paid_members"."mav_id_hash" IS NOT NULL)
);
--> statement-breakpoint
CREATE INDEX "paid_members_school_year_idx" ON "paid_members" USING btree ("school_year");--> statement-breakpoint
CREATE INDEX "paid_members_email_hash_idx" ON "paid_members" USING btree ("email_hash");--> statement-breakpoint
CREATE INDEX "paid_members_mav_id_hash_idx" ON "paid_members" USING btree ("mav_id_hash");