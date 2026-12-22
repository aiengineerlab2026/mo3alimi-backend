CREATE TABLE "app"."course_documents" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"course_id" uuid NOT NULL,
	"uploaded_by" uuid NOT NULL,
	"file_name" text NOT NULL,
	"kind" text NOT NULL,
	"size_bytes" integer NOT NULL,
	"sha256" text NOT NULL,
	"status" text DEFAULT 'processing' NOT NULL,
	"error_code" text,
	"unit_count" integer DEFAULT 0 NOT NULL,
	"unit_labels" jsonb,
	"units" jsonb,
	"flagged" boolean DEFAULT false NOT NULL,
	"content" bytea,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "app"."course_documents" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "app"."document_chunks" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"course_id" uuid NOT NULL,
	"document_id" uuid NOT NULL,
	"unit" integer NOT NULL,
	"chunk_index" integer NOT NULL,
	"content" text NOT NULL,
	"embedding_model" text NOT NULL,
	"embedding" extensions.vector(768) NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "app"."document_chunks" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "app"."section_references" (
	"section_id" uuid NOT NULL,
	"document_id" uuid NOT NULL,
	"from_unit" integer NOT NULL,
	"to_unit" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "section_references_section_id_document_id_pk" PRIMARY KEY("section_id","document_id")
);
--> statement-breakpoint
ALTER TABLE "app"."section_references" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "app"."course_sections" ADD COLUMN "needs_review" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "app"."course_sections" ADD COLUMN "context_warning" text;--> statement-breakpoint
ALTER TABLE "app"."jobs" ADD COLUMN "phase" text;--> statement-breakpoint
ALTER TABLE "app"."course_documents" ADD CONSTRAINT "course_documents_course_id_courses_id_fk" FOREIGN KEY ("course_id") REFERENCES "app"."courses"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."course_documents" ADD CONSTRAINT "course_documents_uploaded_by_users_id_fk" FOREIGN KEY ("uploaded_by") REFERENCES "app"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."document_chunks" ADD CONSTRAINT "document_chunks_course_id_courses_id_fk" FOREIGN KEY ("course_id") REFERENCES "app"."courses"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."document_chunks" ADD CONSTRAINT "document_chunks_document_id_course_documents_id_fk" FOREIGN KEY ("document_id") REFERENCES "app"."course_documents"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."section_references" ADD CONSTRAINT "section_references_section_id_course_sections_id_fk" FOREIGN KEY ("section_id") REFERENCES "app"."course_sections"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."section_references" ADD CONSTRAINT "section_references_document_id_course_documents_id_fk" FOREIGN KEY ("document_id") REFERENCES "app"."course_documents"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "course_documents_course_idx" ON "app"."course_documents" USING btree ("course_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "document_chunks_unit_uq" ON "app"."document_chunks" USING btree ("document_id","embedding_model","unit","chunk_index");--> statement-breakpoint
CREATE INDEX "document_chunks_course_idx" ON "app"."document_chunks" USING btree ("course_id");--> statement-breakpoint
CREATE INDEX "section_references_document_idx" ON "app"."section_references" USING btree ("document_id");--> statement-breakpoint
CREATE INDEX "document_chunks_embedding_hnsw" ON "app"."document_chunks" USING hnsw ("embedding" extensions.vector_cosine_ops);
