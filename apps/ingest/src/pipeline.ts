import { and, desc, eq, gte, isNotNull, ne, sql } from "drizzle-orm";
import type { AnyPgColumn } from "drizzle-orm/pg-core";
import {
  db,
  schema,
  newId,
  enqueue,
  getQueue,
  getAccountWithBalance,
  getBalances,
  inspectProgramAccount,
  parseProgramDataAccount,
  sha256Hex,
  tlshHash,
  extractStrings,
  probeProgramMetadata,
  stageLogger,
  getConfig,
  getFundingTrail,
  getEarlyActivity,
  profileProgram,
  deriveBytecodeIdentity,
  buildSearchText,
  readPmpSecurity,
  recoverSourceTree,
  osecStatusAll,
  type Category,
  type EventEnrichment,
  type Fingerprint,
  type Network,
  type ScoreResult,
  type VerificationBreak,
} from "@onrecord/core";
import {
  appendToCorpus,
  categorize,
  checkVerification,
  classifyAuthority,
  classifyFingerprint,
  findEntityForAuthority,
  findEntityForProgram,
  inspectSquadsAuthority,
  markWatchlistMatched,
  resolveCodeMatch,
  watchDevnetNovel,
} from "@onrecord/enrich";
import { refreshInterest } from "./interest.js";
import { refreshDossier } from "./revalidate.js";
import { breakSummary, stampVerified } from "./verification-stamps.js";
import { tryExtractReferences } from "./refs.js";
import { linkIncubation } from "./incubation.js";
import { recordCounterpart } from "./counterpart.js";
import { isSyntheticSignature, recordGenesisDeploy } from "./timeline.js";
import { extendOnlyAt, loaderRecord } from "./loader-history.js";
import { buildCratesOf, buildMachineOf } from "./buildclues.js";

/** Bulk calls the live path may spend on one program's first walk: 5,000
 *  transactions, 500 credits. A ProgramData that busy is read oldest first and
 *  left 'truncated', so its upgrade count is shown as a floor. */
const LIVE_BULK_CALLS = 50;

type EventRow = typeof schema.events.$inferSelect;

async function loadEvent(eventId: string): Promise<EventRow> {
  const rows = await db.select().from(schema.events).where(eq(schema.events.id, eventId));
  if (!rows[0]) throw new Error(`event not found: ${eventId}`);
  return rows[0];
}

async function saveEnrichment(eventId: string, enrichment: EventEnrichment, stage: string): Promise<void> {
  await db
    .update(schema.events)
    .set({ enrichment: enrichment as Record<string, unknown>, pipelineStage: stage })
    .where(eq(schema.events.id, eventId));
}

function enrichmentOf(event: EventRow): EventEnrichment {
  return (event.enrichment ?? {}) as EventEnrichment;
}

// ---------------------------------------------------------------------------
// Stage 1 — fingerprint (SPEC §3): pull ProgramData bytes, hash + TLSH + IDL.
// ---------------------------------------------------------------------------

/** Bytes for an event whose ProgramData no longer exists — a version rebuilt
 *  from the archive's buffer writes (backfill-gap.ts). Everything after the
 *  read is the same path a live capture takes. */
export interface GivenBytecode {
  bytecode: Buffer;
  programDataBytes: number;
  upgradeAuthority: string | null;
}

export async function fingerprintStage(eventId: string, given?: GivenBytecode): Promise<void> {
  const log = stageLogger("fingerprint");
  const start = Date.now();
  const event = await loadEvent(eventId);
  const enrichment = enrichmentOf(event);
  const network = event.network as Network;

  // set_authority / close carry no bytecode — resolve the program id from the
  // record (prior deploy/upgrade rows share the ProgramData address) and move on.
  if (event.type === "set_authority" || event.type === "close") {
    if (!event.programId || event.programId === "unknown") {
      const resolved = event.programDataAddress
        ? await resolveProgramId(network, event.programDataAddress)
        : null;
      if (resolved) {
        await db.update(schema.events).set({ programId: resolved }).where(eq(schema.events.id, eventId));
      }
    }
    await saveEnrichment(eventId, enrichment, "fingerprinted");
    await enqueue("identify", { eventId });
    log.info({ eventId, ms: Date.now() - start, outcome: "no_bytecode" }, "done");
    return;
  }

  // Spam defense (SPEC §10): under backlog, authorities spraying deploys are
  // bucketed by authority without fetching bytes. Inline mode (live.js) has no
  // Redis at all — getQueue would open a BullMQ/ioredis connection that retries
  // localhost:6379 forever, hanging the poller on its first event and flooding
  // the logs (took down Railway on 2026-07-09). No queue ⇒ no backlog.
  const backlog =
    process.env.INLINE_PIPELINE === "1" ? 0 : await getQueue("fingerprint").getWaitingCount();
  if (backlog > 200 && event.authorityAfter) {
    const hourAgo = new Date(Date.now() - 3_600_000);
    const recent = await db
      .select({ n: sql<number>`count(*)` })
      .from(schema.events)
      .where(
        and(
          eq(schema.events.network, event.network),
          eq(schema.events.authorityAfter, event.authorityAfter),
          gte(schema.events.createdAt, hourAgo),
        ),
      );
    if (Number(recent[0]?.n ?? 0) > 10) {
      enrichment.skippedSpamWave = true;
      await saveEnrichment(eventId, enrichment, "skipped_spam_wave");
      log.info({ eventId, authority: event.authorityAfter, outcome: "skipped_spam_wave" }, "done");
      return;
    }
  }

  // Where the bytecode lives depends on the loader. Under the upgradeable
  // loader it is in a separate ProgramData account behind a 45-byte header;
  // under loader v1/v2 the program account IS the ELF, with no header and no
  // deploy slot. The seeder is the only producer of the latter (a live loader
  // event always names a ProgramData address), so a null here is deliberate.
  const address = event.programDataAddress;
  let bytecode: Buffer;
  let programDataBytes: number;
  let lockedLamports: number | null = null;
  let upgradeAuthority: string | null = null;
  if (given) {
    bytecode = given.bytecode;
    programDataBytes = given.programDataBytes;
    upgradeAuthority = given.upgradeAuthority;
  } else if (address) {
    const account = await getAccountWithBalance(network, address);
    if (!account) {
      enrichment.error = "programdata account not found (closed already?)";
      await saveEnrichment(eventId, enrichment, "fingerprint_failed");
      log.warn({ eventId, outcome: "account_missing" }, "done");
      return;
    }
    const parsed = parseProgramDataAccount(account.data);
    if (!parsed) {
      enrichment.error = "account is not a ProgramData account";
      await saveEnrichment(eventId, enrichment, "fingerprint_failed");
      return;
    }
    bytecode = parsed.bytecode;
    programDataBytes = account.data.length;
    // What the program's accounts hold, not what a formula says they should:
    // rent per byte has been cut more than once, differently on each cluster.
    // Both balances or nothing.
    if (event.programId) {
      try {
        const own = (await getBalances(network, [event.programId])).get(event.programId);
        if (own != null) lockedLamports = own + account.lamports;
      } catch (err) {
        log.warn({ eventId, err: String(err) }, "program account balance not read");
      }
    }
    upgradeAuthority = parsed.upgradeAuthority;
  } else {
    const acct = await inspectProgramAccount(network, event.programId);
    if (acct.kind !== "immutable") {
      enrichment.error = `expected an immutable loader program, got ${acct.kind}`;
      await saveEnrichment(eventId, enrichment, "fingerprint_failed");
      log.warn({ eventId, kind: acct.kind, outcome: "not_immutable" }, "done");
      return;
    }
    bytecode = acct.bytecode;
    // There is no ProgramData account, so there is no deploy rent to quote.
    programDataBytes = 0;
  }

  // one batched probe: PMP idl + PMP security + legacy anchor:idl accounts
  const md = event.programId
    ? await probeProgramMetadata(network, event.programId)
    : { idl: null, idlSource: null, security: null };

  const fp: Fingerprint = {
    sha256: sha256Hex(bytecode),
    tlsh: await tlshHash(bytecode),
    sizeBytes: bytecode.length,
    programDataBytes,
    ...(lockedLamports != null ? { lockedLamports } : {}),
    idl: md.idl,
    strings: extractStrings(bytecode),
  };
  enrichment.fingerprint = fp;
  enrichment.metadata = { idlSource: md.idlSource, security: md.security };

  // structured profile from the SBF bytecode: framework, syscalls, capabilities,
  // integrations (docs/GRADING.md §5). Feeds the radar's framework chip + the
  // eventual grading axes.
  enrichment.profile = profileProgram(bytecode, { idlInstructions: fp.idl?.instructions });

  // recovered identity from the binary: name (Rust panic paths / security.txt),
  // repo, socials, website — de-opaques ~half of anonymous programs.
  enrichment.bytecodeIdentity = deriveBytecodeIdentity(bytecode);

  // which programs on record this image NAMES. Free here and nowhere else: the
  // scan needs the bytecode, and this is the one stage that already holds it —
  // extracting later would mean re-downloading megabytes per program.
  await tryExtractReferences(network, event.programId, bytecode, fp.sha256);

  await db
    .update(schema.events)
    .set({
      enrichment: enrichment as Record<string, unknown>,
      pipelineStage: "fingerprinted",
      sha256After: fp.sha256,
      authorityAfter: event.authorityAfter ?? upgradeAuthority,
    })
    .where(eq(schema.events.id, eventId));

  await enqueue("identify", { eventId });
  log.info({ eventId, ms: Date.now() - start, sizeBytes: fp.sizeBytes, outcome: "ok" }, "done");
}

async function resolveProgramId(network: Network, programDataAddress: string): Promise<string | null> {
  const rows = await db
    .select({ programId: schema.events.programId })
    .from(schema.events)
    .where(
      and(
        eq(schema.events.network, network),
        eq(schema.events.programDataAddress, programDataAddress),
        isNotNull(schema.events.programId),
        sql`${schema.events.programId} != 'unknown'`,
      ),
    )
    .orderBy(desc(schema.events.slot))
    .limit(1);
  return rows[0]?.programId ?? null;
}

// ---------------------------------------------------------------------------
// Stage 2 — identify (SPEC §3): entity registry, verified builds, authority.
// ---------------------------------------------------------------------------

export async function identifyStage(eventId: string): Promise<void> {
  const log = stageLogger("identify");
  const start = Date.now();
  const event = await loadEvent(eventId);
  const enrichment = enrichmentOf(event);
  const network = event.network as Network;
  const programId = event.programId && event.programId !== "unknown" ? event.programId : null;

  const entity = programId ? await findEntityForProgram(programId) : null;
  const entityByAuthority =
    !entity && event.authorityAfter ? await findEntityForAuthority(event.authorityAfter) : null;

  const subjectRows = programId
    ? await db.select().from(schema.subjects).where(eq(schema.subjects.id, programId))
    : [];
  const prev = subjectRows[0];
  const newHash = enrichment.fingerprint?.sha256 ?? null;

  // The loader record, brought up to date: deploy vs upgrade, the upgrade
  // count, and whether this capture changed any code at all.
  const rec =
    event.programDataAddress && programId
      ? await loaderRecord(network, programId, {
          authority: event.authorityAfter,
          maxBulkCalls: LIVE_BULK_CALLS,
        })
      : null;

  // An extend, not an upgrade. The poller calls a known program's capture an
  // upgrade whenever the ProgramData header's slot moves, and ExtendProgram
  // moves it too without touching the code: 2,167 mainnet "upgrades" were
  // extends (2026-10-07). Retyped 'extend', the capture stays on record as the
  // poller's sighting but doesn't date the program (lastEventAt comes from the
  // loader record's last code change instead), bust the verification cache,
  // or reach anything that reads deploys and upgrades (alerts, the timeline,
  // the volume chart). Only where the loader record has read that slot.
  //
  // A program first seen on this cluster at an extend is still new to the
  // radar: if it would be graded as a deploy (no upgrade before it, so it
  // isn't relabelled below) it stays one. Otherwise a re-sighting must have
  // the bytes it had before, or something besides the extend changed.
  const firstOnCluster = prev?.network !== network;
  const graded =
    event.type === "deploy" &&
    !(rec && rec.upgrades > 0 && rec.genesis && rec.genesis.firstDeploySlot < event.slot);
  // (an event already typed 'extend' was retyped by repair-extend-captures.ts
  // before reaching this stage)
  const extendOnly =
    event.type === "extend" ||
    (rec !== null &&
      (event.type === "upgrade" || event.type === "deploy") &&
      isSyntheticSignature(event.signature) &&
      !(firstOnCluster && graded) &&
      (firstOnCluster || !newHash || !prev?.sha256 || newHash === prev.sha256) &&
      !rec.incomplete &&
      rec.newestSlot != null &&
      event.slot <= rec.newestSlot &&
      (await extendOnlyAt(network, programId!, event.slot)));
  if (extendOnly && event.type !== "extend") {
    await db.update(schema.events).set({ type: "extend" }).where(eq(schema.events.id, eventId));
  }

  // each cluster has its own OtterSec verifier; ask the one this event is on
  const verification =
    programId
      ? await checkVerification(programId, { network, bustCache: event.type === "upgrade" && !extendOnly })
      : { verified: false, repoUrl: null, commit: null, hash: null };
  // OtterSec can still say "verified" in the moments after an upgrade, about
  // the bytes it replaced; its build hash says which bytes it means
  const verifiedNow =
    verification.verified && (!verification.hash || !newHash || verification.hash === newHash);

  // exact-code lineage: does this bytecode match a verified build of some
  // OTHER program? (Self-matches are just the program's own verification.)
  const fpForMatch = enrichment.fingerprint;
  let codeMatch = null;
  if (fpForMatch?.sha256 && !verifiedNow) {
    const match = await resolveCodeMatch(fpForMatch.sha256);
    if (match && match.programId !== programId) {
      codeMatch = { programId: match.programId, repository: match.repository, trusted: match.trusted };
    }
  }

  const previousCommit = prev?.repoCommit ?? null;

  // Did this upgrade break a verification? The subject row still describes
  // the version before this one: verified, with its bytes' hash. Only the
  // program's newest event can break anything, so a backfill replaying an old
  // upgrade stays quiet.
  if (
    programId &&
    network === "mainnet" &&
    prev?.network === "mainnet" &&
    prev.verified &&
    prev.sha256 &&
    newHash &&
    prev.sha256 !== newHash &&
    !verifiedNow &&
    (!prev.lastEventAt || !event.blockTime || event.blockTime >= prev.lastEventAt)
  ) {
    enrichment.verificationBreak = await recordVerificationBreak(programId, prev);
  }

  let authorityClass = await classifyAuthority(network, event.authorityAfter);

  // deploy vs upgrade: count the successful `upgrade` instructions in the
  // loader record. Not ProgramData signatures — those also hold extends,
  // authority changes, failed attempts and every call that passes the account
  // in to check the admin, and counting them called 959 never-upgraded mainnet
  // programs upgraded (2026-10-06).
  let multisig = null;
  if (rec && event.programDataAddress && programId) {
    const upgradeCount = rec.upgrades;
    // a walk that stopped short and saw no upgrade is missing evidence, not
    // evidence of a new program: it keeps what the subject already said
    const upgraded = upgradeCount > 0 || (rec.incomplete && prev?.deployType === "upgrade");
    enrichment.deploy = {
      firstDeployAt: rec.genesis?.firstDeployAt?.toISOString() ?? null,
      deployType: upgraded ? "upgrade" : "deploy",
      upgradeCount,
      upgradeCountTruncated: rec.incomplete,
    };

    // Materialize the timeline. THE RECORD renders event rows, but a program
    // first seen mid-life (backfilled, or a poller sighting of an old program)
    // has only its capture event — labelled "deploy" though it's really a later
    // upgrade. When the program's first deploy predates this event, the
    // capture is an upgrade: relabel it and seed a genesis "deploy" row from the
    // first successful deploy, so the dossier shows first + last (deploy → upgrade).
    if (upgradeCount > 0 && rec.genesis && rec.genesis.firstDeploySlot < event.slot) {
      if (event.type === "deploy" && !extendOnly) {
        await db
          .update(schema.events)
          .set({ type: "upgrade" })
          .where(eq(schema.events.id, eventId));
      }
      await recordGenesisDeploy(network, event.programId, event.programDataAddress, rec.genesis);
    }

    // Squads governance hides behind a vault PDA (classified "program" above);
    // a loader instruction the vault signed names the multisig — decode its
    // threshold. Devnet skips it: nobody runs production governance on faucet SOL.
    if (rec.lastSignature && network !== "devnet" && (authorityClass === "program" || authorityClass === "squads")) {
      multisig = await inspectSquadsAuthority(network, rec.lastSignature);
      if (multisig) authorityClass = "squads";
    }
  }

  // The program-id → repo code search does NOT run here. Most deploys reaching
  // this stage are bot churn that gets closed within minutes, and the search
  // budget is 10/min; repo-link.ts sweeps the survivors instead.
  enrichment.identity = {
    entityId: entity?.id ?? entityByAuthority?.id ?? null,
    entityName: entity?.name ?? entityByAuthority?.name ?? null,
    entityCategory: entity?.category ?? entityByAuthority?.category ?? null,
    verified: verifiedNow,
    repoUrl: verification.repoUrl,
    repoCommit: verification.commit,
    previousCommit,
    authorityClass,
    tvl: entity?.tvl ?? null,
    codeMatch,
    multisig,
  };

  // The stage moves only once the subject is written. Moving it first meant a
  // failed write was never retried: the next tick resumed at classify, scored
  // the event and called it done, with no subject behind it.
  await saveEnrichment(eventId, enrichment, "fingerprinted");
  if (programId) {
    await upsertSubject(event, enrichment, extendOnly ? { lastCodeChangeAt: rec?.lastCodeChangeAt ?? null } : {});
  }
  await saveEnrichment(eventId, enrichment, "identified");

  await enqueue("classify", { eventId });
  log.info({ eventId, ms: Date.now() - start, entity: enrichment.identity.entityName, outcome: "ok" }, "done");
}

/** Keep the evidence for the version an upgrade just replaced, and describe
 *  the break. OtterSec still holds the build that reproduced the old bytes
 *  until the team verifies again, so this is the last moment to read it. */
async function recordVerificationBreak(
  programId: string,
  prev: { sha256: string | null; repoUrl: string | null; repoCommit: string | null },
): Promise<VerificationBreak> {
  const previousHash = prev.sha256!;
  const records = await osecStatusAll(programId);
  const build = records?.find((r) => r.executable_hash === previousHash) ?? null;
  if (build) {
    await stampVerified(
      programId,
      "mainnet",
      previousHash,
      { repoUrl: build.repo_url, commit: build.commit, verifiedAt: build.last_verified_at },
      "upgrade",
    );
  }
  return {
    previousHash,
    repoUrl: build?.repo_url ?? prev.repoUrl,
    commit: build?.commit ?? prev.repoCommit,
    evidence: "verified",
    detectedAt: new Date().toISOString(),
  };
}

/** `lastCodeChangeAt` is passed for an event that changed no code (an extend):
 *  the subject is dated by the loader record's last deploy or upgrade instead,
 *  else keeps the date it had, so an extend never floats it up the radar. */
async function upsertSubject(
  event: EventRow,
  enrichment: EventEnrichment,
  opts: { lastCodeChangeAt?: Date | null } = {},
): Promise<void> {
  // Cross-cluster guard: subjects are keyed by program id alone, and same-
  // keypair reuse across clusters is exactly what the lineage features track —
  // so a devnet echo of a program already tracked on mainnet must not clobber
  // the mainnet record (flipping network would drop it off the radar). The
  // devnet event row itself carries the lineage signal. The reverse direction —
  // a devnet-only subject debuting on mainnet — is a promotion and takes the
  // full update.
  if (event.network === "devnet") {
    const existing = await db
      .select({ network: schema.subjects.network })
      .from(schema.subjects)
      .where(eq(schema.subjects.id, event.programId));
    if (existing[0] && existing[0].network !== "devnet") return;
  }
  const fp = enrichment.fingerprint;
  const id = enrichment.identity;
  const bi = enrichment.bytecodeIdentity;
  const dep = enrichment.deploy;
  const md = enrichment.metadata;
  const pmpName = typeof md?.security?.name === "string" ? md.security.name : null;
  const sourceTree = recoverSourceTree(fp?.strings ?? []);
  const pmpLogo = typeof md?.security?.logo === "string" ? md.security.logo : null;
  // An undated seed (immutable loader-v1/v2 landmark — see EventEnrichment)
  // must stay undated: `now` would date a 2020 program as today's deploy and
  // float it to the top of the radar. Null keeps it out of every dated stream
  // while leaving it searchable and in the lineage corpus.
  const when = enrichment.undated ? null : (event.blockTime ?? new Date());
  const extend = opts.lastCodeChangeAt !== undefined;
  const values = {
    kind: "program" as const,
    network: event.network,
    // registry/entity name wins; else the developer's on-chain PMP declaration;
    // else the name recovered from the binary
    name: id?.entityName ?? pmpName ?? bi?.name ?? null,
    entityKey: id?.entityId ?? null,
    verified: id?.verified ?? false,
    // verified-build repo wins; else a repo URL found in the binary
    repoUrl: id?.repoUrl ?? bi?.repoUrl ?? null,
    repoCommit: id?.repoCommit ?? null,
    authorityClass: id?.authorityClass ?? null,
    authority: event.authorityAfter,
    sha256: fp?.sha256 ?? null,
    tlsh: fp?.tlsh ?? null,
    sizeBytes: fp?.sizeBytes ?? null,
    profile: enrichment.profile ?? null,
    firstDeployAt: dep?.firstDeployAt ? new Date(dep.firstDeployAt) : null,
    deployType: dep?.deployType ?? null,
    facts: {
      ...(bi ? { social: bi.social, website: bi.website, hasSecurityTxt: bi.hasSecurityTxt, anchor: bi.anchor } : {}),
      ...(bi?.securityTxt ? { securityTxt: bi.securityTxt } : {}),
      ...(dep ? { upgradeCount: dep.upgradeCount, upgradeCountTruncated: dep.upgradeCountTruncated ?? false } : {}),
      ...(fp?.lockedLamports ? { deployCostLamports: fp.lockedLamports } : {}),
      // the machine that compiled this version, from paths left in the bytes
      // (buildclues.ts); counted on the stats page
      ...(fp?.strings ? { buildMachine: buildMachineOf(fp.strings) } : {}),
      // the Solana SDK / framework crate versions it was built against
      // (buildclues.ts); counted on the stats page next to the build machine
      ...(fp?.strings ? { buildCrates: buildCratesOf(fp.strings) } : {}),
      ...(md?.idlSource ? { idlSource: md.idlSource } : {}),
      ...(pmpLogo ? { logoUrl: pmpLogo } : {}),
      ...(md?.security ? { pmpSecurity: md.security } : {}),
      ...(id?.codeMatch ? { codeMatch: id.codeMatch } : {}),
      ...(id?.multisig ? { multisig: id.multisig } : {}),
      // the latest break, on the small table, so corpus counts never scan events
      ...(enrichment.verificationBreak
        ? { verificationBreak: breakSummary(enrichment.verificationBreak, event.slot, event.blockTime) }
        : {}),
      // kept out of repoUrl on purpose: that column is the repo somebody
      // DECLARED (verified build / security.txt). This one was inferred by
      // searching public code, and the dossier says so.
      ...(id?.repoLink ? { repoLink: id.repoLink } : {}),
    },
    tvl: id?.tvl ?? null,
    lastEventAt: extend ? (opts.lastCodeChangeAt ?? when) : when,
    // the fork signal: crate name + own .rs tree, recovered from panic paths.
    // TLSH sees byte similarity; this sees shared source (sourcetree.ts).
    crate: sourceTree.crate,
    sourcePaths: sourceTree.paths.length ? sourceTree.paths : null,
    // what makes a program findable by name/crate/integration rather than only
    // by pasting its address (search.ts)
    searchText: buildSearchText({
      name: id?.entityName ?? pmpName ?? bi?.name ?? null,
      repoUrl: id?.repoUrl ?? bi?.repoUrl ?? null,
      website: bi?.website ?? null,
      social: bi?.social ?? null,
      securityTxt: bi?.securityTxt ?? null,
      pmpSecurityTxt: readPmpSecurity(md?.security)?.fields ?? null,
      framework: enrichment.profile?.framework ?? null,
      integrations: enrichment.profile?.integrations ?? null,
      capabilities: enrichment.profile?.capabilities ?? null,
      idlInstructions: fp?.idl?.instructions ?? null,
      strings: fp?.strings ?? null,
    }),
    updatedAt: new Date(),
  };
  await db
    .insert(schema.subjects)
    .values({ id: event.programId, firstSeenSlot: event.slot, firstSeenAt: when, ...values })
    .onConflictDoUpdate({
      target: schema.subjects.id,
      set: {
        ...values,
        ...(extend
          ? {
              lastEventAt: sql`coalesce(${opts.lastCodeChangeAt?.toISOString() ?? null}::timestamptz, ${schema.subjects.lastEventAt}, ${when?.toISOString() ?? null}::timestamptz)`,
            }
          : {}),
        // never un-name a subject the operator or registry already named
        name: sql`coalesce(${schema.subjects.name}, ${values.name})`,
        // …and keep that preserved name searchable: the rebuilt corpus only
        // knows what this event's binary leaked, which may not include it
        searchText: sql`lower(coalesce(${schema.subjects.name}, '')) || E'\n' || ${values.searchText}`,
        // merge facts: classify/score stash keys here (nearest, funder, …) that a
        // later event's identify pass must not clobber
        facts: sql`coalesce(${schema.subjects.facts}, '{}'::jsonb) || ${JSON.stringify(values.facts)}::jsonb`,
      },
    });
}

/** Merge keys into subjects.facts without touching the rest of the row.
 *  Network-scoped so a devnet event can never write onto a mainnet row that
 *  happens to share the program id (see upsertSubject's cross-cluster guard). */
async function mergeSubjectFacts(
  programId: string,
  network: Network,
  patch: Record<string, unknown>,
): Promise<void> {
  await db
    .update(schema.subjects)
    .set({
      facts: sql`coalesce(${schema.subjects.facts}, '{}'::jsonb) || ${JSON.stringify(patch)}::jsonb`,
      updatedAt: new Date(),
    })
    .where(and(eq(schema.subjects.id, programId), eq(schema.subjects.network, network)));
}

// ---------------------------------------------------------------------------
// Stage 3 — classify (SPEC §2, the gate): dedup → band + bucket.
// ---------------------------------------------------------------------------

export async function classifyStage(eventId: string): Promise<void> {
  const log = stageLogger("classify");
  const start = Date.now();
  const event = await loadEvent(eventId);
  const enrichment = enrichmentOf(event);
  const network = event.network as Network;
  const fp = enrichment.fingerprint;

  // Upgrades inherit identity — except a program's FIRST sighting. Devnet polls
  // hourly, so a program deployed and upgraded inside one hour is first seen as
  // an upgrade (identify relabels the capture and seeds a bytes-less genesis
  // row), and the gate never graded it. A cohort deploying the same assignment
  // landed as N unrelated "variant" cards with no family. Mainnet's reclassify
  // cron masked this; devnet has no such cron. A null band = never graded.
  const ungraded =
    event.type === "upgrade" &&
    fp != null &&
    (
      await db
        .select({ band: schema.subjects.noveltyBand })
        .from(schema.subjects)
        .where(and(eq(schema.subjects.id, event.programId), eq(schema.subjects.network, network)))
    )[0]?.band == null;

  if ((event.type === "deploy" || ungraded) && fp) {
    const classification = await classifyFingerprint(network, event.programId, fp, {
      authority: event.authorityAfter,
    });
    enrichment.classification = classification;

    await db
      .update(schema.subjects)
      .set({ bucketId: classification.bucketId, noveltyBand: classification.band })
      .where(and(eq(schema.subjects.id, event.programId), eq(schema.subjects.network, network)));

    // persist lineage so the radar/dossier can show "nearest relative" cheaply
    if (classification.nearestProgramId !== null && classification.nearestDistance !== null) {
      await mergeSubjectFacts(event.programId, network, {
        nearest: {
          id: classification.nearestProgramId,
          distance: classification.nearestDistance,
          peersWithin5: classification.nearestPeersWithin5,
          runnerUpDistance: classification.nearestRunnerUpDistance,
        },
      });
    }

    if (classification.watchlistHit) {
      await markWatchlistMatched(classification.watchlistHit.watchlistId, eventId);

      // incubation record (ROADMAP §1): this mainnet program was seen cooking
      // on devnet first — stash how long and how much iteration it saw there.
      // matchWatchlist only fires on mainnet, so this never runs for devnet.
      const wl = await db
        .select()
        .from(schema.watchlist)
        .where(eq(schema.watchlist.id, classification.watchlistHit.watchlistId));
      if (wl[0]) {
        const debutMs = (event.blockTime ?? new Date()).getTime();
        const incubationDays =
          Math.round(Math.max(0, (debutMs - wl[0].firstSeenAt.getTime()) / 86_400_000) * 10) / 10;
        // true iteration count = devnet deploy/upgrade events for the sighted
        // devnet program id; falls back to the fingerprint's redeploy counter
        // for seeded rows with no event history
        let devnetIterations = wl[0].deployCount;
        if (wl[0].programId) {
          const n = await db
            .select({ n: sql<number>`count(*)` })
            .from(schema.events)
            .where(
              and(
                eq(schema.events.network, "devnet"),
                eq(schema.events.programId, wl[0].programId),
                ne(schema.events.type, "extend"),
              ),
            );
          devnetIterations = Math.max(devnetIterations, Number(n[0]?.n ?? 0));
        }
        await mergeSubjectFacts(event.programId, network, {
          incubation: {
            devnetProgramId: wl[0].programId,
            firstDevnetAt: wl[0].firstSeenAt.toISOString(),
            incubationDays,
            devnetIterations,
            matchedOn: classification.watchlistHit.matchedOn,
          },
        });
      }
    }

    // Devnet still feeds the watchlist, but it no longer stops here. One radar:
    // the same pipeline and the same score run on both clusters, because two
    // scores would produce two incomparable numbers and a merged feed could
    // never order them against each other.
    if (network === "devnet" && classification.band === "novel") {
      await watchDevnetNovel(event.programId, fp, event.authorityAfter);
    }
  }

  if (fp) await appendToCorpus(network, event.programId, fp);
  await saveEnrichment(eventId, enrichment, "classified");

  // Same-address devnet lineage — the strongest incubation link, and the one the
  // watchlist path above cannot see (it needs a novel, still-similar devnet
  // build). Runs on upgrades too, not just the debut: a team that keeps staging
  // on devnet after launch should have that reflected, and devnet history we
  // polled late still gets picked up. The chain probe is reserved for genuine
  // debuts — on an upgrade, our own record is already the better source.
  if (network === "mainnet") {
    await linkIncubation(
      event.programId,
      enrichment.deploy?.firstDeployAt ? new Date(enrichment.deploy.firstDeployAt) : event.blockTime,
      { probeChain: event.type === "deploy" },
    );
  }

  // Cross-cluster presence. Incubation above answers "was this on devnet
  // first?", which only ever fires on a mainnet event. A devnet row asks the
  // opposite question — "is this live on mainnet right now?" — and nothing
  // answered it, so 106 devnet rows were shown as devnet-only while running on
  // mainnet. One probe, both directions, never fatal to the stage.
  await recordCounterpart(network, event.programId);

  await enqueue("score", { eventId });
  log.info({ eventId, ms: Date.now() - start, band: enrichment.classification?.band, outcome: "ok" }, "done");
}

// ---------------------------------------------------------------------------
// Stage 4 — score (SPEC §2): composite novelty. The radar ranks on this.
// ---------------------------------------------------------------------------

export async function scoreStage(eventId: string): Promise<void> {
  const log = stageLogger("score");
  const start = Date.now();
  const event = await loadEvent(eventId);
  const enrichment = enrichmentOf(event);
  const network = event.network as Network;
  const cfg = await getConfig();
  const w = cfg.noveltyWeights;

  const fp = enrichment.fingerprint;
  const id = enrichment.identity;
  const cls = enrichment.classification;

  const band = cls?.band ?? "variant";
  const structural = cls?.structuralNovelty ?? 0;
  const idlPresent = Boolean(fp?.idl);
  // An IDL is authoritative, but most programs never publish one. The profiler
  // recovers the handler names from the binary for those, so interface surface
  // is no longer scored as zero for everything that isn't Anchor-with-an-IDL.
  const instructionCount =
    fp?.idl?.instructions.length ?? enrichment.profile?.instructionCount ?? null;
  // the profile carries the recovered instruction surface — the evidence
  // categorize() actually classifies from (see categorize.ts)
  const category: Category = categorize(fp, id, enrichment.profile);

  // funding trail is an RPC walk — only worth it for novel candidates
  const trail = band === "novel" ? await getFundingTrail(network, event.authorityAfter) : null;
  const fundingSource = trail?.source ?? null;

  // early usage is lagging; measured now (may be ~0 fresh off the deploy) and
  // refreshed by the cron re-rank as traffic arrives.
  const deployedAtMs = (event.blockTime ?? new Date()).getTime();
  const earlySigners =
    band === "novel"
      ? await getEarlyActivity(network, event.programId, deployedAtMs, cfg.EARLY_USAGE_WINDOW_HOURS)
      : null;

  const components = {
    structural: structural * w.structural,
    instructionSurface: Math.min(1, (instructionCount ?? 0) / 30) * w.instructionSurface,
    fundingTrail: fundingScore(fundingSource) * w.fundingTrail,
    authority: authorityScore(id?.authorityClass ?? null) * w.authority,
    earlyUsage: Math.min(1, (earlySigners ?? 0) / 50) * w.earlyUsage,
    verified: (id?.verified ? 1 : 0) * w.verified,
  };
  const weightSum = Object.values(w).reduce((a, b) => a + b, 0) || 1;
  const score = Object.values(components).reduce((a, b) => a + b, 0) / weightSum;

  const result: ScoreResult = {
    score,
    category,
    instructionCount,
    idlPresent,
    fundingSource,
    funderAddress: trail?.funderAddress ?? null,
    fundingLamports: trail?.fundingLamports ?? null,
    earlySigners,
    components,
  };
  enrichment.score = result;

  // An extend changed no code (see identifyStage): it fills what a subject
  // first seen at one lacks, never overwrites the band, funding and usage
  // reads of the version it extended (an unclassified capture would reset the
  // band to the "variant" default), and leaves lastEventAt as identify set it.
  const extend = event.type === "extend";
  const keep = <T,>(column: AnyPgColumn, value: T) =>
    extend ? sql`coalesce(${column}, ${value})` : value;
  await db
    .update(schema.subjects)
    .set({
      // an event the gate didn't grade (a later upgrade) keeps the band it has —
      // `band` here is only the bare "variant" default, and stamping it reset
      // every graded clone/novel program to variant on its next upgrade
      noveltyBand: cls ? band : sql`coalesce(${schema.subjects.noveltyBand}, ${band})`,
      category,
      instructionCount,
      idlPresent,
      deployerFundingSource: keep(schema.subjects.deployerFundingSource, fundingSource),
      earlySigners: keep(schema.subjects.earlySigners, earlySigners),
      ...(extend ? {} : { lastEventAt: event.blockTime ?? new Date() }),
      updatedAt: new Date(),
    })
    .where(and(eq(schema.subjects.id, event.programId), eq(schema.subjects.network, network)));

  if (trail?.funderAddress) {
    await mergeSubjectFacts(event.programId, network, {
      funderAddress: trail.funderAddress,
      fundingLamports: trail.fundingLamports,
    });
  }

  // the radar's ordering: interest v0.1 (interest.ts) — computed from the row
  // as it now stands; refreshed later by the momentum + reclassify crons
  await refreshInterest(event.programId);

  await saveEnrichment(eventId, enrichment, "scored");
  // every event type ends here — deploy, upgrade, authority change, close
  refreshDossier(event.programId);
  log.info(
    { eventId, ms: Date.now() - start, band, score: score.toFixed(3), category, outcome: "ok" },
    "done",
  );
}

/** Deploy authority funding → credibility signal. */
function fundingScore(source: ScoreResult["fundingSource"]): number {
  switch (source) {
    case "known_multisig":
      return 1;
    case "cex":
      return 0.8;
    case "bridge":
      return 0.7;
    case "fresh":
      return 0.25;
    default:
      return 0; // unknown / null
  }
}

/** Authority structure → intent signal. */
function authorityScore(authorityClass: string | null): number {
  switch (authorityClass) {
    case "squads":
      return 1; // multisig
    case "none":
      return 0.8; // immutable
    case "program":
      return 0.6; // controlled by another program (governance-ish)
    case "hot_wallet":
      return 0.2;
    default:
      return 0;
  }
}
