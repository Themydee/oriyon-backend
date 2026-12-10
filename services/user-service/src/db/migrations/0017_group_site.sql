ALTER TABLE "groups" ADD COLUMN IF NOT EXISTS "site_id" varchar(100);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_groups_cohort_site" ON "groups" ("cohort_id","site_id");
