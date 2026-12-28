ALTER TABLE "app"."course_documents" ADD COLUMN "ai_generated" boolean DEFAULT false NOT NULL;--> statement-breakpoint
-- Backfill: illustrations drawn before this column were only named "AI – …" (images, one unit).
UPDATE "app"."course_documents" SET "ai_generated" = true WHERE "file_name" LIKE 'AI – %' AND "kind" IN ('png', 'jpeg', 'webp') AND "unit_count" = 1;
