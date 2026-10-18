// ---------------------------------------------------------------------------
// One rebuild job's result, as the rebuilder (github.com/0xmigi/
// on-record-rebuilds) POSTs it to /api/verify/rebuilds, and how it is stored.
//
// Every job is an attempt (rebuild_attempts, one row per job). A match is also
// a claim about one image, so it upserts the `rebuilds` row for that hash; the
// earliest matching job is the one the row shows, and the row's `attempts`
// lists every job tried against that image, matched or not. Attempts against
// an image that never matched stay in rebuild_attempts only.
//
// Replaying a job is safe: the job URL is the attempt's key, and the row only
// changes to an earlier match.
// ---------------------------------------------------------------------------

import { and, asc, eq, sql } from "drizzle-orm";
import bs58 from "bs58";
import { db as defaultDb, schema, type Db } from "@onrecord/core";

export const RESULTS = ["match", "differs", "build", "install", "plan", "skip", "fetch"] as const;
export const RUNNERS = ["ubuntu-latest", "macos-15", "macos-15-intel"] as const;
export const SOURCES = ["recipe", "security.txt"] as const;

/** Build logs must be the rebuilder's own public jobs: the proof page links them. */
const JOB_URL = /^https:\/\/github\.com\/0xmigi\/on-record-rebuilds\/actions\/runs\/\d+\/job\/\d+$/;
const HASH = /^[0-9a-f]{64}$/;

export interface RebuildReport {
  program: string;
  repo: string;
  commit: string;
  runner: (typeof RUNNERS)[number];
  /** "2.1.20" (a leading v is dropped); null when the job stopped before choosing one */
  solanaVersion: string | null;
  platformTools: string | null;
  result: (typeof RESULTS)[number];
  /** the deployed hash the build was compared with */
  deployedHash: string;
  rebuiltHash: string | null;
  size: number | null;
  jobUrl: string;
  finishedAt: Date;
  source: (typeof SOURCES)[number];
  /** the deploy slot of the deployed bytes, when the rebuilder read it from chain */
  deployedSlot: number | null;
}

type Parsed = { ok: true; report: RebuildReport } | { ok: false; error: string };

function isPublicKey(id: unknown): id is string {
  if (typeof id !== "string") return false;
  try {
    return bs58.decode(id).length === 32;
  } catch {
    return false;
  }
}

function optString(v: unknown, max = 200): string | null | undefined {
  if (v === undefined || v === null || v === "") return null;
  return typeof v === "string" && v.length <= max ? v : undefined;
}

/** The body, checked field by field. Field names are the snake_case the
 *  rebuilder's result.json uses. */
export function parseRebuildReport(body: unknown): Parsed {
  if (!body || typeof body !== "object" || Array.isArray(body)) return { ok: false, error: "body must be a JSON object" };
  const b = body as Record<string, unknown>;
  const bad = (field: string, why: string): Parsed => ({ ok: false, error: `${field}: ${why}` });

  if (!isPublicKey(b.program)) return bad("program", "not a public key");
  // a recipe can name anything as its repo (some name a local path); only a match must be public source
  if (typeof b.repo !== "string" || !/^\S{1,300}$/.test(b.repo)) return bad("repo", "required");
  if (typeof b.commit !== "string" || !/^\S{1,100}$/.test(b.commit)) return bad("commit", "required");
  if (!RUNNERS.includes(b.runner as never)) return bad("runner", `one of ${RUNNERS.join(", ")}`);
  if (!RESULTS.includes(b.result as never)) return bad("result", `one of ${RESULTS.join(", ")}`);
  if (!SOURCES.includes(b.source as never)) return bad("source", `one of ${SOURCES.join(", ")}`);

  const solana = optString(b.solana_version, 40);
  if (solana === undefined || (solana !== null && !/^v?\d+\.\d+\.\d+$/.test(solana))) return bad("solana_version", "a release like 2.1.20, or null");
  const tools = optString(b.platform_tools, 40);
  if (tools === undefined || (tools !== null && !/^v\d+(\.\d+)*$/.test(tools))) return bad("platform_tools", "like v1.43, or null");

  const deployed = typeof b.deployed_hash === "string" ? b.deployed_hash.toLowerCase() : "";
  if (!HASH.test(deployed)) return bad("deployed_hash", "64 hex characters");
  const rebuilt = optString(b.rebuilt_hash, 64)?.toLowerCase() ?? null;
  if (rebuilt !== null && !HASH.test(rebuilt)) return bad("rebuilt_hash", "64 hex characters, or null");

  const size = b.size ?? null;
  if (size !== null && !(Number.isInteger(size) && (size as number) > 0)) return bad("size", "a positive integer, or null");
  const slot = b.deployed_slot ?? null;
  if (slot !== null && !(Number.isInteger(slot) && (slot as number) > 0)) return bad("deployed_slot", "a positive integer, or null");

  if (typeof b.job_url !== "string" || !JOB_URL.test(b.job_url)) return bad("job_url", "a job on github.com/0xmigi/on-record-rebuilds");
  const finished = typeof b.finished_at === "string" ? new Date(b.finished_at) : null;
  if (!finished || Number.isNaN(finished.getTime())) return bad("finished_at", "an ISO time");
  if (finished.getTime() > Date.now() + 60 * 60_000) return bad("finished_at", "in the future");

  // a match is the one claim that must hold up: the rebuilt bytes are the deployed bytes
  if (b.result === "match") {
    if (!/^https:\/\/\S+$/.test(b.repo)) return bad("repo", "a match needs an https URL");
    if (rebuilt !== deployed) return bad("rebuilt_hash", "a match needs rebuilt_hash equal to deployed_hash");
    if (solana === null) return bad("solana_version", "a match needs the Solana version that built it");
  }

  return {
    ok: true,
    report: {
      program: b.program,
      repo: b.repo,
      commit: b.commit,
      runner: b.runner as RebuildReport["runner"],
      solanaVersion: solana?.replace(/^v/, "") ?? null,
      platformTools: tools,
      result: b.result as RebuildReport["result"],
      deployedHash: deployed,
      rebuiltHash: rebuilt,
      size: size as number | null,
      jobUrl: b.job_url,
      finishedAt: finished,
      source: b.source as RebuildReport["source"],
      deployedSlot: slot as number | null,
    },
  };
}

export interface Attempt {
  machine: string;
  solana: string;
  commit: string;
  result: string;
  log?: string;
  at?: string;
}

/** A row's attempts: the reported jobs in order, after any entries that came
 *  from the hand-made table (no `log`) that no reported job covers. A reported
 *  job with the same machine, version and result, at the same commit or one
 *  it abbreviates, is the same build written down twice. Merging again with
 *  the same or more jobs gives the same list. */
export function mergeAttempts(existing: Attempt[], reported: Attempt[]): Attempt[] {
  const covered = (a: Attempt) =>
    reported.some((r) => r.machine === a.machine && r.solana === a.solana && r.result === a.result && a.commit !== "" && r.commit.startsWith(a.commit));
  return [...existing.filter((a) => !a.log && !covered(a)), ...reported];
}

export interface Recorded {
  /** a rebuilds row exists for the image this job was compared with */
  image: boolean;
  /** this job is the match the row shows */
  shown: boolean;
  attempts: number;
}

/** Store one job. Network is a parameter so tests can keep to their own. */
export async function recordRebuild(r: RebuildReport, network = "mainnet", database: Db = defaultDb): Promise<Recorded> {
  return database.transaction(async (tx) => {
    const attempt = {
      jobUrl: r.jobUrl,
      network,
      programId: r.program,
      deployedHash: r.deployedHash,
      rebuiltHash: r.rebuiltHash,
      sizeBytes: r.size,
      repo: r.repo,
      commit: r.commit,
      machine: r.runner,
      solanaVersion: r.solanaVersion,
      platformTools: r.platformTools,
      source: r.source,
      result: r.result,
      finishedAt: r.finishedAt,
    };
    const { jobUrl: _key, ...fields } = attempt;
    await tx.insert(schema.rebuildAttempts).values(attempt).onConflictDoUpdate({ target: schema.rebuildAttempts.jobUrl, set: fields });

    const image = and(
      eq(schema.rebuilds.network, network),
      eq(schema.rebuilds.programId, r.program),
      eq(schema.rebuilds.hash, r.deployedHash),
    );

    if (r.result === "match") {
      // the earliest matching job is the one the row shows (and the same job
      // reported again fills in what it recorded); size and slot are facts
      // about the bytes, so any job can fill them in
      await tx
        .insert(schema.rebuilds)
        .values({
          network,
          programId: r.program,
          hash: r.deployedHash,
          repo: r.repo,
          commit: r.commit,
          machine: r.runner,
          solanaVersion: r.solanaVersion!,
          platformTools: r.platformTools,
          source: r.source,
          sizeBytes: r.size,
          deployedSlot: r.deployedSlot,
          buildLog: r.jobUrl,
          rebuiltAt: r.finishedAt,
        })
        .onConflictDoUpdate({
          target: [schema.rebuilds.network, schema.rebuilds.programId, schema.rebuilds.hash],
          set: {
            repo: earlier("repo"),
            commit: earlier("commit"),
            machine: earlier("machine"),
            solanaVersion: earlier("solana_version"),
            platformTools: earlier("platform_tools"),
            source: earlier("source"),
            buildLog: earlier("build_log"),
            rebuiltAt: sql`least(${schema.rebuilds.rebuiltAt}, excluded.rebuilt_at)`,
            sizeBytes: sql`coalesce(${schema.rebuilds.sizeBytes}, excluded.size_bytes)`,
            deployedSlot: sql`coalesce(${schema.rebuilds.deployedSlot}, excluded.deployed_slot)`,
          },
        });
    }

    // lock the image's row so two jobs reporting at once can't each write a
    // list missing the other
    const [row] = await tx
      .select({ attempts: schema.rebuilds.attempts, buildLog: schema.rebuilds.buildLog })
      .from(schema.rebuilds)
      .where(image)
      .for("update");
    if (!row) return { image: false, shown: false, attempts: 0 };

    const reported = await tx
      .select()
      .from(schema.rebuildAttempts)
      .where(
        and(
          eq(schema.rebuildAttempts.network, network),
          eq(schema.rebuildAttempts.programId, r.program),
          eq(schema.rebuildAttempts.deployedHash, r.deployedHash),
        ),
      )
      .orderBy(asc(schema.rebuildAttempts.finishedAt), asc(schema.rebuildAttempts.jobUrl));
    const attempts = mergeAttempts(
      row.attempts,
      reported.map((a) => ({
        machine: a.machine,
        solana: a.solanaVersion ?? "",
        commit: a.commit,
        result: a.result,
        log: a.jobUrl,
        at: a.finishedAt.toISOString(),
      })),
    );
    await tx.update(schema.rebuilds).set({ attempts }).where(image);
    return { image: true, shown: row.buildLog === r.jobUrl, attempts: attempts.length };
  });
}

/** On conflict, take the incoming job's value if it finished first, or is the job already shown. */
function earlier(column: string) {
  return sql.raw(
    `case when excluded.rebuilt_at < "rebuilds"."rebuilt_at" or excluded.build_log = "rebuilds"."build_log" ` +
      `then excluded."${column}" else "rebuilds"."${column}" end`,
  );
}
