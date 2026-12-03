-- Which GitHub account each program is linked to, both ways: the program's
-- controller names the repo, and the repo claims the program's address
-- (packages/core/src/verify/github-link.ts). Hand-written and IF NOT EXISTS
-- throughout, like 0008-0015. Applied with psql.

-- Keyed by GitHub's account number: a login can be renamed, and a given-up
-- login can be taken by somebody else. `login` is null once another account
-- has been seen holding it.
CREATE TABLE IF NOT EXISTS "github_accounts" (
	"id" bigint PRIMARY KEY NOT NULL,
	"login" text,
	"type" text NOT NULL,
	"seen_at" timestamp with time zone NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS "github_accounts_login_idx" ON "github_accounts" (lower("login"));

-- The last known answer for each program checked. A check that could not be
-- finished (an outage, a limit) never replaces an answer; it only fills in
-- attempted_at / attempt_error / fails.
CREATE TABLE IF NOT EXISTS "github_links" (
	"network" text NOT NULL,
	"program_id" text NOT NULL,
	"verdict" text NOT NULL,
	"reason" text NOT NULL,
	"account_id" bigint REFERENCES "github_accounts"("id"),
	"mode" text,
	"pointer" text,
	"signer" text,
	"repo_id" bigint,
	"repo" text,
	"commit" text,
	"claim_kind" text,
	"claim_path" text,
	"authority" text,
	"hash" text,
	"note" text,
	"checked_at" timestamp with time zone,
	"attempted_at" timestamp with time zone NOT NULL,
	"attempt_error" text,
	"fails" integer DEFAULT 0 NOT NULL,
	"seen" text,
	CONSTRAINT "github_links_pk" PRIMARY KEY ("network", "program_id"),
	-- an account is named exactly when the link was proven
	CONSTRAINT "github_links_named" CHECK (("verdict" = 'linked') = ("account_id" IS NOT NULL)),
	CONSTRAINT "github_links_verdict" CHECK ("verdict" IN ('linked', 'not-linked', 'unknown'))
);
CREATE INDEX IF NOT EXISTS "github_links_account_idx" ON "github_links" ("account_id") WHERE "account_id" IS NOT NULL;
CREATE INDEX IF NOT EXISTS "github_links_attempted_idx" ON "github_links" ("network", "attempted_at");
