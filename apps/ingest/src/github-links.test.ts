// When a program is checked again: runs only when DATABASE_URL points at
// localhost, and keeps to its own network.
import { after, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { and, eq, inArray, sql } from "drizzle-orm";
import { db, schema, type GithubLinkCheck } from "@onrecord/core";
import { dueGithubLinks, githubSources, sweepGithubLinks } from "./github-links.js";

const local = /@(localhost|127\.0\.0\.1)[:/]/.test(process.env.DATABASE_URL ?? "");
const skip = local ? false : "needs DATABASE_URL on localhost";
const NET = "test:github-links";
const ACCOUNT = { id: -201, login: "test-carol", type: "User" as const };
const REQ = new Set(["someone-else"]);
const RECIPE = new Set(["t-recipe"]);

const answer = (id: string, over: Partial<GithubLinkCheck> = {}): GithubLinkCheck => ({
  programId: id, verdict: "linked", reason: "linked", mode: "built", pointer: "recipe", signer: null,
  account: ACCOUNT, repo: { id: 1, fullName: "test-carol/x" }, commit: null, claim: null, authority: null, hash: null, note: null,
  ...over,
});
const outage = (id: string) => answer(id, { verdict: "unknown", reason: "unavailable", account: null, repo: null });
const refuse = (id: string) => answer(id, { verdict: "not-linked", reason: "no-claim" });

async function program(id: string, over: Partial<typeof schema.subjects.$inferInsert> = {}) {
  await db.insert(schema.subjects).values({ id, kind: "program", network: NET, verified: true, authority: "A", lastEventAt: new Date("2026-12-01"), ...over });
}
const due = async (req: ReadonlySet<string> = REQ, limit = 50) => (await dueGithubLinks(req, await githubSources(NET, false), limit, NET)).map((d) => `${d.id}:${d.why}`);
const run = async (check: (id: string) => GithubLinkCheck, req: ReadonlySet<string> = REQ, max = 50) =>
  sweepGithubLinks({ network: NET, requested: req, sources: await githubSources(NET, false), max, check: async (id) => check(id) });
const row = async (id: string) => (await db.select().from(schema.githubLinks).where(and(eq(schema.githubLinks.network, NET), eq(schema.githubLinks.programId, id))))[0];
const age = (id: string, interval: string) =>
  db.execute(sql`update github_links set attempted_at = now() - ${interval}::interval where network = ${NET} and program_id = ${id}`);

async function wipe() {
  await db.delete(schema.githubLinks).where(eq(schema.githubLinks.network, NET));
  await db.delete(schema.githubAccounts).where(inArray(schema.githubAccounts.id, [ACCOUNT.id]));
  await db.delete(schema.subjects).where(eq(schema.subjects.network, NET));
}
beforeEach(async () => {
  if (local) await wipe();
});
after(async () => {
  if (local) await wipe();
  await db.$client.end();
});

test("only programs that could point at a repo are checked", { skip }, async () => {
  await program("t-verified");
  await program("t-recipe", { verified: false });
  await program("t-sec", { verified: false, facts: { securityTxt: { source_code: "https://github.com/a/b" } } });
  await program("t-pmp", { verified: false, facts: { pmpSecurity: { source_code: "https://github.com/a/b" } } });
  await program("t-plain", { verified: false, repoUrl: "https://github.com/a/b" });
  assert.deepEqual((await due(RECIPE)).sort(), ["t-pmp:changed", "t-recipe:changed", "t-sec:changed", "t-verified:changed"]);
});

test("between full reads, only lately changed programs are read in full", { skip }, async () => {
  const facts = { securityTxt: { source_code: "https://github.com/a/b" } };
  await program("t-old", { verified: false, facts, lastEventAt: new Date("2021-01-01") });
  await program("t-now", { verified: false, facts, lastEventAt: new Date() });
  assert.deepEqual([...(await githubSources(NET, true)).keys()], ["t-now"]);
  assert.deepEqual([...(await githubSources(NET, false)).keys()].sort(), ["t-now", "t-old"]);
});

test("once answered, left alone until something changes", { skip }, async () => {
  await program("t-a");
  assert.deepEqual(await run((id) => answer(id)), { checked: 1, linked: 1, unknown: 0 });
  assert.deepEqual(await due(), []);
  const changes: Partial<typeof schema.subjects.$inferInsert>[] = [
    { lastEventAt: new Date("2026-12-02") },
    { authority: "B" },
    { authority: null },
    { verified: false, facts: { pmpSecurity: { source_code: "https://github.com/a/b" } } },
    { verified: true, facts: {} },
    { facts: { securityTxt: { source_code: "https://github.com/a/c" } } },
  ];
  for (const c of changes) {
    await db.update(schema.subjects).set(c).where(eq(schema.subjects.id, "t-a"));
    assert.deepEqual(await due(), ["t-a:changed"], JSON.stringify(c));
    await run((id) => answer(id));
    assert.deepEqual(await due(), []);
  }
  // a recipe uploaded by anybody
  assert.deepEqual(await due(new Set(["t-a"])), ["t-a:changed"]);
  // things that say nothing about the link
  await db.update(schema.subjects).set({ tvl: 5, facts: { securityTxt: { source_code: "https://github.com/a/c" }, x: 1 } }).where(eq(schema.subjects.id, "t-a"));
  assert.deepEqual(await due(), []);
});

test("a failed try waits an hour, then longer each time, and keeps the name", { skip }, async () => {
  await program("t-a");
  await run((id) => answer(id));
  await age("t-a", "8 days");
  assert.deepEqual(await due(), ["t-a:stale"]);
  await run(outage);
  assert.deepEqual([(await row("t-a"))?.verdict, (await row("t-a"))?.fails], ["linked", 1]);
  assert.deepEqual(await due(), []);
  await age("t-a", "61 minutes");
  assert.deepEqual(await due(), ["t-a:retry"]);
  await run(outage);
  await age("t-a", "61 minutes");
  assert.deepEqual(await due(), []);
  await age("t-a", "121 minutes");
  assert.deepEqual(await due(), ["t-a:retry"]);
  await db.execute(sql`update github_links set fails = 900 where network = ${NET}`);
  await age("t-a", "6 days");
  assert.deepEqual(await due(), []);
  await age("t-a", "8 days");
  assert.deepEqual(await due(), ["t-a:retry"]);
  await run((id) => answer(id));
  assert.equal((await row("t-a"))?.fails, 0);
});

test("a link is rechecked weekly, a refusal monthly", { skip }, async () => {
  await program("t-a");
  await program("t-b");
  await run((id) => (id === "t-a" ? answer(id) : refuse(id)));
  await age("t-a", "6 days");
  await age("t-b", "8 days");
  assert.deepEqual(await due(), []);
  await age("t-a", "8 days");
  assert.deepEqual(await due(), ["t-a:stale"]);
  await age("t-b", "31 days");
  assert.deepEqual((await due()).sort(), ["t-a:stale", "t-b:stale"]);
});

test("an outage stops the batch instead of failing every program in it", { skip }, async () => {
  for (let i = 0; i < 8; i++) await program(`t-${i}`);
  const r = await run(outage);
  assert.deepEqual([r.checked, r.stopped], [3, true]);
  assert.equal((await due()).length, 5);
});

test("the newest change goes first, and the batch is capped", { skip }, async () => {
  await program("t-old", { lastEventAt: new Date("2021-01-01") });
  await program("t-undated", { lastEventAt: null });
  await program("t-new", { lastEventAt: new Date("2026-12-03") });
  assert.deepEqual(await due(REQ, 2), ["t-new:changed", "t-old:changed"]);
});

test("a failed recipe lookup checks nothing, rather than seeing every recipe gone", { skip }, async () => {
  await program("t-a");
  assert.equal((await run((id) => answer(id), new Set())).skipped, "no-requests");
  assert.equal((await run((id) => answer(id), REQ, 0)).skipped, "off");
});
