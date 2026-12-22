ALTER TABLE "app"."course_sections" ALTER COLUMN "target_audience" SET DEFAULT '';--> statement-breakpoint
ALTER TABLE "app"."course_sections" ADD COLUMN "audience_override" jsonb DEFAULT '{}'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "app"."courses" ADD COLUMN "audience" jsonb DEFAULT '{}'::jsonb NOT NULL;--> statement-breakpoint
-- Sections created from the build chat stored a placeholder audience: let them inherit the course instead.
UPDATE "app"."course_sections" SET "target_audience" = '' WHERE "target_audience" IN ('Learners of this course', 'متعلمو هذا المقرر');
