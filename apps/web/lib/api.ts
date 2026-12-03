// Typed fetch helpers for the On Record backend API.
// Every helper catches network/parse failures and returns a safe empty
// fallback so pages render a designed empty state instead of crashing.

const API_BASE = process.env.API_URL ?? "http://localhost:3001";
// a production build with no API_URL would silently render an empty site
// against localhost — fail loudly instead (surfaces via the error boundary)
const API_MISCONFIGURED = !process.env.API_URL && process.env.NODE_ENV === "production";

export type Network = "mainnet" | "devnet";
export type Band = "clone" | "variant" | "novel";
// Mirrors the backend Category enum (packages/enrich categorize.ts) — only add
// values here once the classifier can actually produce them.
export type Category =
  | "dex"
  | "perps"
  | "lending"
  | "staking"
  | "launchpad"
  | "bridge"
  | "oracle"
  | "nft"
  | "governance"
  | "airdrop"
  | "token"
  | "infra"
  | "defi"
  | "unknown";
export type AuthorityClass = "none" | "squads" | "program" | "hot_wallet" | null;
/** "quasar" only ever comes from source — its binary reads as Pinocchio. */
/** "custom" = an ELF Solana's Rust/LLVM toolchain didn't lay out (lean-svm, C, sBPF assembly). */
/** "lean" = a custom-toolchain program with evidence it was written in Lean (`language`). */
export type Framework = "anchor" | "pinocchio" | "native" | "quasar" | "lean" | "custom" | "unknown";

/** The language of a custom-toolchain program and the evidence for it
 *  (packages/core/src/language.ts). Never read off the binary. */
export interface ProgramLanguage {
  language: "Lean" | "C";
  /** verified = OtterSec rebuilt it from a Lean repo · authors = their own
   *  deploy list names it · source = its declared repo is in that language */
  evidence: "verified" | "authors" | "source";
  detail: string;
  href: string;
  checkedAt?: string;
}

/** Which Anchor line built the binary — only as finely as the bytes prove it
 *  (packages/core/src/profile.ts). */
export type AnchorLine = "0.x" | "0.x-1.x" | "2.x";
export interface AnchorBuild {
  line: AnchorLine;
  confidence: "high" | "medium";
  evidence: string[];
}

/** "48h" is the web's own: the API has no such window (unknown keys fall back
 *  to 24h), so fetchRadar assembles it from the week — see fetchRadar48h. */
export type RadarWindow = "today" | "48h" | "week" | "month" | "all";
export type RadarType = "deploy" | "upgrade";

/** A radar row / program summary. */
export interface ApiProgram {
  id: string; // programId (base58)
  network: Network;
  name: string | null; // set only if identified
  deployedSlot: number | null;
  deployedAt: string | null; // ISO
  lastEventAt: string | null; // ISO
  band: Band;
  noveltyScore: number; // 0..1
  category: Category;
  sizeBytes: number | null;
  instructionCount: number | null;
  idlPresent: boolean;
  idlSource: "pmp" | "anchor-legacy" | null; // where the IDL was published
  logoUrl: string | null; // developer-declared logo (on-chain metadata)
  authorityClass: AuthorityClass;
  deployerFundingSource: string | null; // known entity label (e.g. "Coinbase"), else null
  funderAddress: string | null; // the wallet that funded the deployer (traced)
  fundingAmountSol: number | null;
  deployCostSol: number | null; // rent-exempt SOL locked by the deploy
  earlySigners: number | null;
  verified: boolean;
  bucketId: string | null;
  /** crate the binary leaked — the source family, which survives the
   *  recompiles that push each redeploy into its own copy bucket */
  crate: string | null;
  clusterSize: number | null; // members in its clone cluster, if any
  deployType: RadarType; // "deploy" = new program id, "upgrade" = existing program changed
  firstDeployAt: string | null; // ISO — the ORIGINAL deploy (deployedAt is the latest)
  /** launched with an older loader in a block Solana holds no date for */
  launchUndated?: boolean;
  upgradeCount: number; // successful upgrade instructions after the original deploy
  /** upgradeCount is a floor (loader record not fully read) — render as "N+" */
  upgradeCountTruncated?: boolean;
  // identity recovered from the program binary (the de-opaquer)
  /** a declared repo that answered when the API last checked it */
  repoUrl: string | null;
  /** the declared repo when it 404s — a real disclosure fact, but never a link */
  repoUrlDeclared: string | null;
  social: string | null; // x.com / twitter
  website: string | null;
  /** a security.txt in the binary, or a PMP security account with a contact
   *  or a policy in it */
  hasSecurityTxt: boolean;
  /** where it was found — older API builds omit this */
  securityTxtSource?: "binary" | "pmp" | "both" | null;
  // lifecycle — closed = ProgramData deallocated (rent reclaimed). Detected by
  // absence, not the close tx, so it's an honest "detected closed".
  closedAt: string | null;
  closed: boolean;
  // structured program profile (ELF-parsed)
  framework: Framework | null;
  /** binary = read off the ELF · source = the program's repo says so, because
   *  the binary cannot (older API builds omit this) */
  frameworkSource?: "binary" | "source" | "evidence" | null;
  anchor: AnchorBuild | null;
  capabilities: string[];
  integrations: string[];
  syscallCount: number | null;
  // fuzzy lineage — nearest known program by code similarity
  nearest: {
    name: string | null;
    id: string | null;
    similarity: number; // 0..1
    isReference: boolean; // true = a famous protocol, false = a peer deploy
    deployedAt: string | null; // neighbor's first deploy — for before/after-this direction
    /** ISO close time, null while open. Optional: an API deployed before this
     *  field existed omits it, and an unmarked row must then read as "unknown",
     *  never as "live". */
    closedAt?: string | null;
    peersWithin5: number | null; // distinct programs within 5 pts — high = generic crowd
    runnerUpSimilarity: number | null; // 2nd-nearest similarity (0..1) — gap = standout
    /** set by the API when this match can't carry a name: "crowd" = many
     *  programs equally close, "size" = too far apart in size to share code.
     *  Never render a weak match as a fork or a source (core/lineage.ts). */
    weak: "crowd" | "size" | null;
  } | null;
  // exact lineage — byte-identical to a verified build of a known program
  codeMatch: {
    programId: string; // the original (verified) program
    repository: string;
    trusted: boolean;
  } | null;
  // devnet→mainnet lineage — seen incubating on devnet before its mainnet debut
  incubation: {
    devnetProgramId: string | null; // the devnet program it was sighted as
    firstDevnetAt: string; // ISO — first devnet sighting
    incubationDays: number; // devnet→mainnet gap, days
    devnetIterations: number; // devnet deploys BEFORE the mainnet debut (pre-launch effort)
    devnetDeploysTotal?: number; // lifetime devnet deploys (incl. post-launch staging)
    lastDevnetAt?: string | null; // ISO — last devnet deploy/upgrade
    matchedOn: "sha256" | "tlsh" | "authority" | "program_id";
  } | null;
  // The same program id on the OTHER cluster, probed directly. null = never
  // probed (unknown), which is NOT `present: false` (probed, nothing there).
  // On a mainnet subject this is ongoing devnet staging; on a devnet subject a
  // live mainnet counterpart means the row should have been promoted.
  counterpart: {
    network: "mainnet" | "devnet";
    present: boolean;
    alive: boolean | null; // false = present but closed there
    sizeBytes: number | null; // differs when the clusters run different builds
    deployedSlot: number | null;
    deployedAt: string | null; // ISO
    authority: string | null;
    authorityClass: "none" | "squads" | "program" | "hot_wallet" | null;
    checkedAt: string; // ISO — presence is a fact with a timestamp
  } | null;
  // Squads governance decoded from the deploy tx
  multisig: {
    address: string;
    version: "v4" | "v3";
    threshold: number | null; // null = detected but not decodable (v3 legacy)
    members: number | null;
  } | null;
  // sampled on-chain activity (hourly tx buckets; radar 48h, dossier 7d)
  activity: { t: number; c: number }[] | null;
  momentum: { txns24h: number; growth: number | null; txns24hTruncated?: boolean } | null;
  // interest-rank breakdown — drives the "why is this here" line; components
  // are weight-scaled contributions (absent on rows scored before it shipped)
  interest: {
    score: number;
    components: Record<string, number>;
    penalty: number;
    sizePrior?: number;
  } | null;
}

export interface ApiRawEvent {
  id: string;
  network: Network;
  type: "deploy" | "upgrade" | "set_authority" | "close";
  signature: string;
  slot: number;
  blockTime: string | null;
  programId: string;
  authorityBefore: string | null;
  authorityAfter: string | null;
  sha256After: string | null;
}

export interface ApiNeighbor {
  programId: string;
  distance: number;
  name: string | null;
}

/** The developer's own security.txt declaration, embedded in the program
 *  binary (Neodyme standard). Verbatim fields — nothing inferred. */
export interface SecurityTxt {
  name?: string;
  project_url?: string;
  contacts?: string;
  policy?: string;
  preferred_languages?: string;
  source_code?: string;
  source_revision?: string;
  source_release?: string;
  encryption?: string;
  auditors?: string;
  acknowledgements?: string;
  expiry?: string;
}

/** The same declaration published in a Program Metadata account (seed
 *  "security") instead of the binary. Free JSON upstream — the API folds it
 *  onto the security.txt field names and keeps the rest as `extra`. */
export interface PmpSecurityTxt {
  fields: SecurityTxt;
  extra: { key: string; value: string }[];
  counts: boolean;
}

/** Why a framework was read from source: the crate in the program's repo that
 *  declares its address, and what that crate depends on. */
export interface SourceFrameworkFact {
  framework: "quasar" | null;
  verdict: "quasar" | "mixed" | "none" | "no-hits";
  repo: string;
  repoFrom: "declared" | "linked" | "pmp-security";
  crates: { manifest: string; framework: string }[];
  checkedAt: string;
}

/** A source repo recovered by searching public code for the program id. */
export interface RepoLink {
  repo: string; // owner/name
  repoUrl: string;
  /** declared = the repo compiles to this address; crate-path = it carries the
   *  crate directory the binary leaked */
  method: "declared" | "crate-path";
  crateConfirmed: boolean;
  matchedPaths: string[];
  matchCount: number;
  otherCandidates: number;
  queriedAt: string;
}

export interface ApiProgramDetail extends ApiProgram {
  authority: string | null;
  /** fee payer of the first deploy — the way into that wallet's profile.
   *  Older API builds omit it. */
  deployer?: string | null;
  /** set when the launch came from an older loader; `at` is null when that block
   *  has no date on chain */
  legacyLaunch?: { at: string | null; loader: "v1" | "v2"; codeMatches: boolean | null } | null;
  sha256: string | null;
  events: ApiRawEvent[]; // deploy/upgrade/authority timeline, newest first
  neighbors: ApiNeighbor[]; // nearest bytecode fingerprints
  idlInstructions: string[];
  strings: string[]; // notable printable strings from bytecode
  /** compiler download + crate versions read from paths in the binary.
   *  Older API builds omit it. */
  build?: {
    download: "mac" | "linux" | null;
    downloadEvidence: string | null;
    home?: "mac" | "linux" | null;
    crates: { name: string; version: string }[];
    /** the linker's own stamp, when the binary kept it (~2% do). Older API
     *  builds omit it. */
    linker?: { version: string; repo: string | null; commit: string | null } | null;
  } | null;
  syscalls: string[]; // sol_* imports read off the ELF (the capability evidence)
  /** how the syscall set was read: dynamic imports, hashed static calls, or a scan */
  syscallSource?: "dynsym" | "static" | "strings" | null;
  /** handler names recovered from the binary when no IDL was published */
  instructionNames?: string[];
  instructionSource?: "idl" | "anchor-log" | "debug-enum" | null;
  securityTxt: SecurityTxt | null; // embedded security.txt, verbatim
  /** the canonical PMP security account, folded onto the security.txt fields.
   *  `counts` is false when it holds no contact and no policy. */
  pmpSecurityTxt?: PmpSecurityTxt | null;
  /** present when `framework` came from source */
  sourceFramework?: SourceFrameworkFact | null;
  /** custom toolchain only (older API builds omit it) */
  language?: ProgramLanguage | null;
  /** repo found by searching public code for the program id. An inference —
   *  kept apart from repoUrl, which somebody declared. */
  repoLink?: RepoLink | null;
  /** programs compiled from the same crate — shared source, which bytecode
   *  distance cannot detect. Ranked by how many .rs files they share. */
  sourceKin?: {
    programId: string;
    name: string | null;
    crate: string;
    sharedFiles: number;
    overlap: number;
    deployedAt: string | null;
    closedAt?: string | null; // ISO close time, null while open
  }[];
  /** Measured bytecode similarity (0..1) to each program lineage lists.
   *  Optional: an API deployed before this field existed omits it, and a
   *  relative outside the size prefilter has no entry — both mean "not
   *  measured", never zero. */
  similarityTo?: Record<string, number>;
  /** Compute burned by transactions that touch this program, sampled.
   *  TRANSACTION-level — a swap pays for every program it routes through — so
   *  it is never "what this program uses". `requestedMedian` is the number
   *  SGP-0003's proposed resource fee would be charged on: what it costs to
   *  ASK, not what the work cost. Optional: an API deployed before this field
   *  existed omits it, and a program nobody has sampled has null. */
  compute?: ComputeProfileData | null;
  /** where `compute.utilisation` sits among every program on record carrying a
   *  reading. `below` is null while the corpus is too thin to rank against —
   *  which is not "average", and must not render as one. */
  computeRank?: ComputeRankData | null;
  /** the reference graph: program ids embedded in this image, and the ones
   *  that embed it. Optional — a program only has edges once it has been
   *  through reference extraction. */
  references?: {
    names: ApiEdgeNode[];
    namedBy: ApiEdgeNode[];
  };
}

/** One end of a reference edge. `txns24h` and `activity` are the NEIGHBOUR'S
 *  OWN traffic, never traffic over the edge — a vault doing 7,783 txns/day
 *  beside an arrow into klend would read as 7,783 flowing into klend, and
 *  almost none of it does. Per-edge flow needs inner instructions from parsed
 *  transactions; every surface that renders these says whose number it is.
 *  `txnsTruncated` = the momentum sampler hit its page cap, so the count is a
 *  floor and the series plateaus at a ceiling it never really reached. */
export interface ApiEdgeNode {
  id: string;
  name: string | null;
  crate: string | null;
  txns24h: number | null;
  txnsTruncated: boolean;
  activity: { t: number; c: number }[] | null;
}

export interface ApiFunnel {
  date: string; // YYYY-MM-DD
  raw: number; // total deploy+upgrade events
  unique: number; // unique bytecode (Y)
  novel: number; // Z
  clones: number;
  variants: number;
  deploys: number; // new programs (new program id)
  upgrades: number; // upgrades of existing programs
  windowHours?: number; // requested window (drives the chart)
  aggregateWindowHours?: number; // window the bar aggregates actually cover
  capped?: boolean; // true when the requested window exceeds enriched data (48h)
  byCategory: Record<string, number>; // category -> count among new deploys
  byFramework?: Record<string, number>; // framework -> count among new deploys
  byIntegration?: Record<string, number>; // referenced known program -> count
  byCapability?: Record<string, number>;
  // 30-day hourly volume; deploys/upgrades split is absent on API builds
  // predating the split (chart falls back to counting everything as deploys)
  volume?: { t: number; count: number; deploys?: number; upgrades?: number }[];
  // both clusters' series, for the side-by-side comparison in the chart. Absent
  // on API builds predating it — the chart falls back to `volume` alone.
  volumeByNetwork?: Record<
    Network,
    { t: number; count: number; deploys?: number; upgrades?: number }[]
  >;
  // ISO — when this cluster's record begins; the chart marks it so the run-up
  // before it does not read as a surge. Absent on older API builds.
  recordStartsAt?: string | null;
  // each cluster's record start (blanks devnet bars before devnet's own start)
  recordStartsAtByNetwork?: Partial<Record<Network, string | null>>;
  // "hour" up to 30d; "day" beyond (one point per UTC day). Absent = hour.
  volumeBucket?: "hour" | "day";
  // ISO — where the header counts and panels start: the window start, or the
  // record start when the window reaches back past it. Absent on API builds
  // predating 90d/1y/all, which those windows must not be read from.
  statsFrom?: string;
  statsClipped?: boolean;
  // mainnet days before the record starts, from the archive
  archiveVolume?: { t: number; count: number; deploys: number; upgrades: number }[];
  archiveCoverage?: { from: string; to: string } | null;
  // per-vector aggregates across the window's new deploys
  identity?: { named: number; withRepo: number; opaque: number };
  lineage?: { novel: number; variant: number; fork: number };
  control?: { mutable: number; frozen: number; verified: number };
  conviction?: { knownEntity: number; funderTraced: number; untraced: number };
  /** machine that compiled each program, read from paths in its bytes; unread = no reading stored */
  buildMachine?: { mac: number; linux: number; unknown: number; unread: number };
  churn?: { redeploys: number; pumpfun: number; closed: number };
  // time series over the window — the stream, bucketed
  series?: {
    hoursAgo: number;
    deploys: number;
    framework: Record<string, number>;
    category: Record<string, number>;
  }[];
  // per-framework share change (first half vs second half of the window)
  frameworkTrend?: {
    framework: string;
    current: number;
    earlyShare: number;
    lateShare: number;
    delta: number;
  }[];
  /** How the window's deploys and upgrades (same set as disclosure) were
   *  built: Solana SDK, Anchor and Pinocchio versions (major.minor, from crate
   *  paths in the bytes) and build machine, each with how many have a verified
   *  build. `cratesRead` = programs with a stored crate reading; the rest have
   *  none yet. Absent on API builds predating it. */
  buildSetup?: {
    total: number;
    cratesRead: number;
    sdk: { version: string; total: number; verified: number }[];
    anchor: { version: string; total: number; verified: number }[];
    pinocchio: { version: string; total: number; verified: number }[];
    machine: { version: string; total: number; verified: number }[];
  };
  /** frameworkTrend's programs per time bucket (`t` = bucket start, secs),
   *  for the share-over-time chart. Empty buckets are left out. Absent on API
   *  builds predating it. */
  frameworkSeries?: {
    bucketSecs: number;
    points: { t: number; counts: Record<string, number> }[];
    /** mainnet: buckets before this (unix s, the record-start day) come from the archive */
    archiveUntil?: number | null;
  };
  /** sBPF version (ELF e_flags) of every program whose code changed in the
   *  window, new deploys and upgrades together, with the same first-half vs
   *  second-half share change as frameworkTrend. Keys: v3, v2, v1, v0, plus
   *  "other" and "not read" (profiled before the version was recorded) when
   *  present. Shares are of the programs whose version was read; they are null
   *  on "not read", and on every row when either half is under 90% read.
   *  Absent on API builds predating it. */
  sbpfTrend?: {
    version: string;
    current: number;
    earlyShare: number | null;
    lateShare: number | null;
    delta: number | null;
  }[];
  /** The window's upgrades by the sBPF version they shipped (same keys as
   *  sbpfTrend). Matches the radar's upgrade stream filtered by ?sbpf=. */
  sbpfUpgrades?: Record<string, number>;
  /** Per framework (stats-page key), over the same deploys and upgrades as
   *  sbpfTrend: how many, how many had their version read, how many are v3. */
  sbpfByFramework?: { framework: string; total: number; read: number; v3: number }[];
  /** How many of the window's deploys and upgrades (same set as sbpfTrend)
   *  published an IDL, a security.txt (binary or PMP) and a verified build.
   *  Absent on API builds predating it. */
  disclosure?: {
    total: number;
    idl: number;
    securityTxt: number;
    verified: number;
    allThree: number;
    /** same programs: a project name recovered, a source repo found. Absent
     *  on API builds predating them. */
    named?: number;
    withRepo?: number;
  };
  /** Who can change the code, over the same programs as disclosure. Absent on
   *  API builds predating it. */
  authority?: { immutable: number; multisig: number; program: number; singleKey: number; unread: number };
  /** What happened to the programs first seen in the window. lifespan: how
   *  long the closed ones lasted, deploy to close, bucketed under 1h / 1d / 7d
   *  / 30d / longer, median in seconds. upgradeGap: for programs upgraded in
   *  the window, time since their previous code change on record, bucketed
   *  under 1d / 7d / 30d / 90d / longer; noEarlier = previous change predates
   *  the record. Absent on API builds predating it. */
  lifecycle?: {
    live: number;
    closed: number;
    lifespan: { buckets: number[]; median: number | null; n: number };
    upgradeGap: { buckets: number[]; median: number | null; n: number; noEarlier: number };
  };
  /** programs whose verified build an upgrade replaced inside the window, not
   *  verified again since */
  lostVerification?: number;
  /** Published / Verified narrowed to one kind of upgrade authority (keys:
   *  immutable, multisig, program, singleKey, unread). Same programs as
   *  disclosure. Absent on API builds predating it. */
  disclosureByAuthority?: Record<
    string,
    { total: number; idl: number; securityTxt: number; withRepo: number; verified: number }
  >;
  /** The Toolchain panels narrowed to one framework (stats-page framework
   *  key): sBPF versions and build machine over deploys and upgrades,
   *  integrations over new deploys, and upgrades still on v0. */
  toolchainByFramework?: Record<
    string,
    {
      sbpf: Record<string, number>;
      machine: Record<string, { total: number; verified: number }>;
      integrations: Record<string, number>;
      v0Upgrades: number;
    }
  >;
  updatedAt: string; // ISO
}

export interface ApiCluster {
  id: string;
  label: string | null;
  canonicalSha256: string;
  memberCount: number;
  velocity6h: number;
  members: {
    programId: string;
    name: string | null;
    deployedAt: string | null;
    closed: boolean; // ProgramData gutted, rent reclaimed
    closedAt?: string | null; // ISO — deployedAt→closedAt is how long it lived
  }[];
}

export interface ApiCursorPage<T> {
  items: T[];
  /** true row count for the whole slice (items caps at the page limit) */
  total?: number;
  nextCursor: string | null;
}

const EMPTY_PAGE = { items: [], nextCursor: null };

const API_TIMEOUT_MS = 10_000;

/** Thrown when the backend is unreachable, timing out, or erroring. Pages let
 *  this propagate to the app error boundary (app/error.tsx) — an outage must
 *  render as an outage, never as "no data" or a 404. */
export class ApiUnavailableError extends Error {
  constructor(path: string, cause: string) {
    super(`On Record API unavailable (${cause}) for ${path}`);
    this.name = "ApiUnavailableError";
  }
}

/** Dossier data is cached as long as the dossier page itself (app/p/[id]):
 *  Next.js revalidates a route at its shortest fetch window, so a 30s fetch
 *  here would quietly undo the page's cache. */
export const DOSSIER_REVALIDATE = 86400;

/** GitHub account pages: nothing refreshes them on a change, so an hour. */
const GITHUB_REVALIDATE = 3600;

/** A 404 means "not on record" only when the On Record API itself said so: its
 *  404s are JSON with an `error` string. When the service isn't running,
 *  Railway's edge answers 404 "Application not found" with
 *  `x-railway-fallback: true`. On 28–30 Nov that turned an API outage into
 *  "Not on record" pages with noindex, cached for a day and seen by Google. */
async function isRecordNotFound(res: Response): Promise<boolean> {
  if (res.status !== 404 || res.headers.get("x-railway-fallback")) return false;
  try {
    const body = (await res.clone().json()) as { error?: unknown } | null;
    return typeof body?.error === "string";
  } catch {
    return false;
  }
}

async function getJson<T>(path: string, revalidate = 30): Promise<T | null> {
  if (API_MISCONFIGURED) throw new ApiUnavailableError(path, "API_URL not configured");
  let res: Response;
  try {
    res = await fetch(`${API_BASE}${path}`, {
      next: { revalidate },
      // a hung backend must not pin the render until the platform 504s it
      signal: AbortSignal.timeout(API_TIMEOUT_MS),
    });
  } catch (err) {
    throw new ApiUnavailableError(path, err instanceof Error ? err.name : "network error");
  }
  if (await isRecordNotFound(res)) return null; // the one honest "not on record"
  if (!res.ok) throw new ApiUnavailableError(path, `HTTP ${res.status}`);
  try {
    return (await res.json()) as T;
  } catch {
    throw new ApiUnavailableError(path, "unparseable response");
  }
}

export async function fetchRadar(
  opts: {
    window?: RadarWindow;
    type?: RadarType;
    cursor?: string;
    limit?: number;
    band?: Band;
    /** "only" = the closed graveyard; default hides closed programs */
    closed?: "only" | "include";
    /** omit (or "all") for the merged feed — both clusters in one ranking */
    network?: Network | "all";
    /** filtered in SQL — a page of 50 rows is not a big enough sample to
     *  narrow client-side once categories are this granular */
    category?: Category | null;
    /** filtered in SQL: "lost" = an upgrade replaced a verified build and no
     *  build since has been seen verified */
    verification?: "verified" | "lost" | null;
    /** filtered in SQL: the sBPF version the current build targets */
    sbpf?: "v0" | "v1" | "v2" | "v3" | null;
    /** "interest" = order by the interest score in SQL, so a limited page is
     *  the top N of the window rather than the newest N. Only "recent"
     *  supports the cursor, so paginating callers must stay on the default. */
    sort?: "interest" | "recent";
  } = {}
): Promise<ApiCursorPage<ApiProgram>> {
  if (opts.window === "48h") return fetchRadar48h(opts);
  const params = new URLSearchParams();
  params.set("window", opts.window ?? "today");
  params.set("type", opts.type ?? "deploy");
  if (opts.sort === "interest" && !opts.cursor) params.set("sort", "interest");
  if (opts.cursor) params.set("cursor", opts.cursor);
  if (opts.band) params.set("band", opts.band);
  if (opts.closed) params.set("closed", opts.closed === "only" ? "only" : "1");
  if (opts.network === "devnet" || opts.network === "mainnet") {
    params.set("network", opts.network);
  }
  if (opts.category) params.set("category", opts.category);
  if (opts.verification) params.set("verification", opts.verification);
  if (opts.sbpf) params.set("sbpf", opts.sbpf);
  params.set("limit", String(opts.limit ?? 50));
  const page = await getJson<ApiCursorPage<ApiProgram>>(
    `/api/radar?${params.toString()}`
  );
  return page ?? { ...EMPTY_PAGE };
}

const H48 = 48 * 3_600_000;
const H48_MAX_PAGES = 10;

/** The last 48h, read the way the API dates each stream (a deploy by when it
 *  was first seen, an upgrade by its latest code change): the week's rows,
 *  newest first, paged until they cross the cutoff. That makes the slice and
 *  its total complete rather than the top N of the week, which is what lets
 *  a Stats-page figure link here and land on the same programs. */
async function fetchRadar48h(
  opts: Parameters<typeof fetchRadar>[0] & {},
): Promise<ApiCursorPage<ApiProgram>> {
  const cutoff = Date.now() - H48;
  const timeOf = (p: ApiProgram) =>
    Date.parse((opts.type === "upgrade" ? (p.lastEventAt ?? p.deployedAt) : p.deployedAt) ?? "") || 0;
  const rows: ApiProgram[] = [];
  let cursor: string | undefined;
  for (let i = 0; i < H48_MAX_PAGES; i++) {
    const page = await fetchRadar({ ...opts, window: "week", sort: "recent", limit: 100, cursor });
    rows.push(...page.items);
    const last = page.items[page.items.length - 1];
    if (!page.nextCursor || !last || timeOf(last) < cutoff) break;
    cursor = page.nextCursor;
  }
  const items = rows.filter((p) => timeOf(p) >= cutoff);
  if (opts.sort === "interest") {
    items.sort((a, b) => (b.noveltyScore ?? 0) - (a.noveltyScore ?? 0) || timeOf(b) - timeOf(a));
  }
  // uncapped: the whole 48h is already in hand, and capping it would bring
  // back the gap between the shown rows and the total
  return { items, total: items.length, nextCursor: null };
}

export async function fetchProgram(
  id: string
): Promise<ApiProgramDetail | null> {
  return getJson<ApiProgramDetail>(
    `/api/programs/${encodeURIComponent(id)}`,
    DOSSIER_REVALIDATE
  );
}

// --- search: by name, crate, repo, or what a program talks to --------------
export interface ApiSearchResult {
  items: ApiProgram[];
  query: string;
  truncated: boolean; // more matches exist than the limit returned
  /** programs never seen live that the archive holds — most were closed again */
  archived?: ApiArchivedProgram[];
}

/** The span the archive's records cover on mainnet — the one place the UI
 *  states it. Epochs 293–1056 are read from Old Faithful, 0–292 from Blockzilla,
 *  from slot 0. ARCHIVE_FROM is the first deploy with a date: 47 older-loader
 *  programs came before Solana recorded block times. */
export const ARCHIVE_FROM = "12 Oct 2020";
export const ARCHIVE_TO = "13 Oct 2026";

/** A program known only from the archive: deployed, upgraded or closed inside
 *  the archive's range (ARCHIVE_FROM), never seen by the live poller. */
export interface ApiArchivedProgram {
  id: string;
  name: string | null;
  framework: string;
  firstDeployAt: string | null;
  lastChangeAt: string | null;
  versions: number;
  upgrades: number;
  closedAt: string | null;
  deployer: string | null;
}

export interface ApiArchiveDetail extends ApiArchivedProgram {
  programDataAddress: string | null;
  legacyLoader?: "v1" | "v2" | null;
  chainCheck?: { at: string; owner: string | null } | null;
  authority: string | null;
  sizeBytes: number | null;
  sha256: string | null;
  crate: string | null;
  instructionNames: string[];
  integrations: string[];
  firstDeploySignature: string | null;
  closedSignature: string | null;
  coverage: { first_slot: number; last_slot: number; source: string };
  events: ApiRawEvent[];
}

export async function fetchArchive(id: string): Promise<ApiArchiveDetail | null> {
  try {
    return await getJson<ApiArchiveDetail>(`/api/archive/${encodeURIComponent(id)}`, DOSSIER_REVALIDATE);
  } catch {
    return null;
  }
}

/** "relevance" ranks by interest score inside a match tier; "recent" ranks by
 *  deploy date. Tiers (exact name > prefix > substring > bytecode) sit above
 *  both, so a name search always surfaces its own program first. */
export type SearchSort = "relevance" | "recent";

export async function fetchSearch(
  q: string,
  opts: { network?: Network; limit?: number; sort?: SearchSort } = {}
): Promise<ApiSearchResult> {
  const query = q.trim();
  if (query.length < 2) return { items: [], query, truncated: false };
  const params = new URLSearchParams({ q: query });
  if (opts.network) params.set("network", opts.network);
  if (opts.limit) params.set("limit", String(opts.limit));
  if (opts.sort === "recent") params.set("sort", "recent");
  const res = await getJson<ApiSearchResult>(`/api/search?${params.toString()}`);
  return res ?? { items: [], query, truncated: false };
}

/** Base58 program ids are 32–44 chars — a pasted address skips the dropdown
 *  and goes straight to the dossier. Mirrors looksLikeProgramId server-side. */
export function looksLikeProgramId(value: string): boolean {
  return /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(value.trim());
}

// --- Anchor IDL (the program's human-readable interface) -------------------
export interface IdlField {
  name?: string;
  type?: unknown; // string | { defined } | { vec } | { option } | { array } | ...
  docs?: string[];
}
export interface IdlAccountRef {
  name?: string;
  writable?: boolean;
  signer?: boolean;
  optional?: boolean;
  isMut?: boolean; // legacy anchor <0.30
  isSigner?: boolean;
  docs?: string[];
}
export interface IdlInstruction {
  name?: string;
  docs?: string[];
  accounts?: IdlAccountRef[];
  args?: IdlField[];
}
export interface IdlTypeDef {
  name?: string;
  docs?: string[];
  type?: { kind?: string; fields?: IdlField[]; variants?: { name?: string }[] };
}
export interface AnchorIdl {
  address?: string;
  metadata?: { name?: string; version?: string; spec?: string; description?: string };
  name?: string; // legacy anchor <0.30
  version?: string;
  instructions?: IdlInstruction[];
  accounts?: IdlTypeDef[];
  types?: IdlTypeDef[];
  events?: { name?: string; fields?: IdlField[] }[];
  errors?: { code?: number; name?: string; msg?: string }[];
}

export async function fetchIdl(id: string): Promise<AnchorIdl | null> {
  const res = await getJson<{ idl: AnchorIdl | null }>(
    `/api/programs/${encodeURIComponent(id)}/idl`,
    DOSSIER_REVALIDATE
  );
  return res?.idl ?? null;
}

// --- instruction usage: the program's real shape, decoded from recent txns --
export interface InstructionUsage {
  window: {
    txnsSampled: number;
    txnsWithProgram: number;
    totalCalls: number;
    hoursSpan: number | null;
  };
  instructions: { name: string; count: number; pct: number }[];
  unusedCount: number;
  totalInstructions: number;
  unknownDisc: number;
}

/** Usage as last measured, with the measurement time. `sampledAt: null` means
 *  nobody has sampled this program yet — which the UI must not render as "no
 *  usage". This read never measures: opening the page does that, once a week at
 *  most, from the client (UsageSection.tsx). */
export interface StoredUsage {
  usage: InstructionUsage | null;
  sampledAt: string | null;
}

export async function fetchUsage(id: string): Promise<StoredUsage> {
  const res = await getJson<{ usage: InstructionUsage | null; sampledAt: string | null }>(
    `/api/programs/${encodeURIComponent(id)}/usage`,
    DOSSIER_REVALIDATE
  );
  return { usage: res?.usage ?? null, sampledAt: res?.sampledAt ?? null };
}

/** one entry per distinct version of a program, oldest first */
export interface ApiVersionDiff {
  kind: "genesis" | "change" | "rebuild" | "suppressed";
  sha256: string;
  slot: string;
  signature: string | null;
  blockTime: string | null;
  sizeBytes: number;
  sizeDelta?: number;
  counts?: { instructions: number; sourcePaths: number };
  instructions?: { added: string[]; removed: string[]; removedHidden?: number };
  accounts?: { added: string[]; removed: string[] };
  sourcePaths?: { added: string[]; removed: string[] };
  integrations?: { added: string[]; removed: string[] };
  capabilities?: { added: string[]; removed: string[] };
  flags?: { type: "suppressed" | "unreliable"; label: string; detail: string }[];
}

/** One version's verification, keyed by its sha256 (= ApiRawEvent.sha256After).
 *  Only the live version is ever "not-verified"; an older version is either
 *  known to have been reproduced from source, or absent. */
export interface ApiVersionVerification {
  state: "verified" | "not-verified" | "pending";
  reason?: string;
  repoUrl?: string;
  commit?: string;
  verifiedAt?: string | null;
  /** who uploaded the recipe behind a verified build */
  signedBy?: string;
  /** Live version only: OtterSec holds a verified build of exactly these
   *  bytes, but not signed by the current upgrade authority, so explorers read
   *  not verified. Typically an authority handoff after the build was verified. */
  reproduced?: { signedBy?: string; repoUrl?: string; commit?: string; verifiedAt?: string | null };
}

/** The image a verified build ran in (packages/core/src/verify/image.ts).
 *  default = the verifier's own image for the Solana version · official =
 *  named, but published by Solana Foundation / Ellipsis / OtterSec · custom =
 *  anyone's image, which decides what "build" means inside it */
export interface VerifiedBuild {
  image: string | null;
  kind: "default" | "official" | "custom";
  /** by sha256 digest; a tag can be re-pointed to a different image later */
  pinned: boolean;
  repoUrl: string;
  commit: string;
  /** false = the repo or commit is gone or private now; null = couldn't tell */
  sourcePublic: boolean | null;
}

export interface ApiVerification {
  checkedAt: string;
  current: {
    hash: string;
    status: "verified" | "verified-older-build" | "not-verified" | "never-submitted" | "unreadable";
    diagnosis: string;
    fixes: { text: string; command?: string }[];
    notes: string[];
    /** Verified now: the recipe OtterSec matched, the Docker image it names,
     *  and whether its source is still public. Absent from older API deploys. */
    build?: VerifiedBuild | null;
  } | null;
  versions: Record<string, ApiVersionVerification>;
  /** The upgrade that replaced a verified build, while the live version is
   *  still unverified. Absent from older API deploys. */
  broke?: {
    slot: number;
    signature: string;
    blockTime: string | null;
    previousHash: string;
    repoUrl: string | null;
    commit: string | null;
    /** "verified": we saw it verified before the upgrade. "reproduced":
     *  OtterSec rebuilt those bytes from source; a badge isn't known. */
    evidence: "verified" | "reproduced";
  } | null;
}

/** Labels are an extra on the record, never a reason for the page to fail: an
 *  error, or a cold check still running, renders the record without them. */
export async function fetchVerification(id: string): Promise<ApiVerification | null> {
  try {
    return await getJson<ApiVerification>(
      `/api/programs/${encodeURIComponent(id)}/verification`,
      DOSSIER_REVALIDATE
    );
  } catch {
    return null;
  }
}

/** version diffs keyed by the slot of the event that produced them */
export type VersionTrail = Record<string, ApiVersionDiff>;

export function versionsBySlot(versions: ApiVersionDiff[]): VersionTrail {
  const out: VersionTrail = {};
  for (const v of versions) out[v.slot] = v;
  return out;
}

export async function fetchVersions(id: string): Promise<ApiVersionDiff[]> {
  const res = await getJson<{ versions: ApiVersionDiff[] }>(
    `/api/programs/${encodeURIComponent(id)}/versions`,
    DOSSIER_REVALIDATE
  );
  return res?.versions ?? [];
}

export async function fetchFunnel(
  window?: string,
  network?: Network
): Promise<ApiFunnel | null> {
  const params = new URLSearchParams();
  if (window) params.set("window", window);
  if (network === "devnet") params.set("network", "devnet");
  const qs = params.toString();
  return getJson<ApiFunnel>(`/api/funnel${qs ? `?${qs}` : ""}`);
}

/** The LLM dossier: one program as markdown, every line with its provenance
 *  (apps/ingest/src/dossier.ts). Stored traffic only — never a live sample,
 *  which is metered and would let a crawler spend Helius credits. */
export async function fetchDossierMarkdown(id: string): Promise<string | null> {
  const path = `/api/programs/${encodeURIComponent(id)}/dossier.md?sample=stored`;
  if (API_MISCONFIGURED) throw new ApiUnavailableError(path, "API_URL not configured");
  let res: Response;
  try {
    res = await fetch(`${API_BASE}${path}`, {
      next: { revalidate: DOSSIER_REVALIDATE },
      signal: AbortSignal.timeout(API_TIMEOUT_MS),
    });
  } catch (err) {
    throw new ApiUnavailableError(path, err instanceof Error ? err.name : "network error");
  }
  if (await isRecordNotFound(res)) return null;
  if (!res.ok) throw new ApiUnavailableError(path, `HTTP ${res.status}`);
  return res.text();
}

/** the dossiers worth a search result — see lib/indexable.ts */
export async function fetchSitemap(): Promise<{ id: string; lastEventAt: string | null }[]> {
  const res = await getJson<{ items: { id: string; lastEventAt: string | null }[] }>(
    "/api/sitemap",
    3600
  );
  return res?.items ?? [];
}

// --- wallet profiles: every program an address shows up in, and how it acts
export type BuilderRole = "deployed" | "controls" | "controlled" | "upgraded" | "paid" | "multisig" | "member";
export type BuilderLabel = "serial-builder" | "secured-team" | "one-shot" | "churn";
export interface ApiBuilderProgram {
  program: ApiProgram;
  roles: BuilderRole[];
  upgradesSigned: number;
  firstAt: string | null;
  lastAt: string | null;
}
export interface ApiBuilderRelation {
  address: string;
  relation:
    | "handed-control-to"
    | "received-control-from"
    | "fees-paid-by"
    | "paid-fees-for"
    | "multisig-co-member"
    | "multisig-member"
    | "funded-by"
    | "funded";
  programs: number;
}
export interface ApiBuilder {
  address: string;
  network: Network;
  kind: "wallet" | "pda";
  labels: BuilderLabel[];
  summary: {
    deployed: number;
    deployedOpen: number;
    deployedClosedWithinDay: number;
    controlsNow: number;
    upgradesSigned: number;
    firstSeenAt: string | null;
    lastSeenAt: string | null;
    handedOff: { programs: number; toProgramControlled: number; toWallet: number; toNobody: number; medianHoursToFirst: number | null };
    multisigs: { address: string; threshold: number | null; members: number | null; programs: number; isMember: boolean }[];
    feesPaidByOthers: { upgrades: number; of: number };
    devnetFirst: { programs: number; of: number };
  };
  disclosure: { of: number; named: number; securityTxt: number; repo: number; verified: number; idl: number; site: number };
  /** GitHub accounts its live programs are linked to both ways, most first.
   *  `belongs` marks the one account this address settles on
   *  (apps/ingest/src/github-owner.ts). Mainnet only */
  github?: { login: string; linked: number; of: number; belongs: boolean }[];
  fundedBy: { funder: string | null; busy: boolean; at: string | null; sol: number | null } | null;
  programs: ApiBuilderProgram[];
  programsTruncated: boolean;
  related: ApiBuilderRelation[];
}

export async function fetchBuilder(address: string, network: Network = "mainnet"): Promise<ApiBuilder | null> {
  const q = network === "devnet" ? "?network=devnet" : "";
  return getJson<ApiBuilder>(`/api/builders/${encodeURIComponent(address)}${q}`, DOSSIER_REVALIDATE);
}

/** a GitHub account's page: every address and program linked to it */
export function githubHref(login: string): string {
  return `/b/github/${encodeURIComponent(login)}`;
}

/** the profile of an address, on the cluster the link came from */
export function builderHref(address: string, network: Network = "mainnet"): string {
  return `/b/${address}${network === "devnet" ? "?network=devnet" : ""}`;
}

/** One GitHub account's page: /api/github/:login (apps/ingest/src/github-account.ts). */
export interface ApiGithubAccount {
  login: string;
  type: "User" | "Organization";
  firstDeployAt: string | null;
  counts: {
    /** linked programs, and everything else its addresses deployed or control */
    programs: number;
    live: number;
    /** of the live ones */
    linked: number;
    verified: number;
  };
  addresses: {
    address: string;
    kind: "wallet" | "pda" | "multisig";
    threshold: number | null;
    members: number | null;
    /** the Squads multisig this address is the vault of */
    vaultOf: string | null;
    /** live programs of this address linked to the account, of all its live ones */
    linked: number;
    of: number;
  }[];
  /** newest first, live before closed; shorter than counts.programs when cut */
  programs: {
    program: ApiProgram;
    /** owner/name, when this program itself is linked */
    repo: string | null;
    by: { address: string; roles: BuilderRole[] }[];
  }[];
}

export async function fetchGithubAccount(login: string): Promise<ApiGithubAccount | null> {
  return getJson<ApiGithubAccount>(`/api/github/${encodeURIComponent(login)}`, GITHUB_REVALIDATE);
}

export async function fetchCluster(id: string): Promise<ApiCluster | null> {
  return getJson<ApiCluster>(`/api/clusters/${encodeURIComponent(id)}`, DOSSIER_REVALIDATE);
}

export async function fetchRawEvents(
  opts: { cursor?: string; limit?: number; network?: Network } = {}
): Promise<ApiCursorPage<ApiRawEvent>> {
  const params = new URLSearchParams();
  if (opts.cursor) params.set("cursor", opts.cursor);
  if (opts.network) params.set("network", opts.network);
  params.set("limit", String(opts.limit ?? 50));
  const page = await getJson<ApiCursorPage<ApiRawEvent>>(
    `/api/raw/events?${params.toString()}`
  );
  return page ?? { ...EMPTY_PAGE };
}

// Orb explorer deep links: every address and signature is a live receipt.
export function orbAddress(id: string): string {
  return `https://orb.helius.dev/address/${id}`;
}

export function orbTx(signature: string): string {
  return `https://orb.helius.dev/tx/${signature}`;
}

export const BAND_LABELS: Record<Band, string> = {
  clone: "CLONE",
  variant: "VARIANT",
  novel: "NOVEL",
};

/** Label for a category, tolerating one the backend added before this deploy.
 *
 *  The backend can widen Category and re-label rows before the frontend that
 *  renders them ships — that ordering is normal, and indexing the map directly
 *  meant every affected row rendered an EMPTY chip rather than a wrong one.
 *  Uppercasing the raw value is a worse label than a curated one and a much
 *  better one than nothing. */
export function categoryLabel(category: Category | string | null | undefined): string {
  if (!category) return CATEGORY_LABELS.unknown;
  return CATEGORY_LABELS[category as Category] ?? category.toUpperCase();
}

export const CATEGORY_LABELS: Record<Category, string> = {
  dex: "DEX",
  perps: "PERPS",
  lending: "LENDING",
  staking: "STAKING",
  launchpad: "LAUNCHPAD",
  bridge: "BRIDGE",
  oracle: "ORACLE",
  nft: "NFT",
  governance: "GOV",
  airdrop: "AIRDROP",
  token: "TOKEN",
  infra: "INFRA",
  defi: "DEFI",
  unknown: "UNKNOWN",
};

const BANDS: Band[] = ["clone", "variant", "novel"];

export function isBand(value: string | undefined): value is Band {
  return value !== undefined && (BANDS as string[]).includes(value);
}

const WINDOWS: RadarWindow[] = ["today", "48h", "week", "month", "all"];

export function isWindow(value: string | undefined): value is RadarWindow {
  return value !== undefined && (WINDOWS as string[]).includes(value);
}

const RADAR_TYPES: RadarType[] = ["deploy", "upgrade"];

export function isRadarType(value: string | undefined): value is RadarType {
  return value !== undefined && (RADAR_TYPES as string[]).includes(value);
}


/** One compute reading. Written by the sampler in apps/ingest/src/compute.ts;
 *  the same numbers the share card draws, by construction — one sampler. */
export interface ComputeProfileData {
  /** consumed, in compute units */
  median: number;
  p10: number;
  p90: number;
  n: number;
  failed: number;
  sampledAt: string;
  // Everything below arrived after the first readings were written, so a row
  // sampled before then carries a median and a band and nothing else. The API
  // ages those out on shape (compute.ts `isStale`), but a page must render one
  // correctly in the meantime — optional here, guarded where it is drawn.
  /** the lightest call in the sample — the low end of the whisker. Absent on
   *  readings written before it existed, which fall back to p10. */
  min?: number;
  /** the heaviest call in the sample — on a bimodal program this is the story */
  max?: number;
  /** share of calls under 2,000 CU — bookkeeping rather than work */
  cheapShare?: number;
  /** median compute REQUESTED via SetComputeUnitLimit. Null when no sampled
   *  transaction set a limit at all, which is not the same as zero. */
  requestedMedian?: number | null;
  /** the lowest and highest limit any sampled transaction set. Absent on
   *  readings written before the range existed. */
  requestedMin?: number;
  requestedMax?: number;
  /** median consumed ÷ requested, 0–1 */
  utilisation?: number | null;
  /** sampled transactions that set no compute limit */
  noLimit?: number;
  /** median CU burned by THIS program alone, from the `Program <id> consumed
   *  <n> of <m> compute units` lines the runtime writes into the transaction
   *  log. Free — the same getTransaction response the sample already pays for.
   *  Undefined on readings taken before attribution existed; null when no
   *  sampled transaction actually executed the program. */
  selfMedian?: number | null;
  /** median of this program's own burn ÷ the whole transaction's, 0–1 */
  selfShare?: number | null;
  /** how many sampled transactions `selfMedian` rests on */
  selfN?: number;
  /** this program's own spread, from the same invocation logs as selfMedian */
  selfP90?: number;
  selfMin?: number;
  selfMax?: number;
  /** whole-transaction figures over THIS PROGRAM'S TRANSACTIONS — the ones
   *  that actually executed it. Absent on readings taken before they existed. */
  ranMedian?: number;
  ranRequestedMedian?: number;
  ranRequestedMin?: number;
  ranRequestedMax?: number;
}

/** why there is no reading — "too-quiet" is an answer about the program, the
 *  other two are answers about us, and they must not be worded the same */
export type ComputeMissReason = "too-quiet" | "budget" | "failed";

export interface ComputeRankData {
  n: number;
  median: number | null;
  below: number | null;
}
