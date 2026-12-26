CREATE TABLE "app"."course_invites" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"course_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"invited_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "app"."course_invites" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "app"."course_members" (
	"course_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"profile_visible" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "course_members_course_id_user_id_pk" PRIMARY KEY("course_id","user_id")
);
--> statement-breakpoint
ALTER TABLE "app"."course_members" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "app"."learning_results" (
	"session_id" uuid NOT NULL,
	"section_id" uuid NOT NULL,
	"part_index" integer NOT NULL,
	"part_title" text DEFAULT '' NOT NULL,
	"comprehension" text,
	"attempts" integer DEFAULT 0 NOT NULL,
	"asks" integer DEFAULT 0 NOT NULL,
	"skipped" boolean DEFAULT false NOT NULL,
	"answer" text,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "learning_results_session_id_section_id_part_index_pk" PRIMARY KEY("session_id","section_id","part_index")
);
--> statement-breakpoint
ALTER TABLE "app"."learning_results" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "app"."courses" ADD COLUMN "visibility" text DEFAULT 'private' NOT NULL;--> statement-breakpoint
ALTER TABLE "app"."courses" ADD COLUMN "profile_visible" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "app"."courses" ADD COLUMN "source_course_id" uuid;--> statement-breakpoint
ALTER TABLE "app"."users" ADD COLUMN "headline" text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE "app"."users" ADD COLUMN "bio" text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE "app"."course_invites" ADD CONSTRAINT "course_invites_course_id_courses_id_fk" FOREIGN KEY ("course_id") REFERENCES "app"."courses"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."course_invites" ADD CONSTRAINT "course_invites_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "app"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."course_invites" ADD CONSTRAINT "course_invites_invited_by_users_id_fk" FOREIGN KEY ("invited_by") REFERENCES "app"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."course_members" ADD CONSTRAINT "course_members_course_id_courses_id_fk" FOREIGN KEY ("course_id") REFERENCES "app"."courses"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."course_members" ADD CONSTRAINT "course_members_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "app"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."learning_results" ADD CONSTRAINT "learning_results_session_id_learning_sessions_id_fk" FOREIGN KEY ("session_id") REFERENCES "app"."learning_sessions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."learning_results" ADD CONSTRAINT "learning_results_section_id_course_sections_id_fk" FOREIGN KEY ("section_id") REFERENCES "app"."course_sections"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "course_invites_course_user_uq" ON "app"."course_invites" USING btree ("course_id","user_id");--> statement-breakpoint
CREATE INDEX "course_invites_user_idx" ON "app"."course_invites" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "course_members_user_idx" ON "app"."course_members" USING btree ("user_id","created_at");--> statement-breakpoint
CREATE INDEX "learning_results_section_idx" ON "app"."learning_results" USING btree ("section_id");--> statement-breakpoint
ALTER TABLE "app"."courses" ADD CONSTRAINT "courses_source_course_id_courses_id_fk" FOREIGN KEY ("source_course_id") REFERENCES "app"."courses"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "courses_visibility_created_idx" ON "app"."courses" USING btree ("visibility","created_at");--> statement-breakpoint
CREATE INDEX "courses_source_idx" ON "app"."courses" USING btree ("source_course_id");