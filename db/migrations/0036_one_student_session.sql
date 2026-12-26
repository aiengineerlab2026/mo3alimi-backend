-- Duplicate student sessions came from concurrent "learn" calls. learn() always resumed the most recently updated
-- one, so the others were already unreachable: drop them (their rows cascade) before enforcing one per course.
DELETE FROM "app"."learning_sessions" s
USING "app"."learning_sessions" newer
WHERE s."kind" = 'student' AND newer."kind" = 'student'
  AND newer."user_id" = s."user_id" AND newer."course_id" = s."course_id"
  AND (newer."updated_at", newer."id") > (s."updated_at", s."id");--> statement-breakpoint
CREATE UNIQUE INDEX "learning_sessions_student_uq" ON "app"."learning_sessions" USING btree ("user_id","course_id") WHERE "app"."learning_sessions"."kind" = 'student';
