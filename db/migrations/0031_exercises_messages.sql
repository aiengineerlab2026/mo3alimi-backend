CREATE TABLE "app"."direct_messages" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"thread_id" uuid NOT NULL,
	"sender_id" uuid NOT NULL,
	"body" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "app"."direct_messages" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "app"."direct_threads" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"teacher_id" uuid NOT NULL,
	"student_id" uuid NOT NULL,
	"teacher_read_at" timestamp with time zone,
	"student_read_at" timestamp with time zone,
	"last_message_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "app"."direct_threads" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "app"."exercise_answers" (
	"assignment_id" uuid NOT NULL,
	"position" integer NOT NULL,
	"answer" text,
	"skipped" boolean DEFAULT false NOT NULL,
	"score" real DEFAULT 0 NOT NULL,
	"feedback" text DEFAULT '' NOT NULL,
	"ai_judged" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "exercise_answers_assignment_id_position_pk" PRIMARY KEY("assignment_id","position")
);
--> statement-breakpoint
ALTER TABLE "app"."exercise_answers" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "app"."exercise_assignments" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"exercise_id" uuid NOT NULL,
	"student_id" uuid NOT NULL,
	"status" text DEFAULT 'assigned' NOT NULL,
	"current_index" integer DEFAULT 0 NOT NULL,
	"score" real,
	"started_at" timestamp with time zone,
	"completed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "app"."exercise_assignments" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "app"."exercise_questions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"exercise_id" uuid NOT NULL,
	"position" integer NOT NULL,
	"type" text NOT NULL,
	"prompt" text NOT NULL,
	"options" jsonb,
	"correct_option_id" text,
	"expected_answer" text,
	"rubric" text
);
--> statement-breakpoint
ALTER TABLE "app"."exercise_questions" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "app"."exercises" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"owner_id" uuid NOT NULL,
	"course_id" uuid NOT NULL,
	"title" text DEFAULT '' NOT NULL,
	"description" text NOT NULL,
	"focus" text DEFAULT '' NOT NULL,
	"revision" text DEFAULT '' NOT NULL,
	"recipients" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"status" text DEFAULT 'generating' NOT NULL,
	"last_error" text,
	"assigned_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "app"."exercises" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "app"."notifications" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"target_id" uuid NOT NULL,
	"text" text DEFAULT '' NOT NULL,
	"read_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "app"."notifications" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "app"."direct_messages" ADD CONSTRAINT "direct_messages_thread_id_direct_threads_id_fk" FOREIGN KEY ("thread_id") REFERENCES "app"."direct_threads"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."direct_messages" ADD CONSTRAINT "direct_messages_sender_id_users_id_fk" FOREIGN KEY ("sender_id") REFERENCES "app"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."direct_threads" ADD CONSTRAINT "direct_threads_teacher_id_users_id_fk" FOREIGN KEY ("teacher_id") REFERENCES "app"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."direct_threads" ADD CONSTRAINT "direct_threads_student_id_users_id_fk" FOREIGN KEY ("student_id") REFERENCES "app"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."exercise_answers" ADD CONSTRAINT "exercise_answers_assignment_id_exercise_assignments_id_fk" FOREIGN KEY ("assignment_id") REFERENCES "app"."exercise_assignments"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."exercise_assignments" ADD CONSTRAINT "exercise_assignments_exercise_id_exercises_id_fk" FOREIGN KEY ("exercise_id") REFERENCES "app"."exercises"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."exercise_assignments" ADD CONSTRAINT "exercise_assignments_student_id_users_id_fk" FOREIGN KEY ("student_id") REFERENCES "app"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."exercise_questions" ADD CONSTRAINT "exercise_questions_exercise_id_exercises_id_fk" FOREIGN KEY ("exercise_id") REFERENCES "app"."exercises"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."exercises" ADD CONSTRAINT "exercises_owner_id_users_id_fk" FOREIGN KEY ("owner_id") REFERENCES "app"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."exercises" ADD CONSTRAINT "exercises_course_id_courses_id_fk" FOREIGN KEY ("course_id") REFERENCES "app"."courses"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."notifications" ADD CONSTRAINT "notifications_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "app"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "direct_messages_thread_idx" ON "app"."direct_messages" USING btree ("thread_id","created_at");--> statement-breakpoint
CREATE INDEX "direct_messages_sender_idx" ON "app"."direct_messages" USING btree ("sender_id");--> statement-breakpoint
CREATE UNIQUE INDEX "direct_threads_pair_uq" ON "app"."direct_threads" USING btree ("teacher_id","student_id");--> statement-breakpoint
CREATE INDEX "direct_threads_student_idx" ON "app"."direct_threads" USING btree ("student_id");--> statement-breakpoint
CREATE UNIQUE INDEX "exercise_assignments_uq" ON "app"."exercise_assignments" USING btree ("exercise_id","student_id");--> statement-breakpoint
CREATE INDEX "exercise_assignments_student_idx" ON "app"."exercise_assignments" USING btree ("student_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "exercise_questions_position_uq" ON "app"."exercise_questions" USING btree ("exercise_id","position");--> statement-breakpoint
CREATE INDEX "exercises_owner_idx" ON "app"."exercises" USING btree ("owner_id","created_at");--> statement-breakpoint
CREATE INDEX "exercises_course_idx" ON "app"."exercises" USING btree ("course_id");--> statement-breakpoint
CREATE INDEX "notifications_user_idx" ON "app"."notifications" USING btree ("user_id","created_at");