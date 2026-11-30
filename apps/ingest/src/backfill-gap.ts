import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { and, eq, gt, sql } from "drizzle-orm";
import { db, schema, logger, newId, getSlot, slotDate, type Network } from "@onrecord/core";
import { requireDatabaseTarget, requireRpcKey } from "./db-target.js";
import {
  fingerprintStage,
  identifyStage,
  classifyStage,
  scoreStage,
  type GivenBytecode,
} from "./pipeline.js";
import { markClosed, type CloseTime } from "./closed.js";

// ---------------------------------------------------------------------------
// Fill a poller outage from the archive.
//
// The poller finds programs by listing the ProgramData accounts that exist when
// it runs, so after downtime it catches up on everything still alive and never
// sees what was deployed and closed while it was off — on mainnet that's most
// deploys (median lifespan of a closed program: hours). The archive still has
// those transactions: experiments/history-backfill/bz-extract reads the loader
// instructions and buffer writes from Blockzilla, and import/1-3 rebuild each
// version's bytes. This script puts the versions the record is missing through
// the same pipeline a live capture takes, with the rebuilt bytes in place of
// the ProgramData read, then marks the closes the archive saw.
//
// A version is ingested only when it is complete (no holes in its image) and
// the record has nothing for that program at or after its slot — inserting an
// older version under a newer capture would rewind the subject. Those are
// counted, not touched.
//
//   ./node_modules/.bin/tsx src/backfill-gap.ts --import <dir> --extract <dir> \
//       --from <slot> --to <slot> [--write] [--limit N]
//
// Default is a dry run: it reads the record and prints what it would do.
// --limit N ingests the first N versions and marks no closes (a test run).
// ---------------------------------------------------------------------------

const NETWORK: Network = "mainnet";
const TERMINAL = new Set(["scored", "classified_devnet", "skipped_spam_wave", "fingerprint_failed", "failed_permanent"]);

interface Built {
  program: string;
  kind: "deploy" | "upgrade";
  slot: number;
  tx: number;
  signature: string;
  programdata: string;
  authority: string | null;
  holes: number;
  size: number;
  sha256: string | null;
  init_slot: number | null;
}

const argv = process.argv.slice(2);
const arg = (k: string) => {
  const i = argv.indexOf(`--${k}`);
  return i >= 0 ? argv[i + 1] : undefined;
};
const WRITE = argv.includes("--write");
const importDir = arg("import");
const extractDir = arg("extract");
const FROM = Number(arg("from"));
const TO = Number(arg("to"));
const LIMIT = arg("limit") ? Number(arg("limit")) : Infinity;
if (!importDir || !extractDir || !FROM || !TO) {
  process.stderr.write("usage: backfill-gap.ts --import <dir> --extract <dir> --from <slot> --to <slot> [--write] [--limit N]\n");
  process.exit(2);
}

function readJsonl<T>(file: string): T[] {
  return fs
    .readFileSync(file, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l) as T);
}

/** loader instructions from every extract slice, deduped on (sig, outer, inner) */
function loaderEvents(): Array<Record<string, any>> {
  const seen = new Set<string>();
  const out: Array<Record<string, any>> = [];
  for (const chunk of fs.readdirSync(extractDir!).sort()) {
    const f = path.join(extractDir!, chunk, "events.jsonl");
    if (!fs.existsSync(f)) continue;
    for (const e of readJsonl<Record<string, any>>(f)) {
      const k = `${e.signature}:${e.outer}:${e.inner}`;
      if (seen.has(k)) continue;
      seen.add(k);
      out.push(e);
    }
  }
  return out;
}

async function main() {
  const target = requireDatabaseTarget("backfill-gap.ts");
  requireRpcKey("backfill-gap.ts");
  logger.info({ target, write: WRITE, from: FROM, to: TO }, "backfill-gap: start");

  const built = fs
    .readdirSync(path.join(importDir!, "built"))
    .flatMap((f) => readJsonl<Built>(path.join(importDir!, "built", f)))
    .sort((a, b) => a.slot - b.slot || a.tx - b.tx);
  const events = loaderEvents();

  // deployWithMaxDataLen carries the ProgramData size: 45-byte header + max_data_len
  const maxLenBySig = new Map<string, number>();
  for (const e of events) {
    if (e.loader === "upgradeable" && e.kind === "deploy" && e.outcome === "ok" && e.data_hex?.length >= 24) {
      maxLenBySig.set(e.signature, Number(Buffer.from(e.data_hex.slice(8, 24), "hex").readBigUInt64LE()));
    }
  }

  const inGap = built.filter((v) => v.slot >= FROM && v.slot <= TO);
  const report = {
    versions_in_gap: inGap.length,
    incomplete_image: 0,
    already_on_record: 0,
    // the check on the rebuild: versions the poller also captured must hash the same
    rebuilt_hash_matches_record: 0,
    rebuilt_hash_differs: [] as string[],
    newer_capture_on_record: 0,
    to_ingest: 0,
    ingested: 0,
    failed: 0,
    by_kind: { deploy: 0, upgrade: 0 },
  };

  const todo: Built[] = [];
  for (const v of inGap) {
    if (!v.sha256 || v.holes > 0 || v.init_slot == null) {
      report.incomplete_image++;
      continue;
    }
    const same = await db
      .select({ id: schema.events.id, sha: schema.events.sha256After })
      .from(schema.events)
      .where(
        and(
          eq(schema.events.network, NETWORK),
          eq(schema.events.programDataAddress, v.programdata),
          eq(schema.events.slot, v.slot),
        ),
      )
      .limit(1);
    if (same[0]) {
      report.already_on_record++;
      if (same[0].sha === v.sha256) report.rebuilt_hash_matches_record++;
      else if (same[0].sha) report.rebuilt_hash_differs.push(`${v.program}@${v.slot}`);
      continue;
    }
    const later = await db
      .select({ id: schema.events.id })
      .from(schema.events)
      .where(
        and(
          eq(schema.events.network, NETWORK),
          eq(schema.events.programId, v.program),
          gt(schema.events.slot, v.slot),
        ),
      )
      .limit(1);
    if (later[0]) {
      report.newer_capture_on_record++;
      continue;
    }
    todo.push(v);
    report.by_kind[v.kind]++;
  }
  report.to_ingest = todo.length;
  logger.info(report, "backfill-gap: plan");

  // closes the archive saw in the extract, newest successful one per program
  const closes = new Map<string, CloseTime>();
  const closeSlots = events
    .filter((e) => e.loader === "upgradeable" && e.kind === "close" && e.outcome === "ok" && e.accounts?.length >= 4)
    // close of a program: [programdata, recipient, authority, program]
    .map((e) => ({ program: e.accounts[3] as string, slot: e.slot as number }));

  if (!WRITE) {
    const sample = todo.slice(0, 10).map((v) => `${v.kind} ${v.program} @${v.slot} ${v.size}B`);
    process.stdout.write(
      JSON.stringify({ ...report, program_closes_in_extract: closeSlots.length, sample }, null, 2) + "\n",
    );
    return;
  }

  const currentSlot = await getSlot(NETWORK);
  let n = 0;
  for (const v of todo) {
    if (n >= LIMIT) break;
    n++;
    const elfPath = path.join(importDir!, "elf", v.sha256!.slice(0, 2), `${v.sha256}.so.zst`);
    const bytecode = zlib.zstdDecompressSync(fs.readFileSync(elfPath));
    const maxLen = maxLenBySig.get(v.signature);
    const given: GivenBytecode = {
      bytecode,
      programDataBytes: 45 + (maxLen ?? bytecode.length),
      upgradeAuthority: v.authority,
    };
    const blockTime = await slotDate(NETWORK, v.slot, currentSlot);
    const signature = `poll:${v.programdata}:${v.slot}`;
    try {
      const inserted = await db
        .insert(schema.events)
        .values({
          id: newId("evt"),
          network: NETWORK,
          type: v.kind,
          signature,
          instructionIndex: 0,
          slot: v.slot,
          blockTime,
          programId: v.program,
          programDataAddress: v.programdata,
          authorityBefore: null,
          authorityAfter: v.authority,
          enrichment: { backfill: { source: "blockzilla", signature: v.signature, sha256: v.sha256 } },
        })
        .onConflictDoNothing({ target: [schema.events.signature, schema.events.instructionIndex] })
        .returning({ id: schema.events.id });
      if (!inserted[0]) {
        report.already_on_record++;
        continue;
      }
      const eventId = inserted[0].id;
      await fingerprintStage(eventId, given);
      for (let hop = 0; hop < 4; hop++) {
        const row = await db
          .select({ stage: schema.events.pipelineStage })
          .from(schema.events)
          .where(eq(schema.events.id, eventId));
        const stage = row[0]?.stage;
        if (!stage || TERMINAL.has(stage)) break;
        if (stage === "fingerprinted") await identifyStage(eventId);
        else if (stage === "identified") await classifyStage(eventId);
        else if (stage === "classified") await scoreStage(eventId);
        else break;
      }
      report.ingested++;
      logger.info({ program: v.program, kind: v.kind, slot: v.slot, n, of: todo.length }, "backfill-gap: ingested");
    } catch (err) {
      report.failed++;
      logger.error({ program: v.program, slot: v.slot, err: String(err) }, "backfill-gap: failed");
    }
  }

  // mark the closes: only programs on record and not already closed. A
  // --limit run is a test of a few versions, so it leaves the closes alone
  if (Number.isFinite(LIMIT)) {
    process.stdout.write(JSON.stringify({ ...report, closes_marked: "skipped (--limit run)" }, null, 2) + "\n");
    return;
  }
  for (const c of closeSlots) {
    const t = await slotDate(NETWORK, c.slot, currentSlot);
    const prev = closes.get(c.program);
    if (!prev || prev.closedAt < t.toISOString()) closes.set(c.program, { closedAt: t.toISOString(), source: "loader" });
  }
  const open = closes.size
    ? (
        (await db.execute(sql`
          select id from subjects
          where network = ${NETWORK}
            and id in (select jsonb_array_elements_text(${JSON.stringify([...closes.keys()])}::jsonb))
            and (facts ->> 'closedAt') is null
        `)) as unknown as Array<{ id: string }>
      ).map((r) => r.id)
    : [];
  const toMark = new Map(open.map((id) => [id, closes.get(id)!]));
  const marked = await markClosed(NETWORK, toMark, new Date().toISOString());

  process.stdout.write(JSON.stringify({ ...report, closes_marked: marked }, null, 2) + "\n");
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    logger.error({ err: String(err) }, "backfill-gap failed");
    process.exit(1);
  });
