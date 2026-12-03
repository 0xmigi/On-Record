import type { FastifyInstance } from "fastify";
import { and, desc, eq, gte, inArray, isNull, lt, lte, ne, or, sql } from "drizzle-orm";
import {
  db,
  schema,
  env,
  tlshDistance,
  fetchAnchorIdl,
  readUsage,
  sampleUsageNow,
  buildVersionDiffs,
  loadHistory,
  looksLikeProgramId,
  escapeLike,
  lineageSizeWindow,
  sharedPathCount,
  pathOverlap,
  isSourceRelative,
  type InstructionUsage,
  type StoredSample,
  type ApiCluster,
  type ApiCursorPage,
  type ApiProgram,
  type ApiProgramDetail,
  type ApiRawEvent,
  type Network,
  type NoveltyBand,
  LEGACY_LAUNCHES,
  launchAt,
} from "@onrecord/core";
import {
  serializeEvent,
  serializeProgram,
  serializeProgramDetail,
  type NearestMeta,
} from "../serialize.js";
import { timelineWithHistory } from "../history-events.js";
import { archiveDetail, searchArchive, type ApiArchivedProgram } from "../archive.js";
import { cachedWindowFunnel } from "../funnel.js";
import { buildDossier } from "../dossier.js";
import { buildBuilderProfile } from "../builder.js";
import { buildGithubAccount } from "../github-account.js";
import { edgesFor } from "../refs.js";
import { composeReply } from "../reply.js";
import { renderCardFor } from "../card.js";
import { addFromDevnet } from "../on-demand.js";
import { getVerificationView } from "../verification-view.js";
import { refreshDossier } from "../revalidate.js";
import { isSyntheticSignature } from "../timeline.js";
import type { BreakSummary } from "../verification-stamps.js";
import {
  isStale,
  rankUtilisation,
  sampleComputeOnDemand,
  type ComputeMissReason,
  type ComputeReading,
  type ComputeSample,
} from "../compute.js";

/** How old a usage sample may be before an opener pays to refresh it. A week:
 *  instruction mix moves slowly, and every surface renders the measurement time
 *  next to the counts, so an old sample is honest rather than wrong. */
const FILL_STALE_MS = Number(process.env.USAGE_FILL_STALE_MS ?? 7 * 24 * 3_600_000);
/** transactions decoded per measurement: 2 Parsed Events requests + the
 *  signature pages, ~22 Helius credits */
const FILL_PARSE = Number(process.env.USAGE_FILL_PARSE ?? 200);
/** rolling ceiling on measurements per hour, across every program. 10 is ≤~5k credits a day (was 40, ~21k: most
 *  of Helius's free plan on one button). */
const FILL_MAX_PER_HOUR = Number(process.env.USAGE_FILL_MAX_PER_HOUR ?? 10);

/** how long a page waits on a cold verification check before rendering without it */
const VERIFY_DEADLINE_MS = Number(process.env.VERIFY_DEADLINE_MS ?? 6_000);

/** one measurement per program at a time — concurrent openers share it */
const usageInFlight = new Map<string, Promise<StoredSample<InstructionUsage>>>();
/** same one-flight rule for compute: two people opening the same program is one
 *  reading, not two slots out of the sampler's hourly budget */
const computeInFlight = new Map<string, Promise<ComputeReading>>();
/** start times of the measurements taken in the last hour */
let fillsThisHour: number[] = [];

/** Claim one slot from the hourly budget, or report that there is none. */
function spendBudget(): boolean {
  const cutoff = Date.now() - 3_600_000;
  fillsThisHour = fillsThisHour.filter((t) => t > cutoff);
  if (fillsThisHour.length >= FILL_MAX_PER_HOUR) return false;
  fillsThisHour.push(Date.now());
  return true;
}

// ---------------------------------------------------------------------------
// Public read API (SPEC §7). Self-contained JSON, stable ids, cursor paging.
// Everything sits behind this one layer so auth/metering could be inserted
// later without changing routes.
// ---------------------------------------------------------------------------

const BANDS = new Set<NoveltyBand>(["clone", "variant", "novel"]);

function windowStart(window: string | undefined): Date | null {
  if (window === "all") return null;
  if (window === "month") return new Date(Date.now() - 30 * 86_400_000);
  if (window === "week") return new Date(Date.now() - 7 * 86_400_000);
  return new Date(Date.now() - 86_400_000); // default: rolling last 24h
}

/** cursor = base64("<lastSeenMs>:<id>") for stable recency-desc, id-desc paging */
function encodeCursor(ts: number, id: string): string {
  return Buffer.from(`${ts}:${id}`).toString("base64url");
}
function decodeCursor(cursor: string): { ts: number; id: string } | null {
  try {
    const [ts, id] = Buffer.from(cursor, "base64url").toString().split(":");
    if (ts === undefined || id === undefined) return null;
    const t = Number(ts);
    // a malformed cursor must page from the start, not become NaN → new Date(NaN) → 500
    if (!Number.isFinite(t) || t < 0) return null;
    return { ts: t, id };
  } catch {
    return null;
  }
}

/** Clamp a ?limit= query param to [1, max]; garbage and negatives fall back to
 *  the default instead of reaching Postgres as an invalid LIMIT. */
function parseLimit(raw: string | undefined, def: number, max: number): number {
  const n = Math.floor(Number(raw ?? def));
  if (!Number.isFinite(n) || n < 1) return def;
  return Math.min(n, max);
}

/** Resolve display metadata for the nearest-relative ids stashed in facts:
 *  name + whether the relative is a known reference (registry entity or
 *  verified build) rather than an anonymous peer deploy. */
async function nearestMetaFor(rows: { facts: unknown }[]): Promise<Map<string, NearestMeta>> {
  const ids = [
    ...new Set(
      rows
        .map((r) => ((r.facts ?? {}) as { nearest?: { id?: string } }).nearest?.id)
        .filter((id): id is string => Boolean(id)),
    ),
  ];
  if (!ids.length) return new Map();
  const relatives = await db
    .select({
      id: schema.subjects.id,
      name: schema.subjects.name,
      entityKey: schema.subjects.entityKey,
      verified: schema.subjects.verified,
      firstDeployAt: schema.subjects.firstDeployAt,
      firstSeenAt: schema.subjects.firstSeenAt,
      sizeBytes: schema.subjects.sizeBytes,
      crate: schema.subjects.crate,
      closedAt: sql<string | null>`${schema.subjects.facts} ->> 'closedAt'`,
    })
    .from(schema.subjects)
    .where(inArray(schema.subjects.id, ids));
  return new Map(
    relatives.map((r) => [
      r.id,
      {
        name: r.name,
        isReference: Boolean(r.entityKey) || r.verified,
        deployedAt: LEGACY_LAUNCHES[r.id] ? LEGACY_LAUNCHES[r.id]!.at : ((r.firstDeployAt ?? r.firstSeenAt)?.toISOString() ?? null),
        sizeBytes: r.sizeBytes,
        crate: r.crate,
        closedAt: r.closedAt,
      },
    ]),
  );
}

/** Programs sharing this one's crate, ranked by how much of the source tree
 *  they actually share. A shared name alone proves nothing — Raydium and
 *  Meteora both ship a crate called `amm` and share one file — so
 *  isSourceRelative() requires path evidence before anything is returned. */
async function resolveSourceKin(row: {
  id: string;
  network: string;
  crate: string | null;
  sourcePaths: string[] | null;
}): Promise<ApiProgramDetail["sourceKin"]> {
  if (!row.crate) return [];
  const candidates = await db
    .select({
      id: schema.subjects.id,
      name: schema.subjects.name,
      crate: schema.subjects.crate,
      sourcePaths: schema.subjects.sourcePaths,
      firstDeployAt: schema.subjects.firstDeployAt,
      firstSeenAt: schema.subjects.firstSeenAt,
      closedAt: sql<string | null>`${schema.subjects.facts} ->> 'closedAt'`,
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
  const kin = candidates
    .map((c) => {
      const theirs = c.sourcePaths ?? [];
      return {
        programId: c.id,
        name: c.name,
        crate: row.crate!,
        sharedFiles: sharedPathCount(mine, theirs),
        overlap: pathOverlap(mine, theirs),
        deployedAt: launchAt(c.id, row.network, (c.firstDeployAt ?? c.firstSeenAt)?.toISOString() ?? null),
        closedAt: c.closedAt,
      };
    })
    .filter((k) => isSourceRelative(row.crate, row.crate, k.sharedFiles, k.overlap))
    .sort((a, b) => b.sharedFiles - a.sharedFiles || b.overlap - a.overlap);

  return kin.slice(0, 10);
}

async function clusterSizes(bucketIds: (string | null)[]): Promise<Map<string, number>> {
  const ids = [...new Set(bucketIds.filter((b): b is string => Boolean(b)))];
  if (!ids.length) return new Map();
  const rows = await db
    .select({ id: schema.copyBuckets.id, n: schema.copyBuckets.memberCount })
    .from(schema.copyBuckets)
    .where(inArray(schema.copyBuckets.id, ids));
  return new Map(rows.map((r) => [r.id, r.n]));
}

/** Program rows as the API sends them, with the lineage each needs. */
async function serializeAll(rows: (typeof schema.subjects.$inferSelect)[]) {
  const [sizes, nearest] = await Promise.all([clusterSizes(rows.map((r) => r.bucketId)), nearestMetaFor(rows)]);
  return rows.map((r) => serializeProgram(r, r.bucketId ? (sizes.get(r.bucketId) ?? null) : null, nearest));
}

export function registerPublicRoutes(app: FastifyInstance): void {
  // --- the radar: ranked programs -----------------------------------------
  app.get<{ Querystring: { window?: string; band?: string; type?: string; cursor?: string; limit?: string; closed?: string; sort?: string; network?: string; category?: string; verification?: string; sbpf?: string } }>(
    "/api/radar",
    async (req): Promise<ApiCursorPage<ApiProgram>> => {
      const limit = parseLimit(req.query.limit, 30, 100);
      // ONE radar. Both clusters are surfaces of the same feed, so ?network is a
      // filter over it, not a separate product — omitted means both, and devnet
      // rows carry a label rather than living somewhere else. Devnet is scored by
      // the same formula now (pipeline.ts), which is what makes them orderable
      // against each other at all.
      const network =
        req.query.network === "devnet" || req.query.network === "mainnet" ? req.query.network : null;
      // Chronological is the default: it is already consumable, and the score is
      // still being tuned. ?sort=interest opts into the ranked view.
      const sort = req.query.sort === "interest" ? "interest" : "recent";
      const hasBand = !!(req.query.band && BANDS.has(req.query.band as NoveltyBand));
      const band = hasBand ? (req.query.band as NoveltyBand) : "novel";
      const type = req.query.type === "upgrade" ? "upgrade" : "deploy";
      const start = windowStart(req.query.window);
      // The window dates each stream by its own event. A new deploy is dated by
      // when the program first appeared (firstSeenAt); an upgrade by when its
      // code last changed (lastEventAt). deployType is a LIFETIME property — a
      // program keeps it forever once its ProgramData history shows an upgrade —
      // so dating the upgrade stream by firstSeenAt asked "which programs were
      // first seen in this window and have ever been upgraded", which hides
      // every upgrade of an established program. That is what left "last 24h"
      // showing only the handful of programs On Record happened to meet today.
      // Raw-SQL comparisons on this expression must bind an ISO string with a
      // ::timestamptz cast — the driver only auto-encodes Date when drizzle
      // knows the column type, which it doesn't through coalesce().
      const timeCol =
        type === "upgrade"
          ? sql`coalesce(${schema.subjects.lastEventAt}, ${schema.subjects.firstSeenAt})`
          : sql`${schema.subjects.firstSeenAt}`;
      const timeOf = (r: { firstSeenAt: Date | null; lastEventAt: Date | null }) =>
        type === "upgrade" ? (r.lastEventAt ?? r.firstSeenAt) : r.firstSeenAt;
      // closed programs (rent reclaimed) are the churn tail — hidden by default,
      // ?closed=1 shows them, ?closed=only isolates the graveyard.
      const closedMode = req.query.closed === "1" ? "include" : req.query.closed === "only" ? "only" : "hide";

      const conditions = [eq(schema.subjects.kind, "program")];
      if (network) conditions.push(eq(schema.subjects.network, network));
      // Category filters in SQL, not in the client over one page. It used to be
      // a client-side pass over the 50 rows already fetched, which was survivable
      // while there were five categories and most rows said `defi`. With thirteen
      // — and `unknown` holding most of the corpus — a page of 50 rarely contains
      // a single `perps` row, so every narrow chip rendered "the radar is quiet"
      // over a database with 127 of them.
      if (req.query.category) conditions.push(eq(schema.subjects.category, req.query.category));
      // Verification narrows in SQL for the same reason: verified programs
      // spread over every band and window are rarely in one fetched page.
      // "lost" = an upgrade replaced a verified build and no build since has
      // been seen verified (the summary verification-stamps.ts keeps).
      if (req.query.verification === "verified") {
        conditions.push(eq(schema.subjects.verified, true));
      } else if (req.query.verification === "lost") {
        conditions.push(
          sql`${schema.subjects.facts} ? 'verificationBreak' and (${schema.subjects.facts} -> 'verificationBreak' ->> 'restoredSeenAt') is null`,
        );
      }
      // sBPF version the current build targets (ELF e_flags), narrowed in SQL
      // like category: the stats page links each version's count here.
      const sbpf = /^v[0-3]$/.test(req.query.sbpf ?? "") ? Number(req.query.sbpf!.slice(1)) : null;
      if (sbpf != null) conditions.push(sql`(${schema.subjects.profile} ->> 'sbpfVersion')::int = ${sbpf}`);
      // The deploy stream tiers by novelty (novel/variant/clone) and always
      // passes an explicit band. The upgrade stream spans all bands — an
      // upgrade's lineage band is orthogonal to the fact that it was upgraded,
      // so only constrain by band when one is explicitly requested. Forcing the
      // default "novel" here is what left the upgrade tab empty: nearly every
      // real upgrade lands in variant/clone.
      if (hasBand) {
        conditions.push(eq(schema.subjects.noveltyBand, band));
      } else if (type === "deploy") {
        // No explicit band: show real deploys, which means novel AND variant.
        // `novel` alone hid most genuine finds (both of the last two were
        // variants) and `clone` is the bot tail — snipers, throwaways and
        // recycled bytecode are ALL band=clone (see web lib/lifecycle.ts
        // botKind), so excluding that one band is the bot filter.
        conditions.push(inArray(schema.subjects.noveltyBand, ["novel", "variant"]));
      }
      if (closedMode === "hide") {
        conditions.push(sql`(${schema.subjects.facts} ->> 'closedAt') is null`);
      } else if (closedMode === "only") {
        conditions.push(sql`(${schema.subjects.facts} ->> 'closedAt') is not null`);
      }
      // deploy vs upgrade stream. Unclassified (null) rows read as new deploys so
      // nothing silently disappears before the classifier has run.
      if (type === "upgrade") {
        conditions.push(eq(schema.subjects.deployType, "upgrade"));
      } else {
        conditions.push(
          or(eq(schema.subjects.deployType, "deploy"), isNull(schema.subjects.deployType))!,
        );
      }
      if (start) conditions.push(sql`${timeCol} >= ${start.toISOString()}::timestamptz`);
      // "newest" only makes sense for dated rows: undated reference-corpus
      // seeds would sort NULLS FIRST above every real deploy, and their ts=0
      // cursor would dead-end the next page.
      if (sort === "recent") conditions.push(sql`${timeCol} is not null`);

      const cur = sort === "recent" && req.query.cursor ? decodeCursor(req.query.cursor) : null;
      if (cur) {
        const curIso = new Date(cur.ts).toISOString();
        conditions.push(
          sql`(${timeCol} < ${curIso}::timestamptz or (${timeCol} = ${curIso}::timestamptz and ${schema.subjects.id} < ${cur.id}))`,
        );
      }

      const [rows, totalRows] = await Promise.all([
        db
          .select()
          .from(schema.subjects)
          .where(and(...conditions))
          .orderBy(
            ...(sort === "interest"
              ? [sql`${schema.subjects.noveltyScore} desc nulls last`, sql`${timeCol} desc nulls last`, desc(schema.subjects.id)]
              : [sql`${timeCol} desc nulls last`, desc(schema.subjects.id)]),
          )
          .limit(limit + 1),
        // true row count for the same slice — the radar's tier counts read
        // this, not items.length (which caps at the page limit)
        db
          .select({ n: sql<number>`count(*)` })
          .from(schema.subjects)
          .where(and(...conditions)),
      ]);

      const page = rows.slice(0, limit);
      const [sizes, nearest] = await Promise.all([
        clusterSizes(page.map((r) => r.bucketId)),
        nearestMetaFor(page),
      ]);
      const items = page.map((r) =>
        serializeProgram(r, r.bucketId ? (sizes.get(r.bucketId) ?? null) : null, nearest),
      );
      const last = page[page.length - 1];
      return {
        items,
        total: Number(totalRows[0]?.n ?? items.length),
        // cursor paging is recency-keyed; interest-ordered pages don't paginate
        nextCursor:
          sort === "recent" && rows.length > limit && last
            ? encodeCursor(timeOf(last)?.getTime() ?? 0, last.id)
            : null,
      };
    },
  );

  // --- one program: the dossier -------------------------------------------
  app.get<{ Params: { id: string } }>("/api/programs/:id", async (req, reply) => {
    const rows = await db.select().from(schema.subjects).where(eq(schema.subjects.id, req.params.id));
    const row = rows[0];
    if (!row) return reply.code(404).send({ error: "program not found" });

    // an 'extend' row is the poller's sighting of an extend, not a code change:
    // kept for the poller's bookkeeping, left off the timeline
    const events = await db
      .select()
      .from(schema.events)
      .where(and(eq(schema.events.programId, row.id), ne(schema.events.type, "extend")))
      .orderBy(desc(schema.events.slot))
      .limit(50);

    // Authority handoffs. SetAuthority doesn't move the ProgramData deploy
    // slot, so the poller never writes them to `events`; the loader record has
    // each one, decoded, with the key before and after. They belong on the
    // timeline: a handoff is what turns a verified program "not verified" in
    // explorers (OtterSec's status only counts the current authority's
    // signature), and without the row the page can't say where it happened.
    // The same read gives the code changes' own transactions: a poller
    // sighting has no signature (it watched account state), but the loader
    // record holds the deploy or upgrade at that slot, so the row can still
    // link to its receipt.
    const loaderRows = await db
      .select({
        kind: schema.loaderTxns.kind,
        network: schema.loaderTxns.network,
        signature: schema.loaderTxns.signature,
        outerIndex: schema.loaderTxns.outerIndex,
        innerIndex: schema.loaderTxns.innerIndex,
        slot: schema.loaderTxns.slot,
        blockTime: schema.loaderTxns.blockTime,
        authorityBefore: schema.loaderTxns.authorityBefore,
        authorityAfter: schema.loaderTxns.authorityAfter,
      })
      .from(schema.loaderTxns)
      .where(
        and(
          eq(schema.loaderTxns.programId, row.id),
          inArray(schema.loaderTxns.kind, ["deploy", "upgrade", "set_authority", "set_authority_checked"]),
          eq(schema.loaderTxns.failed, false),
        ),
      )
      .orderBy(desc(schema.loaderTxns.slot))
      .limit(200);
    const handoffs = loaderRows.filter((r) => r.kind === "set_authority" || r.kind === "set_authority_checked");
    const codeTxAt = new Map(
      loaderRows.filter((r) => r.kind === "deploy" || r.kind === "upgrade").map((r) => [`${r.network}:${r.slot}`, r.signature]),
    );

    // nearest bytecode relatives (size ±20% prefilter, TLSH distance)
    const neighbors: { programId: string; distance: number; name: string | null }[] = [];
    let distanceOf = new Map<string, number>();
    if (row.tlsh && row.sizeBytes) {
      const [lo, hi] = lineageSizeWindow(row.sizeBytes);
      const candidates = await db
        .select({ programId: schema.fingerprintCorpus.programId, tlsh: schema.fingerprintCorpus.tlsh })
        .from(schema.fingerprintCorpus)
        .where(
          and(
            eq(schema.fingerprintCorpus.network, row.network),
            gte(schema.fingerprintCorpus.sizeBytes, lo),
            lte(schema.fingerprintCorpus.sizeBytes, hi),
            ne(schema.fingerprintCorpus.programId, row.id),
          ),
        );
      const scored: { programId: string; distance: number }[] = [];
      for (const c of candidates) {
        if (!c.tlsh) continue;
        const d = tlshDistance(row.tlsh, c.tlsh);
        if (d !== null) scored.push({ programId: c.programId, distance: d });
      }
      scored.sort((a, b) => a.distance - b.distance);
      // Lineage renders a similarity figure on every row, and the distance for
      // every one of those rows is already sitting in `scored` — the route used
      // to compute the whole size window and then keep five. Hold on to the
      // ones lineage will actually show instead of making it print a category
      // where it could print a measurement.
      distanceOf = new Map(scored.map((c) => [c.programId, c.distance]));
      const top = scored.slice(0, 5);
      const names = top.length
        ? await db
            .select({ id: schema.subjects.id, name: schema.subjects.name })
            .from(schema.subjects)
            .where(inArray(schema.subjects.id, top.map((t) => t.programId)))
        : [];
      const nameMap = new Map(names.map((n) => [n.id, n.name]));
      for (const t of top) neighbors.push({ ...t, name: nameMap.get(t.programId) ?? null });
    }

    const [clusterSize, nearestMeta] = await Promise.all([
      row.bucketId
        ? clusterSizes([row.bucketId]).then((m) => m.get(row.bucketId!) ?? null)
        : Promise.resolve(null),
      nearestMetaFor([row]),
    ]);
    // Source lineage: who else compiled from this crate. Answers the question
    // TLSH structurally cannot — tail.trade is a build of Drift's crate (88
    // shared files) at bytecode distance 182, which no threshold would ever
    // call a relative. The crate name only nominates; the shared file count
    // decides (see core/sourcetree.ts).
    const sourceKin = await resolveSourceKin(row);
    // The reference graph: program ids this image embeds, and — the more
    // interesting direction — who embeds THIS one. Absent until the program has
    // been through reference extraction, which is why it degrades to empty
    // rather than erroring.
    const references = await edgesFor(row.network as Network, row.id);
    // The ids lineage puts in the table: bucket siblings, source relatives and
    // the nearest match. Only their distances are emitted — `scored` covers the
    // whole size window and dumping it would be a payload, not an answer.
    const bucketMembers = row.bucketId
      ? await db
          .select({ id: schema.subjects.id })
          .from(schema.subjects)
          .where(eq(schema.subjects.bucketId, row.bucketId))
          .limit(200)
      : [];
    const listed = new Set<string>([
      ...bucketMembers.map((m) => m.id),
      ...sourceKin.map((k) => k.programId),
    ]);
    // Where this program's compute utilisation sits among every program on
    // record carrying a reading. Corpus-relative or it says nothing — the raw
    // "uses 20% of what it reserves" is only a finding against a median.
    const computeRank = await rankUtilisation(
      row.network as Network,
      ((row.facts ?? {}) as { compute?: { utilisation?: number | null } }).compute?.utilisation,
    );
    const nearestId = ((row.facts ?? {}) as { nearest?: { id?: string } }).nearest?.id;
    if (nearestId) listed.add(nearestId);
    const similarityTo: Record<string, number> = {};
    for (const id of listed) {
      const d = distanceOf.get(id);
      // same span the structural-novelty score uses, so no two surfaces disagree
      if (d != null) similarityTo[id] = Math.round(Math.max(0, 1 - d / 300) * 100) / 100;
    }

    // who paid for the first deploy: the dossier's way into that wallet's profile
    const [genesis] = (await db.execute(sql`
      select fee_payer from loader_txns
      where network = ${row.network} and program_id = ${row.id} and kind = 'deploy' and not failed
      order by slot, outer_index limit 1
    `)) as unknown as { fee_payer: string }[];

    // the record table: live rows, with the backfilled history's own record in
    // its range (history-events.ts). The fingerprint-derived fields below still
    // read the live rows — the history's versions carry no IDL.
    const timeline = await timelineWithHistory(row.id, events, 100);
    const historyDeployer = timeline.history
      ? (timeline.history.loader.find((l) => l.signature === timeline.history?.first_deploy?.signature)?.fee_payer ?? null)
      : null;

    // handoffs the history doesn't already carry
    const seen = new Set(timeline.events.map((e) => `${e.network}:${e.signature}`));
    const handoffEvents = handoffs
      // one row per transaction: a wrapped call can log the same handoff twice
      .filter((h) => {
        const k = `${h.network}:${h.signature}`;
        if (seen.has(k)) return false;
        seen.add(k);
        return true;
      })
      .map((h) => ({
        id: `handoff:${h.signature}:${h.outerIndex}:${h.innerIndex}`,
        network: h.network as Network,
        type: "set_authority" as const,
        signature: h.signature,
        slot: h.slot,
        blockTime: h.blockTime?.toISOString() ?? null,
        programId: row.id,
        authorityBefore: h.authorityBefore,
        authorityAfter: h.authorityAfter,
        sha256After: null,
      }));

    const detail = serializeProgramDetail(
      row,
      events,
      neighbors,
      clusterSize,
      nearestMeta,
      sourceKin,
      references,
      similarityTo,
      computeRank,
    );
    return {
      ...detail,
      events: [
        ...timeline.events.map(serializeEvent).map((e) => {
          const sig = isSyntheticSignature(e.signature) ? codeTxAt.get(`${e.network}:${e.slot}`) : undefined;
          return sig ? { ...e, signature: sig } : e;
        }),
        ...handoffEvents,
      ].sort((a, b) => b.slot - a.slot),
      // an older loader's launch is the real first deploy, dated or not
      ...(timeline.history?.legacy_loader
        ? {
            firstDeployAt: timeline.history.first_deploy?.at ?? null,
            legacyLaunch: { at: timeline.history.first_deploy?.at ?? null, loader: timeline.history.legacy_loader, codeMatches: timeline.history.chain_check?.matches ?? null },
          }
        : {}),
      deployer: genesis?.fee_payer ?? historyDeployer,
    };
  });

  // --- one wallet: every program it shows up in, and how it acts ----------
  app.get<{ Params: { address: string }; Querystring: { network?: string } }>(
    "/api/builders/:address",
    async (req, reply) => {
      const address = req.params.address;
      if (!looksLikeProgramId(address)) return reply.code(400).send({ error: "not an address" });
      const network: Network = req.query.network === "devnet" ? "devnet" : "mainnet";
      const profile = await buildBuilderProfile(network, address, serializeAll);
      if (!profile) return reply.code(404).send({ error: "nothing on record for this address" });
      return profile;
    },
  );

  // --- one GitHub account: the programs and addresses proven to be its own --
  app.get<{ Params: { login: string } }>("/api/github/:login", async (req, reply) => {
    if (!/^[a-z\d][a-z\d_-]{0,60}$/i.test(req.params.login)) return reply.code(400).send({ error: "not a GitHub login" });
    const account = await buildGithubAccount(req.params.login, serializeAll);
    if (!account) return reply.code(404).send({ error: "no programs linked to this GitHub account" });
    return account;
  });

  // --- a program's full Anchor IDL (the human-readable interface) ----------
  // Both RPC-backed routes require the id to be on record: they drive metered
  // Helius work, and an unknown-id default would let anyone burn credits by
  // iterating arbitrary addresses.
  app.get<{ Params: { id: string } }>("/api/programs/:id/idl", async (req, reply) => {
    const rows = await db
      .select({ network: schema.subjects.network })
      .from(schema.subjects)
      .where(eq(schema.subjects.id, req.params.id));
    if (!rows[0]) return reply.code(404).send({ error: "unknown program" });
    const network = rows[0].network as "mainnet" | "devnet";
    const idl = await fetchAnchorIdl(network, req.params.id);
    return { idl };
  });

  // --- instruction usage: the program's real "shape" (decoded from recent txns)
  //
  // Reads the stored sample; it does NOT decode on demand. This used to run a
  // live 400-transaction parse per request — an unauthenticated ~400-credit GET,
  // so the Helius bill scaled with site traffic and ~2,500 requests could empty
  // a plan, and a five-minute sweep that re-measured every program anybody had
  // ever loaded was worse — it ran at its cap around the clock on an idle site.
  //
  // GET is free and never measures: it answers from `activity_samples`. The
  // measurement happens on POST, and only when a person actually opens the page
  // (see the fill route below).
  //
  // `sampledAt: null` means nobody has measured it yet, which the UI must show
  // as "not sampled yet" rather than as "no usage" — those are different facts.
  app.get<{ Params: { id: string } }>("/api/programs/:id/usage", async (req, reply) => {
    const rows = await db
      .select({ network: schema.subjects.network })
      .from(schema.subjects)
      .where(eq(schema.subjects.id, req.params.id));
    if (!rows[0]) return reply.code(404).send({ error: "unknown program" });
    const stored = await readUsage(req.params.id);
    return { usage: stored.value, sampledAt: stored.sampledAt?.toISOString() ?? null };
  });

  // --- fill: measure this one program, because somebody opened it ----------
  //
  // The cache filler. Deliberately POST: Next.js prefetches links by rendering
  // the page server-side, which is a GET — that is how the old design ended up
  // treating "this row scrolled past on the feed" as "somebody wants this", and
  // enrolled 6,000 programs into a paid refresh loop. A prefetch cannot reach
  // this route; only the client effect that runs after a real navigation does
  // (UsageSection.tsx), which also excludes every crawler that doesn't run JS.
  //
  // Three bounds, because this is the only unauthenticated path that spends:
  //   stale-only  a sample newer than FILL_STALE_MS is reused as-is. Repeat
  //               visitors, and everyone after the first, cost nothing.
  //   one-flight  concurrent openers of the same program share one measurement
  //               instead of each starting their own.
  //   budget      a rolling hourly ceiling across all programs. Worst case is
  //               therefore MAX_PER_HOUR x ~200 credits, whatever happens out
  //               there — and beyond it the route still answers, from the
  //               stored row, it just declines to spend.
  app.post<{ Params: { id: string } }>("/api/programs/:id/usage", async (req, reply) => {
    const rows = await db
      .select({ network: schema.subjects.network })
      .from(schema.subjects)
      .where(eq(schema.subjects.id, req.params.id));
    if (!rows[0]) return reply.code(404).send({ error: "unknown program" });
    const network = rows[0].network as "mainnet" | "devnet";
    const id = req.params.id;

    const stored = await readUsage(id);
    const age = stored.sampledAt ? Date.now() - stored.sampledAt.getTime() : Infinity;
    if (age < FILL_STALE_MS) {
      return { usage: stored.value, sampledAt: stored.sampledAt?.toISOString() ?? null, measured: false };
    }
    // join an existing measurement before touching the budget — the page opens
    // two sections against the same program, and that is one measurement, not
    // two slots
    let flight = usageInFlight.get(id);
    if (!flight) {
      if (!spendBudget()) {
        req.log.warn({ id }, "usage fill: hourly budget spent, serving the stored sample");
        return { usage: stored.value, sampledAt: stored.sampledAt?.toISOString() ?? null, measured: false };
      }
      flight = sampleUsageNow(network, id, { sample: FILL_PARSE }).finally(() => usageInFlight.delete(id));
      usageInFlight.set(id, flight);
    }
    try {
      const fresh = await flight;
      return { usage: fresh.value, sampledAt: fresh.sampledAt?.toISOString() ?? null, measured: true };
    } catch (err) {
      // a failed measurement must still render the page: hand back whatever was
      // stored (usually nothing) and let the reader see "not sampled yet"
      req.log.warn({ id, err: String(err) }, "usage fill failed");
      return { usage: stored.value, sampledAt: stored.sampledAt?.toISOString() ?? null, measured: false };
    }
  });

  // --- fill: take a compute reading, because somebody opened the page -----
  //
  // POST for the same reason the usage filler is POST: this is a metered path
  // (SAMPLE_N getTransaction calls) and a Next.js link prefetch is a GET. Only
  // the client effect in ComputeProfile.tsx, after a real navigation, reaches
  // it — which also excludes every crawler that does not run JS.
  //
  // The spend ceiling lives in compute.ts, not here, so the card and the page
  // draw from one budget rather than two. Beyond it this route still answers,
  // from the stored row; it just declines to spend.
  app.post<{ Params: { id: string } }>("/api/programs/:id/compute", async (req, reply) => {
    const rows = await db
      .select({ network: schema.subjects.network, facts: schema.subjects.facts })
      .from(schema.subjects)
      .where(eq(schema.subjects.id, req.params.id));
    if (!rows[0]) return reply.code(404).send({ error: "unknown program" });
    const id = req.params.id;
    const network = rows[0].network as Network;
    const stored = ((rows[0].facts ?? {}) as { compute?: ComputeSample }).compute ?? null;

    const answer = async (
      compute: ComputeSample | null,
      measured: boolean,
      reason: ComputeMissReason | null = null,
    ) => ({
      compute,
      computeRank: await rankUtilisation(network, compute?.utilisation),
      measured,
      // Only ever set when there is nothing to show. "too-quiet" is an answer
      // ABOUT the program; the page says so instead of implying a wait.
      reason: compute ? null : reason,
    });

    if (!isStale(stored)) return answer(stored, false);

    let flight = computeInFlight.get(id);
    if (!flight) {
      flight = sampleComputeOnDemand(network, id).finally(() => computeInFlight.delete(id));
      computeInFlight.set(id, flight);
    }
    try {
      const fresh = await flight;
      // No sample means the budget was spent, or the program is too quiet to
      // read. Either way the honest answer is whatever was already stored,
      // plus the reason there is nothing newer.
      return fresh.sample ? answer(fresh.sample, true) : answer(stored, false, fresh.reason);
    } catch (err) {
      req.log.warn({ id, err: String(err) }, "compute fill failed");
      return answer(stored, false, "failed");
    }
  });

  // --- the reply: one program in a post's worth of characters -------------
  // What the query bot posts back when somebody asks it about a program, and
  // the endpoint Ash can eyeball before any of it goes near X. Free — stored
  // rows only. `?limit=` to see how it reads at a different character budget.
  app.get<{ Params: { id: string }; Querystring: { limit?: string } }>(
    "/api/programs/:id/reply",
    async (req, reply) => {
      const draft = await composeReply(req.params.id, {
        limit: req.query.limit ? Number(req.query.limit) : undefined,
      });
      if (!draft) return reply.code(404).send({ error: "unknown program" });
      return { ...draft, chars: draft.text.length };
    },
  );

  // --- the share card: the same facts, drawn ------------------------------
  // HTML rather than an image: rendering is a headless screenshot, which the
  // API container has no business doing on a request path. This endpoint is
  // the capture surface — a renderer (local, or the bot's own worker) points
  // Chrome at it and posts the PNG. See card.ts.
  // The card as a PNG — the same bytes the bot attaches to a reply, so this
  // route IS the preview. Rendered in-process by resvg (card.ts); no browser.
  app.get<{ Params: { id: string } }>("/api/programs/:id/card.png", async (req, reply) => {
    const png = await renderCardFor(req.params.id);
    if (!png) return reply.code(404).send({ error: "unknown program" });
    return reply.type("image/png").header("cache-control", "public, max-age=300").send(png);
  });

  // --- a program known only from the archive --------------------------------
  // In the archive and never seen live (archive.ts). One
  // index row plus one R2 read; 404 when the archive holds nothing for it.
  app.get<{ Params: { id: string } }>("/api/archive/:id", async (req, reply) => {
    if (!looksLikeProgramId(req.params.id)) return reply.code(400).send({ error: "not an address" });
    const detail = await archiveDetail(req.params.id);
    if (!detail) return reply.code(404).send({ error: "not in the archive" });
    return detail;
  });

  // --- what changed between versions -------------------------------------
  // Pure DB read over the per-version descriptions already in events.enrichment.
  // No RPC, no bytecode, so it costs nothing per request and needs no sweep.
  app.get<{ Params: { id: string } }>("/api/programs/:id/versions", async (req, reply) => {
    const rows = await db
      .select({ id: schema.subjects.id })
      .from(schema.subjects)
      .where(eq(schema.subjects.id, req.params.id));
    // an archive-only program has no subjects row; its history alone is the record
    if (!rows[0] && !(await loadHistory(req.params.id))) return reply.code(404).send({ error: "unknown program" });
    const versions = await buildVersionDiffs(req.params.id);
    return { versions };
  });

  // --- verification, per version -----------------------------------------
  // The verify doctor over the live program, plus every earlier match kept on
  // the record (verification-view.ts). Cached 15 min. A cold check reads the
  // chain, OtterSec and GitHub, so a slow one answers 503 and keeps running to
  // fill the cache: the page renders without labels rather than waiting. When
  // that check lands, the page is rebuilt, or it would keep its label-less
  // render for its whole cache window (a day): every page first visited right
  // after a deploy did, until 30 Nov.
  //
  // Mainnet by default. ?network=own answers for the cluster the program's
  // record is on, which is how the /verification guide checks a devnet program.
  app.get<{ Params: { id: string }; Querystring: { network?: string } }>("/api/programs/:id/verification", async (req, reply) => {
    const rows = await db
      .select({ id: schema.subjects.id, network: schema.subjects.network })
      .from(schema.subjects)
      .where(eq(schema.subjects.id, req.params.id));
    if (!rows[0]) {
      if (req.query.network !== "own") return reply.code(404).send({ error: "unknown program" });
      // the guide asking about something not on record: it may have just been
      // deployed to devnet (on-demand.ts). The guide asks again once it's added.
      const added = await Promise.race([
        addFromDevnet(req.params.id),
        new Promise<"adding">((r) => setTimeout(() => r("adding"), VERIFY_DEADLINE_MS)),
      ]);
      if (added === "none") return reply.code(404).send({ error: "unknown program" });
      if (added === "busy") return reply.code(503).header("retry-after", "60").send({ error: "too busy to add it now" });
      return reply.code(503).header("retry-after", "5").send({ error: "adding" });
    }
    const network: Network = req.query.network === "own" && rows[0].network === "devnet" ? "devnet" : "mainnet";
    const check = getVerificationView(req.params.id, network);
    const view = await Promise.race([
      check,
      new Promise<undefined>((r) => setTimeout(() => r(undefined), VERIFY_DEADLINE_MS)),
    ]);
    if (view === undefined) {
      const id = req.params.id;
      void check.then((v) => {
        if (v) refreshDossier(id);
      });
      return reply.code(503).header("retry-after", "10").send({ error: "still checking" });
    }
    if (!view) return reply.code(503).send({ error: "verification check failed" });
    return view;
  });

  // --- verification breaks, across the corpus -----------------------------
  // Every upgrade On Record knows replaced a verified (or OtterSec-reproduced)
  // build, and whether a later version came back. Reads the summaries kept on
  // subjects.facts, never the events table. "restored" timing is when On Record
  // first SAW the new version verified, so it is an upper bound on how long the
  // re-verification took.
  app.get("/api/verification/breaks", async () => {
    const rows = await db
      .select({
        id: schema.subjects.id,
        name: schema.subjects.name,
        brk: sql<BreakSummary>`${schema.subjects.facts}->'verificationBreak'`,
      })
      .from(schema.subjects)
      .where(
        and(
          eq(schema.subjects.kind, "program"),
          eq(schema.subjects.network, "mainnet"),
          sql`${schema.subjects.facts} ? 'verificationBreak'`,
        ),
      );
    const restoredHours = rows
      .filter((r) => r.brk.restoredSeenAt && r.brk.blockTime)
      .map((r) => (Date.parse(r.brk.restoredSeenAt!) - Date.parse(r.brk.blockTime!)) / 3_600_000)
      .sort((a, b) => a - b);
    const open = rows.filter((r) => !r.brk.restoredSeenAt);
    return {
      total: rows.length,
      open: open.length,
      restored: rows.length - open.length,
      byEvidence: {
        verified: rows.filter((r) => r.brk.evidence === "verified").length,
        reproduced: rows.filter((r) => r.brk.evidence === "reproduced").length,
      },
      restoredWithinHoursMedian: restoredHours.length ? restoredHours[Math.floor((restoredHours.length - 1) / 2)] : null,
      openBreaks: open
        .map((r) => ({ programId: r.id, name: r.name, ...r.brk }))
        .sort((a, b) => b.slot - a.slot),
    };
  });

  // --- the LLM dossier: one program as plain text, with provenance ---------
  // Same id as the web dossier, so a pasted /p/<id> link maps straight to it.
  // Written for a reader that has to defend every sentence afterwards: corpus-
  // relative comparisons, how each fact was derived, and an explicit list of
  // what is NOT known. See dossier.ts.
  //
  // Traffic comes from the stored sample and is stamped with when it was taken.
  //   ?sample=0     omit the traffic section entirely
  //   ?sample=live  re-measure now and write through. Metered, seconds per
  //                 program — for when a claim is about to be published and
  //                 "as of 9 hours ago" is not good enough. Bounded like the
  //                 usage filler: stale-only, one-flight and an hourly ceiling
  //                 (traffic-live.ts), because this is an unauthenticated GET.
  app.get<{ Params: { id: string }; Querystring: { sample?: string } }>(
    "/api/programs/:id/dossier.md",
    async (req, reply) => {
      const mode = req.query.sample === "0" ? "off" : req.query.sample === "live" ? "live" : "stored";
      const md = await buildDossier(req.params.id, { sample: mode });
      if (!md) return reply.code(404).send({ error: "unknown program" });
      return reply.type("text/markdown; charset=utf-8").send(md);
    },
  );

  // --- the funnel / program stats (windowed) -------------------------------
  app.get<{ Querystring: { window?: string; network?: string } }>("/api/funnel", async (req) => {
    const network = req.query.network === "devnet" ? "devnet" : "mainnet";
    return cachedWindowFunnel(req.query.window, network);
  });

  // --- a clone cluster -----------------------------------------------------
  app.get<{ Params: { id: string } }>("/api/clusters/:id", async (req, reply) => {
    const rows = await db.select().from(schema.copyBuckets).where(eq(schema.copyBuckets.id, req.params.id));
    const bucket = rows[0];
    if (!bucket) return reply.code(404).send({ error: "cluster not found" });
    // the member's ORIGINAL deploy, not when this service first recorded it —
    // these dates sit on the dossier's lineage rail next to firstDeployAt for
    // the subject itself, and firstSeenAt dated a year-old program to the day
    // the poller noticed it
    // a raw fragment skips drizzle's per-column decoding, so this comes back as
    // whatever the driver hands over (a string, not a Date) — normalise below
    // rather than trusting either shape
    const memberDeployedAt = sql<string | Date | null>`coalesce(${schema.subjects.firstDeployAt}, ${schema.subjects.firstSeenAt})`;
    const members = await db
      .select({
        programId: schema.subjects.id,
        name: schema.subjects.name,
        deployedAt: memberDeployedAt,
        closedAt: sql<string | null>`${schema.subjects.facts} ->> 'closedAt'`,
      })
      .from(schema.subjects)
      .where(eq(schema.subjects.bucketId, bucket.id))
      .orderBy(desc(memberDeployedAt))
      .limit(200);
    const cluster: ApiCluster = {
      id: bucket.id,
      label: bucket.label,
      canonicalSha256: bucket.canonicalSha256,
      memberCount: bucket.memberCount,
      velocity6h: velocity6h(bucket.velocity),
      members: members.map((m) => ({
        programId: m.programId,
        name: m.name,
        deployedAt: m.deployedAt ? new Date(m.deployedAt).toISOString() : null,
        closed: m.closedAt != null,
        closedAt: m.closedAt,
      })),
    };
    return cluster;
  });

  // --- search: find a program by name, crate, repo or what it talks to -----
  // Ranked, not scored: an exact name beats a name prefix beats a name
  // substring beats an integration beats anything found in the binary. The
  // last tier is the interesting one — it matches crate names and error
  // identifiers in programs whose developers published nothing at all.
  app.get<{ Querystring: { q?: string; network?: string; limit?: string; sort?: string } }>(
    "/api/search",
    async (
      req,
    ): Promise<{ items: ApiProgram[]; query: string; truncated: boolean; archived?: ApiArchivedProgram[] }> => {
      const raw = (req.query.q ?? "").trim();
      const limit = parseLimit(req.query.limit, 20, 50);
      const sort = req.query.sort === "recent" ? "recent" : "relevance";
      // 2 chars is the floor a trigram index can serve without degrading to a
      // full scan, and single letters match essentially every binary anyway.
      if (raw.length < 2) return { items: [], query: raw, truncated: false };

      // a pasted address isn't a text query — resolve it as an id
      if (looksLikeProgramId(raw)) {
        const hit = await db.select().from(schema.subjects).where(eq(schema.subjects.id, raw));
        const row = hit[0];
        if (row) {
          const [sizes, nearest] = await Promise.all([
            clusterSizes([row.bucketId]),
            nearestMetaFor([row]),
          ]);
          return {
            items: [serializeProgram(row, row.bucketId ? (sizes.get(row.bucketId) ?? null) : null, nearest)],
            query: raw,
            truncated: false,
          };
        }
        // not seen live — the archive may still hold it (deployed and closed since 2022)
        return { items: [], query: raw, truncated: false, archived: await searchArchive(raw, 1) };
      }

      const q = escapeLike(raw.toLowerCase());
      const like = `%${q}%`;
      // Search spans both clusters whatever mode you're browsing in — a devnet
      // hit is still the answer to "where is this program", it just needs
      // labelling. No dedup pass is needed: subjects.id is the program address
      // and the primary key, so a program deployed to both clusters is one row,
      // and the mainnet upsert overwrites `network`. Its devnet history rides
      // along as the incubation fact the dossier already backlinks.
      //
      // Every predicate here MUST be served by a trigram index (lower(name) and
      // search_text, both gin_trgm_ops). One unindexed branch in an OR turns the
      // whole query into a sequential scan: `lower(profile::text) like …` did
      // exactly that, cast every program's profile to text on every keystroke,
      // and pushed text searches past the web's 10 s timeout (20 Nov 2026).
      // search_text already folds in repo, website, category, framework,
      // integrations, capabilities, IDL instructions, security.txt and the
      // binary strings (core/search.ts), so nothing findable was lost.
      // Trigrams need 3 characters: a 2-character query matches names only.
      const nameRank = sql<number>`case
        when lower(${schema.subjects.name}) = ${q} then 0
        when lower(${schema.subjects.name}) like ${q + "%"} then 1
        when lower(${schema.subjects.name}) like ${like} then 2
        else 3 end`;
      // mainnet outranks devnet within a match tier, regardless of which mode
      // you're browsing — a live program beats a rehearsal of one
      const clusterRank = sql<number>`case
        when ${schema.subjects.network} = 'mainnet' then 0 else 1 end`;
      const textMatch =
        raw.length >= 3
          ? or(
              sql`lower(${schema.subjects.name}) like ${like}`,
              sql`${schema.subjects.searchText} like ${like}`,
            )!
          : sql`lower(${schema.subjects.name}) like ${like}`;

      // Match quality first, then mainnet over devnet, then the tiebreak.
      //
      // The tiebreak is what ?sort= switches, and it matters more than it
      // looks: a broad query like "metadao" matches nothing by name, so
      // every hit lands in the bytecode tier and the tiebreak becomes the
      // whole ordering. Interest rank answers "what's worth seeing"; recency
      // answers "what happened lately". Tiers stay above both either way, so
      // searching a name never buries the program that owns it.
      const textRows = await db
        .select()
        .from(schema.subjects)
        .where(and(eq(schema.subjects.kind, "program"), textMatch))
        .orderBy(
          nameRank,
          clusterRank,
          ...(sort === "recent"
            ? [sql`${schema.subjects.firstSeenAt} desc nulls last`]
            : [sql`${schema.subjects.noveltyScore} desc nulls last`, desc(schema.subjects.firstSeenAt)]),
        )
        .limit(limit + 1);

      // A partial address ("SeamV2…") is a prefix of the primary key, matched
      // case-sensitively as base58 is. Separate query, so it can't drag the
      // text search back into a scan. Ranked after name hits, before text hits.
      const idRows = /^[1-9A-HJ-NP-Za-km-z]{4,43}$/.test(raw)
        ? await db
            .select()
            .from(schema.subjects)
            .where(and(eq(schema.subjects.kind, "program"), sql`${schema.subjects.id} like ${escapeLike(raw) + "%"}`))
            .limit(limit + 1)
        : [];
      const lowerName = (r: (typeof textRows)[number]): string => (r.name ?? "").toLowerCase();
      const nameHits = textRows.filter((r) => lowerName(r).includes(raw.toLowerCase()));
      const otherHits = textRows.filter((r) => !lowerName(r).includes(raw.toLowerCase()));
      const seen = new Set<string>();
      const rows = [...nameHits, ...idRows, ...otherHits].filter((r) => (seen.has(r.id) ? false : (seen.add(r.id), true)));

      const page = rows.slice(0, limit);
      const [sizes, nearest] = await Promise.all([
        clusterSizes(page.map((r) => r.bucketId)),
        nearestMetaFor(page),
      ]);
      return {
        items: page.map((r) =>
          serializeProgram(r, r.bucketId ? (sizes.get(r.bucketId) ?? null) : null, nearest),
        ),
        query: raw,
        truncated: rows.length > limit,
        // programs never seen live that the archive holds, matched on name or address prefix
        archived: await searchArchive(raw, Math.min(limit, 20)),
      };
    },
  );

  // --- raw loader events (power users) ------------------------------------
  app.get<{ Querystring: { cursor?: string; limit?: string; network?: string } }>(
    "/api/raw/events",
    async (req): Promise<ApiCursorPage<ApiRawEvent>> => {
      const limit = parseLimit(req.query.limit, 50, 200);
      // loader events: an 'extend' capture is bookkeeping (see /api/programs/:id)
      const conditions = [ne(schema.events.type, "extend")];
      if (req.query.network === "mainnet" || req.query.network === "devnet") {
        conditions.push(eq(schema.events.network, req.query.network));
      }
      if (req.query.cursor) conditions.push(lt(schema.events.id, req.query.cursor));
      const rows = await db
        .select()
        .from(schema.events)
        .where(and(...conditions))
        .orderBy(desc(schema.events.id))
        .limit(limit + 1);
      const page = rows.slice(0, limit);
      return {
        items: page.map(serializeEvent),
        nextCursor: rows.length > limit ? (page[page.length - 1]?.id ?? null) : null,
      };
    },
  );

  // --- sitemap: the dossiers worth a search result -------------------------
  //
  // Open mainnet programs with some identity. Must match isIndexable() in
  // apps/web/lib/indexable.ts, which marks every other dossier noindex.
  app.get("/api/sitemap", async () => {
    const rows = await db
      .select({ id: schema.subjects.id, lastEventAt: schema.subjects.lastEventAt })
      .from(schema.subjects)
      .where(
        and(
          eq(schema.subjects.network, "mainnet"),
          eq(schema.subjects.kind, "program"),
          sql`${schema.subjects.facts}->>'closedAt' is null`,
          or(
            sql`${schema.subjects.name} is not null`,
            eq(schema.subjects.verified, true),
            eq(schema.subjects.idlPresent, true),
            sql`coalesce(${schema.subjects.repoUrl}, '') <> ''`,
          ),
        ),
      )
      .orderBy(desc(schema.subjects.lastEventAt))
      .limit(45_000); // one sitemap file holds 50k
    return {
      items: rows.map((r) => ({ id: r.id, lastEventAt: r.lastEventAt?.toISOString() ?? null })),
    };
  });

  // --- radar as RSS: novel programs, newest first --------------------------
  app.get("/rss.xml", async (_req, reply) => {
    const rows = await db
      .select()
      .from(schema.subjects)
      .where(
        and(
          eq(schema.subjects.network, "mainnet"),
          eq(schema.subjects.kind, "program"),
          eq(schema.subjects.noveltyBand, "novel"),
        ),
      )
      .orderBy(desc(schema.subjects.firstSeenAt))
      .limit(50);
    const items = rows
      .map((r) => {
        const title = r.name ?? `Novel ${r.category ?? "program"} — ${r.id.slice(0, 8)}…`;
        const score = Math.round((r.noveltyScore ?? 0) * 100);
        return `    <item>
      <title>${escapeXml(title)}</title>
      <link>https://orb.helius.dev/address/${r.id}</link>
      <guid isPermaLink="false">${r.id}</guid>
      <pubDate>${new Date(r.firstSeenAt ?? r.createdAt).toUTCString()}</pubDate>
      <category>${r.category ?? "unknown"}</category>
      <description>${escapeXml(`novelty ${score}/100 · ${r.category ?? "unknown"} · ${r.instructionCount ?? "?"} instructions`)}</description>
    </item>`;
      })
      .join("\n");
    reply.type("application/rss+xml");
    return `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0">
  <channel>
    <title>On Record — novel program radar</title>
    <link>${env.PUBLIC_API_URL}</link>
    <description>Newly deployed Solana programs with no known relative on chain, ranked by novelty.</description>
${items}
  </channel>
</rss>`;
  });

  // --- saved lists: a shortlist that survives a cache clear ----------------
  //
  // No accounts. The browser mints an unguessable key, the list lives under it,
  // and the key doubles as a bookmarkable URL — whoever holds the link holds the
  // list. Everything stored is a public program address, so the only thing a
  // leaked key exposes is which programs someone bookmarked.
  //
  // Guarded because it is an unauthenticated write: the key must look like one
  // we would have minted, the ids must be real addresses, and the list is
  // capped. Otherwise it is free storage for anyone who finds the endpoint.
  const SAVE_KEY = /^[A-Za-z0-9_-]{16,64}$/;
  const SAVE_ADDRESS = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
  const SAVE_MAX = 500;

  app.get<{ Params: { key: string } }>("/api/saves/:key", async (req, reply) => {
    if (!SAVE_KEY.test(req.params.key)) return reply.code(400).send({ error: "bad key" });
    const [row] = await db
      .select({ ids: schema.savedLists.programIds, updatedAt: schema.savedLists.updatedAt })
      .from(schema.savedLists)
      .where(eq(schema.savedLists.id, req.params.key));
    // an unknown key is an empty list, not a 404 — a fresh browser and a
    // wiped one should behave identically
    return { programIds: row?.ids ?? [], updatedAt: row?.updatedAt?.toISOString() ?? null };
  });

  app.put<{ Params: { key: string }; Body: { programIds?: unknown } }>(
    "/api/saves/:key",
    async (req, reply) => {
      if (!SAVE_KEY.test(req.params.key)) return reply.code(400).send({ error: "bad key" });
      const raw = Array.isArray(req.body?.programIds) ? req.body.programIds : null;
      if (!raw) return reply.code(400).send({ error: "programIds must be an array" });
      const ids = [...new Set(raw.filter((v): v is string => typeof v === "string" && SAVE_ADDRESS.test(v)))].slice(0, SAVE_MAX);
      await db
        .insert(schema.savedLists)
        .values({ id: req.params.key, programIds: ids })
        .onConflictDoUpdate({
          target: schema.savedLists.id,
          set: { programIds: ids, updatedAt: new Date() },
        });
      return { programIds: ids };
    },
  );

  app.get("/health", async () => ({ ok: true }));
}

/** copies of a bucket in the trailing 6h, from the velocity jsonb */
function velocity6h(velocity: Record<string, unknown>): number {
  const cutoff = Date.now() - 6 * 3_600_000;
  let total = 0;
  for (const [hourKey, count] of Object.entries(velocity)) {
    const t = Date.parse(hourKey + ":00:00Z");
    if (Number.isFinite(t) && t >= cutoff) total += Number(count) || 0;
  }
  return total;
}

function escapeXml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}
