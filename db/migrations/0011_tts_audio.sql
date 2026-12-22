CREATE TABLE "app"."tts_audio" (
	"key" text PRIMARY KEY NOT NULL,
	"course_id" uuid NOT NULL,
	"model_id" text NOT NULL,
	"audio" "bytea" NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "app"."tts_audio" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "app"."tts_audio" ADD CONSTRAINT "tts_audio_course_id_courses_id_fk" FOREIGN KEY ("course_id") REFERENCES "app"."courses"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "tts_audio_course_idx" ON "app"."tts_audio" USING btree ("course_id");