-- Every rebuild job the rebuilder reported, matched or not: one row per GitHub
-- Actions job. A match also writes a `rebuilds` row (0013). Hand-written and
-- IF NOT EXISTS throughout, like 0008–0013. Applied with psql.
CREATE TABLE IF NOT EXISTS "rebuild_attempts" (
	"job_url" text PRIMARY KEY NOT NULL,
	"network" text NOT NULL,
	"program_id" text NOT NULL,
	"deployed_hash" text NOT NULL,
	"rebuilt_hash" text,
	"size_bytes" integer,
	"repo" text NOT NULL,
	"commit" text NOT NULL,
	"machine" text NOT NULL,
	"solana_version" text,
	"platform_tools" text,
	"source" text NOT NULL,
	"result" text NOT NULL,
	"finished_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
CREATE INDEX IF NOT EXISTS "rebuild_attempts_program_idx" ON "rebuild_attempts" USING btree ("network", "program_id", "deployed_hash");
