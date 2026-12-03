ALTER TABLE "groups" ADD COLUMN IF NOT EXISTS "trainee_capacity" integer DEFAULT 50 NOT NULL;--> statement-breakpoint
ALTER TABLE "groups" ADD COLUMN IF NOT EXISTS "proxy_capacity" integer DEFAULT 2 NOT NULL;--> statement-breakpoint
ALTER TABLE "group_members" ADD COLUMN IF NOT EXISTS "slot_type" varchar(20) DEFAULT 'trainee' NOT NULL;
