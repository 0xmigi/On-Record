import { and, eq, gte, sql } from "drizzle-orm";
import { db, schema, logger, tlshDistance } from "@onrecord/core";
import { expireWatchlist, refreshTvl } from "@onrecord/enrich";
import { snapshotFunnel, todayKey, warmFunnelCache } from "./funnel.js";
import { sampleMomentum } from "./momentum.js";
import { sweepClosed } from "./closed.js";
import { reclassifyRecent } from "./reclassify.js";
import { sweepRepoLinks, sweepRepoLiveness } from "./repo-link.js";
import { sweepVerification, sweepVerificationHistory, sweepVerifyPending } from "./verify-sweep.js";
import { sweepMentions } from "./x-bot.js";
import { syncPmpSecurity } from "./pmp-security-sync.js";
import { sweepSourceFramework } from "./source-framework.js";
import { sweepLanguage } from "./language.js";
import { sweepGithubLinks } from "./github-links.js";
import { sweepAlerts } from "./alerts.js";
import { sweepAuthority } from "./authority-sweep.js";
import { sweepDevnetRecipes, sweepDropped } from "./recover.js";

// ---------------------------------------------------------------------------
// Scheduled work (SPEC §10): TVL refresh (6h), a live funnel snapshot (15m),
// and a daily batch — watchlist expiry, corpus stats, threshold drift report,
// and finalizing yesterday's funnel. Plain timers; the process is long-lived
// and single-instance.
// ---------------------------------------------------------------------------

export function startCron(): void {
  every(6 * 3_600_000, "tvl-refresh", refreshTvl);
  every(15 * 60_000, "funnel-snapshot", async () => {
    await snapshotFunnel(todayKey());
  });
  every(3_600_000, "daily-batch", maybeRunDaily);
  // count every stats window once after boot, once the boot sweeps have run,
  // so visitors get stored results instead of waiting on a count
  setTimeout(() => void warmFunnelCache(), 4 * 60_000);
  // refresh band / bucket / nearest-relative as the corpus grows — a late
  // sibling deploy makes an earlier program's stored "nearest" go stale.
  every(6 * 3_600_000, "reclassify-refresh", () => reclassifyRecent("mainnet", 72));
  // per-program hourly activity buckets — the Momentum signal (VISION §5a).
  // Every 3h, not hourly: the buckets stay hourly (they come from signature
  // block times), and it is ~3x fewer Helius credits (momentum.ts).
  every(Number(process.env.MOMENTUM_INTERVAL_MS ?? 3 * 3_600_000), "momentum-sample", async () => {
    await sampleMomentum();
  });
  // upgrade-authority changes the poller can't see (SetAuthority doesn't move
  // the deploy slot it diffs): keeps the loader record, the subject's
  // controller and the wallet alerts that match on it current. ~80
  // getMultipleAccounts calls per mainnet pass, so every 6h (~350 credits a
  // day) rather than hourly: an authority change lands up to 6h late.
  every(Number(process.env.AUTHORITY_SWEEP_INTERVAL_MS ?? 6 * 3_600_000), "authority-sweep", async () => {
    await sweepAuthority("mainnet");
  });
  // detect programs closed since deploy (rent reclaimed) — the churn tail
  every(Number(process.env.CLOSED_SWEEP_INTERVAL_MS ?? 15 * 60_000), "closed-sweep", async () => {
    await sweepClosed("mainnet");
  });
  // find the source repo for novel programs that declared none. Runs after the
  // closed sweep has had its chance, so bot churn is already excluded; no-ops
  // entirely without GITHUB_TOKEN.
  every(Number(process.env.REPO_LINK_INTERVAL_MS ?? 3_600_000), "repo-link-sweep", async () => {
    await sweepRepoLinks("mainnet");
  });
  // a DECLARED repo can 404 — check the ones we already show, on a slow cycle,
  // so a dead pointer stops being rendered as source and stops scoring as
  // disclosure. Needs no token: it is a plain HEAD against the URL.
  every(Number(process.env.REPO_LIVENESS_INTERVAL_MS ?? 6 * 3_600_000), "repo-liveness-sweep", async () => {
    await sweepRepoLiveness("mainnet");
  });
  // re-ask OtterSec whether a build is verified. identify can only ask at deploy
  // time, which is before verification is possible — so without this the flag is
  // frozen at "no" for every program verified after its last upgrade.
  every(Number(process.env.VERIFY_SWEEP_INTERVAL_MS ?? 6 * 3_600_000), "verify-sweep", async () => {
    await sweepVerification("mainnet");
    // then breaks that happened before identify was watching for them
    await sweepVerificationHistory("mainnet");
  });
  // devnet has its own OtterSec verifier (solana-verify 0.6+). One registry
  // read plus a status read per listed program; no RPC.
  every(Number(process.env.VERIFY_DEVNET_INTERVAL_MS ?? 30 * 60_000), "verify-sweep-devnet", async () => {
    await sweepVerification("devnet");
  });
  // programs the poller saw but the record doesn't hold, then devnet programs
  // with a verification recipe that predate devnet polling (recover.ts)
  every(Number(process.env.RECOVER_INTERVAL_MS ?? 6 * 3_600_000), "recover-sweep", async () => {
    await sweepDropped("mainnet");
    await sweepDropped("devnet");
    await sweepDevnetRecipes();
  });

  // the query bot: answer mentions on X with what the record holds. Off unless
  // X_BOT_MODE says otherwise, and `draft` (compose, wait for approval) rather
  // than `live` until Ash has read a few of them. Costs a database query per
  // mention — no chain reads, so strangers cannot move the Helius bill.
  every(Number(process.env.X_BOT_INTERVAL_MS ?? 5 * 60_000), "x-bot", async () => {
    await sweepMentions();
  });

  // a framework the binary cannot name (Quasar reads as Pinocchio), read from
  // the program's own repo. Shares the code-search budget with the repo-link
  // sweep, so a small batch on a slow cycle; most reads need no search at all
  // (a repo link already knows which files hold the address). No-ops without
  // GITHUB_TOKEN. Costs no RPC.
  every(Number(process.env.SOURCE_FRAMEWORK_INTERVAL_MS ?? 6 * 3_600_000), "source-framework-sweep", async () => {
    await sweepSourceFramework();
  });

  // the language of custom-toolchain programs (Lean, C), from evidence outside
  // the binary: a verified build from a Lean repo, the authors' own deploy
  // list, a declared repo (language.ts). ~56 programs; only verified ones cost
  // a raw.githubusercontent.com read. No RPC.
  every(Number(process.env.LANGUAGE_INTERVAL_MS ?? 6 * 3_600_000), "language-sweep", async () => {
    await sweepLanguage();
  });

  // the GitHub account behind each program, proven both ways (github-links.ts).
  // Plain lookups and fixed rules. No-ops without GITHUB_TOKEN.
  every(Number(process.env.GITHUB_LINK_INTERVAL_MS ?? 10 * 60_000), "github-links", async () => {
    await sweepGithubLinks();
  });

  // fast path: programs that just deployed AND have an on-chain verification
  // request. Verification lands ~17 minutes after the request on average, so
  // these get a short decaying ladder instead of waiting for the weekly sweep.
  every(Number(process.env.VERIFY_FAST_INTERVAL_MS ?? 10 * 60_000), "verify-fast-path", async () => {
    await sweepVerifyPending("mainnet");
  });

  // verification alerts: judge each watched program's newest deploy or upgrade
  // once its grace window has passed, and ping when it isn't verified (alerts.ts)
  every(Number(process.env.ALERT_SWEEP_INTERVAL_MS ?? 2 * 60_000), "alert-sweep", sweepAlerts);
}

/** Run `fn` every `ms`, never concurrently with itself.
 *
 *  The overlap guard is not a nicety. Every RPC retries up to 5 times with
 *  exponential backoff, so under sustained 429s a single call takes seconds
 *  instead of milliseconds and a 150-program sweep runs past its own interval.
 *  Without this flag the next tick started anyway, so slow ticks stacked, the
 *  stack multiplied concurrent RPC load, and that produced more 429s — a loop
 *  that sustains itself after the original cause is gone. It did exactly that
 *  when credits ran out on 2026-08-12: sweeps piled up, ate the rate limit, and
 *  the poller sat unable to fetch getSlot for six hours with credits available.
 *
 *  The poller has had this guard since it was written (poller.ts); the cron
 *  jobs never got it. Skipping a tick is always safe here — every job picks its
 *  own work from the database when it next runs. */
/** First passes are spread out, one job every 30s from 15s after boot. They
 *  used to all fire at 15s, on top of the pollers' own boot ticks, and that
 *  burst is what took the heap past its cap in the 2026-10-22 crash loop. */
let bootSlot = 0;
const BOOT_STAGGER_MS = 30_000;

function every(ms: number, name: string, fn: () => Promise<unknown>): void {
  let running = false;
  const run = async () => {
    if (running) {
      logger.warn({ cron: name }, "cron job still running, skipping this interval");
      return;
    }
    running = true;
    try {
      await fn();
    } catch (err) {
      logger.error({ cron: name, err: String(err) }, "cron job failed");
    } finally {
      running = false;
    }
  };
  setTimeout(run, 15_000 + bootSlot++ * BOOT_STAGGER_MS);
  setInterval(run, ms);
}

let lastDailyDate = "";

/** Fires once per day at/after 9am America/New_York (SPEC §10 default). */
async function maybeRunDaily(): Promise<void> {
  const now = new Date();
  const et = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/New_York",
    hour12: false,
    hour: "2-digit",
  });
  const dateEt = new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York" }).format(now);
  const hourEt = Number(et.format(now));
  if (hourEt < 9 || lastDailyDate === dateEt) return;
  lastDailyDate = dateEt;

  // finalize yesterday's funnel snapshot
  const prev = new Date(now.getTime() - 86_400_000).toISOString().slice(0, 10);
  await snapshotFunnel(prev);
  await expireWatchlist();
  await corpusStats();
  await thresholdDriftReport();
  // PMP security accounts published after deploy (ingest only looks once).
  // One getProgramAccounts per cluster, ~25 credits/day all-in — see
  // pmp-security-sync.ts. Last, and on its own catch, so a failure here never
  // skips the funnel or the reports above.
  for (const network of ["mainnet", "devnet"] as const) {
    await syncPmpSecurity(network).catch((err) =>
      logger.error({ network, err: String(err) }, "pmp-security sync failed"),
    );
  }
}

async function corpusStats(): Promise<void> {
  // aggregate in the database — the corpus is append-only and loading every
  // row to count it would eventually OOM the container
  const rows = await db
    .select({ network: schema.fingerprintCorpus.network, n: sql<number>`count(*)` })
    .from(schema.fingerprintCorpus)
    .groupBy(schema.fingerprintCorpus.network);
  const byNetwork = Object.fromEntries(rows.map((r) => [r.network, Number(r.n)]));
  const total = rows.reduce((a, r) => a + Number(r.n), 0);
  logger.info({ corpus: byNetwork, total }, "corpus stats");
}

/** Threshold drift report: the distribution of nearest-neighbor distances for
 *  yesterday's deploys tells the operator whether CLONE/NOVEL thresholds still
 *  cut the data where they should. Logged, not actioned. */
async function thresholdDriftReport(): Promise<void> {
  const since = new Date(Date.now() - 86_400_000);
  const recent = await db
    .select({ tlsh: schema.fingerprintCorpus.tlsh, sizeBytes: schema.fingerprintCorpus.sizeBytes })
    .from(schema.fingerprintCorpus)
    .where(and(eq(schema.fingerprintCorpus.network, "mainnet"), gte(schema.fingerprintCorpus.seenAt, since)));
  // compare against a bounded trailing window, not all of history — the corpus
  // is append-only and the O(recent x all) scan would grow without limit (the
  // drift signal only needs a representative recent population anyway)
  const comparisonSince = new Date(Date.now() - 90 * 86_400_000);
  const older = await db
    .select({ tlsh: schema.fingerprintCorpus.tlsh, sizeBytes: schema.fingerprintCorpus.sizeBytes })
    .from(schema.fingerprintCorpus)
    .where(
      and(
        eq(schema.fingerprintCorpus.network, "mainnet"),
        gte(schema.fingerprintCorpus.seenAt, comparisonSince),
      ),
    );

  const distances: number[] = [];
  for (const item of recent) {
    if (!item.tlsh) continue;
    let min = Infinity;
    for (const other of older) {
      if (!other.tlsh || other.tlsh === item.tlsh) continue;
      if (Math.abs(other.sizeBytes - item.sizeBytes) > item.sizeBytes * 0.2) continue;
      const d = tlshDistance(item.tlsh, other.tlsh);
      if (d !== null && d < min) min = d;
    }
    if (min !== Infinity) distances.push(min);
  }
  distances.sort((a, b) => a - b);
  const pct = (p: number) => distances[Math.floor((distances.length - 1) * p)] ?? null;
  logger.info(
    { n: distances.length, p10: pct(0.1), p50: pct(0.5), p90: pct(0.9) },
    "threshold drift report (nearest-neighbor distance distribution)",
  );
}
