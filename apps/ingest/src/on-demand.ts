import { getAccountBytes, getProgramDataAddress, getSlot, isAddress, logger, parseProgramDataHeader, slotDate } from "@onrecord/core";
import { ingestProgram } from "./poller.js";

// ---------------------------------------------------------------------------
// A devnet program someone is checking right now, before the poller has seen it.
//
// Devnet is polled every few hours, and the /verification guide is for the
// developer who deployed minutes ago. So a check on an address that isn't on
// record looks on devnet and, if a live program is there, runs it through the
// poller's own path (same event key, so the next poll finds it already done).
//
// Anyone can ask, so it is bounded: one run per address at a time, an address
// that had nothing is not asked about again for a while, and a cap per hour.
// ---------------------------------------------------------------------------

const PER_HOUR = Number(process.env.ON_DEMAND_PER_HOUR ?? 30);
/** Chain lookups for addresses that turn out to be nothing are bounded too. */
const LOOKUPS_PER_HOUR = Number(process.env.ON_DEMAND_LOOKUPS_PER_HOUR ?? 300);
const MISS_MS = 60_000;
const HOUR_MS = 3_600_000;

export type OnDemand = "added" | "none" | "busy";

const inFlight = new Map<string, Promise<OnDemand>>();
const missed = new Map<string, number>();
let runs: number[] = [];
let lookups: number[] = [];

function take(log: number[], max: number): { log: number[]; ok: boolean } {
  const now = Date.now();
  const recent = log.filter((t) => now - t < HOUR_MS);
  if (recent.length >= max) return { log: recent, ok: false };
  return { log: [...recent, now], ok: true };
}

export function addFromDevnet(programId: string): Promise<OnDemand> {
  if (!isAddress(programId)) return Promise.resolve("none");
  const running = inFlight.get(programId);
  if (running) return running;
  const miss = missed.get(programId);
  if (miss && Date.now() - miss < MISS_MS) return Promise.resolve("none");
  const run = add(programId)
    .catch((err: unknown): OnDemand => {
      logger.warn({ programId, err: String(err) }, "on-demand devnet add failed");
      return "busy";
    })
    .finally(() => inFlight.delete(programId));
  inFlight.set(programId, run);
  return run;
}

async function add(programId: string): Promise<OnDemand> {
  const look = take(lookups, LOOKUPS_PER_HOUR);
  lookups = look.log;
  if (!look.ok) return "busy";
  const found = await liveOnDevnetOnly(programId);
  if (!found) {
    if (missed.size > 5_000) missed.clear();
    missed.set(programId, Date.now());
    return "none";
  }
  const spend = take(runs, PER_HOUR);
  runs = spend.log;
  if (!spend.ok) return "busy";
  await ingest(programId, found);
  return "added";
}

/** The same add for our own sweep (recover.ts), which has its own bound and
 *  must not use up the hourly allowance of people checking a program. */
export function addOlderDevnet(programId: string): Promise<OnDemand> {
  const running = inFlight.get(programId);
  if (running) return running;
  const run = (async (): Promise<OnDemand> => {
    const found = await liveOnDevnetOnly(programId);
    if (!found) return "none";
    await ingest(programId, found);
    return "added";
  })()
    .catch((err: unknown): OnDemand => {
      logger.warn({ programId, err: String(err) }, "devnet add failed");
      return "busy";
    })
    .finally(() => inFlight.delete(programId));
  inFlight.set(programId, run);
  return run;
}

type Found = { programDataAddress: string; deployedSlot: number; upgradeAuthority: string | null };

async function liveOnDevnetOnly(programId: string): Promise<Found | null> {
  // the address is keyed once across clusters and mainnet wins, so a program
  // that is on mainnet is left to the mainnet poller
  if (await getProgramDataAddress("mainnet", programId)) return null;
  const programDataAddress = await getProgramDataAddress("devnet", programId);
  if (!programDataAddress) return null;
  const bytes = await getAccountBytes("devnet", programDataAddress);
  const header = bytes ? parseProgramDataHeader(bytes) : null;
  return header ? { programDataAddress, ...header } : null; // null = closed
}

async function ingest(programId: string, found: Found): Promise<void> {
  const blockTime = await slotDate("devnet", found.deployedSlot, await getSlot("devnet"));
  await ingestProgram("devnet", "deploy", programId, found, blockTime);
  logger.info({ programId, slot: found.deployedSlot }, "on-demand: devnet program added");
}
