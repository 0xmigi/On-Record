import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { b58decode, UPGRADEABLE_LOADER, type Rpc } from "./chain.js";
import { claimIn, idlAddress, isKeypairOf } from "./github-claim.js";
import { githubApi, readTar, Unavailable, type GithubApi, type GithubRepo } from "./github-api.js";
import { checkGithubLink } from "./github-link.js";
import type { OsecRecord } from "./remote.js";

const ID = "LeanysVzERLw5qxQQW9VBFPTgJ5syVdECkvY55pbjK9";
const OTHER = "AMMyu265tkBpRW21iGQxKGLaves3gKm2JcMUqfXNSpqD";
const AUTH = "CyZRsmyaZjxDaGVxTjP39M834Qn8fmcV6QwLk5ebApeU";
const STRANGER = "6nopWptiA5bw3hDsAzDcwEcLSNcrYfbCErKmM14QZS31";
const SHA = "afcefdd239fd8b7a7e9db41a98af2e32c33a25c5";

// -- what counts as a claim -----------------------------------------------------

test("declare_id claims, in every form seen on chain", () => {
  const lib = "programs/x/src/lib.rs";
  assert.equal(claimIn(lib, `declare_id!("${ID}");`, ID, "built"), "declare_id");
  assert.equal(claimIn(lib, `declare_id!(\n  Pubkey::new_from_array(program_id_from_env!("X", "${ID}"))\n);`, ID, "built"), "declare_id");
  assert.equal(claimIn(lib, `sanctum_macros::declare_program_keys!(\n "${ID}",\n [])`, ID, "built"), "declare_id");
  assert.equal(claimIn("src/consts.rs", `pub const ID: Pubkey = pubkey!("${ID}");`, ID, "built"), "rust_const");
  assert.equal(claimIn("src/program_id.rs", `pub const PROGRAM_ID:Pubkey = pubkey!("${ID}");`, ID, "built"), "rust_const");
});

test("another program's address in the code is not a claim", () => {
  assert.equal(claimIn("src/lib.rs", `pub const JUPITER_PROGRAM_ID: Pubkey = pubkey!("${ID}");`, ID, "built"), null);
  assert.equal(claimIn("src/lib.rs", `declare_id!("${OTHER}");\nconst X: &str = "${ID}";`, ID, "built"), null);
  assert.equal(claimIn("src/lib.rs", `// declare_id!("${ID}");`, ID, "built"), null);
  assert.equal(claimIn("src/lib.rs", `/* declare_id!("${ID}"); */`, ID, "built"), null);
  assert.equal(claimIn("tests/mocks/lib.rs", `declare_id!("${ID}");`, ID, "built"), null);
  assert.equal(claimIn("README.md", ID, ID, "built"), null);
});

test("without a rebuild only a crate root or Anchor.toml claims", () => {
  assert.equal(claimIn("programs/x/src/lib.rs", `declare_id!("${ID}");`, ID, "declared"), "declare_id");
  assert.equal(claimIn("programs/x/src/ids.rs", `declare_id!("${ID}");`, ID, "declared"), null);
  assert.equal(claimIn("src/consts.rs", `pub const ID: Pubkey = pubkey!("${ID}");`, ID, "declared"), null);
  assert.equal(claimIn("idl/x.json", JSON.stringify({ address: ID, instructions: [] }), ID, "declared"), null);
});

test("Anchor.toml: a program's own section, not test accounts", () => {
  assert.equal(claimIn("Anchor.toml", `[programs.mainnet]\nx = "${ID}"`, ID, "declared"), "anchor_toml");
  assert.equal(claimIn("Anchor.toml", `[programs.localnet]\nx = { address = "${ID}" }`, ID, "declared"), "anchor_toml");
  assert.equal(claimIn("Anchor.toml", `[programs.mainnet]\n# x = "${ID}"`, ID, "declared"), null);
  assert.equal(claimIn("Anchor.toml", `[programs.mainnet]\ny = "${OTHER}"\n[[test.genesis]]\naddress = "${ID}"`, ID, "declared"), null);
  assert.equal(claimIn("Anchor.toml", `[scripts]\nx = "deploy ${ID}"`, ID, "declared"), null);
});

test("interface files name the program they describe", () => {
  assert.equal(idlAddress(JSON.stringify({ kind: "rootNode", program: { publicKey: ID } })), ID);
  assert.equal(idlAddress(JSON.stringify({ address: ID, instructions: [] })), ID);
  assert.equal(idlAddress(JSON.stringify({ metadata: { address: ID }, instructions: [] })), ID);
  assert.equal(idlAddress(JSON.stringify({ address: ID })), null);
  assert.equal(idlAddress("{"), null);
});

test("a build's own address setting claims", () => {
  assert.equal(claimIn(".cargo/config.toml", `[env]\nOFT_ID = "${ID}"`, ID, "built"), "cargo_env");
  assert.equal(claimIn(".cargo/config.toml", `[env]\nOFT_ID = "${ID}"`, ID, "declared"), null);
});

test("a published keypair is recognised by its public half", () => {
  const key = [...new Array<number>(32).fill(7), ...b58decode(ID)];
  assert.equal(isKeypairOf(JSON.stringify(key), ID), true);
  assert.equal(isKeypairOf(JSON.stringify(key), OTHER), false);
  assert.equal(isKeypairOf("[1,2,3]", ID), false);
});

// -- the archive reader -----------------------------------------------------------

function tarEntry(path: string, body: string, type = "0"): Buffer {
  const h = Buffer.alloc(512);
  h.write(path, 0);
  h.write(Buffer.byteLength(body).toString(8).padStart(11, "0"), 124);
  h.write(type, 156);
  const b = Buffer.alloc(Math.ceil(Buffer.byteLength(body) / 512) * 512);
  b.write(body);
  return Buffer.concat([h, b]);
}

test("the archive reader handles long names, skips and odd chunking", async () => {
  const long = `${"d/".repeat(80)}lib.rs`;
  const tar = Buffer.concat([
    tarEntry("pax_global_header", "19 comment=abcdef0\n", "g"),
    tarEntry("top/skip.bin", "x".repeat(2000)),
    tarEntry("PaxHeader", `${long.length + 14} path=top/${long}\n`, "x"),
    tarEntry("top/short", "hello"),
    tarEntry("top/last.rs", "y".repeat(513)),
    Buffer.alloc(1024),
  ]);
  for (const size of [1, 7, 512, 100_000]) {
    const seen: [string, number][] = [];
    async function* chunks(): AsyncGenerator<Buffer> {
      for (let i = 0; i < tar.length; i += size) yield tar.subarray(i, i + size);
    }
    await readTar(chunks(), (p, t) => seen.push([p, t.length]), (p) => p.endsWith(".rs"));
    assert.deepEqual(seen, [[long, 5], ["last.rs", 513]]);
  }
});

// -- the whole check ------------------------------------------------------------

const ELF = Buffer.from("not really a program");
const HASH = createHash("sha256").update(ELF).digest("hex");
const PD = Buffer.from(b58decode(OTHER));

function chain(authority: string | null): Rpc {
  return (async (method: string, params: unknown[]) => {
    if (method === "getBlockTime") return null;
    if (method === "getSignaturesForAddress") return [];
    assert.equal(method, "getAccountInfo");
    const program = params[0] === ID;
    const data = program
      ? Buffer.concat([Buffer.from([2, 0, 0, 0]), PD])
      : Buffer.concat([Buffer.alloc(12), Buffer.from([authority ? 1 : 0]), authority ? Buffer.from(b58decode(authority)) : Buffer.alloc(32), ELF]);
    return { value: { owner: UPGRADEABLE_LOADER, executable: program, data: [data.toString("base64"), "base64"] } };
  }) as Rpc;
}

const REPO: GithubRepo = {
  id: 1,
  fullName: "Seinarukiro2/lean-token",
  fork: false,
  source: null,
  defaultBranch: "main",
  createdAt: "2026-11-30T16:06:22Z",
  owner: { id: 2, login: "Seinarukiro2", type: "User" },
};

function github(files: Record<string, string>, over: Partial<GithubApi> & { repoIs?: Partial<GithubRepo> | null } = {}): GithubApi {
  return {
    repo: async () => (over.repoIs === null ? null : { ...REPO, ...over.repoIs }),
    commit: async () => SHA,
    owns: async () => true,
    files: async (_r, _s, visit, wanted) => {
      for (const [p, t] of Object.entries(files)) if (wanted(p, t.length)) visit(p, t);
    },
    ...over,
  };
}

const record = (over: Partial<OsecRecord> = {}): OsecRecord => ({
  signer: AUTH,
  is_verified: true,
  on_chain_hash: HASH,
  executable_hash: HASH,
  repo_url: `https://github.com/Seinarukiro2/lean-token/tree/${SHA}`,
  commit: SHA,
  last_verified_at: "2026-12-01T20:29:12.010603",
  ...over,
});

const CLAIMS = { "src/lib.rs": `declare_id!("${ID}");` };
const run = (gh: GithubApi, recs: OsecRecord[] | null = [record()], authority: string | null = AUTH, pmpSource: string | null = null) =>
  checkGithubLink(ID, { rpc: chain(authority), github: gh, records: async () => recs, pmpSource });

test("signed by the controller, claimed by the repo: linked", async () => {
  const r = await run(github(CLAIMS));
  assert.deepEqual([r.verdict, r.mode, r.pointer, r.account?.login], ["linked", "built", "recipe", "Seinarukiro2"]);
});

test("a README names the address: enough with a rebuild the controller signed for", async () => {
  const gh = github({ "README.md": `Program: ${ID}`, "src/lib.rs": "fn main() {}" });
  assert.deepEqual([(await run(gh)).verdict, (await run(gh)).claim?.kind], ["linked", "readme"]);
  // not signed by the controller, only named by the program's own metadata
  const named = await run(gh, [record({ signer: STRANGER })], AUTH, "https://github.com/Seinarukiro2/lean-token");
  assert.deepEqual([named.verdict, named.reason], ["not-linked", "mentioned-only"]);
  // not a rebuild of today's bytes
  assert.equal((await run(gh, [record({ executable_hash: "f".repeat(64) })])).verdict, "not-linked");
  // the code's own claim is the one reported when both are there
  assert.equal((await run(github({ "README.md": ID, ...CLAIMS }))).claim?.kind, "declare_id");
});

test("a verified copy of someone's template is not linked to them", async () => {
  const r = await run(github({ "src/lib.rs": `declare_id!("${OTHER}");` }));
  assert.deepEqual([r.verdict, r.reason], ["not-linked", "no-claim"]);
});

test("a recipe signed by someone who doesn't control the program is ignored", async () => {
  const r = await run(github(CLAIMS), [record({ signer: STRANGER })]);
  assert.deepEqual([r.verdict, r.reason], ["not-linked", "no-pointer"]);
});

test("unless the program itself names that repo", async () => {
  const r = await run(github(CLAIMS), [record({ signer: STRANGER })], AUTH, "https://github.com/seinarukiro2/Lean-Token");
  assert.deepEqual([r.verdict, r.mode, r.pointer], ["linked", "built", "pmp"]);
});

test("a build of an earlier version says nothing about today's bytes", async () => {
  const r = await run(github(CLAIMS), [record({ executable_hash: "f".repeat(64) })]);
  assert.deepEqual([r.verdict, r.reason], ["not-linked", "no-pointer"]);
});

test("a branch name pins nothing, so only the repo's own current claim counts", async () => {
  const idl = { "idl/x.json": JSON.stringify({ address: ID, instructions: [] }) };
  assert.equal((await run(github(idl))).verdict, "linked");
  assert.equal((await run(github(idl), [record({ commit: "main" })])).reason, "mentioned-only");
  const r = await run(github(CLAIMS), [record({ commit: "main" })]);
  assert.deepEqual([r.verdict, r.mode, r.pointer], ["linked", "declared", "recipe"]);
});

const PINNED_ONLY: Partial<GithubApi> = {
  commit: async (_r, ref) => (ref === SHA ? SHA : "b".repeat(40)),
  owns: async () => false,
};

test("a commit that only exists in a fork is refused", async () => {
  const gh = github(CLAIMS, {
    ...PINNED_ONLY,
    files: async (_r, sha, visit) => visit("src/lib.rs", `declare_id!("${sha === SHA ? ID : OTHER}");`),
  });
  const r = await run(gh);
  assert.deepEqual([r.verdict, r.reason], ["not-linked", "commit-not-in-repo"]);
});

test("a squash-merged commit still links when the repo claims the address today", async () => {
  const r = await run(github(CLAIMS, PINNED_ONLY));
  assert.deepEqual([r.verdict, r.mode], ["linked", "declared"]);
});

test("a published program keypair is refused", async () => {
  const key = JSON.stringify([...new Array<number>(32).fill(7), ...b58decode(ID)]);
  const r = await run(github({ ...CLAIMS, "target/deploy/x-keypair.json": key }));
  assert.deepEqual([r.verdict, r.reason], ["not-linked", "keypair-public"]);
});

test("a fork whose parent claims the address is refused", async () => {
  const r = await run(github(CLAIMS, { repoIs: { fork: true, source: "real/owner" } }));
  assert.equal(r.reason, "fork-of-claimant");
});

test("a repo created after the build is refused", async () => {
  const r = await run(github(CLAIMS, { repoIs: { createdAt: "2026-12-02T00:00:00Z" } }));
  assert.equal(r.reason, "repo-newer-than-build");
});

test("outages are unknown, never not-linked", async () => {
  const down = async (): Promise<never> => {
    throw new Unavailable("down");
  };
  assert.equal((await run(github(CLAIMS, { repo: down }))).verdict, "unknown");
  assert.equal((await run(github(CLAIMS, { files: down }))).verdict, "unknown");
  assert.equal((await run(github(CLAIMS), null)).verdict, "unknown");
  const idl = { "idl/x.json": JSON.stringify({ address: ID, instructions: [] }) };
  assert.equal((await run(github(idl, { owns: async () => null }))).verdict, "unknown");
});

test("a deleted repo is not linked", async () => {
  assert.equal((await run(github(CLAIMS, { repoIs: null }))).reason, "repo-gone");
});

test("no verification: a named repo that claims the address still links", async () => {
  const r = await run(github(CLAIMS), [], AUTH, "https://github.com/Seinarukiro2/lean-token");
  assert.deepEqual([r.verdict, r.mode], ["linked", "declared"]);
});


test("a recheck reads the source again only when something about it changed", async () => {
  let reads = 0;
  const gh = github(CLAIMS, {
    files: async (_r, _s, visit) => {
      reads++;
      visit("src/lib.rs", CLAIMS["src/lib.rs"]);
    },
  });
  const check = (previous: Parameters<typeof checkGithubLink>[1]["previous"]) =>
    checkGithubLink(ID, { rpc: chain(AUTH), github: gh, records: async () => [record()], previous });
  const claim = { kind: "declare_id", path: "src/lib.rs" } as const;
  const last = { mode: "built", pointer: "recipe", commit: SHA, repoId: 1, claim } as const;
  assert.deepEqual([(await check(last)).verdict, reads], ["linked", 0]);
  for (const changed of [{ commit: "0".repeat(40) }, { repoId: 9 }, { mode: "declared" }, { pointer: "pmp" }] as const) {
    reads = 0;
    assert.deepEqual([(await check({ ...last, ...changed })).verdict, reads], ["linked", 1]);
  }
  // everything else is still asked: a controller who no longer signed for it
  const gone = await checkGithubLink(ID, { rpc: chain(STRANGER), github: gh, records: async () => [record()], previous: last });
  assert.equal(gone.verdict, "not-linked");
});

test("a download that drops halfway is an outage, not a crash", async () => {
  const real = globalThis.fetch;
  globalThis.fetch = (async () =>
    new Response(new ReadableStream({ start: (c) => { c.enqueue(new Uint8Array([0x1f, 0x8b, 8, 0, 0, 0, 0, 0, 0, 0])); setTimeout(() => c.error(new Error("dropped")), 5); } }))) as typeof fetch;
  try {
    await assert.rejects(githubApi("t").files("a/b", SHA, () => {}, () => true), Unavailable);
  } finally {
    globalThis.fetch = real;
  }
});
