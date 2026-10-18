// ---------------------------------------------------------------------------
// A fixed-window counter per key, in memory. Small on purpose: one process
// serves the API, so there is nothing to share a count with.
//
// Bounded: once `maxKeys` callers are tracked, expired windows are swept, and
// if every one is still live (a flood of distinct addresses) the counts are
// dropped rather than let memory grow.
// ---------------------------------------------------------------------------

import type { FastifyRequest } from "fastify";

export interface FixedWindow {
  /** count one request; 0 = allowed, else seconds until the window resets */
  take(key: string): number;
}

export function fixedWindow(opts: { limit: number; windowMs: number; maxKeys?: number; now?: () => number }): FixedWindow {
  const { limit, windowMs, maxKeys = 50_000, now = Date.now } = opts;
  const hits = new Map<string, { count: number; resetAt: number }>();
  return {
    take(key) {
      const t = now();
      let h = hits.get(key);
      if (!h || h.resetAt <= t) {
        if (!h && hits.size >= maxKeys) {
          for (const [k, v] of hits) if (v.resetAt <= t) hits.delete(k);
          if (hits.size >= maxKeys) hits.clear();
        }
        h = { count: 0, resetAt: t + windowMs };
        hits.set(key, h);
      }
      h.count++;
      return h.count <= limit ? 0 : Math.max(1, Math.ceil((h.resetAt - t) / 1000));
    },
  };
}

/** Who is calling. Railway's edge overwrites X-Forwarded-For with the
 *  connecting address (a caller can't plant one), and its staff advise the
 *  first entry; X-Real-IP is reported wrong behind their CDN, so it is only
 *  the fallback. The same reading as the alert sign-up limit (routes/alerts.ts). */
export function callerOf(req: FastifyRequest): string {
  const xff = req.headers["x-forwarded-for"];
  const first = (Array.isArray(xff) ? xff[0] : xff)?.split(",")[0]?.trim();
  const real = req.headers["x-real-ip"];
  return first || (Array.isArray(real) ? real[0] : real)?.trim() || req.ip;
}
