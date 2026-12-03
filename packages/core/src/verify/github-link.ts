import { MAX_TX_VERSION, readProgram, type ProgramFacts, type Rpc } from "./chain.js";
import { claimIn, isKeypairOf, type ClaimKind, type ClaimMode } from "./github-claim.js";
import { Unavailable, type GithubApi, type GithubRepo } from "./github-api.js";
import { osecStatusAll, parseGithub, type OsecRecord } from "./remote.js";

// ---------------------------------------------------------------------------
// Is a program linked, both ways, to a GitHub account?
//
//   program → repo   whoever controls the program says so: they signed the
//                    verification record, or the program's security.txt names it
//   repo → program   the repo claims this exact address as its own
//
// Verification alone is not a link. Anyone can copy a public repo, deploy it at
// their own address and have it verified: 22 LayerZero template copies among
// the 90 verified programs checked on 2026-12-03 carry LayerZero's repo.
// Being IN a repo is not a link either: repos list other people's programs.
//
// "unknown" is kept apart from "not linked". A caller may drop a name on the
// second and must keep the last answer on the first.
// ---------------------------------------------------------------------------

export type LinkReason =
  | "linked"
  // not linked
  | "not-live"
  | "no-pointer"
  | "not-github"
  | "repo-gone"
  | "commit-gone"
  | "commit-not-in-repo"
  | "no-claim"
  | "mentioned-only"
  | "keypair-public"
  | "fork-of-claimant"
  | "repo-newer-than-build"
  // unknown
  | "unavailable"
  | "too-many-refs";

export interface GithubLinkCheck {
  programId: string;
  verdict: "linked" | "not-linked" | "unknown";
  reason: LinkReason;
  /** built: read at the commit that was rebuilt. declared: read as it is now. */
  mode: ClaimMode | null;
  /** how the program's controller names the repo */
  pointer: Pointer["by"] | null;
  signer: string | null;
  account: GithubRepo["owner"] | null;
  repo: { id: number; fullName: string } | null;
  commit: string | null;
  claim: { kind: ClaimKind; path: string } | null;
  /** the controller the pointer was checked against; null = immutable */
  authority: string | null;
  hash: string | null;
  note: string | null;
}

export interface Pointer {
  by: "recipe" | "recipe-last-authority" | "security.txt" | "pmp";
  url: string;
}

export interface LinkDeps {
  rpc: Rpc;
  github: GithubApi;
  records?: (programId: string) => Promise<OsecRecord[] | null>;
  /** the repo named in the program's on-chain security metadata, if any */
  pmpSource?: string | null;
  /** the last proven link. Its source is not read again while the same repo is
   *  named the same way and is at the same commit: that code can't have changed */
  previous?: PreviousLink | null;
}

export type PreviousLink = Pick<GithubLinkCheck, "mode" | "pointer" | "commit"> & { repoId: number; claim: NonNullable<GithubLinkCheck["claim"]> };

const PROGRAM_SOURCE = /(?:\.rs|\.json|(?:^|\/)Anchor\.toml|(?:^|\/)\.cargo\/config(?:\.toml)?|\.md)$/;
const MAX_FILE_BYTES = 3 * 1024 * 1024;

/** A weaker route must not talk its way past these. */
const RED_FLAGS: ReadonlySet<LinkReason> = new Set(["keypair-public", "fork-of-claimant", "repo-newer-than-build"]);

const sameRepo = (a: string, b: string): boolean => {
  const x = parseGithub(a);
  const y = parseGithub(b);
  return !!x && !!y && x.owner.toLowerCase() === y.owner.toLowerCase() && x.repo.toLowerCase() === y.repo.toLowerCase();
};

/** Builds of exactly the bytes on chain now. `is_verified` alone can describe a
 *  build from before the last upgrade. */
export function currentBuilds(records: readonly OsecRecord[], hash: string): OsecRecord[] {
  return records.filter((r) => r.executable_hash === hash && !r.is_closed);
}

/** A branch or tag name can move, so it doesn't say what was built. */
const pinned = (r: OsecRecord): boolean => /^[0-9a-f]{40}$/i.test(r.commit);

export async function checkGithubLink(programId: string, deps: LinkDeps): Promise<GithubLinkCheck> {
  const out: GithubLinkCheck = {
    programId,
    verdict: "not-linked",
    reason: "no-pointer",
    mode: null,
    pointer: null,
    signer: null,
    account: null,
    repo: null,
    commit: null,
    claim: null,
    authority: null,
    hash: null,
    note: null,
  };
  try {
    const read = await readProgram(deps.rpc, programId);
    if (!read.ok) return { ...out, reason: "not-live", note: read.problem };
    const p = read.program;
    out.authority = p.authority;
    out.hash = p.hash;

    const records = await (deps.records ?? osecStatusAll)(programId);
    if (!records) throw new Unavailable("OtterSec's API could not be reached");

    const self = [
      p.securityTxt?.sourceCode ? ({ by: "security.txt", url: p.securityTxt.sourceCode } as const) : null,
      deps.pmpSource ? ({ by: "pmp", url: deps.pmpSource } as const) : null,
    ].filter((x) => x !== null);

    // the strongest case first: rebuilt bytes, named by the controller
    const tries: { mode: ClaimMode; pointer: Pointer; build: OsecRecord | null }[] = [];
    const named: Pointer[] = [];
    const lastAuthority = p.authority === null && records.length ? await finalAuthority(deps.rpc, p) : null;
    for (const b of currentBuilds(records, p.hash)) {
      const pointer: Pointer | null =
        b.signer && p.authority !== null && b.signer === p.authority
          ? { by: "recipe", url: b.repo_url }
          : b.signer && lastAuthority !== null && b.signer === lastAuthority
            ? { by: "recipe-last-authority", url: b.repo_url }
            : (self.find((s) => sameRepo(s.url, b.repo_url)) ?? null);
      if (!pointer) continue;
      if (pinned(b)) tries.push({ mode: "built", pointer, build: b });
      // Also as the repo stands today: a squash-merged branch leaves the built
      // commit on no branch, and an unpinned recipe has no commit to read. A
      // commit smuggled in from a fork gains nothing here.
      if (pointer.by.startsWith("recipe")) named.push(pointer);
    }
    for (const pointer of named) tries.push({ mode: "declared", pointer, build: null });
    for (const s of self) tries.push({ mode: "declared", pointer: s, build: null });
    if (!tries.length) {
      const b = currentBuilds(records, p.hash)[0];
      return { ...out, note: b ? `verified from ${b.repo_url}, signed by ${b.signer ?? "nobody on record"}` : null };
    }

    // a red flag ends it; otherwise the first that links wins, else the first
    // answer, unless a later one is unknown (then nothing can be ruled out)
    let first: GithubLinkCheck | null = null;
    let unknown: GithubLinkCheck | null = null;
    for (const t of tries) {
      const r = await tryLink({ ...out, mode: t.mode, pointer: t.pointer.by, signer: t.build?.signer ?? null }, t.pointer.url, t.build, p, deps.github, deps.previous ?? null);
      if (r.verdict === "linked" || RED_FLAGS.has(r.reason)) return r;
      if (r.verdict === "unknown") unknown ??= r;
      first ??= r;
    }
    return unknown ?? first!;
  } catch (err) {
    return { ...out, verdict: "unknown", reason: "unavailable", note: err instanceof Error ? err.message : String(err) };
  }
}

async function tryLink(
  out: GithubLinkCheck,
  url: string,
  build: OsecRecord | null,
  program: ProgramFacts,
  github: GithubApi,
  previous: PreviousLink | null,
): Promise<GithubLinkCheck> {
  try {
    const gh = parseGithub(build?.repo_url ?? url);
    if (!gh) return { ...out, reason: "not-github", note: url };
    const repo = await github.repo(gh.owner, gh.repo);
    if (!repo) return { ...out, reason: "repo-gone", note: `${gh.owner}/${gh.repo}` };
    out = { ...out, repo: { id: repo.id, fullName: repo.fullName }, account: repo.owner };

    // a username given up and re-registered can hold a copy of the old repo
    if (build?.last_verified_at && Date.parse(repo.createdAt) > Date.parse(`${build.last_verified_at.replace(/Z$/, "")}Z`)) {
      return { ...out, reason: "repo-newer-than-build", note: `repo created ${repo.createdAt}, built ${build.last_verified_at}` };
    }

    const sha = await github.commit(repo.fullName, build?.commit ?? repo.defaultBranch);
    if (!sha) return { ...out, reason: "commit-gone", note: build?.commit ?? null };
    out = { ...out, commit: sha };
    const signed = out.pointer === "recipe" || out.pointer === "recipe-last-authority";
    const same = previous && previous.mode === out.mode && previous.pointer === out.pointer && previous.repoId === repo.id && previous.commit === sha;
    const found: Found = same
      ? { claim: previous.claim, keypair: null, mention: null }
      : await scan(github, repo.fullName, sha, out.programId, out.mode!, signed);
    if (found.keypair) return { ...out, claim: found.claim, reason: "keypair-public", note: found.keypair };
    if (!found.claim) return { ...out, reason: found.mention ? "mentioned-only" : "no-claim", note: found.mention };

    // asked last: for a repo with hundreds of branches it is the slow question
    if (build) {
      const owns = await github.owns(repo, sha);
      if (owns === null) return { ...out, claim: found.claim, verdict: "unknown", reason: "too-many-refs" };
      if (!owns) return { ...out, claim: found.claim, reason: "commit-not-in-repo" };
    }

    // a fork carries its parent's claims; they are the parent's, not its own
    if (repo.fork && repo.source) {
      const [o, n] = repo.source.split("/");
      const parent = await github.repo(o!, n!);
      const head = parent && (await github.commit(parent.fullName, parent.defaultBranch));
      if (parent && head && (await scan(github, parent.fullName, head, out.programId, out.mode!, signed)).claim) {
        return { ...out, claim: found.claim, reason: "fork-of-claimant", note: parent.fullName };
      }
    }
    return { ...out, claim: found.claim, verdict: "linked", reason: "linked", note: program.authority === null ? "immutable" : null };
  } catch (err) {
    return { ...out, verdict: "unknown", reason: "unavailable", note: err instanceof Error ? err.message : String(err) };
  }
}

const STRENGTH: ClaimKind[] = ["declare_id", "anchor_toml", "rust_const", "cargo_env", "idl", "readme"];

interface Found {
  claim: GithubLinkCheck["claim"];
  /** a file holding the program's own private key */
  keypair: string | null;
  mention: string | null;
}

async function scan(github: GithubApi, repo: string, sha: string, programId: string, mode: ClaimMode, signed: boolean): Promise<Found> {
  const found: Found = { claim: null, keypair: null, mention: null };
  await github.files(
    repo,
    sha,
    (path, text) => {
      if (path.endsWith(".json") && isKeypairOf(text, programId)) found.keypair ??= path;
      if (!text.includes(programId)) return;
      found.mention ??= path;
      const kind = claimIn(path, text, programId, mode, signed);
      if (kind && (!found.claim || STRENGTH.indexOf(kind) < STRENGTH.indexOf(found.claim.kind))) found.claim = { kind, path };
    },
    (path, size) => size <= MAX_FILE_BYTES && PROGRAM_SOURCE.test(path),
  );
  return found;
}

/** Who gave up the upgrade authority of an immutable program: the signer of the
 *  SetAuthority that set it to nobody. Only the newest transactions on the
 *  ProgramData account are read; null = not found there. */
async function finalAuthority(rpc: Rpc, p: ProgramFacts): Promise<string | null> {
  const LOADER = "BPFLoaderUpgradeab1e11111111111111111111111";
  type Ix = { programId?: string; parsed?: { type?: string; info?: { account?: string; authority?: string; newAuthority?: string | null } } };
  type Tx = { meta: { err: unknown; innerInstructions?: { instructions: Ix[] }[] }; transaction: { message: { instructions: Ix[] } } };
  const sigs = await rpc<{ signature: string; err: unknown }[]>("getSignaturesForAddress", [p.programData, { limit: 10 }]);
  for (const s of sigs) {
    if (s.err) continue;
    const tx = await rpc<Tx | null>("getTransaction", [s.signature, { encoding: "jsonParsed", maxSupportedTransactionVersion: MAX_TX_VERSION }]);
    const all = [...(tx?.transaction.message.instructions ?? []), ...(tx?.meta.innerInstructions ?? []).flatMap((i) => i.instructions)];
    for (const ix of all) {
      const i = ix.parsed?.info;
      if (ix.programId === LOADER && ix.parsed?.type === "setAuthority" && i?.account === p.programData && !i.newAuthority) return i.authority ?? null;
    }
  }
  return null;
}
