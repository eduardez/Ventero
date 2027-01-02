CREATE TABLE "integration_config" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"integration" text NOT NULL,
	"version" integer NOT NULL,
	"config" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"status" text DEFAULT 'NOT_CONFIGURED' NOT NULL,
	"status_detail" text,
	"last_test_at" timestamp with time zone,
	"last_test_ok" boolean,
	"updated_by" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "integration_config_revisions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"integration" text NOT NULL,
	"version" integer NOT NULL,
	"change_type" text NOT NULL,
	"changed_by" text NOT NULL,
	"summary" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "integration_secrets" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"integration" text NOT NULL,
	"key" text NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"masked" text NOT NULL,
	"key_id" text NOT NULL,
	"wrapped_dek" text NOT NULL,
	"wrapped_dek_iv" text NOT NULL,
	"wrapped_dek_tag" text NOT NULL,
	"ciphertext" text NOT NULL,
	"ciphertext_iv" text NOT NULL,
	"ciphertext_tag" text NOT NULL,
	"updated_by" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX "integration_config_integration_version_unique" ON "integration_config" USING btree ("integration","version");--> statement-breakpoint
CREATE INDEX "integration_config_integration_idx" ON "integration_config" USING btree ("integration","version");--> statement-breakpoint
CREATE INDEX "integration_config_revisions_integration_idx" ON "integration_config_revisions" USING btree ("integration","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "integration_secrets_integration_key_unique" ON "integration_secrets" USING btree ("integration","key");