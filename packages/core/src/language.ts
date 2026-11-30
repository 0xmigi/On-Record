// ---------------------------------------------------------------------------
// The language a custom-toolchain program was written in, and how we know.
//
// The binary can say a program wasn't built by Rust/LLVM (framework "custom",
// profile.ts builtOutsideLlvm) but not what built it: Lean via lean-svm, C and
// hand-written sBPF assembly all leave the same minimal ELF. So the language is
// only ever stated from evidence outside the binary, and the evidence is named:
//
//   verified  OtterSec rebuilt a version of the program from a repo that is a
//             Lean project at that commit (it has a lean-toolchain file).
//             Checked live, so anything verified with Lean Verify gets it.
//   authors   the team's own published deploy list names this address as a
//             build of their source repo. Listed by hand below, with the file.
//   source    the program's security.txt names a repo whose program is written
//             in the language. Listed by hand below.
//
// No evidence, no language. Written to subjects.facts.language by the sweep in
// apps/ingest/src/language.ts; a Lean fact turns framework "custom" into "lean"
// in the serializer and on the stats page.
// Method and counts: research/verify-images/lean-count.md (30 Nov 2026).
// ---------------------------------------------------------------------------

export type LanguageEvidence = "verified" | "authors" | "source";

export interface ProgramLanguage {
  language: "Lean" | "C";
  evidence: LanguageEvidence;
  /** one sentence: where the claim comes from */
  detail: string;
  /** the page that shows it */
  href: string;
}

export interface LanguageFact extends ProgramLanguage {
  checkedAt: string;
}

const PERCOLATOR_CLI = "https://github.com/aeyakovenko/percolator-cli";
const percolator = (round: string, commit: string, file: string): ProgramLanguage => ({
  language: "Lean",
  evidence: "authors",
  detail: `toly's percolator-cli lists this address as a ${round} mainnet build of percolator-lean @ ${commit}, a Lean 4 project compiled to sBPF by lean-svm.`,
  href: `${PERCOLATOR_CLI}/blob/master/${file}`,
});
const VAM: ProgramLanguage = {
  language: "C",
  evidence: "source",
  detail: "Its security.txt names bji/vote-account-manager, whose program is C (program/entrypoint.c).",
  href: "https://github.com/bji/vote-account-manager",
};

/** Programs whose language rests on a published list or a declared repo,
 *  checked by hand. Each entry names the file that says so. */
export const KNOWN_LANGUAGES: Record<string, ProgramLanguage> = {
  // percolator rounds 1–2 (lean-mainnet.json)
  GVV4HCAohuWDTXRHUYLpFECvTUhCUF2qys36vQKtYJsm: percolator("round 1–2", "bb54ac6", "lean-mainnet.json"),
  EFLgSpuiyXxHJHFAWCZtmzdcTXeHguiMSUyRHN3z3FDR: percolator("round 1–2", "bb54ac6", "lean-mainnet.json"),
  B4v96XfX4df9NtPbHjYsLTYkrjccGqWt4nsgyPpJbCSN: percolator("round 1–2", "bb54ac6", "lean-mainnet.json"),
  // round 3 (lean-mainnet-r3.json)
  "6NeT5VYzF2DAj8RcUJtLfgv21CR8WiehNpABFV1t4M3Q": percolator("round 3", "a31a1f8", "lean-mainnet-r3.json"),
  D8V9aNXEPjgan1Kz4wjYrW5UJZzJWsGYsVJpa6NPtEMw: percolator("round 3", "a31a1f8", "lean-mainnet-r3.json"),
  // round 4 (lean-mainnet-r4.json; the oracle-AMM matcher is its own commit)
  EUj4Jj8SY3MpkboazJWLeUMmZjCAwwaUhkAGXZQNfLnB: percolator("round 4", "9431d62", "lean-mainnet-r4.json"),
  CH9WNijiS9p6bKfSEgpHXujAJuxUJ29rgynZuZst9Utv: percolator("round 4", "9431d62", "lean-mainnet-r4.json"),
  BTJX41YamU8Y74FCcUGMGbjxwamrc2artBUvViF9Tyoz: percolator("round 4", "9431d62", "lean-mainnet-r4.json"),
  D9P5AejHuUh2ztuiGsey4qdBiUnMYwYN3SrGDr1ZAgo7: percolator("round 4", "b8cca72", "lean-mainnet-r4.json"),
  // Vote Account Manager (security.txt)
  vamp1eWV3zyWNiRwC7rdiBznrN8nB8ML8uXGk2kg7cU: VAM,
  vamp2RmRDCj5ZW8rGzU1vKh3NCudJcbW8M8ey7q1CXn: VAM,
  vamp3Jyj9n21AtKc81Q88Lt5k31BWbdbZKW5MvpuTkw: VAM,
  vamp3angna1CBRcV6KqoxyaYw3mPybHEeoPLtmpS99N: VAM,
  "5FsJ6iw2RHZvUQQMijmvu5JQu7uDw3LQKnH5ZDzqYf58": VAM,
};

/** owner/repo of a GitHub URL, tolerating /tree/<ref> and .git */
function githubRepo(url: string): string | null {
  const m = url.match(/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?(?:[/?#]|$)/i);
  return m ? `${m[1]}/${m[2]}` : null;
}

/** The Lean version a repo pins at a commit ("4.36.0"), or null when it isn't
 *  a Lean project there. undefined = GitHub couldn't be asked (not a verdict). */
export async function leanToolchainAt(repoUrl: string, commit: string): Promise<string | null | undefined> {
  const repo = githubRepo(repoUrl);
  if (!repo || !/^[0-9a-f]{7,40}$/i.test(commit)) return null;
  try {
    const res = await fetch(`https://raw.githubusercontent.com/${repo}/${commit}/lean-toolchain`, {
      signal: AbortSignal.timeout(8000),
      headers: { "user-agent": "on-record (+https://solanaprograms.dev)" },
    });
    if (res.status === 404) return null;
    if (!res.ok) return undefined;
    const text = (await res.text()).trim();
    // "leanprover/lean4:v4.36.0"
    const m = text.match(/^leanprover\/lean4:v?(\S+)$/);
    return m ? m[1] : null;
  } catch {
    return undefined;
  }
}

/**
 * The language with its evidence, or null when nothing outside the binary
 * says. `verifiedBuild` is the repo and commit of a build OtterSec matched for
 * this program (any version). undefined = GitHub couldn't be asked: keep
 * whatever was known before.
 */
export async function readLanguage(
  id: string,
  verifiedBuild: { repoUrl?: string | null; commit?: string | null } | null,
): Promise<ProgramLanguage | null | undefined> {
  if (verifiedBuild?.repoUrl && verifiedBuild.commit) {
    const version = await leanToolchainAt(verifiedBuild.repoUrl, verifiedBuild.commit);
    if (version === undefined) return undefined;
    if (version) {
      const repo = githubRepo(verifiedBuild.repoUrl)!;
      return {
        language: "Lean",
        evidence: "verified",
        detail: `OtterSec rebuilt this program from ${repo} @ ${verifiedBuild.commit.slice(0, 7)}, a Lean project (lean-toolchain: Lean ${version}).`,
        href: `https://github.com/${repo}/tree/${verifiedBuild.commit}`,
      };
    }
  }
  return KNOWN_LANGUAGES[id] ?? null;
}
