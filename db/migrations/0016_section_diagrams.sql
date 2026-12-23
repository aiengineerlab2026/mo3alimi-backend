ALTER TABLE "app"."course_sections" ADD COLUMN "diagrams" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "app"."teaching_parts" ADD COLUMN "diagram_focus" jsonb;
