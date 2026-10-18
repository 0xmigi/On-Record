// recordRebuild against a real Postgres: runs only when DATABASE_URL points at
// localhost (source .env first), and keeps to its own network so it never
// touches real rows.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { and, eq } from "drizzle-orm";
import { db, schema } from "@onrecord/core";
import { recordRebuild, type RebuildReport } from "./rebuild-report.js";

const local = /@(localhost|127\.0\.0\.1)[:/]/.test(process.env.DATABASE_URL ?? "");
const skip = local ? false : "needs DATABASE_URL on localhost";
const NET = "test:rebuild-record";
const PROGRAM = "5yv9aXx1vjRoCH1Ubxi7RNQggv9NHXxZC7zwUKLG4jYi";
const HASH = "3373010ba0c94104a7913814f1d9fc4b1a9430f75837fe52ed88ee41e729501e";
const job = (n: number) => `https://github.com/0xmigi/on-record-rebuilds/actions/runs/1/job/${n}`;

const base: RebuildReport = {
  program: PROGRAM,
  repo: "https://github.com/loofta/loofta-vrf",
  commit: "ccf49f062d932467d2a4d0b793b719e98641b5d7",
  runner: "ubuntu-latest",
  solanaVersion: "2.3.0",
  platformTools: null,
  result: "differs",
  deployedHash: HASH,
  rebuiltHash: "1".repeat(64),
  size: null,
  jobUrl: job(1),
  finishedAt: new Date("2026-10-15T15:00:00Z"),
  source: "recipe",
  deployedSlot: null,
};

async function clean() {
  await db.delete(schema.rebuilds).where(eq(schema.rebuilds.network, NET));
  await db.delete(schema.rebuildAttempts).where(eq(schema.rebuildAttempts.network, NET));
}
async function theRow() {
  const rows = await db
    .select()
    .from(schema.rebuilds)
    .where(and(eq(schema.rebuilds.network, NET), eq(schema.rebuilds.programId, PROGRAM)));
  assert.ok(rows.length <= 1);
  return rows[0];
}

before(async () => {
  if (local) await clean();
});
after(async () => {
  if (local) await clean();
  await db.$client.end();
});

test("a miss before any match is kept as an attempt, with no rebuilds row", { skip }, async () => {
  const r = await recordRebuild(base, NET);
  assert.deepEqual(r, { image: false, shown: false, attempts: 0 });
  assert.equal(await theRow(), undefined);
});

test("the first match makes the row and brings the earlier miss with it", { skip }, async () => {
  const match = { ...base, runner: "macos-15" as const, result: "match" as const, rebuiltHash: HASH, size: 412_000, jobUrl: job(2), finishedAt: new Date("2026-10-15T16:00:00Z") };
  const r = await recordRebuild(match, NET);
  assert.deepEqual(r, { image: true, shown: true, attempts: 2 });
  const row = (await theRow())!;
  assert.equal(row.machine, "macos-15");
  assert.equal(row.buildLog, job(2));
  assert.equal(row.sizeBytes, 412_000);
  assert.deepEqual(
    row.attempts.map((a) => [a.machine, a.result, a.log]),
    [
      ["ubuntu-latest", "differs", job(1)],
      ["macos-15", "match", job(2)],
    ],
  );

  // replaying the same job changes nothing
  assert.deepEqual(await recordRebuild(match, NET), { image: true, shown: true, attempts: 2 });
});

test("a later match is appended; the row keeps showing the first one", { skip }, async () => {
  const later = { ...base, solanaVersion: "2.3.1", result: "match" as const, rebuiltHash: HASH, size: null, deployedSlot: 123, jobUrl: job(3), finishedAt: new Date("2026-10-16T00:00:00Z") };
  assert.deepEqual(await recordRebuild(later, NET), { image: true, shown: false, attempts: 3 });
  const row = (await theRow())!;
  assert.equal(row.buildLog, job(2));
  assert.equal(row.solanaVersion, "2.3.0");
  assert.equal(row.sizeBytes, 412_000, "a later job doesn't blank what an earlier one recorded");
  assert.equal(row.deployedSlot, 123, "but fills in what the bytes' slot was");
});

test("an earlier match, reported late, becomes the one the row shows", { skip }, async () => {
  const earlier = { ...base, runner: "macos-15-intel" as const, result: "match" as const, rebuiltHash: HASH, jobUrl: job(0), finishedAt: new Date("2026-10-14T00:00:00Z") };
  assert.deepEqual(await recordRebuild(earlier, NET), { image: true, shown: true, attempts: 4 });
  const row = (await theRow())!;
  assert.equal(row.buildLog, job(0));
  assert.equal(row.machine, "macos-15-intel");
  assert.equal(row.rebuiltAt.toISOString(), "2026-10-14T00:00:00.000Z");
  assert.equal(row.attempts[0]!.log, job(0));
});

test("the shown job, reported again with more, fills the row in", { skip }, async () => {
  const again = { ...base, runner: "macos-15-intel" as const, result: "match" as const, rebuiltHash: HASH, platformTools: "v1.54", jobUrl: job(0), finishedAt: new Date("2026-10-14T00:00:00Z") };
  assert.deepEqual(await recordRebuild(again, NET), { image: true, shown: true, attempts: 4 });
  assert.equal((await theRow())!.platformTools, "v1.54");
});

test("hand-written attempts survive unless a reported job is the same build", { skip }, async () => {
  await db
    .update(schema.rebuilds)
    .set({
      attempts: [
        { machine: "ubuntu-latest", solana: "1.18.26", commit: "ccf49f0", result: "build" },
        { machine: "macos-15", solana: "2.3.0", commit: "ccf49f0", result: "match" },
      ],
    })
    .where(eq(schema.rebuilds.network, NET));
  const miss = { ...base, jobUrl: job(4), finishedAt: new Date("2026-10-17T00:00:00Z") };
  assert.deepEqual(await recordRebuild(miss, NET), { image: true, shown: false, attempts: 6 });
  const row = (await theRow())!;
  assert.deepEqual(row.attempts[0], { machine: "ubuntu-latest", solana: "1.18.26", commit: "ccf49f0", result: "build" });
  assert.deepEqual(
    row.attempts.slice(1).map((a) => a.log),
    [job(0), job(1), job(2), job(3), job(4)],
  );
});
