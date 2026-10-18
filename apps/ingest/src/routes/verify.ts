import { timingSafeEqual } from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { and, eq, sql } from "drizzle-orm";
import bs58 from "bs58";
import { db, env, schema, rpcClient, rpcUrl } from "@onrecord/core";
import { onRecordStatus, type OsecStatus, type ProgramNow, type RebuildRow } from "../verify-status.js";
import { parseRebuildReport, recordRebuild, type RebuildReport, type Recorded } from "../rebuild-report.js";
import { currentState, readBytes, readHeads, verifiedIn, type ListChain, type ListRow } from "../verify-list.js";
import { callerOf, fixedWindow } from "../rate-limit.js";

// ---------------------------------------------------------------------------
// The verification API: On Record's rebuilds, answered in OtterSec's shape so
// an explorer can add On Record next to verify.osec.io with almost no work.
// See verify-status.ts for the verdict and research/verification-2026-10-14/
// verification-api.md for the plan.
//
// Mainnet only, like OtterSec. Rows only: the rebuilding happens on GitHub,
// and each job POSTs its result here (rebuild-report.ts).
//
// Public and keyless, so the cost of a request can't depend on who asks or
// how often. A program On Record never rebuilt is one database read. The
// rebuilt ones without a hash on record share one chain check, at most every
// 10 minutes, whatever the traffic (snapshot below). OtterSec is asked within
// a per-minute budget, its answers kept in a bounded cache. And each caller
// gets 60 requests a minute across the GET endpoints.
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
 *  poller rewrites within minutes of an upgrade, so a read costs no RPC. A
 *  program On Record rebuilt but holds no hash for comes from the shared
 *  snapshot, never a read of its own. */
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
    return (await snapshot.get()).state.get(programId) ?? null;
  },

  osec: (programId) => osec.get(programId),
  verified: async () => (await snapshot.get()).ids,
  record: (report) => recordRebuild(report),
};

// OtterSec is asked live, so its badge is always its own current answer,
// never restated from a copy. Each answer is kept 10 min (1 min when they
// didn't answer), at most `max` of them, oldest dropped first. At most
// `perMinute` calls go out a minute, so a caller sweeping random addresses
// can't get this server throttled by OtterSec: past the budget, OtterSec
// counts as unreachable for that request.
export function osecLookup(opts: {
  fetchStatus: (programId: string) => Promise<OsecStatus | null>;
  max?: number;
  perMinute?: number;
  now?: () => number;
}): { get(programId: string): Promise<OsecStatus | null>; size(): number } {
  const { fetchStatus, max = 10_000, perMinute = 120, now = Date.now } = opts;
  const answered = new Map<string, { body: OsecStatus | null; at: number }>();
  const inFlight = new Map<string, Promise<OsecStatus | null>>();
  const budget = fixedWindow({ limit: perMinute, windowMs: 60_000, maxKeys: 1, now });
  const remember = (id: string, body: OsecStatus | null) => {
    answered.delete(id);
    answered.set(id, { body, at: now() });
    if (answered.size > max) answered.delete(answered.keys().next().value!);
  };
  return {
    get(programId) {
      const hit = answered.get(programId);
      if (hit && now() - hit.at < (hit.body ? 10 * 60_000 : 60_000)) return Promise.resolve(hit.body);
      let run = inFlight.get(programId);
      if (!run) {
        if (budget.take("osec")) return Promise.resolve(null);
        run = fetchStatus(programId)
          .catch(() => null)
          .then((body) => {
            remember(programId, body);
            return body;
          })
          .finally(() => inFlight.delete(programId));
        inFlight.set(programId, run);
      }
      return run;
    },
    size: () => answered.size,
  };
}

async function fetchOsec(programId: string): Promise<OsecStatus | null> {
  const res = await fetch(`https://verify.osec.io/status/${programId}`, {
    headers: { accept: "application/json" },
    signal: AbortSignal.timeout(5_000),
  });
  const body = res.ok ? ((await res.json()) as OsecStatus) : null;
  return body && typeof body.is_verified === "boolean" ? body : null;
}

const osec = osecLookup({ fetchStatus: fetchOsec });

export interface Snapshot {
  /** each rebuilt program's current state; missing = couldn't be read */
  state: Map<string, ProgramNow>;
  /** the programs On Record verifies right now, in OtterSec's order */
  ids: string[];
}

// Every rebuilt program's current state, worked out at once (one join, two
// header reads per 100 programs On Record holds no hash for, and a full read
// only where a deploy slot moved) and shared by /status, /any and /list.
// Kept 10 min; concurrent callers wait on the same run; dropped when a new
// match is recorded.
export function stateSnapshot(opts: {
  rows: () => Promise<ListRow[]>;
  chain: () => ListChain;
  ttlMs?: number;
  now?: () => number;
}): { get(): Promise<Snapshot>; forget(): void } {
  const { rows, chain, ttlMs = 10 * 60_000, now = Date.now } = opts;
  let kept: (Snapshot & { at: number }) | null = null;
  let inFlight: Promise<Snapshot> | null = null;
  /** bumped by each recorded match, so a snapshot worked out before it isn't kept */
  let gen = 0;
  return {
    get() {
      if (kept && now() - kept.at < ttlMs) return Promise.resolve(kept);
      const started = gen;
      inFlight ??= rows()
        .then(async (rs) => {
          const state = await currentState(rs, chain());
          const snap = { state, ids: verifiedIn(rs, state) };
          if (started === gen) kept = { ...snap, at: now() };
          return snap;
        })
        .finally(() => {
          inFlight = null;
        });
      return inFlight;
    },
    forget() {
      gen++;
      kept = null;
    },
  };
}

const snapshot = stateSnapshot({
  rows: listRows,
  chain: () => {
    const rpc = rpcClient(rpcUrl("mainnet"));
    return {
      heads: (ids) => readHeads(rpc, ids),
      bytes: (pd) => readBytes(rpc, pd),
      async learn(programId, hash, slot) {
        await db
          .update(schema.rebuilds)
          .set({ deployedSlot: slot })
          .where(and(eq(schema.rebuilds.network, "mainnet"), eq(schema.rebuilds.programId, programId), eq(schema.rebuilds.hash, hash)));
      },
    };
  },
});

async function listRows() {
  return db
    .select({
      programId: schema.rebuilds.programId,
      hash: schema.rebuilds.hash,
      deployedSlot: schema.rebuilds.deployedSlot,
      subjectHash: schema.subjects.sha256,
      closed: sql<boolean>`coalesce(${schema.subjects.facts}->>'closedAt' is not null, false)`,
      frozen: sql<boolean>`coalesce(${schema.subjects.authorityClass} = 'none', false)`,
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

const LATE = Symbol("late");

/** The promise's value, or LATE once `ms` pass; the work carries on either way. */
function within<T>(p: Promise<T>, ms: number): Promise<T | typeof LATE> {
  let timer: NodeJS.Timeout | undefined;
  return Promise.race([p, new Promise<typeof LATE>((r) => (timer = setTimeout(() => r(LATE), ms)))]).finally(() => clearTimeout(timer));
}

/** A rebuilt program whose state isn't known yet: never answered as "not verified". */
function stillChecking(reply: FastifyReply, late: boolean) {
  return reply
    .code(503)
    .header("retry-after", late ? "15" : "60")
    .send({ error: late ? "still reading chain; try again shortly" : "couldn't read this program from chain; try again later" });
}

export function registerVerifyRoutes(
  app: FastifyInstance,
  deps: VerifyDeps = dbDeps,
  opts: { token?: () => string; perMinute?: number; deadlineMs?: number } = {},
): void {
  const token = opts.token ?? (() => env.REBUILDS_TOKEN);
  const deadlineMs = opts.deadlineMs ?? 8_000;

  // 60 requests a minute per caller across the GET endpoints: an explorer
  // calling from its users' browsers never comes near it; a scraper does
  const perCaller = fixedWindow({ limit: opts.perMinute ?? 60, windowMs: 60_000 });
  const limited = async (req: FastifyRequest, reply: FastifyReply) => {
    const wait = perCaller.take(callerOf(req));
    if (wait) return reply.code(429).header("retry-after", String(wait)).send({ error: "too many requests: 60 a minute" });
  };

  // GET verify.osec.io/status/<id>, answered from On Record's rebuilds
  app.get<{ Params: { id: string } }>("/api/verify/status/:id", { onRequest: limited }, async (req, reply) => {
    const id = req.params.id;
    if (!isPublicKey(id)) return reply.code(400).send({ error: `Invalid public key: ${id}` });
    const rebuilds = await deps.rebuildsFor(id);
    const now = await within(deps.programNow(id, rebuilds.length > 0), deadlineMs);
    if (now === LATE || (rebuilds.length > 0 && now === null)) return stillChecking(reply, now === LATE);
    reply.header("cache-control", "public, max-age=60");
    return onRecordStatus(id, rebuilds, now);
  });

  // One call for an explorer: OtterSec's answer when OtterSec verifies it
  // (their badge stays theirs), else On Record's when On Record rebuilt it,
  // else OtterSec's not-verified. `verifier` says whose answer it is.
  app.get<{ Params: { id: string } }>("/api/verify/any/:id", { onRequest: limited }, async (req, reply) => {
    const id = req.params.id;
    if (!isPublicKey(id)) return reply.code(400).send({ error: `Invalid public key: ${id}` });
    const [osec, rebuilds] = await Promise.all([deps.osec(id), deps.rebuildsFor(id)]);
    if (osec?.is_verified) return reply.header("cache-control", "public, max-age=60").send({ ...osec, verifier: "ottersec" });
    if (rebuilds.length > 0) {
      const now = await within(deps.programNow(id, true), deadlineMs);
      if (now === LATE || now === null) return stillChecking(reply, now === LATE);
      const ours = onRecordStatus(id, rebuilds, now);
      if (ours.is_verified) return reply.header("cache-control", "public, max-age=60").send(ours);
    }
    if (osec) return reply.header("cache-control", "public, max-age=60").send({ ...osec, verifier: "ottersec" });
    // OtterSec didn't answer and On Record has no match: saying "not verified"
    // could be wrong, so send the explorer back to OtterSec instead
    return reply.code(503).header("retry-after", "60").send({ error: "OtterSec unreachable; ask verify.osec.io directly" });
  });

  // GET verify.osec.io/verified-programs/<page>, answered from On Record's
  // rebuilds: every program whose current bytes are bytes On Record rebuilt
  app.get<{ Querystring: { page?: string } }>("/api/verify/list", { onRequest: limited }, async (req, reply) => {
    const raw = req.query.page ?? "1";
    if (!/^\d{1,6}$/.test(raw) || Number(raw) < 1) return reply.code(400).send({ error: `Invalid page: ${raw}` });
    const page = Number(raw);
    const ids = await within(deps.verified(), deadlineMs);
    if (ids === LATE) return stillChecking(reply, true);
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
    const want = token();
    if (!want) return reply.code(503).send({ error: "rebuild reports are not configured" });
    if (!bearerMatches(req.headers.authorization, want)) return reply.code(401).send({ error: "bad token" });
    const parsed = parseRebuildReport(req.body);
    if (!parsed.ok) return reply.code(400).send({ error: parsed.error });
    const stored = await deps.record(parsed.report);
    if (parsed.report.result === "match") snapshot.forget();
    return { ok: true, program: parsed.report.program, result: parsed.report.result, ...stored };
  });
}
