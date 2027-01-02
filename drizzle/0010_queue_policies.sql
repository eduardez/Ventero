CREATE TABLE "queue_policies" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"queue_name" text NOT NULL,
	"clearml_queue_id" text,
	"enabled" boolean DEFAULT false NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"hardware_requirements" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"project_bindings" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"present_in_catalog" boolean DEFAULT true NOT NULL,
	"stale_at" timestamp with time zone,
	"last_synced_at" timestamp with time zone,
	"created_by" text DEFAULT 'catalog.sync' NOT NULL,
	"updated_by" text DEFAULT 'catalog.sync' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "queue_policies_queue_name_unique" UNIQUE("queue_name")
);
--> statement-breakpoint
CREATE TABLE "queue_policy_revisions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"queue_name" text NOT NULL,
	"change_type" text NOT NULL,
	"changed_by" text NOT NULL,
	"summary" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX "queue_policy_revisions_queue_idx" ON "queue_policy_revisions" ("queue_name","created_at");
--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "requested_queue" text;
--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "max_runtime_minutes" integer;
