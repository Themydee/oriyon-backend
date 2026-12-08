CREATE TABLE IF NOT EXISTS "verification_access_log" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" varchar(100),
	"user_role" varchar(50),
	"action" varchar(20) NOT NULL,
	"application_id" uuid,
	"filters" jsonb,
	"created_at" timestamp DEFAULT now() NOT NULL
);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_verification_access_log_application" ON "verification_access_log" USING btree ("application_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_verification_access_log_user_created" ON "verification_access_log" USING btree ("user_id","created_at");
