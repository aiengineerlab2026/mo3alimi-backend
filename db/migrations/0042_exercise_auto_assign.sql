ALTER TABLE "app"."exercise_assignments" ADD COLUMN "intro" text;--> statement-breakpoint
ALTER TABLE "app"."exercise_assignments" ADD COLUMN "intro_for" integer;--> statement-breakpoint
ALTER TABLE "app"."exercises" ADD COLUMN "assign_on_ready" boolean DEFAULT false NOT NULL;