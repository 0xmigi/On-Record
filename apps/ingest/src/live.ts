import { assertTlshAvailable, env, logger } from "@onrecord/core";
import { createApp } from "./server.js";
import { startPolling } from "./poller.js";
import { startCron } from "./cron.js";
import { startTelegramBot } from "./telegram.js";

// ---------------------------------------------------------------------------
// Single-process live deployment (Railway). Runs the public read API, the live
// poller, and the scheduled jobs in one container with the pipeline inline —
// no Redis, no separate worker. Sized for ~157 deploys/day: enrichment per
// program is milliseconds, so a queue buys nothing here and one service keeps
// the hosting bill tiny.
//
//   API            → serves the web app (radar / dossier / funnel)
//   poller         → near-real-time loader ingestion (see poller.ts)
//   cron           → funnel snapshots, TVL refresh, daily batch (see cron.ts)
// ---------------------------------------------------------------------------

process.env.INLINE_PIPELINE = "1"; // stages run in-process; enqueue() is a no-op

// A stray fire-and-forget rejection must not kill the whole container (Node
// exits on unhandledRejection by default). Log it; the loops all catch.
process.on("unhandledRejection", (reason) => {
  logger.error({ err: String(reason) }, "unhandled rejection (survived)");
});

// Prove the fingerprinter works before the poller can write anything. Without
// tlsh every ingested program lands as lineage-less "novel" while the pipeline
// still reports ok — fail at boot instead, where it is obvious.
await assertTlshAvailable();

const app = await createApp();
await app.listen({ port: env.PORT, host: "0.0.0.0" });
logger.info({ port: env.PORT }, "onrecord live: API listening");

if (process.env.LIVE_POLL_ENABLED !== "0") {
  startPolling({
    network: "mainnet",
    intervalMs: Number(process.env.LIVE_POLL_INTERVAL_MS ?? 120_000),
    bootstrapHours: Number(process.env.LIVE_POLL_BOOTSTRAP_HOURS ?? 1),
    max: Number(process.env.LIVE_POLL_MAX ?? 200),
  });
} else {
  logger.info("onrecord live: poller disabled (LIVE_POLL_ENABLED=0)");
}

// Devnet lineage feed (ROADMAP §1) — opt-in via env. Every 3h is plenty: a
// devnet lineage only has to be on record before its mainnet debut, and a
// mainnet deploy probes devnet directly anyway (incubation.ts, counterpart.ts).
// Each tick walks the devnet loader twice at ~80 V2 pages a walk, so hourly
// was ~4k credits a day; 3-hourly is ~1.8k with the per-program reads.
//
// Its first tick waits until the boot burst is over. On 2026-10-22 every
// restart ran the mainnet catch-up, the devnet tick and all the cron jobs'
// first passes inside the same 40 seconds, the heap hit its 256MB cap, and the
// container crash-looped until devnet was switched off. Nothing about devnet
// needs to happen in the first minutes after a deploy.
if (process.env.DEVNET_POLL_ENABLED === "1") {
  startPolling({
    network: "devnet",
    intervalMs: Number(process.env.DEVNET_POLL_INTERVAL_MS ?? 3 * 3_600_000),
    firstRunDelayMs: Number(process.env.DEVNET_POLL_FIRST_DELAY_MS ?? 10 * 60_000),
    bootstrapHours: Number(process.env.DEVNET_POLL_BOOTSTRAP_HOURS ?? 2),
    max: Number(process.env.DEVNET_POLL_MAX ?? 400),
  });
} else {
  logger.info("onrecord live: devnet poller off (set DEVNET_POLL_ENABLED=1 to start)");
}

startCron();
startTelegramBot();
logger.info("onrecord live: running");
