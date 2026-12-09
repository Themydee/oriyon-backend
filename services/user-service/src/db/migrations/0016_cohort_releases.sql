CREATE TABLE IF NOT EXISTS "cohort_releases" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"from_cohort_id" uuid NOT NULL,
	"reason" text NOT NULL,
	"membership_enrolled_at" timestamp,
	"released_by_id" varchar(100),
	"released_by_email" varchar(255),
	"application_result" varchar(30),
	"application_id" uuid,
	"application_checked_at" timestamp,
	"created_at" timestamp DEFAULT now() NOT NULL
);--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "idx_cohort_releases_user_cohort" ON "cohort_releases" ("user_id","from_cohort_id");
