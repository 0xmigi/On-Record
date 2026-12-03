import { sql } from "drizzle-orm";
import { db, schema, fetchVerifyRequests, logger, type Network } from "@onrecord/core";
import { addOlderDevnet } from "./on-demand.js";
import { driveEvent } from "./poller.js";

// ---------------------------------------------------------------------------
// Programs the poller saw but the record doesn't hold.
//
// From 2026-10-07 until this shipped, writing a subject for an extend threw (a
// Date passed as a raw SQL value), and the stage had already moved on, so the
// next tick scored the event and called it done with no subject behind it. The
// poller also gives up on an event after five failed ticks, which on mainnet is
// about ten minutes of trouble. Both leave an event nothing looks at again.
//
// This looks for them and runs them through the stages they missed. Only a
// program's newest event: replaying an older one would rewind the subject.
// Bounded per run and per event, so a program that cannot be ingested costs
// three tries and is then left alone.
// ---------------------------------------------------------------------------

const PER_RUN = Number(process.env.RECOVER_PER_RUN ?? 20);
const MAX_TRIES = 3;
/** Older events without a subject are not this bug (see above). */
const SINCE = "2026-10-07T00:00:00Z";

interface Dropped extends Record<string, unknown> {
  id: string;
  program_id: string;
  stage: string;
  had_fingerprint: boolean;
  no_subject: boolean;
  graded: boolean;
  total: number;
}

export async function sweepDropped(network: Network): Promise<{ found: number; recovered: number }> {
  const rows = (await db.execute<Dropped>(sql`
    with gone as (
      select distinct on (e.program_id)
        e.id, e.program_id, e.created_at, e.pipeline_stage as stage,
        (e.enrichment -> 'fingerprint') is not null as had_fingerprint,
        (e.enrichment -> 'classification') is not null as graded,
        (s.id is null or (e.network = 'mainnet' and s.network = 'devnet')) as no_subject
      from events e
      left join subjects s on s.id = e.program_id
      where e.network = ${network}
        and e.signature like 'poll:%'
        and e.program_id <> 'unknown'
        and coalesce((e.enrichment ->> 'recoverTries')::int, 0) < ${MAX_TRIES}
        and (
          -- given up on
          (e.pipeline_stage = 'failed_permanent' and e.created_at < now() - interval '1 hour')
          -- called done, but nothing was written
          or (e.pipeline_stage = 'scored'
              and e.created_at >= ${SINCE}::timestamptz and e.created_at < now() - interval '1 hour'
              and (s.id is null or (e.network = 'mainnet' and s.network = 'devnet')))
          -- stopped partway: a restart mid-run, or a failed stage on a program
          -- that then closed (the poller only retries live ProgramData). Old
          -- enough that the poller's own retries are over.
          or (e.pipeline_stage in ('ingested', 'fingerprinted', 'identified', 'classified')
              and e.created_at >= ${SINCE}::timestamptz and e.created_at < now() - (case when e.network = 'mainnet' then interval '1 hour' else interval '1 day' end))
        )
        and not exists (
          select 1 from events n
          where n.program_id = e.program_id and n.network = e.network
            and n.slot > e.slot and n.pipeline_stage = 'scored'
        )
      order by e.program_id, e.slot desc
    )
    select *, count(*) over ()::int as total from gone order by created_at desc limit ${PER_RUN}
  `)) as unknown as Dropped[];

  let recovered = 0;
  for (const r of rows) {
    // a program with no subject redoes identify, the stage that writes it
    const stage = !r.had_fingerprint ? "ingested" : r.no_subject || !r.graded ? "fingerprinted" : "classified";
    await db.execute(sql`
      update events set pipeline_stage = ${stage},
        enrichment = jsonb_set(enrichment, '{recoverTries}',
          (coalesce((enrichment ->> 'recoverTries')::int, 0) + 1)::text::jsonb)
      where id = ${r.id}`);
    try {
      await driveEvent(r.id, stage);
      recovered++;
      logger.info({ network, programId: r.program_id, was: r.stage }, "recover: program put on record");
    } catch (err) {
      await db.execute(sql`update events set pipeline_stage = 'failed_permanent' where id = ${r.id}`);
      logger.warn({ network, programId: r.program_id, was: r.stage, err: String(err) }, "recover: still failing");
    }
  }
  const found = rows[0]?.total ?? 0;
  if (found) logger.info({ network, found, recovered }, "recover: done");
  return { found, recovered };
}

// ---------------------------------------------------------------------------
// Devnet programs deployed before devnet was polled, and never touched since.
// Devnet holds far too many to take them all; the ones worth having are those
// whose developer uploaded a verification recipe.
// ---------------------------------------------------------------------------

const RECIPES_PER_RUN = Number(process.env.DEVNET_RECIPES_PER_RUN ?? 25);
/** nothing to add (closed, or live on mainnet): not asked about again this long */
const SKIP_MS = 7 * 24 * 3_600_000;
const skip = new Map<string, number>();

export async function sweepDevnetRecipes(): Promise<{ missing: number; added: number }> {
  const ids = [...(await fetchVerifyRequests("devnet"))];
  if (!ids.length) return { missing: 0, added: 0 }; // unknown, not "none"
  const known = new Set(
    (
      await db
        .select({ id: schema.subjects.id })
        .from(schema.subjects)
        .where(sql`${schema.subjects.id} in (${sql.join(ids.map((i) => sql`${i}`), sql`, `)})`)
    ).map((r) => r.id),
  );
  const missing = ids.filter((id) => !known.has(id) && !(Date.now() - (skip.get(id) ?? 0) < SKIP_MS));
  let added = 0;
  for (const id of missing.slice(0, RECIPES_PER_RUN)) {
    const got = await addOlderDevnet(id);
    if (got === "added") added++;
    else if (got === "none") skip.set(id, Date.now());
  }
  if (missing.length) logger.info({ missing: missing.length, added }, "devnet recipes: done");
  return { missing: missing.length, added };
}
