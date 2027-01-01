CREATE TABLE "run_artifacts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"profile_name" text NOT NULL,
	"profile_version" text NOT NULL,
	"repository_id" text NOT NULL,
	"commit_sha" text NOT NULL,
	"image_digest" text NOT NULL,
	"code_revision" text NOT NULL,
	"provenance" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"approved_by" text,
	"approved_at" timestamp with time zone,
	"revoked_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "run_deliveries" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"run_id" uuid NOT NULL,
	"seq" integer NOT NULL,
	"destination" text NOT NULL,
	"kind" text NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"next_attempt_at" timestamp with time zone DEFAULT now() NOT NULL,
	"lease_owner" text,
	"lease_expires_at" timestamp with time zone,
	"remote_id" text,
	"last_error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"sent_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "run_dispatch_intents" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"run_id" uuid NOT NULL,
	"attempt_marker" text NOT NULL,
	"state" text DEFAULT 'CREATED' NOT NULL,
	"clearml_task_id" text,
	"error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "run_dispatch_intents_attempt_marker_unique" UNIQUE("attempt_marker")
);
--> statement-breakpoint
CREATE TABLE "run_events" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"run_id" uuid NOT NULL,
	"seq" integer NOT NULL,
	"kind" text NOT NULL,
	"detail" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "runs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"display_id" text NOT NULL,
	"project" text NOT NULL,
	"guild_id" text NOT NULL,
	"channel_id" text NOT NULL,
	"requester_id" text NOT NULL,
	"interaction_id" text NOT NULL,
	"job_id" text,
	"execution_mode" text NOT NULL,
	"admission_state" text NOT NULL,
	"execution_state" text NOT NULL,
	"notification_state" text DEFAULT 'pending' NOT NULL,
	"dispatch_state" text DEFAULT 'none' NOT NULL,
	"reason" text,
	"repository_id" text NOT NULL,
	"repo" text NOT NULL,
	"pr_number" integer NOT NULL,
	"head_sha" text NOT NULL,
	"base_sha" text NOT NULL,
	"pr_url" text NOT NULL,
	"profile_name" text NOT NULL,
	"profile_version" text NOT NULL,
	"profile_digest" text NOT NULL,
	"artifact_id" uuid,
	"prior_run_id" uuid,
	"active_key" text,
	"parent_message_id" text,
	"thread_id" text,
	"thread_name" text NOT NULL,
	"pr_comment_id" text,
	"task_id" text,
	"attempt_marker" text,
	"cancel_requested_at" timestamp with time zone,
	"cancel_requested_by" text,
	"result" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"terminal_at" timestamp with time zone,
	"reconcile_owner" text,
	"reconcile_lease_until" timestamp with time zone,
	CONSTRAINT "runs_display_id_unique" UNIQUE("display_id")
);
--> statement-breakpoint
CREATE INDEX "run_artifacts_lookup_idx" ON "run_artifacts" USING btree ("profile_name","profile_version","repository_id","commit_sha");--> statement-breakpoint
CREATE UNIQUE INDEX "run_deliveries_key_unique" ON "run_deliveries" USING btree ("run_id","seq","destination","kind");--> statement-breakpoint
CREATE INDEX "run_deliveries_pending_idx" ON "run_deliveries" USING btree ("status","next_attempt_at");--> statement-breakpoint
CREATE UNIQUE INDEX "run_events_run_seq_unique" ON "run_events" USING btree ("run_id","seq");--> statement-breakpoint
CREATE UNIQUE INDEX "runs_active_key_unique" ON "runs" USING btree ("active_key");--> statement-breakpoint
CREATE INDEX "runs_job_idx" ON "runs" USING btree ("job_id");--> statement-breakpoint
CREATE INDEX "runs_thread_idx" ON "runs" USING btree ("thread_id");