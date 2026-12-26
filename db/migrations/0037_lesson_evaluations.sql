CREATE TABLE "app"."lesson_evaluations" (
	"session_id" uuid NOT NULL,
	"lesson_id" uuid NOT NULL,
	"questions" integer DEFAULT 0 NOT NULL,
	"correct" integer DEFAULT 0 NOT NULL,
	"rating" text,
	"advanced_questions" integer DEFAULT 0 NOT NULL,
	"completed_at" timestamp with time zone,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "lesson_evaluations_session_id_lesson_id_pk" PRIMARY KEY("session_id","lesson_id")
);
--> statement-breakpoint
ALTER TABLE "app"."lesson_evaluations" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "app"."courses" ADD COLUMN "grade" text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE "app"."learning_results" ADD COLUMN "correct" boolean;--> statement-breakpoint
ALTER TABLE "app"."lesson_evaluations" ADD CONSTRAINT "lesson_evaluations_session_id_learning_sessions_id_fk" FOREIGN KEY ("session_id") REFERENCES "app"."learning_sessions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."lesson_evaluations" ADD CONSTRAINT "lesson_evaluations_lesson_id_course_lessons_id_fk" FOREIGN KEY ("lesson_id") REFERENCES "app"."course_lessons"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "lesson_evaluations_lesson_idx" ON "app"."lesson_evaluations" USING btree ("lesson_id");