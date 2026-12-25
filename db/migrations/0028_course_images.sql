CREATE TABLE "app"."course_images" (
	"course_id" uuid NOT NULL,
	"slot" text NOT NULL,
	"kind" text NOT NULL,
	"source" text NOT NULL,
	"content" "bytea" NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "course_images_course_id_slot_pk" PRIMARY KEY("course_id","slot")
);
--> statement-breakpoint
ALTER TABLE "app"."course_images" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "app"."course_images" ADD CONSTRAINT "course_images_course_id_courses_id_fk" FOREIGN KEY ("course_id") REFERENCES "app"."courses"("id") ON DELETE cascade ON UPDATE no action;