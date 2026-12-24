CREATE TABLE "app"."voice_profiles" (
	"user_id" uuid PRIMARY KEY NOT NULL,
	"provider_voice_id" text NOT NULL,
	"model_id" text NOT NULL,
	"consent_locale" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "app"."voice_profiles" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "app"."voice_profiles" ADD CONSTRAINT "voice_profiles_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "app"."users"("id") ON DELETE cascade ON UPDATE no action;
