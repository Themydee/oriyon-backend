ALTER TABLE "exam_violations" ADD COLUMN IF NOT EXISTS "duration_ms" integer;--> statement-breakpoint
ALTER TABLE "exam_violations" ADD COLUMN IF NOT EXISTS "counted" boolean DEFAULT true NOT NULL;
