// ---------------------------------------------------------------------------
// On Record's verification verdict, in OtterSec's response shape.
//
// Explorers show a "verified" badge from one call to
// GET verify.osec.io/status/<id>. This answers the same nine keys in the same
// order and formats, so an explorer can read On Record with the code it already
// has, plus a few fields saying how the rebuild was done and where to check it.
//
// is_verified is decided on every read: true only while the program's current
// hash equals a hash On Record rebuilt byte for byte. An upgrade flips it to
// false until a new rebuild matches, the same rule the orange badge uses. The
// message names the method, never a bare "verified".
//
// Pure: no database, no network. routes/verify.ts supplies the rows.
// ---------------------------------------------------------------------------

/** One matched rebuild (a row of the rebuilds table). */
export interface RebuildRow {
  hash: string;
  repo: string;
  commit: string;
  machine: string;
  solanaVersion: string;
  platformTools: string | null;
  source: string;
  buildLog: string;
  rebuiltAt: Date;
}

/** What On Record knows about the program right now. null = not on record. */
export interface ProgramNow {
  /** current deployed hash, trailing padding stripped; null if never read */
  hash: string | null;
  /** upgrade authority removed */
  frozen: boolean;
  closed: boolean;
}

/** OtterSec's /status body, key for key. */
export interface OsecStatus {
  is_verified: boolean;
  message: string;
  on_chain_hash: string;
  executable_hash: string;
  repo_url: string;
  commit: string;
  last_verified_at: string | null;
  is_frozen: boolean;
  is_closed: boolean;
}

export type Machine = "linux" | "mac-arm" | "mac-intel";

export interface OnRecordStatus extends OsecStatus {
  verifier: "on-record";
  /** the kind of machine that built it */
  machine: Machine | null;
  /** the Solana / Agave release whose cargo-build-sbf built it */
  solana_version: string | null;
  platform_tools: string | null;
  /** the public GitHub Actions job that built it */
  build_log: string | null;
  /** the rebuild on On Record: both fingerprints side by side, every attempt */
  proof_url: string | null;
  /** where repo + commit came from */
  source: "recipe" | "security.txt" | null;
}

export const MESSAGES = {
  verified: "Verified by On Record: rebuilt from public source, byte for byte",
  changed: "On chain program changed since On Record's rebuild",
  closed: "On chain program closed",
  unread: "On chain program could not be read",
  none: "On chain program not rebuilt by On Record",
} as const;

const SITE = "https://on-record.azuolas.xyz";

const MACHINES: Record<string, Machine> = {
  "ubuntu-latest": "linux",
  "macos-15": "mac-arm",
  "macos-15-intel": "mac-intel",
};

/** OtterSec's timestamp format: UTC with no zone suffix, microseconds
 *  ("2026-06-04T03:10:01.260080"). */
export function osecTime(d: Date): string {
  return d.toISOString().replace(/Z$/, "000");
}

/** repo_url the way OtterSec writes it: the tree at the built commit. */
function treeUrl(repo: string, commit: string): string {
  const base = repo.replace(/\.git$/i, "").replace(/\/+$/, "");
  return commit ? `${base}/tree/${commit}` : base;
}

export function onRecordStatus(programId: string, rebuilds: RebuildRow[], now: ProgramNow | null): OnRecordStatus {
  const current = now?.hash ?? "";
  const closed = now?.closed ?? false;
  const frozen = now?.frozen ?? false;

  const match = !closed && current ? rebuilds.find((r) => r.hash === current) : undefined;
  // with no match, the newest rebuild says what was built and when
  const shown = match ?? [...rebuilds].sort((a, b) => b.rebuiltAt.getTime() - a.rebuiltAt.getTime())[0];

  if (!shown) {
    return {
      is_verified: false,
      message: MESSAGES.none,
      on_chain_hash: current,
      executable_hash: "",
      repo_url: "",
      commit: "",
      last_verified_at: null,
      is_frozen: frozen,
      is_closed: closed,
      verifier: "on-record",
      machine: null,
      solana_version: null,
      platform_tools: null,
      build_log: null,
      proof_url: null,
      source: null,
    };
  }

  return {
    is_verified: Boolean(match),
    message: match ? MESSAGES.verified : closed ? MESSAGES.closed : current ? MESSAGES.changed : MESSAGES.unread,
    on_chain_hash: current,
    executable_hash: shown.hash,
    repo_url: treeUrl(shown.repo, shown.commit),
    commit: shown.commit,
    last_verified_at: osecTime(shown.rebuiltAt),
    is_frozen: frozen,
    is_closed: closed,
    verifier: "on-record",
    machine: MACHINES[shown.machine] ?? null,
    solana_version: shown.solanaVersion,
    platform_tools: shown.platformTools,
    build_log: shown.buildLog,
    proof_url: `${SITE}/p/${programId}/rebuild`,
    source: shown.source === "recipe" || shown.source === "security.txt" ? shown.source : null,
  };
}
