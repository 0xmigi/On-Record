import { test } from "node:test";
import assert from "node:assert/strict";
import Fastify from "fastify";
import { createGate, installHeavyGate } from "./gate.js";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

test("runs up to max, queues the next, sheds past the queue", async () => {
  const g = createGate({ max: 2, queue: 1, waitMs: 1000 });
  const a = await g.acquire();
  const b = await g.acquire();
  assert.ok(a && b);
  const queued = g.acquire();
  assert.equal(await g.acquire(), null, "queue full: shed");
  assert.equal(g.waiting, 1);
  a!();
  const c = await queued;
  assert.ok(c, "a freed slot passes to the next in line");
  assert.equal(g.running, 2);
  b!();
  c!();
  assert.equal(g.running, 0);
});

test("a waiter that times out is shed and leaves the queue", async () => {
  const g = createGate({ max: 1, queue: 5, waitMs: 30 });
  const a = await g.acquire();
  assert.equal(await g.acquire(), null);
  assert.equal(g.waiting, 0);
  a!();
  assert.equal(g.running, 0);
});

test("releasing twice frees one slot, not two", async () => {
  const g = createGate({ max: 1, queue: 0, waitMs: 10 });
  const a = await g.acquire();
  a!();
  a!();
  assert.equal(g.running, 0);
  const b = await g.acquire();
  assert.ok(b);
  assert.equal(await g.acquire(), null, "still only one slot");
  b!();
});

// The 30 Nov burst, in miniature: 600 requests at once against a slow route.
test("a burst never runs more than max at once, and every slot comes back", async () => {
  const app = Fastify();
  let now = 0;
  let peak = 0;
  app.get("/api/programs/:id", async () => {
    now++;
    peak = Math.max(peak, now);
    await sleep(15);
    now--;
    return { ok: true };
  });
  app.get("/api/light", async () => ({ ok: true }));
  const gate = installHeavyGate(app, new Set(["/api/programs/:id"]), { max: 8, queue: 200, waitMs: 400 });
  await app.ready();
  try {
    // in-process: 600 real sockets at once overflow the OS backlog before the gate sees them
    const res = await Promise.all(Array.from({ length: 600 }, (_, i) => app.inject(`/api/programs/p${i}`)));
    const codes = res.map((r) => r.statusCode);
    assert.ok(peak <= 8, `peak ${peak} > 8`);
    assert.ok(codes.includes(200));
    assert.ok(codes.includes(503), "past the queue, callers are told to come back");
    assert.ok(codes.every((c) => c === 200 || c === 503));
    const shed = res.find((r) => r.statusCode === 503)!;
    assert.equal(shed.headers["retry-after"], "5");
    // a route that isn't heavy is never held
    assert.equal((await app.inject("/api/light")).statusCode, 200);
    await sleep(20);
    assert.equal(gate.running, 0);
    assert.equal(gate.waiting, 0);
  } finally {
    await app.close();
  }
});

test("a caller that hangs up mid-request gives its slot back", async () => {
  const app = Fastify();
  app.get("/api/programs/:id", async () => {
    await sleep(200);
    return { ok: true };
  });
  const gate = installHeavyGate(app, new Set(["/api/programs/:id"]), { max: 1, queue: 5, waitMs: 1000 });
  const url = await app.listen({ port: 0, host: "127.0.0.1" });
  try {
    const ctl = new AbortController();
    const dropped = fetch(`${url}/api/programs/x`, { signal: ctl.signal }).catch(() => null);
    await sleep(30);
    assert.equal(gate.running, 1);
    ctl.abort();
    await dropped;
    await sleep(250);
    assert.equal(gate.running, 0);
    assert.equal((await fetch(`${url}/api/programs/y`)).status, 200);
  } finally {
    await app.close();
  }
});
