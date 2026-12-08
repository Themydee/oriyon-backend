ALTER TABLE "applications" ADD COLUMN IF NOT EXISTS "referral_code" varchar(64);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_applications_referral_code" ON "applications" USING btree ("referral_code") WHERE "applications"."referral_code" IS NOT NULL;
