import { and, desc, eq, ne, sql } from "drizzle-orm";
import {
  db,
  schema,
  fetchProgramMetadata,
  normalizeIdl,
  readPmpSecurity,
  primitiveTier,
  readTraffic,
  sharedPathCount,
  pathOverlap,
  isSourceRelative,
  nearestWeakness,
  type ApiCounterpart,
  type EventEnrichment,
  type Network,
  type SecurityTxt,
  type SourceFrameworkFact,
  type LanguageFact,
  type TrafficSample,
  LEGACY_LAUNCHES,
} from "@onrecord/core";
import { familyFor } from "./interest.js";
import { rankUtilisation, sampleComputeOnDemand, type ComputeSample } from "./compute.js";
import { LIVE_STALE_MS, liveTraffic, type LiveDecline } from "./traffic-live.js";

// ---------------------------------------------------------------------------
// The LLM dossier: one program, as plain text, with the provenance attached.
//
// The web dossier is built for a person scanning; this is built for a reader
// that has to WRITE about the program afterwards and be able to defend every
// sentence. Three things follow from that, and they are the whole design:
//
//   1. Corpus-relative, not absolute. "362 KB" means nothing; "11× the median
//      for its framework, top 7% of 830" is a fact you can put in a post. Those
//      comparisons are database questions, so they belong here rather than
//      being re-derived by hand (differently) in every conversation.
//
//   2. Every line carries how it was derived. This is the generated form of the
//      method column in docs/posts/chancery.md — the section that makes the
//      "what if someone presses" pass writable instead of reconstructed.
//
//   3. Absent, zero and unknown stay distinct. "no IDL published" and "IDL not
//      checked" are different claims, and collapsing them is how a post ends up
//      asserting something nobody verified.
//
// It deliberately does NOT rank, score, or recommend. Judgement is the reader's
// job; this supplies evidence and its limits.
// ---------------------------------------------------------------------------

type SubjectRow = typeof schema.subjects.$inferSelect;

const KB = 1024;
const fmtBytes = (n: number | null): string =>
  n === null ? "unknown" : n >= KB ? `${Math.round(n / KB).toLocaleString()} KB (${n.toLocaleString()} B)` : `${n} B`;
const pct = (n: number): string => `${Math.round(n * 100)}%`;
const iso = (d: Date | null): string => d?.toISOString().replace(".000Z", "Z") ?? "unknown";

const compactCU = (n: number): string =>
  n >= 1_000_000 ? `${(n / 1_000_000).toFixed(1)}M` : n >= 1_000 ? `${Math.round(n / 1_000)}k` : String(n);

/** "64%" — how much more a transaction reserved than it burned, from the median
 *  per-transaction ratio. Capped, because a program using 1% of a 1.2M
 *  reservation produces a number that reads as a typo. */
function overRequest(utilisation: number): string {
  const over = 1 / utilisation - 1;
  return over > 9.99 ? ">999%" : `${Math.round(over * 100)}%`;
}

/** " (3.2 h ago)" — how old a stored measurement is, so its age is impossible
 *  to miss. A sample read without its age is the failure mode this guards. */
function ageSuffix(d: Date | null): string {
  if (!d) return "";
  const hours = (Date.now() - d.getTime()) / 3_600_000;
  if (hours < 1) return ` (${Math.max(1, Math.round(hours * 60))} min ago)`;
  if (hours < 48) return ` (${hours.toFixed(1)} h ago)`;
  return ` (${Math.round(hours / 24)} days ago)`;
}

/** `- **label** — value  ·  _how it was derived_` */
function fact(label: string, value: string | number | null | undefined, method: string): string {
  const v = value === null || value === undefined || value === "" ? "unknown" : String(value);
  return `- **${label}** — ${v}  ·  _${method}_`;
}

function daysSince(d: Date | null): number | null {
  return d ? Math.floor((Date.now() - d.getTime()) / 86_400_000) : null;
}

// --- corpus statistics -------------------------------------------------------
// Cached per network for a few minutes: these are full-table aggregates over a
// corpus that grows by ~157 rows a day, so a stale-by-minutes answer is exact
// enough for "how unusual is this" and saves a scan per program in a batch.

interface SyscallCensus {
  perSyscall: Map<string, number>;
  programsWithProfile: number;
  computedAt: number;
}
const syscallCensusCache = new Map<Network, SyscallCensus>();
const CENSUS_TTL_MS = 5 * 60_000;

async function syscallCensus(network: Network): Promise<SyscallCensus> {
  const hit = syscallCensusCache.get(network);
  if (hit && Date.now() - hit.computedAt < CENSUS_TTL_MS) return hit;

  const rows = await db.execute<{ syscall: string; n: number }>(sql`
    select s.value as syscall, count(*)::int as n
    from ${schema.subjects}, jsonb_array_elements_text(${schema.subjects.profile} -> 'syscalls') s
    where ${schema.subjects.network} = ${network}
    group by 1
  `);
  const [totals] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(schema.subjects)
    .where(and(eq(schema.subjects.network, network), sql`${schema.subjects.profile} is not null`));

  const census: SyscallCensus = {
    perSyscall: new Map(rows.map((r) => [r.syscall, Number(r.n)])),
    programsWithProfile: Number(totals?.n ?? 0),
    computedAt: Date.now(),
  };
  syscallCensusCache.set(network, census);
  return census;
}

interface SizeCohort {
  framework: string;
  n: number;
  median: number | null;
  atOrBelow: number;
}

/** Where this program's size sits among programs built the same way. Compared
 *  within framework because the distributions barely overlap — a 40 KB Anchor
 *  program is tiny and a 40 KB Pinocchio program is ordinary. Anchor v2 is
 *  compared only with v2: it is a rewrite on Pinocchio, and against the v1
 *  median every v2 build would read as unusually small. */
async function sizeCohort(
  network: Network,
  framework: string | null,
  anchorLine: string | null,
  sizeBytes: number | null,
): Promise<SizeCohort | null> {
  if (!framework || sizeBytes === null) return null;
  const v2 = framework === "anchor" && anchorLine === "2.x";
  const [row] = await db.execute<{ n: number; median: number | null; at_or_below: number }>(sql`
    select count(*)::int as n,
           percentile_cont(0.5) within group (order by ${schema.subjects.sizeBytes}) as median,
           count(*) filter (where ${schema.subjects.sizeBytes} <= ${sizeBytes})::int as at_or_below
    from ${schema.subjects}
    where ${schema.subjects.network} = ${network}
      and ${schema.subjects.profile} ->> 'framework' = ${framework}
      ${v2 ? sql`and ${schema.subjects.profile} -> 'anchor' ->> 'line' = '2.x'` : sql``}
      and ${schema.subjects.sizeBytes} is not null
  `);
  if (!row) return null;
  return {
    framework: v2 ? "anchor v2" : framework,
    n: Number(row.n),
    median: row.median === null ? null : Number(row.median),
    atOrBelow: Number(row.at_or_below),
  };
}

/** Programs built from the same crate, with shared-path evidence. Mirrors the
 *  dossier route's lineage panel so the two never disagree. */
async function sourceKin(row: SubjectRow): Promise<{ id: string; name: string | null; shared: number }[]> {
  if (!row.crate) return [];
  const candidates = await db
    .select({
      id: schema.subjects.id,
      name: schema.subjects.name,
      crate: schema.subjects.crate,
      sourcePaths: schema.subjects.sourcePaths,
    })
    .from(schema.subjects)
    .where(
      and(
        eq(schema.subjects.network, row.network),
        eq(schema.subjects.crate, row.crate),
        ne(schema.subjects.id, row.id),
      ),
    )
    .limit(200);
  const mine = row.sourcePaths ?? [];
  const kin: { id: string; name: string | null; shared: number }[] = [];
  for (const c of candidates) {
    const theirs = c.sourcePaths ?? [];
    const shared = sharedPathCount(mine, theirs);
    if (!isSourceRelative(row.crate, c.crate, shared, pathOverlap(mine, theirs))) continue;
    kin.push({ id: c.id, name: c.name, shared });
  }
  return kin.sort((a, b) => b.shared - a.shared).slice(0, 8);
}

// --- the document ------------------------------------------------------------

export interface DossierOptions {
  /** where the traffic section comes from.
   *    "stored"  the last sample the sweep took, rendered with its timestamp (default)
   *    "live"    re-measure now and write through — metered, seconds per program.
   *              Bounded: a sample under an hour old is reused, and there is an
   *              hourly ceiling (traffic-live.ts); past either, the stored one
   *              is rendered and the dossier says it is not live
   *    "off"     omit it, and say so rather than quietly leaving it out
   *  `true`/`false` are accepted as the old boolean spelling of stored/off. */
  sample?: "stored" | "live" | "off" | boolean;
}

export async function buildDossier(programId: string, opts: DossierOptions = {}): Promise<string | null> {
  const [row] = await db.select().from(schema.subjects).where(eq(schema.subjects.id, programId));
  if (!row) return null;

  const network = row.network as Network;
  const facts = (row.facts ?? {}) as {
    securityTxt?: SecurityTxt;
    hasSecurityTxt?: boolean;
    pmpSecurity?: unknown;
    sourceFramework?: SourceFrameworkFact;
    language?: LanguageFact;
    website?: string;
    social?: string;
    upgradeCount?: number;
    upgradeCountTruncated?: boolean;
    nearest?: { id: string; distance: number; peersWithin5?: number };
    funderAddress?: string;
    deployCostLamports?: number;
    incubation?: {
      firstDevnetAt?: string;
      incubationDays?: number;
      devnetIterations?: number;
      devnetProgramId?: string;
      matchedOn?: string;
    };
    counterpart?: ApiCounterpart;
    multisig?: { threshold?: number; members?: number; version?: string; address?: string };
    momentum?: { txns24h: number };
    closedAt?: string;
    interest?: { score: number; components: Record<string, number> };
    repoUrlDead?: boolean;
    compute?: ComputeSample;
  };
  const profile = row.profile ?? null;

  const events = await db
    .select()
    .from(schema.events)
    .where(eq(schema.events.programId, row.id))
    .orderBy(desc(schema.events.slot))
    .limit(50);

  let strings: string[] = [];
  for (const e of events) {
    const fp = (e.enrichment as EventEnrichment).fingerprint;
    if (fp) {
      strings = fp.strings ?? [];
      break;
    }
  }

  const [census, cohort, kin, family, metadata] = await Promise.all([
    syscallCensus(network),
    sizeCohort(network, profile?.framework ?? null, profile?.anchor?.line ?? null, row.sizeBytes),
    sourceKin(row),
    familyFor(row),
    fetchProgramMetadata(network, row.id).catch(() => null),
  ]);
  const idl = metadata?.idl ?? null;

  // The PMP security account, read now. Ingest probes it once, at deploy time,
  // and teams usually publish metadata minutes to days AFTER deploying — so the
  // stored copy is often missing or stale. Same RPC round-trip as the IDL.
  const pmpLive = metadata?.security != null;
  const pmpSec = readPmpSecurity(metadata?.security ?? facts.pmpSecurity);
  const binarySec = Boolean(facts.hasSecurityTxt || facts.securityTxt);
  const secWhere = [binarySec ? "in the binary" : null, pmpSec?.counts ? "PMP account" : null]
    .filter(Boolean)
    .join(" + ");

  // Traffic is read, not re-measured — see sample-sweep.ts for why. `sampledAt`
  // is carried alongside so the section can date its own numbers; a traffic
  // figure with no measurement time is a claim that cannot be defended.
  const mode: "stored" | "live" | "off" =
    opts.sample === false || opts.sample === "off"
      ? "off"
      : opts.sample === "live"
        ? "live"
        : "stored";

  let traffic: TrafficSample | null = null;
  let trafficAt: Date | null = null;
  let trafficError: string | null = null;
  let liveDeclined: LiveDecline | null = null;
  if (mode !== "off") {
    try {
      let stored;
      if (mode === "live") {
        const live = await liveTraffic(network, row.id);
        stored = live.sample;
        liveDeclined = live.declined;
      } else stored = await readTraffic(row.id);
      traffic = stored.value;
      trafficAt = stored.sampledAt;
    } catch (err) {
      trafficError = String(err);
    }
  }

  // Compute follows the same three modes as traffic, and the same rule: a
  // figure without its measurement time is a claim that cannot be defended.
  // "live" goes through sampleComputeOnDemand, which writes through, so the
  // dossier, the card and the API keep reading one number.
  let compute: ComputeSample | null = mode === "off" ? null : (facts.compute ?? null);
  if (mode === "live") compute = (await sampleComputeOnDemand(network, row.id)).sample ?? compute;
  const computeRank = await rankUtilisation(network, compute?.utilisation);

  const out: string[] = [];
  const h = (t: string) => out.push("", `## ${t}`, "");

  // a framework the binary cannot name, confirmed from the program's own repo
  const src = facts.sourceFramework;
  const fromSource = src?.framework && profile?.framework !== "anchor" ? src : null;
  const fwLabel = fromSource
    ? `${fromSource.framework} (from source)`
    : profile?.framework === "anchor" && profile.anchor
      ? `anchor ${profile.anchor.line}`
      : profile?.framework === "custom"
        ? facts.language
          ? `${facts.language.language}, custom toolchain (language from ${facts.language.evidence === "verified" ? "a verified build" : facts.language.evidence === "authors" ? "its authors' deploy list" : "its declared source"}: ${facts.language.detail} ${facts.language.href})`
          : "custom toolchain (not Rust/LLVM; language unknown, the binary can't say)"
        : (profile?.framework ?? "framework unknown");

  // --- header ---------------------------------------------------------------
  const legacy = network === "mainnet" ? LEGACY_LAUNCHES[row.id] : undefined;
  const undated = legacy?.at === null;
  const launched = legacy?.at ? new Date(legacy.at) : (row.firstDeployAt ?? row.firstSeenAt);
  out.push(`# ${row.name ?? "(unnamed)"} — \`${row.id}\``);
  out.push("");
  out.push(
    `${network} · ${fwLabel} · ${fmtBytes(row.sizeBytes)} · ` +
      `first deployed ${undated ? "on a date Solana does not record" : iso(launched)}` +
      (facts.closedAt ? ` · **CLOSED ${facts.closedAt}** (rent reclaimed)` : ""),
  );
  out.push("");
  out.push(
    "_Generated for analysis. Every line states how it was derived. " +
      "Absent, zero and unknown are kept distinct — do not read one as another._",
  );

  // --- identity -------------------------------------------------------------
  h("Identity and deployment");
  const age = undated ? null : daysSince(launched);
  out.push(fact("Name", row.name, row.name ? "recovered from bytecode or declared" : "no name recovered"));
  out.push(
    fact(
      "First deploy",
      undated ? null : iso(launched),
      legacy
        ? `older-loader Finalize in the archive${undated ? "; Solana holds no date for that block" : ""}`
        : "ProgramData signature history (oldest)",
    ),
  );
  out.push(
    fact(
      "Age",
      age === null ? null : `${age} days`,
      "derived from first deploy — a program is only NEW if this is small",
    ),
  );
  out.push(
    fact(
      "Upgrades",
      facts.upgradeCount === undefined
        ? null
        : `${facts.upgradeCount}${facts.upgradeCountTruncated ? "+ (history not fully read — this is a floor)" : ""}`,
      "successful upgrade instructions in the loader record",
    ),
  );
  out.push(fact("Last event", iso(row.lastEventAt), "events table"));
  out.push(
    fact(
      "Deploy classification",
      row.deployType,
      "'upgrade' means the program id already existed — NOT a new program",
    ),
  );
  out.push(fact("Size", fmtBytes(row.sizeBytes), "ProgramData account length"));
  out.push(
    fact(
      "Deploy cost",
      facts.deployCostLamports ? `${(facts.deployCostLamports / 1e9).toFixed(3)} SOL` : null,
      "rent paid to hold the bytecode — SOL locked up, not spent",
    ),
  );
  out.push(fact("Authority", row.authority, "ProgramData header"));
  out.push(
    fact(
      "Authority class",
      row.authorityClass === "hot_wallet"
        ? "hot_wallet — one key can replace the program at will"
        : row.authorityClass,
      "classifier; 'none' means immutable",
    ),
  );
  if (facts.multisig) {
    out.push(
      fact(
        "Multisig",
        `${facts.multisig.threshold ?? "?"}-of-${facts.multisig.members ?? "?"}` +
          (facts.multisig.version ? ` (Squads ${facts.multisig.version})` : "") +
          (facts.multisig.address ? ` at \`${facts.multisig.address}\`` : ""),
        "a 1-of-N threshold is a hot wallet wearing a multisig costume — say so if it is",
      ),
    );
  }
  out.push(fact("Funded by", facts.funderAddress, "funding trail walk from the deployer"));
  if (facts.incubation) {
    out.push(
      fact(
        "Devnet incubation",
        `first devnet sighting ${facts.incubation.firstDevnetAt ?? "?"} · ${facts.incubation.incubationDays ?? "?"} days before mainnet · ` +
          `${facts.incubation.devnetIterations ?? "?"} devnet iteration(s)` +
          (facts.incubation.devnetProgramId ? ` · devnet id \`${facts.incubation.devnetProgramId}\`` : "") +
          (facts.incubation.matchedOn ? ` · matched on ${facts.incubation.matchedOn}` : ""),
        "someone tested before shipping — a real signal, and matched on bytecode similarity not on the id",
      ),
    );
  }
  // Cross-cluster presence. The header of this document names ONE cluster
  // because subjects.id is the address alone — so a program running on both
  // reads as whichever cluster we saw last. Anything written above (size,
  // authority, upgrade count) describes THIS cluster only, and the counterpart
  // line is what stops that being read as the whole picture.
  if (facts.counterpart) {
    const cp = facts.counterpart;
    if (!cp.present) {
      out.push(
        fact(
          `Also on ${cp.network}`,
          "no — probed, nothing at this address",
          `direct getAccountInfo on ${cp.network} at ${cp.checkedAt.slice(0, 10)}`,
        ),
      );
    } else {
      const parts = [cp.alive === false ? "present but CLOSED there" : "yes — live"];
      if (cp.sizeBytes != null) parts.push(`${fmtBytes(cp.sizeBytes)} there`);
      if (cp.deployedAt) parts.push(`last deployed ${cp.deployedAt.slice(0, 10)}`);
      if (cp.authorityClass) parts.push(`authority ${cp.authorityClass}`);
      out.push(
        fact(
          `Also on ${cp.network}`,
          parts.join(" · "),
          `same program id, probed directly on ${cp.network} at ${cp.checkedAt.slice(0, 10)} — ` +
            `every OTHER line in this section describes ${row.network} only`,
        ),
      );
      if (cp.authorityClass && cp.authorityClass !== row.authorityClass) {
        out.push(
          fact(
            "Authority differs by cluster",
            `${row.network}: ${row.authorityClass ?? "unknown"} · ${cp.network}: ${cp.authorityClass}`,
            "a devnet hot key and a mainnet multisig on one program id are not the same fact — " +
              "never report the devnet class as if it governed the money",
          ),
        );
      }
    }
  }
  out.push(fact("SHA-256", row.sha256, "bytecode hash"));

  // --- disclosure -----------------------------------------------------------
  h("Disclosure");
  const disclosures = [
    ["name", Boolean(row.name)],
    ["repo", Boolean(row.repoUrl) && !facts.repoUrlDead],
    ["site or social", Boolean(facts.website || facts.social)],
    ["IDL", Boolean(row.idlPresent || idl)],
    ["security.txt", Boolean(secWhere)],
    ["verified build", Boolean(row.verified)],
  ] as const;
  out.push(
    fact(
      "Disclosure count",
      `${disclosures.filter(([, v]) => v).length} of 6 — ${disclosures
        .map(([k, v]) => `${k}: ${v ? "yes" : "no"}${k === "security.txt" && v ? ` (${secWhere})` : ""}`)
        .join(", ")}`,
      "these are six things a sniper never bothers with; all-absent is the 93% baseline",
    ),
  );
  out.push(fact("Repo", facts.repoUrlDead ? `${row.repoUrl} (DEAD — 404s)` : row.repoUrl, "declared or found; liveness checked"));
  out.push(fact("Website", facts.website, "security.txt or bytecode strings"));
  out.push(fact("Social", facts.social, "security.txt or bytecode strings"));
  out.push(fact("Verified build", row.verified ? (row.network === "devnet" ? "yes, on devnet" : "yes") : "no", `OtterSec ${row.network === "devnet" ? "devnet " : ""}verify lookup`));
  if (facts.securityTxt) {
    const s = facts.securityTxt as Record<string, unknown>;
    out.push(
      fact(
        "security.txt (in the binary)",
        Object.entries(s)
          .filter(([, v]) => typeof v === "string" && v)
          .map(([k, v]) => `${k}: ${v}`)
          .join(" · "),
        "embedded in the binary — self-declared by the deployer, NOT verified by anyone",
      ),
    );
  }
  if (pmpSec) {
    const body = [
      ...Object.entries(pmpSec.fields).map(([k, v]) => `${k}: ${v}`),
      ...pmpSec.extra.map((e) => `${e.key}: ${e.value}`),
    ].join(" · ");
    const where =
      `canonical Program Metadata account (seed "security"), written by the upgrade authority, ` +
      `${pmpLive ? "read live" : "as stored at ingest"} — self-declared, NOT verified by anyone, and rewritable without a redeploy`;
    out.push(
      pmpSec.counts
        ? fact("security.txt (PMP account)", body, where)
        : fact(
            "PMP security account",
            `${body} — no contact and no policy, so it is NOT counted as a security.txt`,
            where,
          ),
    );
  }
  const normIdl = normalizeIdl(idl);
  if (normIdl) {
    out.push(
      fact(
        "IDL",
        `${normIdl.instructions.length} instructions · ${normIdl.accounts.length} accounts · ` +
          `${normIdl.errors.length} errors · ${normIdl.types.length} types · ${normIdl.standard} dialect`,
        "published on-chain (Anchor legacy or Program Metadata Program)",
      ),
    );
  } else {
    out.push(fact("IDL", "not published", "probed both the legacy Anchor address and the PMP"));
  }

  // --- recovered shape ------------------------------------------------------
  h("Recovered shape");
  out.push(
    "_What the binary gives up with no source and no IDL. The source tree comes " +
      "out of Rust panic paths, which survive any release build — this is why ~85% " +
      "of anonymous programs are still legible._",
  );
  out.push("");
  if (fromSource) {
    const declaring = fromSource.crates.filter((c) => c.framework === fromSource.framework).map((c) => c.manifest);
    out.push(
      fact(
        "Framework",
        `${fromSource.framework} — ${fromSource.repo}: ${declaring.join(", ")} declares this program id and depends on ${fromSource.framework}-lang. The binary alone reads as ${profile?.framework ?? "unknown"}.`,
        `read from the source repo (${fromSource.repoFrom === "linked" ? "found by searching for the address — an inference" : fromSource.repoFrom === "pmp-security" ? "named in its PMP security account" : "declared"}), checked ${fromSource.checkedAt.slice(0, 10)}; nobody rebuilt it to prove these bytes came from that crate`,
      ),
    );
  }
  out.push(fact("Crate", row.crate, "dominant crate name in leaked panic paths"));
  const paths = row.sourcePaths ?? [];
  if (paths.length) {
    out.push("", "**Source tree** _(Rust panic paths)_", "```");
    for (const p of paths.slice(0, 60)) out.push(p);
    if (paths.length > 60) out.push(`… ${paths.length - 60} more`);
    out.push("```");
  } else {
    out.push(fact("Source tree", "none recovered", "no panic paths in the binary"));
  }
  const handlers = profile?.instructionNames ?? [];
  if (handlers.length) {
    out.push("", `**Handler names** (${handlers.length}, ${profile?.instructionSource ?? "source unknown"})`, "");
    out.push(handlers.slice(0, 80).map((n) => `\`${n}\``).join(" · "));
  }
  out.push("");
  out.push(fact("Capabilities", profile?.capabilities?.join(", "), "syscall groups"));
  out.push(fact("Integrations", profile?.integrations?.join(", "), "known program ids embedded in the binary"));

  // --- Anchor line ----------------------------------------------------------
  // A verdict, so it travels with the markers it rests on: each is a string or
  // byte pattern that can be checked against the binary directly.
  if (profile?.anchor) {
    h("Anchor line");
    out.push(
      fact(
        "Built with",
        `Anchor ${profile.anchor.line} (${profile.anchor.confidence} confidence)`,
        "marker strings and discriminator bytes read from the bytecode; the IDL's location is not used, since Anchor 1.0 already writes to Program Metadata",
      ),
    );
    for (const e of profile.anchor.evidence) out.push(`  - ${e}`);
  }

  // --- corpus position ------------------------------------------------------
  h("Position in the corpus");
  out.push(
    `_Comparisons are against ${census.programsWithProfile.toLocaleString()} profiled ${network} programs on record. ` +
      "Never describe this program as unusual without one of these numbers attached._",
  );
  out.push("");
  if (cohort && row.sizeBytes !== null) {
    const percentile = cohort.n ? Math.round((cohort.atOrBelow / cohort.n) * 100) : null;
    const ratio = cohort.median ? (row.sizeBytes / cohort.median).toFixed(1) : null;
    out.push(
      fact(
        "Size vs framework",
        `${ratio ? `${ratio}× the ${cohort.framework} median (${fmtBytes(cohort.median)})` : "median unknown"}` +
          `${percentile !== null ? ` · larger than ${percentile}% of ${cohort.n.toLocaleString()} ${cohort.framework} programs` : ""}`,
        "size distributions barely overlap between frameworks, so the comparison is within-framework",
      ),
    );
  }
  const syscalls = profile?.syscalls ?? [];
  if (syscalls.length) {
    out.push("", "**Syscalls, with corpus rarity**", "");
    out.push("| syscall | tier | programs on record | share |");
    out.push("|---|---|---|---|");
    const ranked = [...syscalls].sort(
      (a, b) => (census.perSyscall.get(a) ?? 0) - (census.perSyscall.get(b) ?? 0),
    );
    for (const s of ranked) {
      const n = census.perSyscall.get(s) ?? 0;
      const share = census.programsWithProfile ? (n / census.programsWithProfile) * 100 : 0;
      out.push(`| \`${s}\` | ${primitiveTier(s)} | ${n.toLocaleString()} of ${census.programsWithProfile.toLocaleString()} | ${share < 1 ? share.toFixed(2) : share.toFixed(0)}% |`);
    }
    out.push("");
    out.push(`_Syscall source: ${profile?.syscallSource ?? "unknown"}. Rarest first._`);
  } else {
    out.push(
      fact(
        "Syscalls",
        "none imported",
        "a program with no syscalls cannot log, CPI, or read a sysvar — check what it can possibly do",
      ),
    );
  }
  out.push("");
  out.push(
    fact(
      "Novelty band",
      `${row.noveltyBand ?? "unknown"} (score ${row.noveltyScore?.toFixed(4) ?? "—"})`,
      "structural distance to nearest known code — has misfired in BOTH directions; treat as a hint, never as the verdict",
    ),
  );
  if (facts.nearest) {
    // The card refuses to name a weak match (core/lineage.ts). The dossier is
    // read by something that will happily build a whole paragraph on a number,
    // so it has to carry the same verdict — a bare "TLSH distance 12" next to a
    // named program is an accusation of forking. Virtuals' Agentic Commerce
    // read that way against Zenex Revshare Pools before this line existed.
    const [near] = facts.nearest.id
      ? await db
          .select({
            name: schema.subjects.name,
            crate: schema.subjects.crate,
            sizeBytes: schema.subjects.sizeBytes,
          })
          .from(schema.subjects)
          .where(
            and(
              eq(schema.subjects.id, facts.nearest.id),
              eq(schema.subjects.network, row.network),
            ),
          )
      : [];
    const weak = nearestWeakness(
      facts.nearest.peersWithin5,
      row.sizeBytes,
      near?.sizeBytes,
      row.crate,
      near?.crate,
    );
    const why: Record<NonNullable<typeof weak>, string> = {
      crowd: "a lookalike crowd, so the score measures framework shape, not kinship",
      size: "too far apart in size to share a body of code",
      crate: `different crates (\`${row.crate}\` vs \`${near?.crate}\`), so this is framework shape, not shared code`,
    };
    out.push(
      fact(
        "Nearest relative",
        `${facts.nearest.id}${near?.name ? ` (${near.name})` : ""} at TLSH distance ${facts.nearest.distance}` +
          (facts.nearest.peersWithin5 ? ` · ${facts.nearest.peersWithin5} peers within 5 points` : "") +
          (weak ? ` · **NOT a relative** — ${why[weak]}` : ""),
        weak
          ? "this match is measured but disqualified — do not describe it as a fork, a variant of, or derived from that program"
          : "TLSH over the bytecode; many peers at the same distance means a generic cluster, not a fork",
      ),
    );
  }
  out.push(
    fact(
      "Family",
      `${family.size} member(s), ${family.closed} closed (basis: ${family.basis})`,
      "closed siblings = rent reclaimed. A family that closes nothing is paying to stay; one that buries its own is a factory",
    ),
  );
  if (kin.length) {
    out.push("", "**Same-crate kin** _(shared source-path count)_", "");
    for (const k of kin) out.push(`- \`${k.id}\`${k.name ? ` (${k.name})` : ""} — ${k.shared} shared files`);
  }

  // --- traffic --------------------------------------------------------------
  h("Traffic (sampled, not counted)");
  out.push(
    "_`txns24h` is NOT reported here. It has been wrong twice: once counting one " +
      "identical transaction repeated on a timer as adoption, once counting the " +
      "deployer's own loader operations as usage. What follows is parsed from real " +
      "transactions._",
  );
  out.push("");
  if (liveDeclined === "fresh") {
    out.push(
      fact(
        "Live sample",
        "not taken",
        `the stored sample is under ${Math.round(LIVE_STALE_MS / 60_000)} minutes old — it is served instead`,
      ),
    );
  } else if (liveDeclined === "budget") {
    out.push(
      fact(
        "Live sample",
        "not taken (hourly budget spent)",
        "the stored sample is served instead — try ?sample=live again within the hour",
      ),
    );
  }
  if (trafficError) {
    out.push(fact("Sample", "FAILED", `sampling errored: ${trafficError} — make no usage claim`));
  } else if (mode === "off") {
    out.push(fact("Sample", "not run (sampling disabled)", "drop ?sample=0 to read the stored sample"));
  } else if (!traffic && trafficAt === null) {
    // never measured is NOT "no traffic" — do not let one read as the other
    out.push(
      fact(
        "Sample",
        "not sampled yet",
        "nobody has measured this program's traffic — say nothing about its usage. " +
          "?sample=live measures it now",
      ),
    );
  } else if (!traffic) {
    out.push(
      fact(
        "Sample",
        `no signatures found (measured ${iso(trafficAt)})`,
        "the program id has no transaction history",
      ),
    );
  } else {
    out.push(
      fact(
        "Measured at",
        `${iso(trafficAt)}${ageSuffix(trafficAt)}`,
        "everything in this section was true then, not necessarily now — " +
          "?sample=live re-measures before you publish a claim",
      ),
    );
    out.push(
      fact(
        "Invocation share",
        `${traffic.invocations} of ${traffic.parsed} parsed transactions actually executed this program (${pct(traffic.invocationShare ?? 0)})`,
        "a low share means the traffic is happening NEAR the program, not through it",
      ),
    );
    out.push(fact("Signatures seen", traffic.signaturesSeen.toLocaleString(), "getSignaturesForAddress, newest first"));
    const shortWindow = traffic.spanHours !== null && traffic.spanHours < 1;
    out.push(
      fact(
        "Span",
        traffic.spanHours === null
          ? null
          : shortWindow
            ? `${Math.round(traffic.spanHours * 60)} minutes — the signature page filled up this fast`
            : `${traffic.spanHours} h`,
        "block times across the sample",
      ),
    );
    out.push(
      fact(
        "Implied rate",
        traffic.perDay === null
          ? null
          : `${traffic.perDay.toLocaleString()} txns/day` +
            (shortWindow ? " — **extrapolated from under an hour; quote the window, not this number**" : ""),
        "sample size ÷ span — an estimate, not a count",
      ),
    );
    out.push(
      fact(
        "Cadence (all traffic)",
        traffic.medianGapSeconds === null
          ? null
          : traffic.medianGapSeconds === 0
            ? "sub-second — several transactions per second, so aggregate cadence says nothing"
            : `median gap ${traffic.medianGapSeconds}s · ${traffic.regularity === null ? "regularity unmeasured" : `${pct(traffic.regularity)} of gaps within ±20% of median`}` +
              (traffic.looksScheduled ? " · **REGULAR — machine-driven, not users**" : ""),
        "organic traffic varies by orders of magnitude between transactions",
      ),
    );
    if (traffic.dominantPayer) {
      const d = traffic.dominantPayer;
      out.push(
        fact(
          "Busiest single payer",
          `\`${d.address}\` — ${d.invocations} invocations (${pct(d.share)} of sampled)` +
            (d.medianGapSeconds !== null && d.medianGapSeconds > 0
              ? ` · every ${d.medianGapSeconds}s` +
                (d.regularity !== null ? `, ${pct(d.regularity)} within ±20%` : "")
              : "") +
            (d.looksScheduled ? " · **ON A TIMER**" : "") +
            (d.address === row.authority ? " · **this is the upgrade authority**" : ""),
          "cadence measured per payer — a timer inside busy traffic is invisible in the aggregate",
        ),
      );
    }
    out.push(fact("Failed", traffic.errorShare === null ? null : pct(traffic.errorShare), "err field on the signature"));
    if (traffic.payload) {
      out.push(
        fact(
          "Payload",
          `${traffic.payload.min}–${traffic.payload.max} B · ${traffic.payload.distinct} distinct size(s)` +
            (traffic.payload.distinct === 1 ? " — **every call identical in size**" : "") +
            (traffic.payload.modalBytes ? ` · most common ${traffic.payload.modalBytes} B` : ""),
          "base58-decoded instruction data",
        ),
      );
    }
    if (traffic.accounts) {
      out.push(fact("Accounts per call", `${traffic.accounts.min}–${traffic.accounts.max}`, "instruction account list length"));
    }
    // Anchor dispatches on an 8-byte discriminator; native and Pinocchio switch
    // on the first byte. Which one applies is not always knowable — Chancery
    // publishes a full IDL and still dispatches on a leading `01 00`, so an
    // either/or guess would hide the real tag half the time. Show the byte
    // histogram always (it is never wrong), and add the 8-byte view only where
    // there is an IDL to match it against.
    if (traffic.leadingBytes.length) {
      out.push("", `**Instruction tags — first payload byte** (${traffic.leadingBytes.length} distinct)`, "");
      for (const t of traffic.leadingBytes) {
        out.push(`- \`0x${t.byte}\` — ${t.count} calls (${t.pct.toFixed(1)}%)`);
      }
      out.push("");
      out.push(
        "_The first byte is the instruction tag under native and Pinocchio dispatch. " +
          "One dominant tag means one code path is doing everything._",
      );
    }
    if (traffic.discriminators.length && (idl || profile?.framework === "anchor")) {
      out.push("", `**Leading 8 bytes** (${traffic.discriminators.length} distinct)`, "");
      for (const d of traffic.discriminators) {
        out.push(`- \`0x${d.disc}\` — ${d.count} calls (${d.pct.toFixed(1)}%)`);
      }
      out.push("");
      out.push(
        "_Anchor's discriminator is the first 8 bytes — match these against the IDL. " +
          "If they share a leading prefix the program is NOT using Anchor dispatch and " +
          "this table is tag-plus-arguments, not discriminators._",
      );
    }
    if (traffic.topFeePayers.length) {
      out.push("", "**Who pays**", "");
      for (const p of traffic.topFeePayers) {
        out.push(
          `- \`${p.address}\` — ${p.count} (${p.pct.toFixed(1)}%)` +
            (p.address === row.authority ? "  ← **the upgrade authority itself**" : ""),
        );
      }
    }
  }

  // --- compute --------------------------------------------------------------
  // Two numbers, and the gap between them is the story. SGP-0003 proposed
  // charging a resource fee per compute unit REQUESTED — so a program that
  // reserves 1.2M and burns 8.6k would pay for 1.2M. Any copy tying this to the
  // fee proposal has to use the requested figure, never the consumed one.
  h("Compute per transaction");
  out.push(
    "_Two different numbers. `computeUnitsConsumed` is the WHOLE transaction — a swap here " +
      "also pays for every program it routes through. **Own share** is this program alone, " +
      "summed from the `Program <id> consumed <n> of <m> compute units` lines the runtime " +
      "writes into the transaction log. Quote whichever you mean, and say which._",
  );
  out.push("");
  if (mode === "off") {
    out.push(fact("Sample", "not run (sampling disabled)", "drop ?sample=0 to read the stored reading"));
  } else if (!compute) {
    out.push(
      fact(
        "Sample",
        "not sampled yet",
        "nobody has taken a compute reading on this program — say nothing about what it " +
          "burns or reserves. ?sample=live measures it now",
      ),
    );
  } else {
    const at = new Date(compute.sampledAt);
    out.push(
      fact(
        "Measured at",
        `${iso(at)}${ageSuffix(at)}`,
        `${compute.n} transactions, newest first — a sample, not the program's history. ` +
          "?sample=live re-measures before you publish a claim",
      ),
    );
    out.push(
      fact(
        "CU consumed",
        `median ${compactCU(compute.median)} CU · ${compactCU(compute.p10)}–${compactCU(compute.p90)} for the middle 80%` +
          (typeof compute.max === "number" ? ` · heaviest ${compactCU(compute.max)}` : ""),
        "the spread, not the median alone — a single median lies about a bimodal " +
          "program, and half of these are bimodal",
      ),
    );
    // A reading taken before the requested figure existed carries no opinion on
    // it. Absent is not "none" — saying "no transaction set a limit" of a
    // reading that never looked is exactly the collapse this document refuses.
    const partialReading = typeof compute.max !== "number" || typeof compute.noLimit !== "number";
    // What the requested figure and the utilisation actually rest on. Every
    // figure in this section is a median over a DIFFERENT subset of the sample,
    // and the ones that do not carry their denominator get quoted as if they
    // described the program: `alpha_sol_vault` reserves 2,970 on 1 of 26 transactions
    // and burns 14,919, which reads as "uses 100% of what it reserves".
    const withLimit = typeof compute.noLimit === "number" ? compute.n - compute.noLimit : null;
    out.push(
      fact(
        "Own share",
        compute.selfMedian === undefined
          ? "not measured — this reading predates per-program attribution"
          : compute.selfMedian === null
            ? "no sampled transaction executed this program (it was named in them, not called)"
            : `median ${compactCU(compute.selfMedian)} CU of the ${compactCU(compute.median)} CU transaction` +
              (compute.selfShare != null ? ` — ${pct(compute.selfShare)} of the bill` : "") +
              (compute.selfN != null ? ` · ${compute.selfN} of ${compute.n} sampled transactions executed it` : ""),
        "summed per transaction from the runtime's own invocation logs, CPI passes included. " +
          "The ONLY per-program figure here — everything else in this section is transaction-level",
      ),
    );
    out.push(
      fact(
        "CU limit",
        compute.requestedMedian == null
          ? partialReading
            ? "not measured — this reading predates the requested figure. It will be retaken; ?sample=live forces it now"
            : "no sampled transaction set a compute limit"
          : `median ${compactCU(compute.requestedMedian)} CU via SetComputeUnitLimit` +
            (withLimit !== null ? ` · over the ${withLimit} of ${compute.n} sampled transactions that set one` : ""),
        "the number SGP-0003's resource fee would be charged on — what it costs to " +
          "ASK, not what the work cost",
      ),
    );
    out.push(
      fact(
        "CU limit used",
        compute.utilisation === null
          ? null
          : `${pct(compute.utilisation)} of what it reserves — over-requests by ${overRequest(compute.utilisation)}` +
            (withLimit !== null ? ` · from the ${withLimit} of ${compute.n} sampled transactions that set a limit` : ""),
        "median of consumed ÷ requested per transaction. The unused part is capacity " +
          "the scheduler reserved and nobody else could use. NOTE the denominator: this is a " +
          "median over the limit-setting transactions only, so on a program where most transactions " +
          "set no limit it describes a corner of the traffic, not the program",
      ),
    );
    out.push(
      fact(
        "Against the corpus",
        computeRank === null || compute.utilisation === null
          ? null
          : computeRank.below === null
            ? `only ${computeRank.n} program${computeRank.n === 1 ? "" : "s"} on record carr${computeRank.n === 1 ? "ies" : "y"} a reading — too few to rank against`
            : // `below` is the share of the corpus using a SMALLER fraction of its
              // reservation, so the sentence flips at the median. Stated the one
              // way for every program it read as the opposite of the finding at
              // the low end: Drift V2 has the lowest utilisation on record and
              // was described as "uses less of its reservation than 1%".
              `uses ${computeRank.below >= 0.5 ? "MORE" : "LESS"} of its reservation than ${pct(
                computeRank.below >= 0.5 ? computeRank.below : 1 - computeRank.below,
              )} of ${computeRank.n} programs on record` +
              (computeRank.median !== null ? ` · corpus median ${pct(computeRank.median)}` : ""),
        "utilisation is meaningless on its own — 20% is only a finding against a median",
      ),
    );
    out.push(
      fact(
        "No limit set",
        partialReading ? null : `${compute.noLimit} of ${compute.n} sampled transactions`,
        "those run on the per-instruction default, which is not a number the " +
          "transaction chose — a fee on requested compute lands on them differently",
      ),
    );
    out.push(
      fact(
        "Cheap transactions",
        typeof compute.cheapShare === "number" ? `${pct(compute.cheapShare)} under 2,000 CU` : null,
        "bookkeeping rather than work — a high share means the median describes cranks",
      ),
    );
    out.push(
      fact(
        "Failed",
        `${compute.failed} of ${compute.n}` +
          (compute.n > 0 && compute.failed > compute.n / 2
            ? ` — MOST OF THE SAMPLE. Every figure above describes those failures too`
            : ""),
        "free from the same request. Usually normal on a busy program — bots losing " +
          "races, not a defect. Do not lead with it",
      ),
    );
  }

  // --- limits ---------------------------------------------------------------
  h("What is not known");
  const gaps: string[] = [];
  if (!row.name) gaps.push("No name was recovered — the program declares nothing and leaked no crate name.");
  if (!row.verified) gaps.push("The build is not verified: the bytecode cannot be reproduced from any published source, so no repo can be said to *be* this program.");
  if (!idl && !handlers.length) gaps.push("Neither an IDL nor recovered handler names — instruction semantics are unknown, only discriminators.");
  if (!facts.funderAddress) gaps.push("The funding trail did not resolve — no statement can be made about who paid for the deploy.");
  if (!traffic) gaps.push("No traffic sample — make no claim at all about usage.");
  else if ((traffic.invocationShare ?? 1) < 0.5)
    gaps.push(
      `Only ${pct(traffic.invocationShare ?? 0)} of sampled transactions invoked the program. Whatever the rest are, they are not usage — identify them before describing this program as active.`,
    );
  if (!compute && mode !== "off")
    gaps.push("No compute reading — nothing can be said about what a transaction here burns or reserves.");
  else if (compute && compute.requestedMedian === null)
    gaps.push(
      "No sampled transaction set a compute limit, so there is no requested figure — the number SGP-0003 would price does not exist for this program, and utilisation is undefined rather than high.",
    );
  // Each of these is a figure above resting on a subset of the sample small
  // enough that quoting it as the program's would be wrong. They are gaps, not
  // findings — the reading is sound, it just does not support that sentence.
  if (compute && typeof compute.noLimit === "number" && compute.requestedMedian !== null) {
    const withLimitCount = compute.n - compute.noLimit;
    if (withLimitCount < compute.n / 2)
      gaps.push(
        `The reservation and utilisation figures rest on only ${withLimitCount} of ${compute.n} sampled transactions — the rest set no compute limit. They describe that corner of the traffic, not the program; do not quote either as "this program reserves X".`,
      );
    if (compute.requestedMedian < compute.median)
      gaps.push(
        `The median reservation (${compactCU(compute.requestedMedian)} CU) is SMALLER than the median transaction burn (${compactCU(compute.median)} CU). Within one transaction that is impossible — the runtime aborts at the limit — so the two medians are over different calls: the ones that set a limit are not the ones doing the work. Utilisation is meaningless here.`,
      );
  }
  if (compute && compute.n > 0 && compute.failed > compute.n / 2)
    gaps.push(
      `${compute.failed} of ${compute.n} sampled transactions failed, so the compute figures above are mostly the cost of failed calls. That is usually normal — bots losing races — but "a typical call burns X" is not a claim this sample supports.`,
    );
  if (
    compute &&
    typeof compute.selfN === "number" &&
    compute.selfMedian != null &&
    compute.selfN < compute.n / 2
  )
    gaps.push(
      `Own share rests on the ${compute.selfN} of ${compute.n} sampled transactions that actually executed the program; the other ${compute.n - compute.selfN} named it without calling it. The own-burn and the transaction burn are therefore medians over different sets of calls and cannot be subtracted from one another.`,
    );
  if (facts.securityTxt || pmpSec)
    gaps.push("Everything in security.txt is self-declared by whoever controls the program — in the binary or in its PMP account. It names an entity; it does not prove one.");
  if (!facts.counterpart)
    gaps.push(
      `The other cluster was never probed for this address, so whether the same program id also runs on ${row.network === "mainnet" ? "devnet" : "mainnet"} is unknown — not "no". Everything above describes ${row.network} only.`,
    );
  else if (facts.counterpart.present)
    gaps.push(
      `This program id is live on ${facts.counterpart.network} too, and the two clusters can be running different builds. Size, authority, upgrade count and traffic above are ${row.network} figures — do not carry them across.`,
    );
  if (row.noveltyBand === "clone")
    gaps.push("Banded as a clone: near-identical code exists on record. Check the sibling before calling anything here new.");
  if (compute && compute.selfMedian === null)
    gaps.push(
      "No sampled transaction actually executed this program — it was named in them, not called. The compute figures describe transactions NEAR it, not work it did.",
    );
  gaps.push("Purpose is never recoverable from bytecode. Anything about intent is inference and must be labelled as such.");
  for (const g of gaps) out.push(`- ${g}`);

  h("Method notes");
  out.push("- Source tree and handler names come from Rust panic paths and string tables — the developer's own names, not guesses.");
  out.push("- TLSH distance measures byte-level structure. It cannot see a shared source tree behind a different build, which is what the crate/kin section is for.");
  out.push("- Corpus comparisons are against programs *on record*, which is a sample of the chain, not the chain.");
  out.push(`- Generated ${new Date().toISOString()}.`);

  return out.join("\n") + "\n";
}
