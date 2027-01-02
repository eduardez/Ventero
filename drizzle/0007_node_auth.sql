CREATE TABLE IF NOT EXISTS "node_request_nonces" (
	"nonce" text PRIMARY KEY NOT NULL,
	"key_fingerprint" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
ALTER TABLE "node_credentials" ALTER COLUMN "cert_fingerprint" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "node_credentials" ALTER COLUMN "cert_pem" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "node_credentials" ALTER COLUMN "expires_at" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "node_credentials" ADD COLUMN IF NOT EXISTS "public_key_pem" text;--> statement-breakpoint
ALTER TABLE "node_credentials" ADD COLUMN IF NOT EXISTS "key_fingerprint" text;--> statement-breakpoint
ALTER TABLE "node_credentials" ADD COLUMN IF NOT EXISTS "superseded_at" timestamp with time zone;--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "node_credentials" ADD CONSTRAINT "node_credentials_key_fingerprint_unique" UNIQUE("key_fingerprint");
EXCEPTION WHEN duplicate_object OR duplicate_table THEN NULL; END $$;