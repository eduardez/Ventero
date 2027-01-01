CREATE TABLE "discord_command_registry" (
	"application_id" text NOT NULL,
	"guild_id" text NOT NULL,
	"previous" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"managed" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"applied_at" timestamp with time zone DEFAULT now() NOT NULL,
	"applied_by" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "discord_components" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"action" text NOT NULL,
	"actor_id" text NOT NULL,
	"guild_id" text NOT NULL,
	"channel_id" text NOT NULL,
	"project" text NOT NULL,
	"version" text NOT NULL,
	"payload" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"consumed_at" timestamp with time zone,
	"consumed_by_interaction" text
);
--> statement-breakpoint
CREATE TABLE "discord_guild_registrations" (
	"guild_id" text PRIMARY KEY NOT NULL,
	"application_id" text NOT NULL,
	"channel_ids" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"enabled" boolean DEFAULT false NOT NULL,
	"registered_by" text NOT NULL,
	"registered_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "discord_interactions" (
	"application_id" text NOT NULL,
	"interaction_id" text NOT NULL,
	"guild_id" text,
	"channel_id" text,
	"interaction_type" integer NOT NULL,
	"user_id" text,
	"status" text DEFAULT 'processing' NOT NULL,
	"response" jsonb,
	"received_at" timestamp with time zone DEFAULT now() NOT NULL,
	"completed_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "discord_submissions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"actor_id" text NOT NULL,
	"guild_id" text NOT NULL,
	"channel_id" text NOT NULL,
	"project" text NOT NULL,
	"template" text NOT NULL,
	"template_version" text NOT NULL,
	"summary_hash" text NOT NULL,
	"state" text DEFAULT 'previewed' NOT NULL,
	"job_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "jobs" ADD COLUMN "project" text DEFAULT 'demo' NOT NULL;--> statement-breakpoint
ALTER TABLE "jobs" ADD COLUMN "environment" text DEFAULT 'development' NOT NULL;--> statement-breakpoint
ALTER TABLE "jobs" ADD COLUMN "official" boolean DEFAULT false NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "discord_command_registry_app_guild_unique" ON "discord_command_registry" USING btree ("application_id","guild_id");--> statement-breakpoint
CREATE INDEX "discord_components_lookup_idx" ON "discord_components" USING btree ("actor_id","action");--> statement-breakpoint
CREATE UNIQUE INDEX "discord_interactions_app_interaction_unique" ON "discord_interactions" USING btree ("application_id","interaction_id");--> statement-breakpoint
CREATE INDEX "discord_submissions_actor_idx" ON "discord_submissions" USING btree ("actor_id","state");--> statement-breakpoint
CREATE INDEX "discord_submissions_job_idx" ON "discord_submissions" USING btree ("job_id");