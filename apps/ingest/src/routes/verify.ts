import { timingSafeEqual } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { and, eq, sql } from "drizzle-orm";
import bs58 from "bs58";
import { db, env, schema, logger, readProgram, rpcClient, rpcUrl } from "@onrecord/core";
import { onRecordStatus, type OsecStatus, type ProgramNow, type RebuildRow } from "../verify-status.js";
import { parseRebuildReport, recordRebuild, type RebuildReport, type Recorded } from "../rebuild-report.js";
import { currentlyVerified, readBytes, readHeads } from "../verify-list.js";

// ---------------------------------------------------------------------------
// The verification API: On Record's rebuilds, answered in OtterSec's shape so
// an explorer can add On Record next to verify.osec.io with almost no work.
// See verify-status.ts for the verdict and research/verification-2026-10-14/
// verification-api.md for the plan.
//
// Mainnet only, like OtterSec. Rows only: the rebuilding happens on GitHub,
// and each job POSTs its result here (rebuild-report.ts).
// ---------------------------------------------------------------------------

export interface VerifyDeps {
  rebuildsFor(programId: string): Promise<RebuildRow[]>;
  programNow(programId: string, rebuilt: boolean): Promise<ProgramNow | null>;
  /** OtterSec's /status answer; null when it couldn't be reached */
  osec(programId: string): Promise<OsecStatus | null>;
  /** every program On Record verifies right now, in OtterSec's list order */
  verified(): Promise<string[]>;
  record(report: RebuildReport): Promise<Recorded>;
}

/** The current hash comes from the program's subject row, which the live
 *  poller rewrites within minutes of an upgrade, so a read costs no RPC. Only
 *  a program On Record rebuilt but holds no hash for is read from chain. */
export const dbDeps: VerifyDeps = {
  async rebuildsFor(programId) {
    return db
      .select({
        hash: schema.rebuilds.hash,
        repo: schema.rebuilds.repo,
        commit: schema.rebuilds.commit,
        machine: schema.rebuilds.machine,
        solanaVersion: schema.rebuilds.solanaVersion,
        platformTools: schema.rebuilds.platformTools,
        source: schema.rebuilds.source,
        buildLog: schema.rebuilds.buildLog,
        rebuiltAt: schema.rebuilds.rebuiltAt,
      })
      .from(schema.rebuilds)
      .where(and(eq(schema.rebuilds.network, "mainnet"), eq(schema.rebuilds.programId, programId)));
  },

  async programNow(programId, rebuilt) {
    const [s] = await db
      .select({
        hash: schema.subjects.sha256,
        authorityClass: schema.subjects.authorityClass,
        closedAt: sql<string | null>`${schema.subjects.facts}->>'closedAt'`,
      })
      .from(schema.subjects)
      .where(and(eq(schema.subjects.id, programId), eq(schema.subjects.network, "mainnet")));
    if (s?.hash || !rebuilt) {
      return s ? { hash: s.hash, frozen: s.authorityClass === "none", closed: s.closedAt != null } : null;
    }
    return chainNow(programId);
  },

  osec: osecNow,
  verified: verifiedNow,
  record: (report) => recordRebuild(report),
};

// OtterSec is asked live, so its badge is always its own current answer,
// never restated from a copy. Cached 10 min per program (they rate-limit),
// with a short timeout: an explorer is waiting on this.
const OSEC_MS = 10 * 60_000;
const OSEC_DOWN_MS = 60_000;
const osecCache = new Map<string, { body: OsecStatus | null; at: number }>();
const osecInFlight = new Map<string, Promise<OsecStatus | null>>();

function osecNow(programId: string): Promise<OsecStatus | null> {
  const hit = osecCache.get(programId);
  if (hit && Date.now() - hit.at < (hit.body ? OSEC_MS : OSEC_DOWN_MS)) return Promise.resolve(hit.body);
  let run = osecInFlight.get(programId);
  if (!run) {
    run = fetch(`https://verify.osec.io/status/${programId}`, {
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(5_000),
    })
      .then(async (res) => {
        const body = res.ok ? ((await res.json()) as OsecStatus) : null;
        return body && typeof body.is_verified === "boolean" ? body : null;
      })
      .catch(() => null)
      .then((body) => {
        osecCache.set(programId, { body, at: Date.now() });
        return body;
      })
      .finally(() => osecInFlight.delete(programId));
    osecInFlight.set(programId, run);
  }
  return run;
}

const CHAIN_MS = 10 * 60_000;
const chainCache = new Map<string, { now: ProgramNow | null; at: number }>();

async function chainNow(programId: string): Promise<ProgramNow | null> {
  const hit = chainCache.get(programId);
  if (hit && Date.now() - hit.at < CHAIN_MS) return hit.now;
  try {
    const read = await readProgram(rpcClient(rpcUrl("mainnet")), programId);
    const now: ProgramNow | null = read.ok
      ? { hash: read.program.hash, frozen: read.program.authority === null, closed: false }
      : /closed/i.test(read.problem)
        ? { hash: null, frozen: false, closed: true }
        : null;
    chainCache.set(programId, { now, at: Date.now() });
    return now;
  } catch (err) {
    // unknown is not "changed": answer without a hash rather than guess
    logger.warn({ programId, err: String(err) }, "verify: chain read failed");
    return null;
  }
}

// The list is worked out for every rebuilt program at once (one join, plus a
// header read per 100 programs On Record holds no hash for), so it is cached
// whole, and dropped when a new match is recorded.
const LIST_MS = 10 * 60_000;
let listCache: { ids: string[]; at: number } | null = null;
let listInFlight: Promise<string[]> | null = null;
/** bumped by each recorded match, so a list worked out before it isn't kept */
let listGen = 0;

function forgetList(): void {
  listGen++;
  listCache = null;
}

function verifiedNow(): Promise<string[]> {
  if (listCache && Date.now() - listCache.at < LIST_MS) return Promise.resolve(listCache.ids);
  const gen = listGen;
  listInFlight ??= listRows()
    .then((rows) => {
      const rpc = rpcClient(rpcUrl("mainnet"));
      return currentlyVerified(rows, {
        heads: (ids) => readHeads(rpc, ids),
        bytes: (pd) => readBytes(rpc, pd),
        async learn(programId, hash, slot) {
          await db
            .update(schema.rebuilds)
            .set({ deployedSlot: slot })
            .where(and(eq(schema.rebuilds.network, "mainnet"), eq(schema.rebuilds.programId, programId), eq(schema.rebuilds.hash, hash)));
        },
      });
    })
    .then((ids) => {
      if (gen === listGen) listCache = { ids, at: Date.now() };
      return ids;
    })
    .finally(() => {
      listInFlight = null;
    });
  return listInFlight;
}

async function listRows() {
  return db
    .select({
      programId: schema.rebuilds.programId,
      hash: schema.rebuilds.hash,
      deployedSlot: schema.rebuilds.deployedSlot,
      subjectHash: schema.subjects.sha256,
      closed: sql<boolean>`coalesce(${schema.subjects.facts}->>'closedAt' is not null, false)`,
    })
    .from(schema.rebuilds)
    .leftJoin(schema.subjects, and(eq(schema.subjects.id, schema.rebuilds.programId), eq(schema.subjects.network, schema.rebuilds.network)))
    .where(eq(schema.rebuilds.network, "mainnet"));
}

/** Constant-time check of "Authorization: Bearer <token>". */
function bearerMatches(header: string | undefined, token: string): boolean {
  const given = Buffer.from(header?.match(/^Bearer\s+(\S+)$/i)?.[1] ?? "");
  const want = Buffer.from(token);
  return given.length === want.length && timingSafeEqual(given, want);
}

/** OtterSec's /verified-programs page size */
export const PAGE_SIZE = 20;

function isPublicKey(id: string): boolean {
  try {
    return bs58.decode(id).length === 32;
  } catch {
    return false;
  }
}

export function registerVerifyRoutes(
  app: FastifyInstance,
  deps: VerifyDeps = dbDeps,
  opts: { token: () => string } = { token: () => env.REBUILDS_TOKEN },
): void {
  // GET verify.osec.io/status/<id>, answered from On Record's rebuilds
  app.get<{ Params: { id: string } }>("/api/verify/status/:id", async (req, reply) => {
    const id = req.params.id;
    if (!isPublicKey(id)) return reply.code(400).send({ error: `Invalid public key: ${id}` });
    const rebuilds = await deps.rebuildsFor(id);
    const now = await deps.programNow(id, rebuilds.length > 0);
    reply.header("cache-control", "public, max-age=60");
    return onRecordStatus(id, rebuilds, now);
  });

  // One call for an explorer: OtterSec's answer when OtterSec verifies it
  // (their badge stays theirs), else On Record's when On Record rebuilt it,
  // else OtterSec's not-verified. `verifier` says whose answer it is.
  app.get<{ Params: { id: string } }>("/api/verify/any/:id", async (req, reply) => {
    const id = req.params.id;
    if (!isPublicKey(id)) return reply.code(400).send({ error: `Invalid public key: ${id}` });
    const [osec, rebuilds] = await Promise.all([deps.osec(id), deps.rebuildsFor(id)]);
    if (osec?.is_verified) return reply.header("cache-control", "public, max-age=60").send({ ...osec, verifier: "ottersec" });
    const ours = onRecordStatus(id, rebuilds, await deps.programNow(id, rebuilds.length > 0));
    if (ours.is_verified) return reply.header("cache-control", "public, max-age=60").send(ours);
    if (osec) return reply.header("cache-control", "public, max-age=60").send({ ...osec, verifier: "ottersec" });
    // OtterSec didn't answer and On Record has no match: saying "not verified"
    // could be wrong, so send the explorer back to OtterSec instead
    return reply.code(503).header("retry-after", "60").send({ error: "OtterSec unreachable; ask verify.osec.io directly" });
  });

  // GET verify.osec.io/verified-programs/<page>, answered from On Record's
  // rebuilds: every program whose current bytes are bytes On Record rebuilt
  app.get<{ Querystring: { page?: string } }>("/api/verify/list", async (req, reply) => {
    const raw = req.query.page ?? "1";
    if (!/^\d{1,6}$/.test(raw) || Number(raw) < 1) return reply.code(400).send({ error: `Invalid page: ${raw}` });
    const page = Number(raw);
    const ids = await deps.verified();
    const totalPages = Math.ceil(ids.length / PAGE_SIZE);
    reply.header("cache-control", "public, max-age=300");
    return {
      meta: {
        total: ids.length,
        page,
        total_pages: totalPages,
        items_per_page: PAGE_SIZE,
        has_next_page: page < totalPages,
        has_prev_page: page > 1,
      },
      verified_programs: ids.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE),
      error: null,
      verifier: "on-record",
    };
  });

  // The rebuilder reports each job here (github.com/0xmigi/on-record-rebuilds,
  // the last step of recipes.yml and verify.yml). Closed without a token.
  app.post("/api/verify/rebuilds", async (req, reply) => {
    const token = opts.token();
    if (!token) return reply.code(503).send({ error: "rebuild reports are not configured" });
    if (!bearerMatches(req.headers.authorization, token)) return reply.code(401).send({ error: "bad token" });
    const parsed = parseRebuildReport(req.body);
    if (!parsed.ok) return reply.code(400).send({ error: parsed.error });
    const stored = await deps.record(parsed.report);
    if (parsed.report.result === "match") forgetList();
    return { ok: true, program: parsed.report.program, result: parsed.report.result, ...stored };
  });
}
