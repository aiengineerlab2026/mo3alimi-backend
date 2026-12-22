CREATE TABLE "app"."prompt_hides" (
	"user_id" uuid NOT NULL,
	"prompt_id" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "prompt_hides_user_id_prompt_id_pk" PRIMARY KEY("user_id","prompt_id")
);
--> statement-breakpoint
ALTER TABLE "app"."prompt_hides" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "app"."prompt_hides" ADD CONSTRAINT "prompt_hides_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "app"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "prompt_hides_user_idx" ON "app"."prompt_hides" USING btree ("user_id");
