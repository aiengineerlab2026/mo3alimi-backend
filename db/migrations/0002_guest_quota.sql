CREATE TABLE "app"."guest_quota" (
	"key" text PRIMARY KEY NOT NULL,
	"window_start" date NOT NULL,
	"count" integer DEFAULT 0 NOT NULL
);
--> statement-breakpoint
ALTER TABLE "app"."guest_quota" ENABLE ROW LEVEL SECURITY;