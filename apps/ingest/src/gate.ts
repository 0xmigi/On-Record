import type { FastifyInstance } from "fastify";
import { logger } from "@onrecord/core";

// ---------------------------------------------------------------------------
// A cap on how many heavy reads the API works on at once.
//
// 30 Nov 2026, 14:52 EST: something walked the site right after three deploys
// had emptied Vercel's page cache, and the backend got 616 requests for 240
// programs and 127 builders in five seconds. It started all of them at once,
// passed Node's ~256 MB heap at 14:52:34, and died; every restart met the same
// burst and died again within seconds, five times, until it passed at 14:53:08.
//
// Building more records at once than the database can serve (its pool is 10
// connections, packages/core/src/db/client.ts) only stacks them up in memory.
// So a few run, the rest wait their turn in a queue that costs a promise each,
// and one that has waited too long, or arrives when the queue is full, gets a
// quick 503 with Retry-After: a crawl slows down instead of taking the backend
// with it. The web gives up on the API after 10 s (apps/web/lib/api.ts), so a
// wait shorter than that answers before the caller has stopped listening.
// ---------------------------------------------------------------------------

export interface Gate {
  /** a release function once a slot is free; null = too busy, answer 503 */
  acquire(): Promise<(() => void) | null>;
  readonly running: number;
  readonly waiting: number;
}

export function createGate(opts: { max: number; queue: number; waitMs: number }): Gate {
  const { max, queue, waitMs } = opts;
  let running = 0;
  const waiters: { grant: () => void; timer: ReturnType<typeof setTimeout> }[] = [];

  const release = () => {
    const next = waiters.shift();
    if (next) {
      clearTimeout(next.timer);
      next.grant(); // the slot passes straight on; running stays the same
    } else {
      running--;
    }
  };
  // each holder releases once, however many ways the request ends
  const once = () => {
    let done = false;
    return () => {
      if (done) return;
      done = true;
      release();
    };
  };

  return {
    get running() {
      return running;
    },
    get waiting() {
      return waiters.length;
    },
    acquire() {
      if (running < max) {
        running++;
        return Promise.resolve(once());
      }
      if (waiters.length >= queue) return Promise.resolve(null);
      return new Promise((resolve) => {
        const w = {
          grant: () => resolve(once()),
          timer: setTimeout(() => {
            const i = waiters.indexOf(w);
            if (i >= 0) waiters.splice(i, 1);
            resolve(null);
          }, waitMs),
        };
        waiters.push(w);
      });
    },
  };
}

/** The reads that build a whole record from the database: the ones a crawl of
 *  program and builder pages fans out to. Matched on Fastify's route pattern. */
export const HEAVY_ROUTES = new Set([
  "/api/programs/:id",
  "/api/programs/:id/versions",
  "/api/programs/:id/usage",
  "/api/programs/:id/idl",
  "/api/programs/:id/verification",
  "/api/programs/:id/dossier.md",
  "/api/builders/:address",
  "/api/github/:login",
  "/api/archive/:id",
  "/api/clusters/:id",
  "/api/radar",
  "/api/search",
]);

/** Hold each GET to one of `routes` until a slot is free; shed it with a 503
 *  and Retry-After when the queue is full or the wait runs out. The slot is
 *  released however the request ends: sent, failed, or dropped by the caller. */
export function installHeavyGate(
  app: FastifyInstance,
  routes: ReadonlySet<string>,
  opts: { max: number; queue: number; waitMs: number },
): Gate {
  const gate = createGate(opts);
  let lastBusyLog = 0;
  app.addHook("onRequest", async (req, reply) => {
    if (req.method !== "GET" || !routes.has(req.routeOptions.url ?? "")) return;
    const release = await gate.acquire();
    if (!release) {
      if (Date.now() - lastBusyLog > 10_000) {
        lastBusyLog = Date.now();
        logger.warn({ running: gate.running, waiting: gate.waiting, url: req.url }, "api: busy, shedding heavy reads");
      }
      return reply.code(503).header("retry-after", "5").send({ error: "busy, try again in a few seconds" });
    }
    reply.raw.once("close", release);
  });
  return gate;
}
