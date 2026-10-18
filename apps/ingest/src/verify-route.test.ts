import { test } from "node:test";
import assert from "node:assert/strict";
import Fastify from "fastify";
import { registerVerifyRoutes, type VerifyDeps } from "./routes/verify.js";
import type { OsecStatus, ProgramNow, RebuildRow } from "./verify-status.js";

const LOOFTA = "5yv9aXx1vjRoCH1Ubxi7RNQggv9NHXxZC7zwUKLG4jYi";
const LOOFTA_HASH = "3373010ba0c94104a7913814f1d9fc4b1a9430f75837fe52ed88ee41e729501e";

const row: RebuildRow = {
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
  on_chain_hash: LOOFTA_HASH,
  executable_hash: "",
  repo_url: "",
  commit: "",
  last_verified_at: null,
  is_frozen: false,
  is_closed: false,
};
const OSEC_YES: OsecStatus = {
  ...OSEC_NO,
  is_verified: true,
  message: "On chain program verified",
  executable_hash: LOOFTA_HASH,
  repo_url: "https://github.com/loofta/loofta-vrf/tree/ccf49f0",
  commit: "ccf49f0",
  last_verified_at: "2026-10-18T00:00:00.000000",
};

/** A stand-in for the database and OtterSec: the rebuild table, the subject's
 *  current hash, and what OtterSec answers (null = unreachable). */
function fake(current: ProgramNow | null, osec: OsecStatus | null = OSEC_NO) {
  const calls: string[] = [];
  const deps: VerifyDeps = {
    async rebuildsFor(id) {
      calls.push(`rebuilds:${id}`);
      return id === LOOFTA ? [row] : [];
    },
    async programNow(id) {
      calls.push(`now:${id}`);
      return current;
    },
    async osec(id) {
      calls.push(`osec:${id}`);
      return osec;
    },
    async verified() {
      calls.push("verified");
      return [];
    },
    async record(r) {
      calls.push(`record:${r.jobUrl}`);
      return { image: false, shown: false, attempts: 0 };
    },
  };
  return { deps, calls };
}

async function get(deps: VerifyDeps, id: string, endpoint = "status") {
  const app = Fastify();
  registerVerifyRoutes(app, deps);
  return app.inject({ method: "GET", url: `/api/verify/${endpoint}/${id}` });
}

const MATCHING: ProgramNow = { hash: LOOFTA_HASH, frozen: false, closed: false };
const UPGRADED: ProgramNow = { hash: "e".repeat(64), frozen: false, closed: false };
const NEVER_REBUILT = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";

test("/any: OtterSec's answer wins when OtterSec verifies it", async () => {
  const res = await get(fake(MATCHING, OSEC_YES).deps, LOOFTA, "any");
  assert.deepEqual(res.json(), { ...OSEC_YES, verifier: "ottersec" });
});

test("/any: On Record's answer when OtterSec says no and On Record rebuilt it", async () => {
  const body = (await get(fake(MATCHING, OSEC_NO).deps, LOOFTA, "any")).json();
  assert.equal(body.is_verified, true);
  assert.equal(body.verifier, "on-record");
});

test("/any: OtterSec's not-verified when neither verifies", async () => {
  const res = await get(fake(UPGRADED, OSEC_NO).deps, LOOFTA, "any");
  assert.deepEqual(res.json(), { ...OSEC_NO, verifier: "ottersec" });
});

test("/any: OtterSec down still answers for a program On Record rebuilt", async () => {
  const body = (await get(fake(MATCHING, null).deps, LOOFTA, "any")).json();
  assert.equal(body.is_verified, true);
  assert.equal(body.verifier, "on-record");
});

test("/any: OtterSec down and no match is a 503, never a made-up 'not verified'", async () => {
  for (const [now, id] of [[UPGRADED, LOOFTA], [null, NEVER_REBUILT]] as const) {
    const res = await get(fake(now, null).deps, id, "any");
    assert.equal(res.statusCode, 503);
    assert.equal(res.headers["retry-after"], "60");
  }
});

test("GET /api/verify/status answers verified JSON while the hash still matches", async () => {
  const res = await get(fake(MATCHING).deps, LOOFTA);
  assert.equal(res.statusCode, 200);
  assert.match(res.headers["content-type"] as string, /application\/json/);
  assert.equal(res.headers["cache-control"], "public, max-age=60");
  const body = res.json();
  assert.equal(body.is_verified, true);
  assert.equal(body.on_chain_hash, LOOFTA_HASH);
  assert.equal(body.last_verified_at, "2026-10-15T15:34:29.000000");
});

test("GET /api/verify/status answers is_verified:false once an upgrade changes the hash", async () => {
  const res = await get(fake(UPGRADED).deps, LOOFTA);
  assert.equal(res.statusCode, 200);
  assert.equal(res.json().is_verified, false);
  assert.equal(res.json().executable_hash, LOOFTA_HASH);
});

test("a malformed id is a 400 and never reaches the database", async () => {
  const { deps, calls } = fake(null);
  for (const endpoint of ["status", "any"]) {
    for (const id of ["abc", "0OIl0OIl0OIl0OIl0OIl0OIl0OIl0OIl"]) {
      const res = await get(deps, id, endpoint);
      assert.equal(res.statusCode, 400);
    }
  }
  assert.deepEqual(calls, []);
});
