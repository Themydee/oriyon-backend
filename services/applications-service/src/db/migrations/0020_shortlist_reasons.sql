ALTER TABLE "applications" ADD COLUMN IF NOT EXISTS "shortlist_score" integer;--> statement-breakpoint
ALTER TABLE "applications" ADD COLUMN IF NOT EXISTS "shortlist_reasons" jsonb;--> statement-breakpoint
ALTER TABLE "applications" ADD COLUMN IF NOT EXISTS "shortlist_evaluated_at" timestamp;
