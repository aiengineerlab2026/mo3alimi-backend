ALTER TABLE "app"."course_images" ALTER COLUMN "content" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "app"."course_images" ADD COLUMN "storage_key" text;