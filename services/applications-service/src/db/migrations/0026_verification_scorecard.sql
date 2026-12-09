-- Verification scorecard (call script 7 Dec 2026) and the live phone test.
ALTER TABLE application_verifications ADD COLUMN IF NOT EXISTS fare_ngn INTEGER;
--> statement-breakpoint
ALTER TABLE application_verifications ADD COLUMN IF NOT EXISTS digital_task VARCHAR(20);
--> statement-breakpoint
ALTER TABLE application_verifications ADD COLUMN IF NOT EXISTS phone_test_id UUID;
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS verification_phone_tests (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  application_id UUID NOT NULL,
  started_by_id VARCHAR(100),
  started_by_email VARCHAR(255),
  code VARCHAR(10) NOT NULL,
  word VARCHAR(30) NOT NULL,
  open_token_hash VARCHAR(64),
  answers JSONB,
  created_at TIMESTAMP NOT NULL DEFAULT now(),
  expires_at TIMESTAMP NOT NULL,
  opened_at TIMESTAMP,
  submitted_at TIMESTAMP,
  cancelled_at TIMESTAMP
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_verification_phone_tests_code ON verification_phone_tests (code, expires_at);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_verification_phone_tests_app_created ON verification_phone_tests (application_id, created_at);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_verification_phone_tests_token ON verification_phone_tests (open_token_hash);
