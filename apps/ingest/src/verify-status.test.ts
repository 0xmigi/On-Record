import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { MESSAGES, onRecordStatus, osecTime, type RebuildRow } from "./verify-status.js";
import { parseRebuildsFile } from "./import-rebuilds.js";

// loofta-vrf, as rebuilt on 2026-10-15 (apps/web/lib/rebuilds.ts)
const LOOFTA = "5yv9aXx1vjRoCH1Ubxi7RNQggv9NHXxZC7zwUKLG4jYi";
const LOOFTA_HASH = "3373010ba0c94104a7913814f1d9fc4b1a9430f75837fe52ed88ee41e729501e";
const UPGRADED_HASH = "f".repeat(64);

const looftaRebuild: RebuildRow = {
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

// verify.osec.io/status/<id>, key for key and in order (captured 2026-10-17)
const OSEC_KEYS = [
  "is_verified",
  "message",
  "on_chain_hash",
  "executable_hash",
  "repo_url",
  "commit",
  "last_verified_at",
  "is_frozen",
  "is_closed",
];

test("a rebuilt program whose bytes haven't changed is verified, in OtterSec's shape", () => {
  const s = onRecordStatus(LOOFTA, [looftaRebuild], { hash: LOOFTA_HASH, frozen: false, closed: false });
  assert.deepEqual(Object.keys(s).slice(0, OSEC_KEYS.length), OSEC_KEYS);
  assert.deepEqual(s, {
    is_verified: true,
    message: "Verified by On Record: rebuilt from public source, byte for byte",
    on_chain_hash: LOOFTA_HASH,
    executable_hash: LOOFTA_HASH,
    repo_url: "https://github.com/loofta/loofta-vrf/tree/ccf49f062d932467d2a4d0b793b719e98641b5d7",
    commit: "ccf49f062d932467d2a4d0b793b719e98641b5d7",
    last_verified_at: "2026-10-15T15:34:29.000000",
    is_frozen: false,
    is_closed: false,
    verifier: "on-record",
    machine: "mac-arm",
    solana_version: "2.3.0",
    platform_tools: null,
    build_log: "https://github.com/0xmigi/on-record-rebuilds/actions/runs/38760212610/job/116509259631",
    proof_url: `https://on-record.azuolas.xyz/p/${LOOFTA}/rebuild`,
    source: "recipe",
  });
});

test("an upgrade that changes the hash flips it to not verified, and says what was built", () => {
  const s = onRecordStatus(LOOFTA, [looftaRebuild], { hash: UPGRADED_HASH, frozen: false, closed: false });
  assert.equal(s.is_verified, false);
  assert.equal(s.message, MESSAGES.changed);
  assert.equal(s.on_chain_hash, UPGRADED_HASH);
  assert.equal(s.executable_hash, LOOFTA_HASH);
  assert.equal(s.proof_url, `https://on-record.azuolas.xyz/p/${LOOFTA}/rebuild`);
});

test("a new rebuild after the upgrade verifies again; the old one stays as history", () => {
  const again: RebuildRow = { ...looftaRebuild, hash: UPGRADED_HASH, commit: "a".repeat(40), rebuiltAt: new Date("2026-10-20T00:00:00Z") };
  const s = onRecordStatus(LOOFTA, [looftaRebuild, again], { hash: UPGRADED_HASH, frozen: false, closed: false });
  assert.equal(s.is_verified, true);
  assert.equal(s.commit, "a".repeat(40));
  // neither matches: the newest rebuild is the one shown
  const neither = onRecordStatus(LOOFTA, [looftaRebuild, again], { hash: "0".repeat(64), frozen: false, closed: false });
  assert.equal(neither.is_verified, false);
  assert.equal(neither.executable_hash, UPGRADED_HASH);
});

test("a closed program is not verified, even with the old hash still on record", () => {
  const s = onRecordStatus(LOOFTA, [looftaRebuild], { hash: LOOFTA_HASH, frozen: false, closed: true });
  assert.equal(s.is_verified, false);
  assert.equal(s.is_closed, true);
  assert.equal(s.message, MESSAGES.closed);
});

test("an unknown current hash is never verified", () => {
  const s = onRecordStatus(LOOFTA, [looftaRebuild], null);
  assert.equal(s.is_verified, false);
  assert.equal(s.on_chain_hash, "");
});

test("a program On Record never rebuilt answers like OtterSec's not-verified", () => {
  const s = onRecordStatus("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA", [], { hash: "435d".padEnd(64, "0"), frozen: true, closed: false });
  assert.deepEqual(Object.keys(s).slice(0, OSEC_KEYS.length), OSEC_KEYS);
  assert.equal(s.is_verified, false);
  assert.equal(s.message, MESSAGES.none);
  assert.equal(s.executable_hash, "");
  assert.equal(s.repo_url, "");
  assert.equal(s.commit, "");
  assert.equal(s.last_verified_at, null);
  assert.equal(s.is_frozen, true);
  assert.equal(s.verifier, "on-record");
  assert.equal(s.proof_url, null);
});

test("machines are named by kind, not runner", () => {
  const on = (machine: string) =>
    onRecordStatus(LOOFTA, [{ ...looftaRebuild, machine }], { hash: LOOFTA_HASH, frozen: false, closed: false }).machine;
  assert.equal(on("ubuntu-latest"), "linux");
  assert.equal(on("macos-15"), "mac-arm");
  assert.equal(on("macos-15-intel"), "mac-intel");
});

test("timestamps match OtterSec's format", () => {
  assert.equal(osecTime(new Date("2026-05-04T17:26:06.696Z")), "2026-05-04T17:26:06.696000");
});

test("rebuilds.ts still parses: every entry has a 64-hex hash and a build log", () => {
  const file = readFileSync(new URL("../../web/lib/rebuilds.ts", import.meta.url), "utf8");
  const entries = Object.entries(parseRebuildsFile(file));
  assert.ok(entries.length >= 46);
  for (const [id, r] of entries) {
    assert.match(r.hash, /^[0-9a-f]{64}$/, id);
    assert.match(r.run, /^https:\/\/github\.com\/0xmigi\/on-record-rebuilds\/actions\/runs\/\d+/, id);
  }
  assert.equal(entries.find(([id]) => id === LOOFTA)?.[1].hash, LOOFTA_HASH);
});
