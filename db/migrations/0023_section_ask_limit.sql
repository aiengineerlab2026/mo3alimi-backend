ALTER TABLE "app"."course_sections" ADD COLUMN "ask_limit" integer DEFAULT 20 NOT NULL;--> statement-breakpoint
ALTER TABLE "app"."course_sections" ADD CONSTRAINT "course_sections_ask_limit_chk" CHECK ("ask_limit" >= 0 AND "ask_limit" <= 100);--> statement-breakpoint
ALTER TABLE "app"."learning_sessions" ADD COLUMN "asks" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "app"."learning_sessions" ADD COLUMN "ask_limit" integer DEFAULT 20 NOT NULL;--> statement-breakpoint
ALTER TABLE "app"."learning_sessions" ADD CONSTRAINT "learning_sessions_asks_chk" CHECK ("asks" >= 0);--> statement-breakpoint
ALTER TABLE "app"."learning_sessions" ADD CONSTRAINT "learning_sessions_ask_limit_chk" CHECK ("ask_limit" >= 0 AND "ask_limit" <= 100);
