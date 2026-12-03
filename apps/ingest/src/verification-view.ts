import { and, eq, isNotNull, sql } from "drizzle-orm";
import {
  db,
  schema,
  env,
  logger,
  rpcUrl,
  diagnoseVerification,
  versionLabels,
  buildImageOf,
  type BuildImage,
  type Network,
  type VerificationFix,
  type VerificationReport,
  type VersionLabel,
  type VersionLabels,
} from "@onrecord/core";
import { openBreak, stampVerified, type Stamp } from "./verification-stamps.js";

// ---------------------------------------------------------------------------
// Verification per version, for The Record.
//
// Runs the verify doctor (packages/core/src/verify) against one cluster and
// labels each version by hash. Every match seen here is kept on the record
// (verification-stamps.ts) and merged back in on every read, so a version
// keeps its label after OtterSec has moved on.
//
// Mainnet unless asked: devnet has its own OtterSec verifier, and its answer is
// kept apart from mainnet's, because one address can hold different code on each.
// ---------------------------------------------------------------------------

export interface VerificationView {
  checkedAt: string;
  /** The live version's diagnosis; null when the program isn't live on this cluster. */
  current: {
    hash: string;
    status: VerificationReport["status"];
    diagnosis: string;
    fixes: VerificationFix[];
    notes: string[];
    /** Verified now: what the mark rests on. The recipe OtterSec matched, the
     *  image it names, and whether its source is still public. */
    build?: VerifiedBuild | null;
  } | null;
  versions: VersionLabels;
  /** The upgrade that broke a verification, while the live version is still
   *  unverified. null when nothing broke, or it has been re-verified since. */
  broke: {
    slot: number;
    signature: string;
    blockTime: string | null;
    previousHash: string;
    repoUrl: string | null;
    commit: string | null;
    /** what the "before" claim rests on; the page words it accordingly */
    evidence: "verified" | "reproduced";
  } | null;
}

export interface VerifiedBuild extends BuildImage {
  repoUrl: string;
  commit: string;
  /** github.com answered the commit to an anonymous visitor. false = the repo
   *  or commit is gone or private (GitHub can't tell those apart); null = not
   *  on GitHub, or GitHub didn't answer */
  sourcePublic: boolean | null;
}

/** owner/repo of a GitHub URL, tolerating /tree/<ref> and .git */
function githubRepo(url: string): string | null {
  const m = url.match(/^https?:\/\/(?:www\.)?github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?(?:[/?#]|$)/i);
  return m ? `${m[1]}/${m[2]}` : null;
}

/** Anonymous, like any reader checking the claim: a token could see private code. */
async function commitIsPublic(repoUrl: string, commit: string): Promise<boolean | null> {
  const repo = githubRepo(repoUrl);
  if (!repo || !/^[0-9a-f]{7,40}$/i.test(commit)) return null;
  try {
    const res = await fetch(`https://github.com/${repo}/tree/${commit}`, {
      method: "HEAD",
      redirect: "follow",
      signal: AbortSignal.timeout(6000),
      headers: { "user-agent": "on-record (+https://solanaprograms.dev)" },
    });
    if (res.status === 404) return false;
    return res.ok ? true : null;
  } catch {
    return null;
  }
}

/** OtterSec, GitHub and the chain all move slowly next to a page view. */
const CACHE_MS = 15 * 60_000;
const cache = new Map<string, { view: VerificationView; at: number }>();
const inFlight = new Map<string, Promise<VerificationView | null>>();

export function getVerificationView(programId: string, network: Network = "mainnet"): Promise<VerificationView | null> {
  const key = `${network}:${programId}`;
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < CACHE_MS) return Promise.resolve(hit.view);
  let run = inFlight.get(key);
  if (!run) {
    run = build(programId, network)
      .then((view) => {
        if (view) cache.set(key, { view, at: Date.now() });
        return view;
      })
      .catch((err: unknown) => {
        logger.warn({ programId, err: String(err) }, "verification view failed");
        return null;
      })
      .finally(() => inFlight.delete(key));
    inFlight.set(key, run);
  }
  return run;
}

// ---------------------------------------------------------------------------
// The diagnosis is kept on the subject (facts.verificationReport), not just in
// memory. A cold check is ~14 Helius credits, and crawlers render a different
// program page almost every time: ~40 cold checks an hour on 9 Nov 2026, about
// 14k credits a day, which a 15-minute in-memory cache could not touch.
//
// A stored diagnosis is reused while nothing it depends on has moved: the same
// newest mainnet deploy/upgrade slot, the same number of verified stamps (the
// verify sweeps stamp a gain the moment they see one), and younger than the
// TTL. A fresh, unverified deploy is the one case that changes on its own (a
// build can land minutes later), so it gets a short TTL instead.
// ---------------------------------------------------------------------------

const STORED_TTL_MS = Number(process.env.VERIFY_VIEW_TTL_MS ?? 24 * 3_600_000);
const FRESH_TTL_MS = Number(process.env.VERIFY_VIEW_FRESH_TTL_MS ?? 30 * 60_000);
/** "fresh" = deployed this recently and not verified yet */
const FRESH_WINDOW_MS = 48 * 3_600_000;

interface StoredReport {
  key: string;
  at: string;
  report: VerificationReport;
}

function storedValid(stored: StoredReport | null | undefined, key: string): stored is StoredReport {
  if (!stored || stored.key !== key || !stored.report) return false;
  const age = Date.now() - Date.parse(stored.at);
  const p = stored.report.program;
  const fresh =
    stored.report.status !== "verified" &&
    p?.deployedAt != null &&
    Date.now() - Date.parse(p.deployedAt) < FRESH_WINDOW_MS;
  return age >= 0 && age < (fresh ? FRESH_TTL_MS : STORED_TTL_MS);
}

async function build(programId: string, network: Network): Promise<VerificationView> {
  // a devnet diagnosis never shares a key with a mainnet one: the subject row
  // survives a devnet program's promotion to mainnet
  const reportKey = network === "mainnet" ? "verificationReport" : "verificationReportDevnet";
  const rows = await db
    .select({
      hash: schema.events.sha256After,
      slot: schema.events.slot,
      stamp: sql<Stamp | null>`${schema.events.enrichment}->'verification'`,
    })
    .from(schema.events)
    .where(
      and(
        eq(schema.events.programId, programId),
        eq(schema.events.network, network),
        isNotNull(schema.events.sha256After),
      ),
    );
  const keyOf = (verifiedStamps: number) =>
    `${rows.reduce((m, r) => Math.max(m, Number(r.slot)), 0)}:${verifiedStamps}`;
  const stampsNow = rows.filter((r) => r.stamp?.verified).length;

  const subject = await db
    .select({ stored: sql<StoredReport | null>`${schema.subjects.facts}->${sql.raw(`'${reportKey}'`)}` })
    .from(schema.subjects)
    // by id alone: a program first seen on devnet keeps a devnet subject row
    // even once it is live on mainnet, and its diagnosis belongs there too
    .where(eq(schema.subjects.id, programId));
  const stored = subject[0]?.stored;
  const reuse = storedValid(stored, keyOf(stampsNow));
  const report: VerificationReport = reuse
    ? stored.report
    : await diagnoseVerification(programId, {
        rpcUrl: rpcUrl(network),
        githubToken: env.GITHUB_TOKEN || undefined,
      });
  const live = versionLabels(report);

  // stamps fill in what OtterSec no longer holds; the live answer wins where
  // there is one, so the current version always reflects today
  const versions: VersionLabels = { ...live };
  const stamped = new Set<string>();
  for (const r of rows) {
    if (!r.hash || !r.stamp?.verified) continue;
    stamped.add(r.hash);
    versions[r.hash] ??= fromStamp(r.stamp);
  }

  // keep every new match, on every event that carries those bytes
  const onRecord = new Set(rows.map((r) => r.hash));
  let newStamps = 0;
  for (const [hash, label] of Object.entries(live)) {
    if (label.state !== "verified" || stamped.has(hash) || !onRecord.has(hash)) continue;
    await stampVerified(programId, network, hash, label, "page");
    newStamps += rows.filter((r) => r.hash === hash && !r.stamp?.verified).length;
  }

  // keyed on the stamp count AFTER this build's own stamps, so writing them
  // doesn't invalidate the diagnosis that produced them. Only a subject row
  // already on record is written to — a page for something we never ingested
  // just pays again next time.
  // An unreadable diagnosis (OtterSec or the chain didn't answer) is never
  // kept — the next view should try again, not serve the failure for a day.
  if (!reuse && subject[0] && report.status !== "unreadable") {
    const entry: StoredReport = { key: keyOf(stampsNow + newStamps), at: new Date().toISOString(), report };
    await db
      .update(schema.subjects)
      .set({
        facts: sql`coalesce(${schema.subjects.facts}, '{}'::jsonb) || ${JSON.stringify({ [reportKey]: entry })}::jsonb`,
      })
      .where(eq(schema.subjects.id, programId));
  }

  const p = report.program;
  const brk = p && versions[p.hash]?.state !== "verified" ? await openBreak(programId, network) : null;
  // the recipe whose build OtterSec matched to these bytes
  const matched =
    p && report.status === "verified"
      ? report.uploads.find((u) => u.record?.is_verified && u.record.executable_hash === p.hash) ?? null
      : null;
  const build: VerifiedBuild | null = matched
    ? {
        ...buildImageOf(matched.upload.args),
        repoUrl: matched.record!.repo_url || matched.upload.gitUrl,
        commit: matched.record!.commit || matched.upload.commit,
        sourcePublic: await commitIsPublic(
          matched.record!.repo_url || matched.upload.gitUrl,
          matched.record!.commit || matched.upload.commit,
        ),
      }
    : null;
  return {
    checkedAt: new Date().toISOString(),
    current: p
      ? { hash: p.hash, status: report.status, diagnosis: report.diagnosis, fixes: report.fixes, notes: report.notes, build }
      : null,
    versions,
    broke: brk
      ? {
          slot: brk.slot,
          signature: brk.signature,
          blockTime: brk.blockTime,
          previousHash: brk.previousHash,
          repoUrl: brk.repoUrl,
          commit: brk.commit,
          evidence: brk.evidence,
        }
      : null,
  };
}

function fromStamp(s: Stamp): VersionLabel {
  return { state: "verified", repoUrl: s.repoUrl, commit: s.commit, verifiedAt: s.verifiedAt ?? null };
}
