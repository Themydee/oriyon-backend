CREATE TABLE IF NOT EXISTS "application_verifications" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"application_id" uuid NOT NULL,
	"verifier_id" varchar(100),
	"verifier_email" varchar(255),
	"verifier_role" varchar(50),
	"attempted_at" timestamp NOT NULL,
	"channel" varchar(50) NOT NULL,
	"attempt_result" varchar(20) NOT NULL,
	"scores" jsonb,
	"total" integer,
	"red_flags" jsonb,
	"suggested_outcome" varchar(20),
	"outcome" varchar(20),
	"outcome_reason" text,
	"notes" text,
	"rubric_version" varchar(50) NOT NULL,
	"corrects_id" uuid,
	"source" varchar(20) DEFAULT 'portal' NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL
);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_application_verifications_app_created" ON "application_verifications" USING btree ("application_id","created_at" DESC);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_application_verifications_verifier_created" ON "application_verifications" USING btree ("verifier_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "idx_application_verifications_corrects" ON "application_verifications" USING btree ("corrects_id") WHERE "corrects_id" IS NOT NULL;