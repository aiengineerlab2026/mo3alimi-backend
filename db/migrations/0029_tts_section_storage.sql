ALTER TABLE "app"."tts_audio" ALTER COLUMN "audio" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "app"."tts_audio" ADD COLUMN "section_id" uuid;--> statement-breakpoint
ALTER TABLE "app"."tts_audio" ADD COLUMN "storage_key" text;--> statement-breakpoint
ALTER TABLE "app"."tts_audio" ADD CONSTRAINT "tts_audio_section_id_course_sections_id_fk" FOREIGN KEY ("section_id") REFERENCES "app"."course_sections"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "tts_audio_section_idx" ON "app"."tts_audio" USING btree ("section_id");