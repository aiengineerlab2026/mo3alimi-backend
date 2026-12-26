CREATE TABLE "app"."class_courses" (
	"class_id" uuid NOT NULL,
	"course_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "class_courses_class_id_course_id_pk" PRIMARY KEY("class_id","course_id")
);
--> statement-breakpoint
ALTER TABLE "app"."class_courses" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "app"."class_students" (
	"class_id" uuid NOT NULL,
	"student_id" uuid NOT NULL,
	"status" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "class_students_class_id_student_id_pk" PRIMARY KEY("class_id","student_id")
);
--> statement-breakpoint
ALTER TABLE "app"."class_students" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "app"."classes" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"school_id" uuid NOT NULL,
	"name" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "app"."classes" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "app"."course_members" ADD COLUMN "class_id" uuid;--> statement-breakpoint
ALTER TABLE "app"."class_courses" ADD CONSTRAINT "class_courses_class_id_classes_id_fk" FOREIGN KEY ("class_id") REFERENCES "app"."classes"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."class_courses" ADD CONSTRAINT "class_courses_course_id_courses_id_fk" FOREIGN KEY ("course_id") REFERENCES "app"."courses"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."class_students" ADD CONSTRAINT "class_students_class_id_classes_id_fk" FOREIGN KEY ("class_id") REFERENCES "app"."classes"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."class_students" ADD CONSTRAINT "class_students_student_id_users_id_fk" FOREIGN KEY ("student_id") REFERENCES "app"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."classes" ADD CONSTRAINT "classes_school_id_users_id_fk" FOREIGN KEY ("school_id") REFERENCES "app"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "class_courses_course_idx" ON "app"."class_courses" USING btree ("course_id");--> statement-breakpoint
CREATE INDEX "class_students_student_idx" ON "app"."class_students" USING btree ("student_id");--> statement-breakpoint
CREATE UNIQUE INDEX "classes_school_name_uq" ON "app"."classes" USING btree ("school_id","name");--> statement-breakpoint
ALTER TABLE "app"."course_members" ADD CONSTRAINT "course_members_class_id_classes_id_fk" FOREIGN KEY ("class_id") REFERENCES "app"."classes"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "course_members_class_idx" ON "app"."course_members" USING btree ("class_id");