ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "referral_code" varchar(64);--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "users_referral_code_unique" ON "users" ("referral_code");
