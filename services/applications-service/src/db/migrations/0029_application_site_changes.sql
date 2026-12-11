-- Training site changes made on the verification page (routes/verification.ts).
-- Insert-only: one row per change, with the old and new site and who made it.
CREATE TABLE IF NOT EXISTS application_site_changes (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  application_id UUID NOT NULL,
  old_site_id VARCHAR(100),
  new_site_id VARCHAR(100) NOT NULL,
  changed_by_id VARCHAR(100) NOT NULL,
  changed_by_email VARCHAR(255),
  changed_by_role VARCHAR(50) NOT NULL,
  note TEXT,
  created_at TIMESTAMP NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_application_site_changes_app_created ON application_site_changes (application_id, created_at);
