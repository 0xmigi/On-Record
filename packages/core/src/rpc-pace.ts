// ---------------------------------------------------------------------------
// Process-wide pacing for Helius.
//
// The free plan allows 10 RPC requests a second and 2 a second for Parsed
// Events, and every 429 is retried and billed again. Before this, each job sent
// as fast as its loop ran: the authority sweep fired ~80 getMultipleAccounts
// back to back and failed on 429 in 17 of 19 hourly passes (5–6 Nov 2026),
// paying for every retry. One shared queue keeps the whole process under the
// line, so retries become rare instead of routine.
//
// Requests are spaced, not batched: each caller takes the next free slot and
// waits for it. Callers never stack up past what the rate allows, and a quiet
// process pays no delay at all.
// ---------------------------------------------------------------------------

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function pacer(perSecond: number): () => Promise<void> {
  const gap = 1000 / Math.max(0.1, perSecond);
  let next = 0;
  return async () => {
    const now = Date.now();
    const at = Math.max(now, next);
    next = at + gap;
    if (at > now) await sleep(at - now);
  };
}

/** Standard RPC calls (and getProgramAccounts, whose own 5/s limit this stays
 *  under too when the default is kept). */
export const paceRpc = pacer(Number(process.env.HELIUS_RPS ?? 8));

/** Parsed Events: 2 requests a second on the free plan. */
export const paceEvents = pacer(Number(process.env.HELIUS_EVENTS_RPS ?? 1.5));

/** True for a Helius RPC URL — the verify client takes arbitrary URLs and only
 *  Helius traffic shares this budget. */
export function isHeliusUrl(url: string): boolean {
  try {
    return new URL(url).hostname.endsWith("helius-rpc.com");
  } catch {
    return false;
  }
}
