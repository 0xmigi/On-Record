-- Lost verifications (/api/verification/breaks, the stats page count) look up
-- the programs whose facts carry a verificationBreak. Without an index that
-- reads every program's facts: 19s on mainnet, 2026-12-03. Partial, so only
-- those programs are in it. Hand-written like 0012; applied with psql, outside
-- a transaction.
CREATE INDEX CONCURRENTLY IF NOT EXISTS "subjects_break_idx"
	ON "subjects" ("network")
	WHERE "facts" ? 'verificationBreak';
