CREATE TABLE "enroll_sessions" (
	"code" text PRIMARY KEY NOT NULL,
	"key_fingerprint" text NOT NULL,
	"hostname" text NOT NULL,
	"gpu_count" integer DEFAULT 0 NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"consumed_at" timestamp with time zone,
	"approved_at" timestamp with time zone,
	"approved_by" text,
	"worker_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "metric_events" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"attempt_id" uuid NOT NULL,
	"stream" text NOT NULL,
	"seq" integer NOT NULL,
	"step" integer,
	"metric" text NOT NULL,
	"split" text,
	"value" numeric NOT NULL,
	"received_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "node_credentials" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"worker_id" uuid NOT NULL,
	"cert_fingerprint" text NOT NULL,
	"cert_pem" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"revoked_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "node_credentials_cert_fingerprint_unique" UNIQUE("cert_fingerprint")
);
--> statement-breakpoint
CREATE TABLE "outbox" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"attempt_id" uuid NOT NULL,
	"type" text NOT NULL,
	"payload" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"processed_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "template_versions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"version" text NOT NULL,
	"params_schema" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"image" text NOT NULL,
	"image_digest" text NOT NULL,
	"approved_by" text,
	"approved_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "job_attempts" ADD COLUMN "generation" integer DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE "job_attempts" ADD COLUMN "lease_expires_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "jobs" ADD COLUMN "idempotency_key" text;--> statement-breakpoint
ALTER TABLE "jobs" ADD COLUMN "origin" text DEFAULT 'ADMIN_WEB' NOT NULL;--> statement-breakpoint
ALTER TABLE "workers" ADD COLUMN "owner_discord_user_id" text;--> statement-breakpoint
ALTER TABLE "workers" ADD COLUMN "enrolled_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "workers" ADD COLUMN "policy" jsonb DEFAULT '{}'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "workers" ADD COLUMN "last_heartbeat_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "workers" ADD COLUMN "local_state" text;--> statement-breakpoint
CREATE UNIQUE INDEX "metric_events_attempt_stream_seq_unique" ON "metric_events" USING btree ("attempt_id","stream","seq");--> statement-breakpoint
CREATE INDEX "outbox_unprocessed_idx" ON "outbox" USING btree ("processed_at") WHERE "outbox"."processed_at" is null;--> statement-breakpoint
CREATE UNIQUE INDEX "template_versions_name_version_unique" ON "template_versions" USING btree ("name","version");--> statement-breakpoint
CREATE UNIQUE INDEX "job_attempts_open_job_unique" ON "job_attempts" USING btree ("job_id") WHERE "job_attempts"."state" != 'FINISHED';--> statement-breakpoint
CREATE UNIQUE INDEX "job_attempts_open_worker_unique" ON "job_attempts" USING btree ("worker_id") WHERE "job_attempts"."state" != 'FINISHED';--> statement-breakpoint
ALTER TABLE "jobs" ADD CONSTRAINT "jobs_idempotency_key_unique" UNIQUE("idempotency_key");