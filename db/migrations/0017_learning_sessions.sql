CREATE TABLE "app"."learning_messages" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"session_id" uuid NOT NULL,
	"role" text NOT NULL,
	"text" text NOT NULL,
	"narration" text DEFAULT '' NOT NULL,
	"section_id" uuid NOT NULL,
	"part_index" integer NOT NULL,
	"highlights" jsonb,
	"client_turn_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "app"."learning_messages" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "app"."learning_sessions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"course_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"source" text DEFAULT 'saved' NOT NULL,
	"section_id" uuid NOT NULL,
	"part_index" integer DEFAULT 0 NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"memory" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"version" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "app"."learning_sessions" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "app"."learning_messages" ADD CONSTRAINT "learning_messages_session_id_learning_sessions_id_fk" FOREIGN KEY ("session_id") REFERENCES "app"."learning_sessions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."learning_sessions" ADD CONSTRAINT "learning_sessions_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "app"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."learning_sessions" ADD CONSTRAINT "learning_sessions_course_id_courses_id_fk" FOREIGN KEY ("course_id") REFERENCES "app"."courses"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."learning_sessions" ADD CONSTRAINT "learning_sessions_section_id_course_sections_id_fk" FOREIGN KEY ("section_id") REFERENCES "app"."course_sections"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "learning_messages_session_idx" ON "app"."learning_messages" USING btree ("session_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "learning_messages_turn_uq" ON "app"."learning_messages" USING btree ("session_id","client_turn_id");--> statement-breakpoint
CREATE INDEX "learning_sessions_user_course_idx" ON "app"."learning_sessions" USING btree ("user_id","course_id","kind","updated_at");--> statement-breakpoint
CREATE INDEX "learning_sessions_section_idx" ON "app"."learning_sessions" USING btree ("section_id");