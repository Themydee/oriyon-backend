ALTER TABLE "applications" ADD COLUMN IF NOT EXISTS "sms_opted_out" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "applications" ADD COLUMN IF NOT EXISTS "sms_opted_out_at" timestamp;--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "applicant_messages" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"application_id" uuid NOT NULL,
	"channel" varchar(20) NOT NULL,
	"template" varchar(50) NOT NULL,
	"dedupe_key" varchar(150),
	"batch_id" uuid,
	"recipient_masked" varchar(255),
	"subject" varchar(255),
	"status" varchar(20) NOT NULL,
	"skip_reason" varchar(30),
	"provider" varchar(30),
	"provider_message_id" varchar(150),
	"error" text,
	"status_log_id" uuid,
	"sent_by_id" varchar(100),
	"sent_by_email" varchar(255),
	"delivered_at" timestamp,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_applicant_messages_app_created" ON "applicant_messages" USING btree ("application_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "idx_applicant_messages_dedupe" ON "applicant_messages" USING btree ("dedupe_key") WHERE "applicant_messages"."dedupe_key" IS NOT NULL;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_applicant_messages_provider_id" ON "applicant_messages" USING btree ("provider_message_id");
