// saveGithubLink against a real Postgres: runs only when DATABASE_URL points at
// localhost, and keeps to its own network and made-up account numbers.
import { after, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { and, eq, inArray } from "drizzle-orm";
import { db } from "../db/client.js";
import { githubAccounts, githubLinks } from "../db/schema.js";
import { accountsOf, programsOf, saveGithubLink } from "./github-link-store.js";
import type { GithubLinkCheck } from "./github-link.js";

const local = /@(localhost|127\.0\.0\.1)[:/]/.test(process.env.DATABASE_URL ?? "");
const skip = local ? false : "needs DATABASE_URL on localhost";
const NET = "test:github-link-store";
const P1 = "LeanysVzERLw5qxQQW9VBFPTgJ5syVdECkvY55pbjK9";
const P2 = "AMMyu265tkBpRW21iGQxKGLaves3gKm2JcMUqfXNSpqD";
const A = { id: -101, login: "test-Alice", type: "User" as const };
const B = { id: -102, login: "test-bob", type: "Organization" as const };
const t = (n: number) => new Date(Date.UTC(2026, 11, 3, 12, n));

const linked = (over: Partial<GithubLinkCheck> = {}): GithubLinkCheck => ({
  programId: P1,
  verdict: "linked",
  reason: "linked",
  mode: "built",
  pointer: "recipe",
  signer: "S",
  account: A,
  repo: { id: 7, fullName: "test-Alice/x" },
  commit: "c".repeat(40),
  claim: { kind: "declare_id", path: "src/lib.rs" },
  authority: "S",
  hash: "h",
  note: null,
  ...over,
});
const refused = (over: Partial<GithubLinkCheck> = {}) => linked({ verdict: "not-linked", reason: "no-claim", claim: null, ...over });
const outage = (over: Partial<GithubLinkCheck> = {}) =>
  linked({ verdict: "unknown", reason: "unavailable", account: null, repo: null, claim: null, note: "GitHub unreachable", ...over });
const save = (c: GithubLinkCheck, n: number) => saveGithubLink(c, t(n), NET);
const row = async (id = P1) => (await db.select().from(githubLinks).where(and(eq(githubLinks.network, NET), eq(githubLinks.programId, id))))[0];

async function wipe() {
  await db.delete(githubLinks).where(eq(githubLinks.network, NET));
  await db.delete(githubAccounts).where(inArray(githubAccounts.id, [A.id, B.id]));
}
beforeEach(async () => {
  if (local) await wipe();
});
after(async () => {
  if (local) await wipe();
  await db.$client.end();
});

test("a link is saved and found from both ends, whatever the capitals", { skip }, async () => {
  await save(linked(), 1);
  assert.deepEqual((await accountsOf([P1, P2], NET)).get(P1), { ...A, repo: "test-Alice/x" });
  assert.deepEqual((await programsOf("TEST-alice", NET))?.programs.map((p) => p.programId), [P1]);
});

test("an outage keeps the last answer", { skip }, async () => {
  await save(linked(), 1);
  await save(outage(), 2);
  const r = await row();
  assert.deepEqual([r?.verdict, r?.accountId, r?.checkedAt, r?.attemptedAt], ["linked", A.id, t(1), t(2)]);
  assert.match(r!.attemptError!, /GitHub unreachable/);
  await save(linked(), 3);
  assert.equal((await row())?.attemptError, null);
});

test("an outage on a first check names nobody", { skip }, async () => {
  await save(outage({ account: A }), 1);
  const r = await row();
  assert.deepEqual([r?.verdict, r?.accountId, r?.checkedAt], ["unknown", null, null]);
});

test("a real 'not linked' takes the name off", { skip }, async () => {
  await save(linked(), 1);
  await save(refused(), 2);
  assert.deepEqual([(await row())?.verdict, (await row())?.accountId, (await row())?.repo], ["not-linked", null, "test-Alice/x"]);
  assert.equal((await accountsOf([P1], NET)).size, 0);
});

test("a refused repo names nobody, even when GitHub knows its owner", { skip }, async () => {
  await save(refused({ reason: "mentioned-only" }), 1);
  assert.equal((await row())?.accountId, null);
  assert.equal(await programsOf(A.login, NET), null);
});

test("a closed program keeps the link it had, and gets none it didn't", { skip }, async () => {
  const gone = { verdict: "not-linked", reason: "not-live", account: null, repo: null, claim: null } as const;
  await save(linked(), 1);
  await save(linked(gone), 2);
  assert.equal((await row())?.accountId, A.id);
  await save(linked({ ...gone, programId: P2 }), 1);
  assert.equal((await row(P2))?.verdict, "not-linked");
});

test("a check that started earlier changes nothing", { skip }, async () => {
  await save(refused(), 2);
  await save(linked(), 1);
  assert.equal((await row())?.verdict, "not-linked");
});

test("two checks at once: the one that started last wins", { skip }, async () => {
  for (let i = 0; i < 10; i++) {
    await wipe();
    await Promise.all([save(refused(), 2), save(linked(), 1), save(outage(), 1)]);
    assert.equal((await row())?.verdict, "not-linked");
  }
});

test("a renamed account is the same account", { skip }, async () => {
  await save(linked(), 1);
  await save(linked({ programId: P2, account: { ...A, login: "test-alice2" } }), 2);
  assert.equal(await programsOf(A.login, NET), null);
  assert.equal((await programsOf("test-alice2", NET))?.programs.length, 2);
});

test("a login taken over by somebody else never carries the old programs", { skip }, async () => {
  await save(linked(), 1);
  await save(linked({ programId: P2, account: { ...B, login: A.login } }), 2);
  const now = await programsOf(A.login, NET);
  assert.deepEqual([now?.id, now?.programs.map((p) => p.programId)], [B.id, [P2]]);
  assert.equal((await accountsOf([P1], NET)).get(P1)?.login, null);
  // an older reading can't take it back
  await save(linked({ programId: P1 }), 1);
  assert.equal((await programsOf(A.login, NET))?.id, B.id);
});

test("the database itself refuses a name without a proven link", { skip }, async () => {
  await save(linked(), 1);
  await assert.rejects(db.insert(githubLinks).values({ network: NET, programId: P2, verdict: "not-linked", reason: "no-claim", accountId: A.id, attemptedAt: t(1) }));
  await assert.rejects(db.insert(githubLinks).values({ network: NET, programId: P2, verdict: "linked", reason: "linked", attemptedAt: t(1) }));
});
