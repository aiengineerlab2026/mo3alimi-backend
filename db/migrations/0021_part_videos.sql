CREATE TABLE "app"."learning_video_progress" (
	"session_id" uuid NOT NULL,
	"video_id" uuid NOT NULL,
	"position_seconds" real DEFAULT 0 NOT NULL,
	"duration_seconds" real DEFAULT 0 NOT NULL,
	"completed" boolean DEFAULT false NOT NULL,
	"failed" boolean DEFAULT false NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "learning_video_progress_session_id_video_id_pk" PRIMARY KEY("session_id","video_id")
);
--> statement-breakpoint
ALTER TABLE "app"."learning_video_progress" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "app"."part_videos" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"course_id" uuid NOT NULL,
	"section_id" uuid NOT NULL,
	"part_key" text NOT NULL,
	"storage_key" text NOT NULL,
	"upload_handle" text,
	"file_name" text NOT NULL,
	"mime_type" text NOT NULL,
	"size_bytes" integer NOT NULL,
	"received_bytes" integer DEFAULT 0 NOT NULL,
	"status" text DEFAULT 'uploading' NOT NULL,
	"required" boolean DEFAULT false NOT NULL,
	"captions_vtt" text,
	"uploaded_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "app"."part_videos" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "app"."learning_sessions" ADD COLUMN "video_stage" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "app"."teaching_parts" ADD COLUMN "part_key" text DEFAULT gen_random_uuid()::text NOT NULL;--> statement-breakpoint
ALTER TABLE "app"."learning_video_progress" ADD CONSTRAINT "learning_video_progress_session_id_learning_sessions_id_fk" FOREIGN KEY ("session_id") REFERENCES "app"."learning_sessions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."learning_video_progress" ADD CONSTRAINT "learning_video_progress_video_id_part_videos_id_fk" FOREIGN KEY ("video_id") REFERENCES "app"."part_videos"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."part_videos" ADD CONSTRAINT "part_videos_course_id_courses_id_fk" FOREIGN KEY ("course_id") REFERENCES "app"."courses"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."part_videos" ADD CONSTRAINT "part_videos_section_id_course_sections_id_fk" FOREIGN KEY ("section_id") REFERENCES "app"."course_sections"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."part_videos" ADD CONSTRAINT "part_videos_uploaded_by_users_id_fk" FOREIGN KEY ("uploaded_by") REFERENCES "app"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "learning_video_progress_video_idx" ON "app"."learning_video_progress" USING btree ("video_id");--> statement-breakpoint
CREATE INDEX "part_videos_section_part_idx" ON "app"."part_videos" USING btree ("section_id","part_key","status");--> statement-breakpoint
CREATE INDEX "part_videos_course_idx" ON "app"."part_videos" USING btree ("course_id");