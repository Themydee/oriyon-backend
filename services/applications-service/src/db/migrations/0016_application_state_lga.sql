ALTER TABLE "applications" ADD COLUMN IF NOT EXISTS "state" varchar(100);--> statement-breakpoint
ALTER TABLE "applications" ADD COLUMN IF NOT EXISTS "lga" varchar(100);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_applications_state_status" ON "applications" USING btree ("state","status") WHERE "applications"."is_deleted" = false;
