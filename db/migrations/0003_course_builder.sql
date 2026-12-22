CREATE TABLE "app"."course_sections" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"course_id" uuid NOT NULL,
	"position" integer NOT NULL,
	"title" text DEFAULT '' NOT NULL,
	"target_audience" text NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"source_mode" text DEFAULT 'general' NOT NULL,
	"status" text DEFAULT 'draft' NOT NULL,
	"summary" text DEFAULT '' NOT NULL,
	"objectives" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"duration_minutes" integer,
	"suggested_assessments" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"last_error" text,
	"generated_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "app"."course_sections" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "app"."courses" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"owner_id" uuid NOT NULL,
	"title" text NOT NULL,
	"language" text NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"status" text DEFAULT 'draft' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "app"."courses" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "app"."jobs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"kind" text NOT NULL,
	"owner_id" uuid NOT NULL,
	"target_id" uuid NOT NULL,
	"status" text DEFAULT 'queued' NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"error_code" text,
	"idempotency_key" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "app"."jobs" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "app"."teaching_parts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"section_id" uuid NOT NULL,
	"position" integer NOT NULL,
	"type" text NOT NULL,
	"title" text DEFAULT '' NOT NULL,
	"content" text DEFAULT '' NOT NULL,
	"narration" text DEFAULT '' NOT NULL,
	"question" text,
	"options" jsonb,
	"interaction_required" boolean DEFAULT false NOT NULL,
	"hint" text,
	"correct_feedback" text,
	"incorrect_feedback" text,
	"objectives" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"citations" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"max_attempts" integer DEFAULT 3 NOT NULL,
	"allow_skip" boolean DEFAULT true NOT NULL,
	"expected_answer" text,
	"correct_option_id" text,
	"rubric" text,
	"ai_generated" boolean DEFAULT false NOT NULL,
	"approved" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "app"."teaching_parts" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "app"."course_sections" ADD CONSTRAINT "course_sections_course_id_courses_id_fk" FOREIGN KEY ("course_id") REFERENCES "app"."courses"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."courses" ADD CONSTRAINT "courses_owner_id_users_id_fk" FOREIGN KEY ("owner_id") REFERENCES "app"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."jobs" ADD CONSTRAINT "jobs_owner_id_users_id_fk" FOREIGN KEY ("owner_id") REFERENCES "app"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."teaching_parts" ADD CONSTRAINT "teaching_parts_section_id_course_sections_id_fk" FOREIGN KEY ("section_id") REFERENCES "app"."course_sections"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "course_sections_course_position_idx" ON "app"."course_sections" USING btree ("course_id","position");--> statement-breakpoint
CREATE INDEX "courses_owner_created_idx" ON "app"."courses" USING btree ("owner_id","created_at");--> statement-breakpoint
CREATE INDEX "jobs_target_idx" ON "app"."jobs" USING btree ("target_id","created_at");--> statement-breakpoint
CREATE INDEX "jobs_owner_idx" ON "app"."jobs" USING btree ("owner_id");--> statement-breakpoint
CREATE UNIQUE INDEX "jobs_owner_idempotency_uq" ON "app"."jobs" USING btree ("owner_id","idempotency_key");--> statement-breakpoint
CREATE INDEX "teaching_parts_section_position_idx" ON "app"."teaching_parts" USING btree ("section_id","position");