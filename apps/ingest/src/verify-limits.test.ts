import { test } from "node:test";
import assert from "node:assert/strict";
import Fastify, { type FastifyRequest } from "fastify";
import type { Rpc } from "@onrecord/core";
import { callerOf, fixedWindow } from "./rate-limit.js";
import { osecLookup, registerVerifyRoutes, stateSnapshot, type VerifyDeps } from "./routes/verify.js";
import { currentState, readHeads, type Head, type ListChain, type ListRow } from "./verify-list.js";
import type { OsecStatus, ProgramNow, RebuildRow } from "./verify-status.js";

// What a scraper can and can't cost: a fixed chain bill however many requests
// come in, a bounded OtterSec cache and call rate, and 60 requests a minute
// per caller.

const LOOFTA = "5yv9aXx1vjRoCH1Ubxi7RNQggv9NHXxZC7zwUKLG4jYi";
const LOOFTA_HASH = "3373010ba0c94104a7913814f1d9fc4b1a9430f75837fe52ed88ee41e729501e";
const NEVER_REBUILT = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";

const rebuild: RebuildRow = {
  hash: LOOFTA_HASH,
  repo: "https://github.com/loofta/loofta-vrf",
  commit: "ccf49f062d932467d2a4d0b793b719e98641b5d7",
  machine: "macos-15",
  solanaVersion: "2.3.0",
  platformTools: null,
  source: "recipe",
  buildLog: "https://github.com/0xmigi/on-record-rebuilds/actions/runs/38760212610/job/116509259631",
  rebuiltAt: new Date("2026-10-15T15:34:29Z"),
};

const OSEC_NO: OsecStatus = {
  is_verified: false,
  message: "On chain program not verified",
  on_chain_hash: "",
  executable_hash: "",
  repo_url: "",
  commit: "",
  last_verified_at: null,
  is_frozen: false,
  is_closed: false,
};

function deps(patch: Partial<VerifyDeps> = {}): { deps: VerifyDeps; calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    deps: {
      async rebuildsFor(id) {
        return id === LOOFTA ? [rebuild] : [];
      },
      async programNow(id) {
        calls.push(`now:${id}`);
        return { hash: LOOFTA_HASH, frozen: false, closed: false };
      },
      async osec() {
        return OSEC_NO;
      },
      async verified() {
        return [LOOFTA];
      },
      async record() {
        throw new Error("not used");
      },
      ...patch,
    },
  };
}

function app(d: VerifyDeps, opts: { perMinute?: number; deadlineMs?: number } = {}) {
  const a = Fastify();
  registerVerifyRoutes(a, d, opts);
  return a;
}

// --- per-caller limit --------------------------------------------------------

test("a caller gets 60 requests a minute, then 429 with how long to wait", () => {
  let t = 0;
  const w = fixedWindow({ limit: 60, windowMs: 60_000, now: () => t });
  for (let i = 0; i < 60; i++) assert.equal(w.take("1.2.3.4"), 0);
  t = 15_000;
  assert.equal(w.take("1.2.3.4"), 45);
  assert.equal(w.take("5.6.7.8"), 0, "another caller isn't affected");
  t = 60_000;
  assert.equal(w.take("1.2.3.4"), 0, "a new minute starts over");
});

test("the counter can't grow without bound under a flood of addresses", () => {
  let t = 0;
  const w = fixedWindow({ limit: 1, windowMs: 60_000, maxKeys: 100, now: () => t });
  for (let i = 0; i < 10_000; i++) w.take(`10.0.${i >> 8}.${i & 255}`);
  // 10,000 distinct callers, at most 100 tracked: the first one is forgotten
  assert.equal(w.take("10.0.0.0"), 0);
});

test("the caller is the first X-Forwarded-For entry (Railway's edge writes it), else X-Real-IP, else the socket", () => {
  const req = (headers: Record<string, string>) => ({ headers, ip: "10.0.0.1" }) as unknown as FastifyRequest;
  assert.equal(callerOf(req({ "x-forwarded-for": "203.0.113.7, 10.1.2.3" })), "203.0.113.7");
  assert.equal(callerOf(req({ "x-real-ip": "198.51.100.2" })), "198.51.100.2");
  assert.equal(callerOf(req({})), "10.0.0.1");
});

test("the 61st request in a minute from one address is refused on every GET endpoint, before any work", async () => {
  const { deps: d, calls } = deps();
  const a = app(d);
  const from = (ip: string, url: string) => a.inject({ method: "GET", url, headers: { "x-forwarded-for": ip } });
  for (let i = 0; i < 60; i++) assert.equal((await from("203.0.113.7", `/api/verify/status/${LOOFTA}`)).statusCode, 200);
  const before = calls.length;
  for (const url of [`/api/verify/status/${LOOFTA}`, `/api/verify/any/${LOOFTA}`, "/api/verify/list"]) {
    const res = await from("203.0.113.7", url);
    assert.equal(res.statusCode, 429, url);
    assert.ok(Number(res.headers["retry-after"]) >= 1);
  }
  assert.equal(calls.length, before, "a refused request reads nothing");
  assert.equal((await from("198.51.100.2", `/api/verify/status/${LOOFTA}`)).statusCode, 200);
});

// --- one shared chain check ----------------------------------------------------

const rows549: ListRow[] = Array.from({ length: 549 }, (_, i) => ({
  programId: `prog${i}`,
  hash: LOOFTA_HASH,
  deployedSlot: 100,
  subjectHash: null,
  closed: false,
}));

function countingChain(): { chain: ListChain; calls: { heads: number; bytes: number } } {
  const calls = { heads: 0, bytes: 0 };
  return {
    calls,
    chain: {
      async heads(ids) {
        calls.heads++;
        return new Map(ids.map((id) => [id, { programData: `pd-${id}`, slot: 100, frozen: false }]));
      },
      async bytes() {
        calls.bytes++;
        return null;
      },
      async learn() {},
    },
  };
}

test("a thousand lookups across all 549 rebuilt programs cost one chain check", async () => {
  const { chain, calls } = countingChain();
  let rowReads = 0;
  const snap = stateSnapshot({ rows: async () => (rowReads++, rows549), chain: () => chain });
  const asks = Array.from({ length: 1000 }, (_, i) => snap.get().then((s) => s.state.get(`prog${i % 549}`)));
  const answers = await Promise.all(asks);
  assert.ok(answers.every((a) => a?.hash === LOOFTA_HASH));
  for (let i = 0; i < 1000; i++) await snap.get();
  assert.deepEqual({ rowReads, heads: calls.heads, bytes: calls.bytes }, { rowReads: 1, heads: 1, bytes: 0 });
});

test("the shared check runs again only after 10 minutes, or when a new match is recorded", async () => {
  let t = 0;
  const { chain, calls } = countingChain();
  const snap = stateSnapshot({ rows: async () => rows549, chain: () => chain, now: () => t });
  await snap.get();
  t = 9 * 60_000;
  await snap.get();
  assert.equal(calls.heads, 1);
  t = 10 * 60_000;
  await snap.get();
  assert.equal(calls.heads, 2);
  snap.forget();
  await snap.get();
  assert.equal(calls.heads, 3);
});

test("for 549 programs that check is 12 small RPC calls (two per 100)", async () => {
  const methods: string[] = [];
  const rpc: Rpc = async <T>(method: string, params: unknown[]) => {
    methods.push(method);
    const ids = params[0] as string[];
    const header = Buffer.alloc(36);
    header.writeUInt32LE(2, 0);
    return { value: ids.map(() => ({ owner: "BPFLoaderUpgradeab1e11111111111111111111111", data: [header.toString("base64"), "base64"] })) } as T;
  };
  await readHeads(rpc, rows549.map((r) => r.programId));
  assert.equal(methods.length, 12);
  assert.ok(methods.every((m) => m === "getMultipleAccounts"));
});

test("the check reports each program's state: hash, frozen, closed; unread ones are left out", async () => {
  const heads: Record<string, Head> = {
    same: { programData: "pd1", slot: 100, frozen: true },
    closed: null,
  };
  const chain: ListChain = {
    async heads(ids) {
      return new Map(ids.filter((id) => id in heads).map((id) => [id, heads[id]!]));
    },
    async bytes() {
      return null;
    },
    async learn() {},
  };
  const row = (programId: string, patch: Partial<ListRow> = {}): ListRow => ({
    programId,
    hash: LOOFTA_HASH,
    deployedSlot: 100,
    subjectHash: null,
    closed: false,
    ...patch,
  });
  const state = await currentState(
    [row("same"), row("closed"), row("unreadable"), row("subject", { subjectHash: "e".repeat(64), frozen: true })],
    chain,
  );
  assert.deepEqual(state.get("same"), { hash: LOOFTA_HASH, frozen: true, closed: false });
  assert.deepEqual(state.get("closed"), { hash: null, frozen: false, closed: true });
  assert.equal(state.has("unreadable"), false);
  assert.deepEqual(state.get("subject"), { hash: "e".repeat(64), frozen: true, closed: false });
});

test("a rebuilt program whose state isn't known yet is a 503, never 'not verified'", async () => {
  const pending: VerifyDeps["programNow"] = () => new Promise<ProgramNow | null>(() => {});
  const late = app(deps({ programNow: pending }).deps, { deadlineMs: 20 });
  for (const url of [`/api/verify/status/${LOOFTA}`, `/api/verify/any/${LOOFTA}`]) {
    const res = await late.inject({ method: "GET", url });
    assert.equal(res.statusCode, 503, url);
    assert.equal(res.headers["retry-after"], "15");
  }
  const unread = app(deps({ programNow: async () => null }).deps);
  for (const url of [`/api/verify/status/${LOOFTA}`, `/api/verify/any/${LOOFTA}`]) {
    const res = await unread.inject({ method: "GET", url });
    assert.equal(res.statusCode, 503, url);
    assert.equal(res.headers["retry-after"], "60");
  }
});

test("/any for a program On Record never rebuilt doesn't look up its state at all", async () => {
  const { deps: d, calls } = deps();
  const res = await app(d).inject({ method: "GET", url: `/api/verify/any/${NEVER_REBUILT}` });
  assert.equal(res.json().verifier, "ottersec");
  assert.deepEqual(calls, []);
});

// --- OtterSec -------------------------------------------------------------------

test("OtterSec's answers are kept 10 minutes, at most `max` of them, oldest dropped first", async () => {
  let t = 0;
  const asked: string[] = [];
  const o = osecLookup({ fetchStatus: async (id) => (asked.push(id), OSEC_NO), max: 3, now: () => t });
  for (const id of ["a", "b", "c", "d", "e"]) await o.get(id);
  assert.equal(o.size(), 3);
  await o.get("e");
  assert.deepEqual(asked, ["a", "b", "c", "d", "e"], "a kept answer isn't asked again");
  await o.get("a");
  assert.equal(asked.length, 6, "the oldest was dropped");
  t = 10 * 60_000;
  await o.get("e");
  assert.equal(asked.length, 7, "and a kept one expires");
});

test("at most `perMinute` calls go to OtterSec; past that it counts as unreachable, without being remembered", async () => {
  let t = 0;
  const asked: string[] = [];
  const o = osecLookup({ fetchStatus: async (id) => (asked.push(id), OSEC_NO), perMinute: 2, now: () => t });
  assert.deepEqual(await o.get("a"), OSEC_NO);
  assert.deepEqual(await o.get("b"), OSEC_NO);
  assert.equal(await o.get("c"), null);
  assert.equal(await o.get("a").then((r) => r?.is_verified), false, "kept answers still serve");
  assert.deepEqual(asked, ["a", "b"]);
  t = 60_000;
  assert.deepEqual(await o.get("c"), OSEC_NO, "a new minute asks again");
});
