import {
  httpUrl,
  nearestWeakness,
  readPmpSecurity,
  schema,
  securityTxtSource,
  type ApiNearest,
  type ApiProgram,
  type ApiProgramDetail,
  type ApiRawEvent,
  type AuthorityClass,
  type Category,
  type EventEnrichment,
  type Network,
  type NoveltyBand,
  type RepoLink,
  type SecurityTxt,
  type SourceFrameworkFact,
  type LanguageFact,
  LEGACY_LAUNCHES,
  launchAt,
} from "@onrecord/core";
import { readBuildClues } from "./buildclues.js";

type SubjectRow = typeof schema.subjects.$inferSelect;
type EventRow = typeof schema.events.$inferSelect;

/** Lineage stored on subjects.facts by the classify stage. */
interface NearestFact {
  id: string;
  distance: number;
  peersWithin5?: number; // distinct programs within 5 similarity points of the nearest
  runnerUpDistance?: number | null; // 2nd-nearest distance
}

/** What the serializer needs to know about a nearest-relative program. */
export interface NearestMeta {
  name: string | null;
  isReference: boolean;
  deployedAt: string | null; // neighbor's first deploy — for the before/after-this hint
  sizeBytes: number | null; // against this program's size — see nearestWeakness()
  crate: string | null; // against this program's crate — see nearestWeakness()
  closedAt: string | null; // null = still open — lineage marks the dead ones
}

/** TLSH distance → display similarity. 0 = identical code, ≥300 = unrelated
 *  (same span the structural-novelty score uses, so the two never disagree). */
function similarityFromDistance(distance: number): number {
  return Math.max(0, Math.min(1, 1 - distance / 300));
}

function nearestOf(
  facts: { nearest?: NearestFact },
  sizeBytes: number | null,
  crate: string | null,
  meta?: Map<string, NearestMeta>,
): ApiNearest | null {
  const n = facts.nearest;
  if (!n || typeof n.distance !== "number") return null;
  const m = meta?.get(n.id);
  return {
    id: n.id,
    name: m?.name ?? null,
    similarity: Math.round(similarityFromDistance(n.distance) * 100) / 100,
    isReference: m?.isReference ?? false,
    deployedAt: m?.deployedAt ?? null,
    closedAt: m?.closedAt ?? null,
    peersWithin5: n.peersWithin5 ?? null,
    runnerUpSimilarity:
      typeof n.runnerUpDistance === "number"
        ? Math.round(similarityFromDistance(n.runnerUpDistance) * 100) / 100
        : null,
    // computed here, not in the UI: the radar card, the dossier and anything
    // else reading the API must agree on when this match can carry a name
    weak: nearestWeakness(n.peersWithin5, sizeBytes, m?.sizeBytes, crate, m?.crate),
  };
}

export function serializeEvent(row: EventRow): ApiRawEvent {
  return {
    id: row.id,
    network: row.network as Network,
    type: row.type as ApiRawEvent["type"],
    signature: row.signature,
    slot: row.slot,
    blockTime: row.blockTime?.toISOString() ?? null,
    programId: row.programId,
    authorityBefore: row.authorityBefore,
    authorityAfter: row.authorityAfter,
    sha256After: row.sha256After,
  };
}

export function serializeProgram(
  row: SubjectRow,
  clusterSize: number | null = null,
  nearestMeta?: Map<string, NearestMeta>,
): ApiProgram {
  const profile = row.profile ?? null;
  const facts = (row.facts ?? {}) as {
    social?: string;
    website?: string;
    hasSecurityTxt?: boolean;
    securityTxt?: unknown;
    pmpSecurity?: unknown;
    upgradeCount?: number;
    upgradeCountTruncated?: boolean;
    nearest?: NearestFact;
    funderAddress?: string;
    fundingLamports?: number;
    deployCostLamports?: number;
    idlSource?: "pmp" | "anchor-legacy";
    logoUrl?: string;
    repoUrlDead?: boolean;
    repoUrlRoot?: string;
    codeMatch?: ApiProgram["codeMatch"];
    incubation?: ApiProgram["incubation"];
    counterpart?: ApiProgram["counterpart"];
    multisig?: ApiProgram["multisig"];
    activity?: { t: number; c: number }[];
    momentum?: { txns24h: number; growth: number | null; txns24hTruncated?: boolean };
    closedAt?: string;
    interest?: ApiProgram["interest"];
    sourceFramework?: SourceFrameworkFact;
    language?: LanguageFact;
  };
  // A framework the binary cannot name, confirmed from the program's own repo.
  // Never over an Anchor reading: the bytes prove Anchor, a repo only claims.
  const fromSource =
    facts.sourceFramework?.framework && profile?.framework !== "anchor"
      ? facts.sourceFramework.framework
      : null;
  // Lean: a custom-toolchain binary with evidence outside it (language.ts)
  const lean = profile?.framework === "custom" && facts.language?.language === "Lean";
  // either home counts: the binary, or the PMP security account
  const secSource = securityTxtSource(facts);
  return {
    id: row.id,
    network: row.network as Network,
    name: row.name,
    deployedSlot: row.firstSeenSlot,
    deployedAt: row.firstSeenAt?.toISOString() ?? null,
    lastEventAt: row.lastEventAt?.toISOString() ?? null,
    band: (row.noveltyBand as NoveltyBand) ?? "variant",
    noveltyScore: row.noveltyScore ?? 0,
    category: (row.category as Category) ?? "unknown",
    sizeBytes: row.sizeBytes,
    instructionCount: row.instructionCount,
    idlPresent: row.idlPresent,
    idlSource: facts.idlSource ?? null,
    logoUrl: httpUrl(facts.logoUrl) ?? null,
    authorityClass: (row.authorityClass as AuthorityClass) ?? null,
    deployerFundingSource: row.deployerFundingSource,
    earlySigners: row.earlySigners,
    verified: row.verified,
    bucketId: row.bucketId,
    // the crate the binary leaked — programs built from the same source share
    // it even when each redeploy lands in its own copy bucket, so the radar
    // needs it to collapse a family into one card
    crate: row.crate,
    clusterSize,
    framework: fromSource ?? (lean ? "lean" : null) ?? profile?.framework ?? null,
    frameworkSource: fromSource ? "source" : lean ? "evidence" : profile?.framework ? "binary" : null,
    anchor: profile?.anchor ?? null,
    capabilities: profile?.capabilities ?? [],
    integrations: profile?.integrations ?? [],
    syscallCount: profile?.syscalls?.length ?? null,
    // scheme-guarded: these came out of attacker-controlled binaries and are
    // rendered as hrefs — rows ingested before the guard may hold bad schemes.
    // A repo the liveness sweep found gone is withheld from `repoUrl` rather
    // than flagged beside it: six consumers read this field (dossier link,
    // radar icon, avatar favicon, OG image, disclosure score, radar filter) and
    // a flag is only as good as the last one to remember to check it.
    // A stale pin (the repo lives, the commit it named is gone) falls back to
    // the repo root — still the source, still reachable. Only a genuinely dead
    // pointer is withheld.
    repoUrl: facts.repoUrlDead ? null : (httpUrl(facts.repoUrlRoot) ?? httpUrl(row.repoUrl)),
    repoUrlDeclared: facts.repoUrlDead ? httpUrl(row.repoUrl) : null,
    social: httpUrl(facts.social),
    website: httpUrl(facts.website),
    hasSecurityTxt: secSource !== null,
    securityTxtSource: secSource,
    closedAt: facts.closedAt ?? null,
    closed: Boolean(facts.closedAt),
    deployType: (row.deployType as "deploy" | "upgrade") ?? "deploy",
    firstDeployAt: launchAt(row.id, row.network, row.firstDeployAt?.toISOString() ?? null),
    launchUndated: row.network === "mainnet" && LEGACY_LAUNCHES[row.id]?.at === null,
    upgradeCount: facts.upgradeCount ?? 0,
    upgradeCountTruncated: facts.upgradeCountTruncated ?? false,
    funderAddress: facts.funderAddress ?? null,
    fundingAmountSol:
      typeof facts.fundingLamports === "number"
        ? Math.round((facts.fundingLamports / 1e9) * 1000) / 1000
        : null,
    deployCostSol:
      typeof facts.deployCostLamports === "number"
        ? Math.round((facts.deployCostLamports / 1e9) * 1000) / 1000
        : null,
    nearest: nearestOf(facts, row.sizeBytes, row.crate, nearestMeta),
    codeMatch: facts.codeMatch ?? null,
    incubation: facts.incubation ?? null,
    // never probed stays null; probed-and-absent is a stored `present: false`
    counterpart: facts.counterpart ?? null,
    multisig: facts.multisig ?? null,
    // radar rows carry a 48h sparkline; the detail serializer widens to 7d
    activity: facts.activity?.slice(-48) ?? null,
    momentum: facts.momentum
      ? {
          txns24h: facts.momentum.txns24h,
          growth: facts.momentum.growth,
          txns24hTruncated: facts.momentum.txns24hTruncated ?? false,
        }
      : null,
    interest: facts.interest ?? null,
  };
}

export function serializeProgramDetail(
  row: SubjectRow,
  events: EventRow[],
  neighbors: ApiProgramDetail["neighbors"],
  clusterSize: number | null,
  nearestMeta?: Map<string, NearestMeta>,
  sourceKin: ApiProgramDetail["sourceKin"] = [],
  references: ApiProgramDetail["references"] = { names: [], namedBy: [] },
  similarityTo: ApiProgramDetail["similarityTo"] = {},
  computeRank: ApiProgramDetail["computeRank"] = null,
): ApiProgramDetail {
  const facts = (row.facts ?? {}) as {
    securityTxt?: SecurityTxt;
    pmpSecurity?: unknown;
    repoLink?: RepoLink;
    sourceFramework?: SourceFrameworkFact;
    language?: LanguageFact;
    activity?: { t: number; c: number }[];
    rate?: { t: number; r: number }[];
    compute?: {
      median: number; p10: number; p90: number; max: number; cheapShare: number;
      requestedMedian: number | null; utilisation: number | null; noLimit: number;
      n: number; failed: number; sampledAt: string;
    };
  };
  // pull IDL instructions + notable strings from the most recent fingerprint
  let idlInstructions: string[] = [];
  let strings: string[] = [];
  let build: ApiProgramDetail["build"] = null;
  for (const e of events) {
    const fp = (e.enrichment as EventEnrichment).fingerprint;
    if (fp) {
      idlInstructions = fp.idl?.instructions ?? [];
      strings = (fp.strings ?? []).slice(0, 40);
      // before the cut: compiler paths are short and rarely in the first 40
      build = readBuildClues(fp.strings ?? []);
      break; // events are newest-first
    }
  }
  return {
    ...serializeProgram(row, clusterSize, nearestMeta),
    repoUrl: httpUrl(row.repoUrl),
    authority: row.authority,
    sha256: row.sha256,
    events: events.map(serializeEvent),
    neighbors,
    sourceKin,
    similarityTo,
    references,
    idlInstructions,
    strings,
    build,
    syscalls: row.profile?.syscalls ?? [],
    syscallSource: row.profile?.syscallSource ?? null,
    // handler names read off the binary — present for programs with no IDL
    instructionNames: row.profile?.instructionNames ?? [],
    instructionSource: row.profile?.instructionSource ?? null,
    securityTxt: facts.securityTxt ?? null,
    // raw JSON out of an account anyone with the key can rewrite — normalized
    // to the security.txt field set, never passed through as-is
    pmpSecurityTxt: readPmpSecurity(facts.pmpSecurity),
    // only a positive verdict is evidence for the page; a miss is bookkeeping
    sourceFramework: facts.sourceFramework?.framework ? facts.sourceFramework : null,
    // custom toolchain only: the language and the evidence for it (language.ts)
    language: facts.language ?? null,
    // the repo URL is a search hit rendered as an href — same scheme guard as
    // every other string that came out of a binary or a third party
    repoLink:
      facts.repoLink && httpUrl(facts.repoLink.repoUrl)
        ? { ...facts.repoLink, repoUrl: httpUrl(facts.repoLink.repoUrl)! }
        : null,
    activity: facts.activity ?? null, // full 7-day series on the dossier
    // the rate series, which — unlike the counts — does not saturate on a busy
    // program (momentum.ts)
    rate: facts.rate ?? null,
    // compute per transaction, the same reading the card draws (compute.ts)
    compute: facts.compute ?? null,
    // and where that reading sits in the corpus. Taken by the route, not here:
    // it is a full-table aggregate, and this function is pure over one row.
    computeRank,
  };
}
