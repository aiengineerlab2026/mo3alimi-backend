-- "section" is now "lesson" and "school" is now "organization": tables, columns, indexes and constraints in the
-- app schema keep their data; only the names change (same replacement as the code).
DO $$
DECLARE r record;
BEGIN
  FOR r IN SELECT c.relname AS name FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
           WHERE n.nspname = 'app' AND c.relkind = 'r' AND (c.relname LIKE '%section%' OR c.relname LIKE '%school%') LOOP
    EXECUTE format('ALTER TABLE app.%I RENAME TO %I', r.name, replace(replace(r.name, 'section', 'lesson'), 'school', 'organization'));
  END LOOP;
  FOR r IN SELECT table_name, column_name FROM information_schema.columns
           WHERE table_schema = 'app' AND (column_name LIKE '%section%' OR column_name LIKE '%school%') LOOP
    EXECUTE format('ALTER TABLE app.%I RENAME COLUMN %I TO %I', r.table_name, r.column_name, replace(replace(r.column_name, 'section', 'lesson'), 'school', 'organization'));
  END LOOP;
  FOR r IN SELECT con.conname AS name, rel.relname AS tbl FROM pg_constraint con JOIN pg_class rel ON rel.oid = con.conrelid JOIN pg_namespace n ON n.oid = rel.relnamespace
           WHERE n.nspname = 'app' AND (con.conname LIKE '%section%' OR con.conname LIKE '%school%') LOOP
    EXECUTE format('ALTER TABLE app.%I RENAME CONSTRAINT %I TO %I', r.tbl, r.name, replace(replace(r.name, 'section', 'lesson'), 'school', 'organization'));
  END LOOP;
  FOR r IN SELECT c.relname AS name FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
           WHERE n.nspname = 'app' AND c.relkind = 'i' AND (c.relname LIKE '%section%' OR c.relname LIKE '%school%') LOOP
    EXECUTE format('ALTER INDEX app.%I RENAME TO %I', r.name, replace(replace(r.name, 'section', 'lesson'), 'school', 'organization'));
  END LOOP;
END $$;--> statement-breakpoint
ALTER TYPE "app"."role" RENAME VALUE 'school' TO 'organization';--> statement-breakpoint
-- Stored values the code compares against. The audit log is append-only history and keeps its old wording.
UPDATE "app"."notifications" SET "kind" = 'organization_invite' WHERE "kind" = 'school_invite';--> statement-breakpoint
UPDATE "app"."jobs" SET "kind" = replace("kind", 'section', 'lesson') WHERE "kind" LIKE '%section%';--> statement-breakpoint
UPDATE "app"."ai_usage" SET "feature" = replace("feature", 'section', 'lesson') WHERE "feature" LIKE '%section%';--> statement-breakpoint
UPDATE "app"."prompt_hides" SET "prompt_id" = replace("prompt_id", 'section', 'lesson') WHERE "prompt_id" LIKE '%section%';
