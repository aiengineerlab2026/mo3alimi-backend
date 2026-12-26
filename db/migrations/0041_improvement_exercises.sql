ALTER TABLE "app"."exercise_answers" ADD COLUMN "attempts" integer DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE "app"."exercise_answers" ADD COLUMN "first_correct" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "app"."exercise_assignments" ADD COLUMN "tries" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "app"."exercise_assignments" ADD COLUMN "hint" text;--> statement-breakpoint
ALTER TABLE "app"."exercise_assignments" ADD COLUMN "first_score" real;--> statement-breakpoint
ALTER TABLE "app"."exercise_questions" ADD COLUMN "pairs" jsonb;--> statement-breakpoint
ALTER TABLE "app"."exercise_questions" ADD COLUMN "shuffle" jsonb;--> statement-breakpoint
ALTER TABLE "app"."exercise_questions" ADD COLUMN "hint" text;--> statement-breakpoint
ALTER TABLE "app"."exercise_questions" ADD COLUMN "objective" text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE "app"."exercises" ADD COLUMN "kind" text DEFAULT 'practice' NOT NULL;--> statement-breakpoint
ALTER TABLE "app"."exercises" ADD COLUMN "lesson_id" uuid;--> statement-breakpoint
ALTER TABLE "app"."exercises" ADD CONSTRAINT "exercises_lesson_id_course_lessons_id_fk" FOREIGN KEY ("lesson_id") REFERENCES "app"."course_lessons"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "exercises_lesson_idx" ON "app"."exercises" USING btree ("lesson_id");--> statement-breakpoint
-- Earlier answers had a single try: right at the first try means a full score.
UPDATE "app"."exercise_answers" SET "first_correct" = ("score" >= 1 AND NOT "skipped");--> statement-breakpoint
UPDATE "app"."exercise_assignments" a SET "first_score" = (SELECT avg(CASE WHEN x."first_correct" THEN 1 ELSE 0 END)::real FROM "app"."exercise_answers" x WHERE x."assignment_id" = a."id") WHERE a."status" = 'completed';
