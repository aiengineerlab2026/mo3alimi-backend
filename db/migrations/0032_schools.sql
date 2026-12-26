ALTER TYPE "app"."role" ADD VALUE 'school';--> statement-breakpoint
CREATE TABLE "app"."course_staff" (
	"course_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"role" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "course_staff_course_id_user_id_pk" PRIMARY KEY("course_id","user_id")
);
--> statement-breakpoint
ALTER TABLE "app"."course_staff" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "app"."school_teachers" (
	"school_id" uuid NOT NULL,
	"teacher_id" uuid NOT NULL,
	"status" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "school_teachers_school_id_teacher_id_pk" PRIMARY KEY("school_id","teacher_id")
);
--> statement-breakpoint
ALTER TABLE "app"."school_teachers" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "app"."course_staff" ADD CONSTRAINT "course_staff_course_id_courses_id_fk" FOREIGN KEY ("course_id") REFERENCES "app"."courses"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."course_staff" ADD CONSTRAINT "course_staff_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "app"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."school_teachers" ADD CONSTRAINT "school_teachers_school_id_users_id_fk" FOREIGN KEY ("school_id") REFERENCES "app"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."school_teachers" ADD CONSTRAINT "school_teachers_teacher_id_users_id_fk" FOREIGN KEY ("teacher_id") REFERENCES "app"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "course_staff_user_idx" ON "app"."course_staff" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "school_teachers_teacher_idx" ON "app"."school_teachers" USING btree ("teacher_id");