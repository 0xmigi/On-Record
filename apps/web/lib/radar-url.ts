// Radar URL state — the single source of truth for the radar page's query
// params. Every control (stream type, window, novelty tier, and the attribute
// facets) serializes through here so navigating one axis preserves the rest,
// and every link stays shareable (the whole point: a filtered radar is a URL
// you can paste into a tweet).

import type { ApiProgram, Category, Framework, RadarType, RadarWindow } from "@/lib/api";

/** Which cluster the radar is showing. "all" is the default and the point of
 *  the merged feed — one radar, both surfaces, devnet rows labelled inline.
 *  mainnet/devnet narrow it to a focused view of one. */
export type NetworkFilter = "all" | "mainnet" | "devnet";
export const NETWORK_FILTERS: NetworkFilter[] = ["all", "mainnet", "devnet"];
export const NETWORK_FILTER_LABEL: Record<NetworkFilter, string> = {
  all: "All networks",
  mainnet: "Mainnet",
  devnet: "Devnet",
};

export type View = "novel" | "variant" | "recycled";
// Mirrors composition.ts SizeBand thresholds — kept local so the radar list
// (which only has sizeBytes, not a derived band) can bucket without importing
// the dossier-oriented composition module.
export type SizeBand = "light" | "moderate" | "heavy";
// The rug-risk lens over authorityClass: immutable = no upgrade authority, multisig =
// Squads-governed, hot = one key can swap the code.
export type AuthorityFacet = "immutable" | "multisig" | "hot";

// Frameworks we let users filter by — "unknown" is the absence of a label, not
// a thing to select. Anchor splits by line the same way the stats page counts
// it: v2 apart, and everything before it (0.x or 1.x — the bytes can't tell
// those two apart) as "anchor-v1". Plain "anchor" keeps both.
export type FrameworkFacet = Exclude<Framework, "unknown"> | "anchor-v1" | "anchor-v2";
export const FILTER_FRAMEWORKS: FrameworkFacet[] = ["anchor", "anchor-v1", "anchor-v2", "pinocchio", "quasar", "lean", "native"];
export const SIZE_BANDS: SizeBand[] = ["light", "moderate", "heavy"];
export const AUTHORITY_FACETS: AuthorityFacet[] = ["immutable", "multisig", "hot"];
// "unknown" is the absence of a category, not a selectable facet. Ordered by
// how much of the corpus each holds, so the useful filters come first.
export const FILTER_CATEGORIES: Category[] = [
  "dex",
  "staking",
  "launchpad",
  "lending",
  "perps",
  "bridge",
  "oracle",
  "nft",
  "governance",
  "airdrop",
  "token",
  "infra",
  "defi",
];

export const SIZE_BAND_LABEL: Record<SizeBand, string> = {
  light: "light",
  moderate: "medium",
  heavy: "heavy",
};

export const SIZE_BAND_HINT: Record<SizeBand, string> = {
  light: "under 64 KB",
  moderate: "64–256 KB",
  heavy: "256 KB and up",
};

export const FRAMEWORK_LABEL: Record<FrameworkFacet, string> = {
  anchor: "Anchor",
  "anchor-v1": "Anchor 0.x–1.x",
  "anchor-v2": "Anchor v2",
  pinocchio: "Pinocchio",
  native: "Native",
  quasar: "Quasar",
  lean: "Lean",
  custom: "Custom toolchain",
};

/** The stats page's framework keys (funnel.ts frameworkKey) → the radar facet
 *  that selects the same programs. Its "anchor" row is pre-v2 only. */
export const STATS_FRAMEWORK_FACET: Record<string, FrameworkFacet> = {
  anchor: "anchor-v1",
  "anchor v2": "anchor-v2",
  pinocchio: "pinocchio",
  native: "native",
  quasar: "quasar",
  lean: "lean",
};

/** Same split as funnel.ts frameworkKey: a v1-line or unlined Anchor build is
 *  pre-v2. */
function matchesFramework(program: ApiProgram, f: FrameworkFacet): boolean {
  if (f === "anchor-v2") return program.framework === "anchor" && program.anchor?.line === "2.x";
  if (f === "anchor-v1") return program.framework === "anchor" && program.anchor?.line !== "2.x";
  return program.framework === f;
}

export const AUTHORITY_LABEL: Record<AuthorityFacet, string> = {
  immutable: "Immutable",
  multisig: "Multisig",
  hot: "Hot wallet",
};

export const AUTHORITY_HINT: Record<AuthorityFacet, string> = {
  immutable: "No upgrade authority — the code can never change",
  multisig: "Upgrades gated by a Squads multisig",
  hot: "A single key can swap the code",
};

/** Same tolerance as categoryLabel(): a value the backend added before this
 *  deploy gets a readable label instead of an empty filter chip. */
export function categoryFilterLabel(category: Category | string): string {
  return CATEGORY_FILTER_LABEL[category as Category] ?? String(category);
}

export const CATEGORY_FILTER_LABEL: Record<Category, string> = {
  dex: "DEX",
  perps: "Perps",
  lending: "Lending",
  staking: "Staking",
  launchpad: "Launchpad",
  bridge: "Bridge",
  oracle: "Oracle",
  nft: "NFT",
  governance: "Gov",
  airdrop: "Airdrop",
  token: "Token",
  infra: "Infra",
  defi: "DeFi",
  unknown: "Unknown",
};

/** The sBPF version a program's current build targets (ELF e_flags).
 *  Filtered in SQL — list rows don't carry it. */
export type SbpfFacet = "v0" | "v1" | "v2" | "v3";
export const SBPF_FACETS: SbpfFacet[] = ["v3", "v2", "v1", "v0"];

export function parseSbpf(v: string | undefined): SbpfFacet | null {
  return v && (SBPF_FACETS as string[]).includes(v) ? (v as SbpfFacet) : null;
}

/** Verification state. Filtered in SQL across the whole window — "lost" needs
 *  the break history, which list rows don't carry. */
export type VerificationFacet = "verified" | "lost";

/** The full radar query state, parsed and validated. */
export interface RadarParams {
  type: RadarType;
  window: RadarWindow;
  view?: View;
  network: NetworkFilter;
  // attribute facets — compose with everything above (and each other)
  verification: VerificationFacet | null;
  // status (multi-select toggles)
  sectxt: boolean;
  idl: boolean;
  repo: boolean;
  active: boolean;
  // single-select groups
  authority: AuthorityFacet | null;
  category: Category | null;
  framework: FrameworkFacet | null;
  size: SizeBand | null;
  sbpf: SbpfFacet | null;
}

export function isView(v: string | undefined): v is View {
  return v === "novel" || v === "variant" || v === "recycled";
}

export function parseFramework(v: string | undefined): FrameworkFacet | null {
  return v && (FILTER_FRAMEWORKS as string[]).includes(v) ? (v as FrameworkFacet) : null;
}

export function parseSize(v: string | undefined): SizeBand | null {
  // "lean" was this band's name until Lean (the language) became a framework
  if (v === "lean") return "light";
  return v && (SIZE_BANDS as string[]).includes(v) ? (v as SizeBand) : null;
}

/** ?verified=1 (the original toggle) or ?verified=lost */
export function parseVerification(v: string | undefined): VerificationFacet | null {
  return v === "1" ? "verified" : v === "lost" ? "lost" : null;
}

export function parseAuthority(v: string | undefined): AuthorityFacet | null {
  // "frozen" was this facet's old name: links shared before the rename still work
  if (v === "frozen") return "immutable";
  return v && (AUTHORITY_FACETS as string[]).includes(v) ? (v as AuthorityFacet) : null;
}

export function parseCategory(v: string | undefined): Category | null {
  return v && (FILTER_CATEGORIES as string[]).includes(v) ? (v as Category) : null;
}

/** Bucket a raw byte size into a band. Same thresholds as composition.ts. */
export function sizeBandOf(bytes: number | null): SizeBand | null {
  if (bytes == null) return null;
  if (bytes < 64 * 1024) return "light";
  if (bytes < 256 * 1024) return "moderate";
  return "heavy";
}

/** Map a program's authorityClass onto the rug-risk facet, or null if it
 *  doesn't fit one of the three buckets (e.g. a program-owned authority). */
export function authorityFacetOf(program: ApiProgram): AuthorityFacet | null {
  switch (program.authorityClass) {
    case "none":
      return "immutable";
    case "squads":
      return "multisig";
    case "hot_wallet":
      return "hot";
    default:
      return null;
  }
}

export function programIsActive(program: ApiProgram): boolean {
  return (program.momentum?.txns24h ?? 0) > 0;
}

/** True when at least one attribute facet narrows the list. */
export function hasActiveFacets(p: RadarParams): boolean {
  return (
    p.verification != null ||
    p.sectxt ||
    p.idl ||
    p.repo ||
    p.active ||
    p.authority != null ||
    p.category != null ||
    p.framework != null ||
    p.size != null ||
    p.sbpf != null
  );
}

/** True when a facet is applied over the fetched page rather than in SQL, so
 *  the API's totals no longer describe what is shown. Verification, category
 *  and sBPF are narrowed in SQL. */
export function hasClientFacets(p: RadarParams): boolean {
  return hasActiveFacets({ ...p, verification: null, category: null, sbpf: null });
}

/** Does a program pass every active attribute facet? */
export function matchesFacets(program: ApiProgram, p: RadarParams): boolean {
  if (p.verification === "verified" && !program.verified) return false;
  if (p.sectxt && !program.hasSecurityTxt) return false;
  if (p.idl && !program.idlPresent) return false;
  if (p.repo && !program.repoUrl) return false;
  if (p.active && !programIsActive(program)) return false;
  if (p.authority && authorityFacetOf(program) !== p.authority) return false;
  if (p.category && program.category !== p.category) return false;
  if (p.framework && !matchesFramework(program, p.framework)) return false;
  if (p.size && sizeBandOf(program.sizeBytes) !== p.size) return false;
  return true;
}

/** Serialize a full param state to a radar href. Only non-default values are
 *  written, so the clean/default view stays at "/". */
export function buildRadarHref(p: RadarParams): string {
  const params = new URLSearchParams();
  if (p.type !== "deploy") params.set("type", p.type);
  if (p.window !== "today") params.set("window", p.window);
  if (p.view) params.set("view", p.view);
  // always emit a narrowed cluster, so a persisted cookie can't hijack an
  // explicit view. "all" is the default and stays out of the URL.
  if (p.network !== "all") params.set("network", p.network);
  if (p.verification) params.set("verified", p.verification === "verified" ? "1" : "lost");
  if (p.sectxt) params.set("sectxt", "1");
  if (p.idl) params.set("idl", "1");
  if (p.repo) params.set("repo", "1");
  if (p.active) params.set("active", "1");
  if (p.authority) params.set("authority", p.authority);
  if (p.category) params.set("category", p.category);
  if (p.framework) params.set("framework", p.framework);
  if (p.size) params.set("size", p.size);
  if (p.sbpf) params.set("sbpf", p.sbpf);
  const qs = params.toString();
  return qs ? `/?${qs}` : "/";
}

/** Build an href that toggles/patches one axis while preserving the rest. */
export function withPatch(p: RadarParams, patch: Partial<RadarParams>): string {
  return buildRadarHref({ ...p, ...patch });
}
