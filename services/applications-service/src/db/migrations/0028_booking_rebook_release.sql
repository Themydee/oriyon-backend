-- Why a call booking was rebooked, and admin release of an applicant from a verifier.
ALTER TABLE verification_bookings ADD COLUMN IF NOT EXISTS rebook_category VARCHAR(30);
--> statement-breakpoint
ALTER TABLE verification_bookings ADD COLUMN IF NOT EXISTS rebook_note TEXT;
--> statement-breakpoint
ALTER TABLE verification_bookings ADD COLUMN IF NOT EXISTS released_at TIMESTAMP;
--> statement-breakpoint
ALTER TABLE verification_bookings ADD COLUMN IF NOT EXISTS released_by_id VARCHAR(100);
--> statement-breakpoint
ALTER TABLE verification_bookings ADD COLUMN IF NOT EXISTS released_by_email VARCHAR(255);
--> statement-breakpoint
ALTER TABLE verification_bookings ADD COLUMN IF NOT EXISTS release_reason TEXT;
