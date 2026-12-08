CREATE TABLE IF NOT EXISTS "closing_ceremony_registrations" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"reference" varchar(20) NOT NULL,
	"full_name" varchar(150) NOT NULL,
	"phone" varchar(20) NOT NULL,
	"is_cohort1_member" boolean NOT NULL,
	"member_user_id" uuid,
	"verified" boolean DEFAULT false NOT NULL,
	"willing_cohort2" boolean,
	"flag" text,
	"consent_at" timestamp NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "closing_ceremony_registrations_reference_unique" UNIQUE("reference")
);--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "idx_ccr_phone" ON "closing_ceremony_registrations" ("phone");--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "idx_ccr_member" ON "closing_ceremony_registrations" ("member_user_id") WHERE "member_user_id" IS NOT NULL;
