// Which programs and addresses an account's page shows: runs only when
// DATABASE_URL points at localhost, on an otherwise empty set of made-up ids.
import { after, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { inArray, like } from "drizzle-orm";
import { db, saveGithubLink, schema, type ApiProgram } from "@onrecord/core";
import { buildBuilderProfile } from "./builder.js";
import { buildGithubAccount } from "./github-account.js";
import { accountsBehind } from "./github-owner.js";

const local = /@(localhost|127\.0\.0\.1)[:/]/.test(process.env.DATABASE_URL ?? "");
const skip = local ? false : "needs DATABASE_URL on localhost";
const A = { id: -301, login: "test-acct-a", type: "Organization" as const };
const B = { id: -302, login: "test-acct-b", type: "User" as const };
let n = 0;

async function wipe() {
  await db.delete(schema.githubLinks).where(like(schema.githubLinks.programId, "ta-%"));
  await db.delete(schema.githubAccounts).where(inArray(schema.githubAccounts.id, [A.id, B.id]));
  await db.delete(schema.subjects).where(like(schema.subjects.id, "ta-%"));
  await db.delete(schema.loaderTxns).where(like(schema.loaderTxns.programId, "ta-%"));
}
beforeEach(async () => {
  if (local) await wipe();
});
after(async () => {
  if (local) await wipe();
  await db.$client.end();
});

async function program(id: string, o: { by?: string; authority?: string; multisig?: string; account?: typeof A | typeof B; closed?: boolean; network?: string } = {}) {
  await db.insert(schema.subjects).values({
    id, kind: "program", network: o.network ?? "mainnet", authority: o.authority ?? null, lastEventAt: new Date(Date.UTC(2026, 0, ++n)),
    facts: { ...(o.multisig ? { multisig: { address: o.multisig, threshold: 2, members: 3 } } : {}), ...(o.closed ? { closedAt: "2026-01-01" } : {}) },
  });
  if (o.by) {
    await db.insert(schema.loaderTxns).values({
      network: "mainnet", signature: `ta-${++n}`, programId: id, outerIndex: 0, innerIndex: -1, programDataAddress: "x", kind: "deploy",
      slot: n, failed: false, feePayer: o.by, signers: [], authorityAfter: o.by, txVersion: "0", info: {},
    });
  }
  if (o.account) {
    await saveGithubLink(
      { programId: id, verdict: "linked", reason: "linked", mode: "built", pointer: "recipe", signer: null, account: o.account,
        repo: { id: 1, fullName: `${o.account.login}/repo` }, commit: null, claim: null, authority: null, hash: null, note: null },
      new Date(Date.UTC(2026, 11, 1, 0, 0, ++n)),
    );
  }
}
const get = async (login: string) => {
  const a = await buildGithubAccount(login, async (rows) => rows.map((r) => ({ id: r.id }) as ApiProgram));
  return a && { ...a, ids: a.programs.map((p) => p.program.id).sort(), wallets: a.addresses.map((x) => x.address).sort() };
};

test("linked programs, the deployer that fits, and its other programs", { skip }, async () => {
  await program("ta-1", { by: "ta-w", account: A });
  await program("ta-2", { by: "ta-w", account: A });
  await program("ta-3", { by: "ta-w" });
  const a = await get("TEST-ACCT-A");
  assert.deepEqual([a?.login, a?.type, a?.ids, a?.wallets], [A.login, "Organization", ["ta-1", "ta-2", "ta-3"], ["ta-w"]]);
  assert.deepEqual(a?.counts, { programs: 3, live: 3, linked: 2, verified: 0 });
  assert.deepEqual(a?.addresses[0], { address: "ta-w", kind: "pda", threshold: null, members: null, vaultOf: null, linked: 2, of: 3 });
  assert.equal(a?.programs.find((p) => p.program.id === "ta-3")?.repo, null);
});

test("a wallet with half or fewer of its programs linked stays out, its programs too", { skip }, async () => {
  await program("ta-1", { by: "ta-w", account: A });
  await program("ta-2", { by: "ta-w" });
  const a = await get(A.login);
  assert.deepEqual([a?.ids, a?.wallets], [["ta-1"], []]);
});

test("a wallet that works for two accounts belongs to neither", { skip }, async () => {
  for (const id of ["ta-1", "ta-2", "ta-3"]) await program(id, { by: "ta-w", account: A });
  await program("ta-4", { by: "ta-w", account: B });
  assert.deepEqual([(await get(A.login))?.wallets, (await get(B.login))?.wallets], [[], []]);
  assert.deepEqual((await get(B.login))?.ids, ["ta-4"]);
});

test("closed programs don't count for or against a wallet, and come last", { skip }, async () => {
  await program("ta-1", { by: "ta-w", account: A });
  await program("ta-2", { by: "ta-w", closed: true });
  await program("ta-3", { by: "ta-w", closed: true });
  const a = await get(A.login);
  assert.deepEqual([a?.wallets, a?.counts.live, a?.counts.programs, a?.programs[0]?.program.id], [["ta-w"], 1, 3, "ta-1"]);
});

test("a vault and its multisig are named once on each program", { skip }, async () => {
  await program("ta-1", { by: "ta-w", authority: "ta-vault", multisig: "ta-ms", account: A });
  const a = await get(A.login);
  assert.deepEqual(a?.addresses.map((x) => [x.address, x.kind, x.vaultOf, x.threshold]).sort(), [
    ["ta-ms", "multisig", null, 2], ["ta-vault", "pda", "ta-ms", null], ["ta-w", "pda", null, null],
  ]);
  assert.deepEqual(a?.programs[0]?.by.map((b) => `${b.address} ${b.roles}`).sort(), ["ta-ms multisig", "ta-w deployed"]);
});

test("a devnet copy at the same address is not a mainnet program", { skip }, async () => {
  await program("ta-1", { by: "ta-w", account: A });
  await program("ta-2", { by: "ta-w", network: "devnet" });
  assert.deepEqual((await get(A.login))?.ids, ["ta-1"]);
});

test("an account nothing is linked to has no page", { skip }, async () => {
  await program("ta-1", { by: "ta-w" });
  assert.equal(await get(A.login), null);
});

// -- the wallet's own page says the same thing ------------------------------------

const wallet = async (address: string, network: "mainnet" | "devnet" = "mainnet") =>
  (await buildBuilderProfile(network, address, async (rows) => rows.map((r) => ({ id: r.id, closedAt: (r.facts as { closedAt?: string }).closedAt ?? null }) as ApiProgram)))?.github;

test("wallet, vault and multisig pages name the account their programs settle on", { skip }, async () => {
  await program("ta-1", { by: "ta-w", authority: "ta-vault", multisig: "ta-ms", account: A });
  for (const a of ["ta-w", "ta-vault", "ta-ms"]) assert.deepEqual(await wallet(a), [{ login: A.login, linked: 1, of: 1, belongs: true }], a);
});

test("a wallet working for two accounts shows both and belongs to neither", { skip }, async () => {
  for (const id of ["ta-1", "ta-2", "ta-3"]) await program(id, { by: "ta-w", account: A });
  await program("ta-4", { by: "ta-w", account: B });
  assert.deepEqual(await wallet("ta-w"), [
    { login: A.login, linked: 3, of: 4, belongs: false },
    { login: B.login, linked: 1, of: 4, belongs: false },
  ]);
});

test("a wallet with no linked program, or a closed one only, names nobody", { skip }, async () => {
  await program("ta-1", { by: "ta-w" });
  await program("ta-2", { by: "ta-x", account: A, closed: true });
  assert.deepEqual([await wallet("ta-w"), await wallet("ta-x")], [[], []]);
});

test("devnet pages name nobody", { skip }, async () => {
  await program("ta-1", { by: "ta-w", account: A, authority: "ta-w", network: "devnet" });
  assert.deepEqual(await wallet("ta-w", "devnet"), []);
});

test("a name somebody else took over is not shown, and still counts as an account", { skip }, async () => {
  const acc = new Map([["p1", { id: 1, login: null, type: "User", repo: "x/y" }], ["p2", { id: 2, login: "now", type: "User", repo: "now/y" }]]);
  assert.equal(accountsBehind(["p1", "p2"], acc).owner, null);
});
