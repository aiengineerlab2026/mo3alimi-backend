CREATE TABLE "app"."part_embeddings" (
	"part_id" uuid PRIMARY KEY NOT NULL,
	"course_id" uuid NOT NULL,
	"embedding_model" text NOT NULL,
	"content_hash" text NOT NULL,
	"embedding" extensions.vector(768) NOT NULL
);
--> statement-breakpoint
ALTER TABLE "app"."part_embeddings" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "app"."part_embeddings" ADD CONSTRAINT "part_embeddings_part_id_teaching_parts_id_fk" FOREIGN KEY ("part_id") REFERENCES "app"."teaching_parts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."part_embeddings" ADD CONSTRAINT "part_embeddings_course_id_courses_id_fk" FOREIGN KEY ("course_id") REFERENCES "app"."courses"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "part_embeddings_course_idx" ON "app"."part_embeddings" USING btree ("course_id");