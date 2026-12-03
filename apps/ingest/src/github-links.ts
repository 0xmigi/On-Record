import { sql } from "drizzle-orm";
import {
  checkGithubLink,
  db,
  env,
  fetchVerifyRequests,
  githubApi,
  logger,
  readPmpSecurity,
  rpcClient,
  rpcUrl,
  saveGithubLink,
  type GithubLinkCheck,
  type PreviousLink,
} from "@onrecord/core";

// ---------------------------------------------------------------------------
// Keeps github_links current.
//
// Who is checked: live mainnet programs that could point at a repo at all. They
// are verified, have an uploaded recipe, or carry security metadata naming
// GitHub. Nothing else can link, so nothing else costs a request.
//
// When:
//   changed   no row yet, or what On Record holds about the program differs
//             from what it held at the last try (deploy, upgrade, controller,
//             verified or not, recipe, security metadata)
//   retry     the last try gave no answer; an hour later, then twice as long
//             each time, up to a week
//   stale     a link a week old, a "not linked" a month old. This is what
//             notices a renamed account or a repo that went private
//
// Nothing here reads pages or guesses: one program at a time, fixed rules.
// ---------------------------------------------------------------------------

const MAX = Number(process.env.GITHUB_LINK_MAX ?? 20);
const LINKED_DAYS = Number(process.env.GITHUB_LINK_RECHECK_DAYS ?? 7);
const UNLINKED_DAYS = Number(process.env.GITHUB_LINK_UNLINKED_RECHECK_DAYS ?? 30);
/** This many failures in a row means the service is down or the hourly limit is
 *  spent: leave the rest of the batch for the next pass. */
const STOP_AFTER = 3;

export interface DueProgram {
  id: string;
  seen: string;
  why: "changed" | "retry" | "stale";
  pmp: unknown;
  /** the link as last proven, null when it wasn't */
  previous: PreviousLink | null;
}

/** The programs to check now, most urgent first. `requested` is every program
 *  with an uploaded recipe. */
export async function dueGithubLinks(requested: ReadonlySet<string>, limit: number, network = "mainnet"): Promise<DueProgram[]> {
  const recipes = JSON.stringify([...requested]);
  const rows = await db.execute<DueProgram & Record<string, unknown>>(sql`
    with req as (select value as id from jsonb_array_elements_text(${recipes}::text::jsonb)),
    could as (
      select s.id, s.last_event_at, s.facts->'pmpSecurity' as pmp,
        md5(jsonb_build_array(
          s.authority, s.verified, extract(epoch from s.last_event_at), req.id is not null,
          s.facts->'securityTxt'->>'source_code', s.facts->'pmpSecurity'
        )::text) as seen
      from subjects s left join req on req.id = s.id
      where s.kind = 'program' and s.network = ${network}
        and s.facts->>'closedAt' is null
        and (
          s.verified
          or req.id is not null
          or s.facts->'securityTxt'->>'source_code' ilike '%github.com%'
          or (s.facts->>'hasSecurityTxt' = 'true' and s.repo_url ilike '%github.com%')
          or (s.facts->'pmpSecurity')::text ilike '%github.com%'
        )
    ),
    ranked as (
      select c.*, l.attempted_at,
        case when l.verdict = 'linked' then jsonb_build_object(
          'mode', l.mode, 'pointer', l.pointer, 'commit', l.commit, 'repoId', l.repo_id,
          'claim', jsonb_build_object('kind', l.claim_kind, 'path', l.claim_path)) end as previous,
        case
          when l.program_id is null or l.seen is distinct from c.seen then 'changed'
          when l.fails > 0 and l.attempted_at < now() - least(interval '1 hour' * power(2, least(l.fails, 10) - 1), interval '7 days') then 'retry'
          when l.fails = 0 and l.attempted_at < now() - case when l.verdict = 'linked'
            then ${`${LINKED_DAYS} days`}::interval else ${`${UNLINKED_DAYS} days`}::interval end then 'stale'
        end as why
      from could c left join github_links l on l.network = ${network} and l.program_id = c.id
    )
    select id, seen, why, pmp, previous from ranked
    where why is not null
    order by case why when 'changed' then 0 when 'retry' then 1 else 2 end,
      case when why = 'changed' then last_event_at end desc nulls last,
      attempted_at asc nulls first, id
    limit ${limit}`);
  return [...rows];
}

export interface GithubLinksResult {
  checked: number;
  linked: number;
  unknown: number;
  stopped?: boolean;
  skipped?: "off" | "no-token" | "no-requests" | "nothing-due";
}

type Check = (programId: string, pmpSource: string | null, previous: PreviousLink | null) => Promise<GithubLinkCheck>;

export async function sweepGithubLinks(
  opts: { max?: number; network?: string; check?: Check; requested?: ReadonlySet<string> } = {},
): Promise<GithubLinksResult> {
  const none = { checked: 0, linked: 0, unknown: 0 };
  const max = opts.max ?? MAX;
  if (max <= 0) return { ...none, skipped: "off" };
  if (!opts.check && !env.GITHUB_TOKEN) return { ...none, skipped: "no-token" };
  // empty means the lookup failed. Going on would read as "every recipe is gone"
  const requested = opts.requested ?? (await fetchVerifyRequests("mainnet"));
  if (!requested.size) return { ...none, skipped: "no-requests" };

  const network = opts.network ?? "mainnet";
  const due = await dueGithubLinks(requested, max, network);
  if (!due.length) return { ...none, skipped: "nothing-due" };

  const check = opts.check ?? liveCheck();
  const r: GithubLinksResult = { ...none };
  let inARow = 0;
  for (const p of due) {
    const at = new Date();
    const c = await check(p.id, readPmpSecurity(p.pmp)?.fields.source_code ?? null, p.previous);
    await saveGithubLink(c, at, network, db, p.seen);
    r.checked++;
    if (c.verdict === "linked") r.linked++;
    if (c.verdict === "unknown") r.unknown++;
    inARow = c.reason === "unavailable" ? inARow + 1 : 0;
    if (inARow >= STOP_AFTER) {
      r.stopped = true;
      break;
    }
  }
  logger.info({ ...r, due: due.length, changed: due.filter((d) => d.why === "changed").length }, "github links sweep");
  return r;
}

function liveCheck(): Check {
  const rpc = rpcClient(rpcUrl("mainnet"));
  const github = githubApi(env.GITHUB_TOKEN);
  return (id, pmpSource, previous) => checkGithubLink(id, { rpc, github, pmpSource, previous });
}
