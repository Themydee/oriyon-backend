-- Call bookings for the Applicant Verification Team.
CREATE TABLE IF NOT EXISTS verification_bookings (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  application_id UUID NOT NULL,
  verifier_id VARCHAR(100) NOT NULL,
  verifier_email VARCHAR(255),
  verifier_first_name VARCHAR(100),
  slot_at TIMESTAMP NOT NULL,
  note TEXT,
  created_by_id VARCHAR(100),
  created_by_email VARCHAR(255),
  created_at TIMESTAMP NOT NULL DEFAULT now(),
  replaces_id UUID,
  ended_at TIMESTAMP,
  end_reason VARCHAR(20),
  ended_by_id VARCHAR(100),
  ended_by_email VARCHAR(255),
  cancel_reason TEXT
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS idx_verification_bookings_live ON verification_bookings (application_id) WHERE ended_at IS NULL;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_verification_bookings_verifier_slot ON verification_bookings (verifier_id, slot_at);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_verification_bookings_app_created ON verification_bookings (application_id, created_at);
