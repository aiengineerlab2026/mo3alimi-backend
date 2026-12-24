ALTER TABLE "app"."course_sections" ADD COLUMN "narration_voice" text;--> statement-breakpoint
ALTER TABLE "app"."courses" ADD COLUMN "narration_voice" text DEFAULT 'auto' NOT NULL;