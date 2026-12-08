CREATE TABLE IF NOT EXISTS "application_export_log" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"exported_by" varchar(100),
	"exported_by_email" varchar(255),
	"exported_by_role" varchar(50),
	"filters" jsonb NOT NULL,
	"columns" jsonb NOT NULL,
	"row_count" integer DEFAULT 0 NOT NULL,
	"outcome" varchar(20) DEFAULT 'started' NOT NULL,
	"error" text,
	"started_at" timestamp DEFAULT now() NOT NULL,
	"finished_at" timestamp
);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_application_export_log_started_at" ON "application_export_log" USING btree ("started_at");
