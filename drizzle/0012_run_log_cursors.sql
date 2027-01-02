CREATE TABLE "run_log_cursors" (
	"run_id" uuid PRIMARY KEY NOT NULL,
	"last_scroll_id" text,
	"last_event_timestamp" text,
	"last_status_at" timestamp with time zone,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "thread_status_message_id" text;
