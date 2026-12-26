ALTER TABLE "app"."lesson_evaluations" ADD COLUMN "completed_parts" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "app"."lesson_evaluations" ADD COLUMN "understood_parts" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
-- Backfill: the "so far" evaluation of each active learner's current lesson, from their stored part results.
WITH parts AS (
  SELECT tp.lesson_id, (row_number() OVER (PARTITION BY tp.lesson_id ORDER BY tp.position) - 1)::int AS idx, coalesce(tp.question, '') <> '' AS is_q
  FROM "app"."teaching_parts" tp
), cur AS (
  SELECT s.id AS session_id, s.lesson_id, s.part_index FROM "app"."learning_sessions" s WHERE s.kind = 'student' AND s.status = 'active'
), agg AS (
  SELECT c.session_id, c.lesson_id,
    count(*) FILTER (WHERE p.is_q)::int AS questions,
    count(*) FILTER (WHERE p.is_q AND (p.idx < c.part_index OR r.correct IS NOT NULL))::int AS completed_questions,
    count(*) FILTER (WHERE p.is_q AND (p.idx < c.part_index OR r.correct IS NOT NULL) AND r.correct)::int AS correct,
    count(*) FILTER (WHERE NOT p.is_q AND p.idx < c.part_index)::int AS completed_parts,
    count(*) FILTER (WHERE NOT p.is_q AND p.idx < c.part_index AND NOT coalesce(r.skipped, false) AND r.comprehension IN ('understood', 'self_reported'))::int AS understood_parts
  FROM cur c
  JOIN parts p ON p.lesson_id = c.lesson_id
  LEFT JOIN "app"."learning_results" r ON r.session_id = c.session_id AND r.lesson_id = c.lesson_id AND r.part_index = p.idx
  GROUP BY c.session_id, c.lesson_id
)
INSERT INTO "app"."lesson_evaluations" (session_id, lesson_id, questions, completed_questions, correct, completed_parts, understood_parts)
SELECT session_id, lesson_id, questions, completed_questions, correct, completed_parts, understood_parts FROM agg
ON CONFLICT (session_id, lesson_id) DO UPDATE SET
  questions = excluded.questions, completed_questions = excluded.completed_questions, correct = excluded.correct,
  completed_parts = excluded.completed_parts, understood_parts = excluded.understood_parts, updated_at = now();
