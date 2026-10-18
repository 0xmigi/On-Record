import { test } from "node:test";
import assert from "node:assert/strict";
import Fastify from "fastify";
import { registerVerifyRoutes, type VerifyDeps } from "./routes/verify.js";
import { mergeAttempts, parseRebuildReport, type RebuildReport } from "./rebuild-report.js";
import { currentlyVerified, osecOrder, type Head, type ListChain, type ListRow } from "./verify-list.js";

const LOOFTA = "5yv9aXx1vjRoCH1Ubxi7RNQggv9NHXxZC7zwUKLG4jYi";
const LOOFTA_HASH = "3373010ba0c94104a7913814f1d9fc4b1a9430f75837fe52ed88ee41e729501e";
const JOB = "https://github.com/0xmigi/on-record-rebuilds/actions/runs/38760212610/job/116509259631";
const TOKEN = "s3cret-token";

/** What recipes.yml's report step sends for loofta-vrf's match. */
const MATCH = {
  program: LOOFTA,
  repo: "https://github.com/loofta/loofta-vrf",
  commit: "ccf49f062d932467d2a4d0b793b719e98641b5d7",
  runner: "macos-15",
  solana_version: "v2.3.0",
  platform_tools: "v1.54",
  result: "match",
  deployed_hash: LOOFTA_HASH,
  rebuilt_hash: LOOFTA_HASH,
  size: 412_000,
  job_url: JOB,
  finished_at: "2026-10-15T15:34:29Z",
  source: "recipe",
};

// --- the body --------------------------------------------------------------

test("a match parses, with the release's leading v dropped", () => {
  const p = parseRebuildReport(MATCH);
  assert.ok(p.ok);
  assert.equal(p.report.solanaVersion, "2.3.0");
  assert.equal(p.report.platformTools, "v1.54");
  assert.equal(p.report.finishedAt.toISOString(), "2026-10-15T15:34:29.000Z");
  assert.equal(p.report.deployedSlot, null);
});

test("a match must carry the deployed hash as its rebuilt hash, and the version that built it", () => {
  for (const body of [
    { ...MATCH, rebuilt_hash: "e".repeat(64) },
    { ...MATCH, rebuilt_hash: null },
    { ...MATCH, solana_version: null },
  ]) {
    const p = parseRebuildReport(body);
    assert.equal(p.ok, false, JSON.stringify(body));
  }
});

test("a job that stopped early parses with nothing it didn't get to", () => {
  const p = parseRebuildReport({ ...MATCH, result: "fetch", solana_version: null, platform_tools: null, rebuilt_hash: null, size: null });
  assert.ok(p.ok);
  assert.equal(p.report.rebuiltHash, null);
  assert.equal(p.report.solanaVersion, null);
});

test("a miss keeps whatever the recipe named as its repo; a match needs public source", () => {
  const miss = parseRebuildReport({ ...MATCH, repo: "/Users/dev/Downloads/dorn", result: "fetch", solana_version: null, rebuilt_hash: null });
  assert.ok(miss.ok);
  assert.equal(parseRebuildReport({ ...MATCH, repo: "/Users/dev/Downloads/dorn" }).ok, false);
});

test("build logs from anywhere but the rebuilder's own jobs are refused", () => {
  for (const job_url of [
    "https://github.com/someone/else/actions/runs/1/job/2",
    "https://github.com/0xmigi/on-record-rebuilds/actions/runs/38760212610",
    "http://github.com/0xmigi/on-record-rebuilds/actions/runs/1/job/2",
  ]) {
    const p = parseRebuildReport({ ...MATCH, job_url });
    assert.equal(p.ok, false, job_url);
  }
});

test("unknown runners, results and sources are refused", () => {
  for (const patch of [{ runner: "windows-latest" }, { result: "verified" }, { source: "guess" }, { program: "abc" }, { deployed_hash: "XYZ" }]) {
    assert.equal(parseRebuildReport({ ...MATCH, ...patch }).ok, false, JSON.stringify(patch));
  }
});

// --- a row's attempts --------------------------------------------------------

test("hand-written attempts a reported job covers are dropped; the rest stay first", () => {
  const reported = [
    { machine: "macos-15", solana: "2.3.0", commit: "ccf49f062d93", result: "differs", log: "a", at: "1" },
    { machine: "macos-15", solana: "2.3.0", commit: "ccf49f062d93", result: "match", log: "b", at: "2" },
  ];
  const hand = [
    { machine: "ubuntu-latest", solana: "2.3.0", commit: "ccf49f0", result: "differs" },
    { machine: "macos-15", solana: "2.3.0", commit: "ccf49f0", result: "match" },
    { machine: "macos-15", solana: "", commit: "ccf49f0", result: "fetch" },
  ];
  const once = mergeAttempts(hand, reported);
  assert.deepEqual(once, [hand[0], hand[2], ...reported]);
  // merging again, or with more jobs, never loses or repeats one
  assert.deepEqual(mergeAttempts(once, reported), once);
  const more = [...reported, { machine: "ubuntu-latest", solana: "2.3.0", commit: "ccf49f062d93", result: "differs", log: "c", at: "3" }];
  assert.deepEqual(mergeAttempts(once, more), [hand[2], ...more]);
  assert.deepEqual(mergeAttempts(mergeAttempts(once, more), more), mergeAttempts(hand, more));
});

// --- POST /api/verify/rebuilds ------------------------------------------------

function deps(): { deps: VerifyDeps; recorded: RebuildReport[] } {
  const recorded: RebuildReport[] = [];
  return {
    recorded,
    deps: {
      rebuildsFor: async () => [],
      programNow: async () => null,
      osec: async () => null,
      verified: async () => [],
      async record(r) {
        recorded.push(r);
        return { image: r.result === "match", shown: r.result === "match", attempts: 1 };
      },
    },
  };
}

async function post(d: VerifyDeps, body: unknown, authorization?: string, token = TOKEN) {
  const app = Fastify();
  registerVerifyRoutes(app, d, { token: () => token });
  return app.inject({ method: "POST", url: "/api/verify/rebuilds", payload: body as object, headers: authorization ? { authorization } : {} });
}

test("POST /rebuilds is closed while no token is configured", async () => {
  const { deps: d, recorded } = deps();
  const res = await post(d, MATCH, `Bearer ${TOKEN}`, "");
  assert.equal(res.statusCode, 503);
  assert.equal(recorded.length, 0);
});

test("POST /rebuilds refuses a missing or wrong token before reading the body", async () => {
  const { deps: d, recorded } = deps();
  for (const auth of [undefined, "Bearer wrong", TOKEN, `Bearer ${TOKEN}x`, `Basic ${TOKEN}`]) {
    const res = await post(d, MATCH, auth);
    assert.equal(res.statusCode, 401, String(auth));
  }
  assert.equal(recorded.length, 0);
});

test("POST /rebuilds rejects a bad body with the field it didn't like", async () => {
  const { deps: d, recorded } = deps();
  const res = await post(d, { ...MATCH, rebuilt_hash: "e".repeat(64) }, `Bearer ${TOKEN}`);
  assert.equal(res.statusCode, 400);
  assert.match(res.json().error, /^rebuilt_hash:/);
  assert.equal(recorded.length, 0);
});

test("POST /rebuilds records a job and says what it stored", async () => {
  const { deps: d, recorded } = deps();
  const res = await post(d, MATCH, `Bearer ${TOKEN}`);
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.json(), { ok: true, program: LOOFTA, result: "match", image: true, shown: true, attempts: 1 });
  assert.equal(recorded[0]!.jobUrl, JOB);
});

// --- GET /api/verify/list -----------------------------------------------------

async function list(ids: string[], query = "") {
  const app = Fastify();
  registerVerifyRoutes(app, { ...deps().deps, verified: async () => ids });
  return app.inject({ method: "GET", url: `/api/verify/list${query}` });
}

const IDS = Array.from({ length: 45 }, (_, i) => `id${String(i).padStart(2, "0")}`);

test("/list pages like OtterSec's /verified-programs: 20 to a page, same meta keys", async () => {
  const one = (await list(IDS)).json();
  assert.deepEqual(one.meta, { total: 45, page: 1, total_pages: 3, items_per_page: 20, has_next_page: true, has_prev_page: false });
  assert.deepEqual(one.verified_programs, IDS.slice(0, 20));
  assert.equal(one.error, null);
  assert.equal(one.verifier, "on-record");

  const three = (await list(IDS, "?page=3")).json();
  assert.deepEqual(three.meta, { total: 45, page: 3, total_pages: 3, items_per_page: 20, has_next_page: false, has_prev_page: true });
  assert.deepEqual(three.verified_programs, IDS.slice(40));

  const past = (await list(IDS, "?page=9")).json();
  assert.deepEqual(past.verified_programs, []);
  assert.equal(past.meta.has_next_page, false);
});

test("/list: a page that isn't a positive whole number is a 400", async () => {
  for (const q of ["?page=0", "?page=-1", "?page=abc", "?page=1.5"]) {
    assert.equal((await list(IDS, q)).statusCode, 400, q);
  }
});

// --- which programs are verified now -------------------------------------------

const A = "A".repeat(43);
const H1 = "1".repeat(64);
const H2 = "2".repeat(64);

function chain(heads: Record<string, Head>, bytes: Record<string, { hash: string; slot: number } | "closed" | null> = {}) {
  const calls = { heads: 0, bytes: [] as string[], learned: [] as string[] };
  const c: ListChain = {
    async heads(ids) {
      calls.heads++;
      return new Map(ids.filter((id) => id in heads).map((id) => [id, heads[id]!]));
    },
    async bytes(pd) {
      calls.bytes.push(pd);
      return bytes[pd] ?? null;
    },
    async learn(id, hash, slot) {
      calls.learned.push(`${id}:${hash.slice(0, 1)}:${slot}`);
    },
  };
  return { c, calls };
}

const row = (programId: string, patch: Partial<ListRow> = {}): ListRow => ({
  programId,
  hash: H1,
  deployedSlot: null,
  subjectHash: null,
  closed: false,
  ...patch,
});

test("with a subject hash, verified means it equals a rebuilt hash, and chain isn't read", async () => {
  const { c, calls } = chain({});
  const ids = await currentlyVerified(
    [row("s-match", { subjectHash: H1 }), row("s-upgraded", { subjectHash: H2 }), row("s-closed", { subjectHash: H1, closed: true })],
    c,
  );
  assert.deepEqual(ids, ["s-match"]);
  assert.equal(calls.heads, 0);
});

test("without one, an unchanged deploy slot is enough; a new slot means hashing the bytes once", async () => {
  const { c, calls } = chain(
    {
      "same-slot": { programData: "pd1", slot: 100 },
      "new-slot-same-bytes": { programData: "pd2", slot: 200 },
      "upgraded": { programData: "pd3", slot: 300 },
      "closed": null,
    },
    { pd2: { hash: H1, slot: 200 }, pd3: { hash: H2, slot: 300 } },
  );
  const rows = [
    row("same-slot", { deployedSlot: 100 }),
    row("new-slot-same-bytes", { deployedSlot: 150 }),
    row("upgraded", { deployedSlot: 250 }),
    row("closed"),
    row("unreadable"),
  ];
  assert.deepEqual(await currentlyVerified(rows, c), ["new-slot-same-bytes", "same-slot"]);
  assert.deepEqual(calls.bytes.sort(), ["pd2", "pd3"]);
  assert.deepEqual(calls.learned, ["new-slot-same-bytes:1:200"]);

  // the upgraded program isn't hashed again while its slot stays put
  const again = chain({ upgraded: { programData: "pd3", slot: 300 } }, { pd3: { hash: H2, slot: 300 } });
  assert.deepEqual(await currentlyVerified([row("upgraded", { deployedSlot: 250 })], again.c), []);
  assert.deepEqual(again.calls.bytes, []);
});

test("any of a program's rebuilt images can be the one on chain", async () => {
  const { c } = chain({ [A]: { programData: "pdA", slot: 9 } }, { pdA: { hash: H2, slot: 9 } });
  assert.deepEqual(await currentlyVerified([row(A, { hash: H1, deployedSlot: 5 }), row(A, { hash: H2 })], c), [A]);
});

test("the list is in OtterSec's order: by address, ignoring case", () => {
  assert.deepEqual(["12wpf", "12UJoD", "12qG65"].sort(osecOrder), ["12qG65", "12UJoD", "12wpf"]);
});
