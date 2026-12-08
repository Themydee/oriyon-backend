CREATE TABLE IF NOT EXISTS "application_status_log" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"application_id" uuid NOT NULL,
	"from_status" varchar(30),
	"to_status" varchar(30),
	"action" varchar(20) NOT NULL,
	"source" varchar(30) NOT NULL,
	"actor_id" varchar(100),
	"actor_email" varchar(255),
	"actor_role" varchar(50),
	"note" text,
	"created_at" timestamp DEFAULT now() NOT NULL
);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_application_status_log_app_created" ON "application_status_log" USING btree ("application_id","created_at");
