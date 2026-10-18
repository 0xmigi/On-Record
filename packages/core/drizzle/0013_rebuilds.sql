-- Programs On Record rebuilt from public source and matched byte for byte
-- (github.com/0xmigi/on-record-rebuilds). One row per matched image; the
-- verify API compares `hash` with the program's current hash on every read.
-- Hand-written and IF NOT EXISTS throughout, like 0008–0012. Applied with psql.
CREATE TABLE IF NOT EXISTS "rebuilds" (
	"network" text NOT NULL,
	"program_id" text NOT NULL,
	"hash" text NOT NULL,
	"repo" text NOT NULL,
	"commit" text NOT NULL,
	"machine" text NOT NULL,
	"solana_version" text NOT NULL,
	"platform_tools" text,
	"source" text NOT NULL,
	"clue" text,
	"size_bytes" integer,
	"deployed_slot" bigint,
	"build_log" text NOT NULL,
	"attempts" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"rebuilt_at" timestamp with time zone NOT NULL,
	"archive" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "rebuilds_pk" PRIMARY KEY ("network", "program_id", "hash")
);
CREATE INDEX IF NOT EXISTS "rebuilds_rebuilt_at_idx" ON "rebuilds" USING btree ("network", "rebuilt_at");
