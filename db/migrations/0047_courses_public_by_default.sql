ALTER TABLE "app"."courses" ALTER COLUMN "visibility" SET DEFAULT 'public';--> statement-breakpoint
-- Courses no longer have a sharing setting: existing courses become public too, except organizations' copies of library
-- courses (licensed content stays private to the organization).
UPDATE "app"."courses" SET "visibility" = 'public' WHERE "visibility" <> 'public' AND "source_course_id" IS NULL;
