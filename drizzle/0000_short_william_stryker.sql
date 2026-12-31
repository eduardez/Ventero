CREATE TABLE "artifact_references" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"job_id" text NOT NULL,
	"attempt_id" text,
	"kind" text NOT NULL,
	"name" text NOT NULL,
	"uri" text NOT NULL,
	"size_bytes" integer,
	"sha256" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "audit_events" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"job_id" text,
	"job_attempt_id" text,
	"user_id" text,
	"event_type" text NOT NULL,
	"detail" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"occurred_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "clearml_sync" (
	"clearml_task_id" text NOT NULL,
	"job_id" text NOT NULL,
	"clearml_status" text NOT NULL,
	"status_updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"job_attempt_id" text,
	"worker_id" text
);
--> statement-breakpoint
CREATE TABLE "config_revisions" (
	"config_key" text NOT NULL,
	"value" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"version" text NOT NULL,
	"applied_at" timestamp with time zone DEFAULT now() NOT NULL,
	"applied_by" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "job_attempts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"job_id" text NOT NULL,
	"attempt_id" text NOT NULL,
	"attempt_number" integer DEFAULT 1 NOT NULL,
	"state" text NOT NULL,
	"backend" text,
	"external_id" text,
	"outcome" text,
	"started_at" timestamp with time zone DEFAULT now() NOT NULL,
	"ended_at" timestamp with time zone,
	"error" text,
	"worker_id" text,
	"resource_reservation_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "job_events" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"job_id" text NOT NULL,
	"event_type" text NOT NULL,
	"detail" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"occurred_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "jobs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"display_id" text NOT NULL,
	"repo" text NOT NULL,
	"commit_sha" text NOT NULL,
	"manifest_json" text DEFAULT '{}' NOT NULL,
	"manifest_hash" text NOT NULL,
	"kind" text DEFAULT 'smoke' NOT NULL,
	"trust_profile" text DEFAULT 'TRUSTED_SMOKE' NOT NULL,
	"image" text NOT NULL,
	"image_digest" text NOT NULL,
	"owner_discord_user_id" text NOT NULL,
	"guild_id" text NOT NULL,
	"state" text NOT NULL,
	"state_machine" text NOT NULL,
	"priority" integer NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"max_attempts" integer DEFAULT 3 NOT NULL,
	"assigned_worker_id" text,
	"resources" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"vram_gb_required" integer DEFAULT 0 NOT NULL,
	"needs_bf16" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at_exceeded" boolean DEFAULT false NOT NULL,
	CONSTRAINT "jobs_display_id_unique" UNIQUE("display_id")
);
--> statement-breakpoint
CREATE TABLE "principals" (
	"discord_user_id" text PRIMARY KEY NOT NULL,
	"role" text NOT NULL,
	"role_snapshot" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"suspended_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "quota_policies" (
	"policy_type" text NOT NULL,
	"limit" integer NOT NULL,
	"used" integer DEFAULT 0 NOT NULL,
	"period_start" timestamp with time zone NOT NULL,
	"period_end" timestamp with time zone NOT NULL,
	"reset_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "resource_reservations" (
	"job_id" text NOT NULL,
	"worker_id" text NOT NULL,
	"active" boolean DEFAULT true NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "reviews" (
	"job_id" text NOT NULL,
	"job_attempt_id" text NOT NULL,
	"decision" text NOT NULL,
	"decision_detail" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"decided_by" text NOT NULL,
	"occurred_at" timestamp with time zone DEFAULT now() NOT NULL,
	"resolved_at" timestamp with time zone,
	"resolved" boolean DEFAULT false NOT NULL
);
--> statement-breakpoint
CREATE TABLE "usage_accounting" (
	"job_id" text,
	"job_attempt_id" text,
	"user_id" text,
	"metric_type" text NOT NULL,
	"value" numeric(10, 2) DEFAULT '0',
	"unit" text DEFAULT 'hours' NOT NULL,
	"occurred_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "workers" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"discord_role_id" text NOT NULL,
	"capability" text[] DEFAULT '{}' NOT NULL,
	"trust_profile" text NOT NULL,
	"queue" text NOT NULL,
	"israfel" boolean DEFAULT false NOT NULL,
	"gpu_type" text NOT NULL,
	"gpu_memory_gb" integer NOT NULL,
	"supports_bf16" boolean DEFAULT false NOT NULL,
	"clearml_id" text,
	"is_trusted_smoke" boolean DEFAULT false NOT NULL,
	"state" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "workers_name_unique" UNIQUE("name")
);
