CREATE TABLE "gpu_devices" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"node_id" uuid NOT NULL,
	"uuid" text,
	"model" text DEFAULT 'unknown' NOT NULL,
	"memory_mb" integer DEFAULT 0 NOT NULL,
	"state" text DEFAULT 'PRESENT' NOT NULL,
	"discovered_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "gpu_devices_uuid_unique" UNIQUE("uuid")
);
--> statement-breakpoint
CREATE TABLE "nodes" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"state" text DEFAULT 'PENDING' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "nodes_name_unique" UNIQUE("name")
);
--> statement-breakpoint
ALTER TABLE "workers" ADD COLUMN "node_id" uuid;--> statement-breakpoint
ALTER TABLE "gpu_devices" ADD CONSTRAINT "gpu_devices_node_id_nodes_id_fk" FOREIGN KEY ("node_id") REFERENCES "public"."nodes"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "gpu_devices_node_idx" ON "gpu_devices" USING btree ("node_id");--> statement-breakpoint
ALTER TABLE "workers" ADD CONSTRAINT "workers_node_id_nodes_id_fk" FOREIGN KEY ("node_id") REFERENCES "public"."nodes"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workers" ADD CONSTRAINT "workers_clearml_id_unique" UNIQUE("clearml_id");