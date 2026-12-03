import { and, eq, inArray, sql } from "drizzle-orm";
import {
  accountsOf,
  db,
  programsOf,
  schema,
  type ApiGithubAccount,
  type ApiProgram,
  type BuilderRole,
} from "@onrecord/core";
import { kindOf } from "./builder.js";
import { accountsBehind } from "./github-owner.js";

// ---------------------------------------------------------------------------
// One GitHub account's page (/b/github/<login>), from saved answers only: no
// chain, GitHub or OtterSec request is made here.
//
// Its programs are the ones proven to be its own (github_links), plus whatever
// its addresses deployed or control. An address is one of its addresses when it
// deployed or controls a linked program and the rule in github-owner.ts settles
// on this account. Nothing joins on funding, shared signers, handoffs or multisig membership.
// ---------------------------------------------------------------------------

type SubjectRow = typeof schema.subjects.$inferSelect;

/** Programs sent per page; the counts still cover all of them. */
const MAX_PROGRAMS = 300;
const MAX_ADDRESSES = 100;
const NET = "mainnet";

interface Light {
  id: string;
  authority: string | null;
  multisig: string | null;
  closed: boolean;
  verified: boolean;
  at: string | Date | null;
  first_deploy_at: string | Date | null;
}

const LIGHT = sql`id, authority, facts->'multisig'->>'address' as multisig, facts->>'closedAt' is not null as closed,
  verified, coalesce(last_event_at, first_seen_at) as at, first_deploy_at`;
/** A plain list, never a subquery: with one, the planner can't tell how short the
 *  list is and reads every program's facts instead of the index. That was
 *  10-30s a page on mainnet (3 Dec 2026). */
const list = (xs: Iterable<string>) => sql`(${sql.join([...xs].map((x) => sql`${x}`), sql`, `)})`;
/** ids per query, well under Postgres's parameter limit */
const CHUNK = 1000;
const SCOPE = sql`kind = 'program' and network = ${NET}`;

export async function buildGithubAccount(
  login: string,
  serialize: (rows: SubjectRow[]) => Promise<ApiProgram[]>,
): Promise<ApiGithubAccount | null> {
  const account = await programsOf(login, NET);
  if (!account?.programs.length) return null;
  const repoOf = new Map(account.programs.map((p) => [p.programId, p.repo]));
  const programs = new Map<string, Light>();
  const add = (rows: Iterable<Light>) => {
    for (const r of rows) programs.set(r.id, r);
  };
  const linkedIds = [...repoOf.keys()];
  add((await db.execute(sql`select ${LIGHT} from subjects where ${SCOPE} and id in ${list(linkedIds)}`)) as unknown as Light[]);
  if (!programs.size) return null;

  // who is behind a linked program: its deployer, and who controls it now
  const deployers = (await db.execute(sql`
    select coalesce(
      (select fee_payer from loader_txns t where t.network = ${NET} and t.program_id = s.id and t.kind = 'deploy' and not t.failed
       order by t.slot, t.outer_index limit 1),
      (select deployer from history_programs h where h.program_id = s.id)) as address
    from subjects s where s.id in ${list(linkedIds)}`)) as unknown as { address: string | null }[];
  const behind = new Set<string>();
  const vaultOf = new Map<string, string>(); // a Squads vault → its multisig
  for (const p of programs.values()) {
    if (p.multisig && p.authority) vaultOf.set(p.authority, p.multisig);
    for (const a of [p.multisig, p.authority]) if (a) behind.add(a);
  }
  for (const d of deployers) if (d.address) behind.add(d.address);
  const candidates = [...behind].sort().slice(0, MAX_ADDRESSES);

  // everything those addresses deployed or control, each lookup on its own index
  const roles = new Map<string, Map<string, Set<BuilderRole>>>(candidates.map((a) => [a, new Map()]));
  const role = (address: string, id: string, r: BuilderRole) => {
    const mine = roles.get(address);
    if (!mine) return;
    if (!mine.has(id)) mine.set(id, new Set());
    mine.get(id)!.add(r);
  };
  if (!candidates.length) candidates.push(""); // an empty list isn't valid SQL
  const [deployed, controls, multisig] = await Promise.all([
    db.execute(sql`
      select fee_payer as address, program_id as id from loader_txns
        where network = ${NET} and kind = 'deploy' and not failed and fee_payer in ${list(candidates)}
      union
      select authority_after, program_id from loader_txns
        where network = ${NET} and kind = 'deploy' and not failed and authority_after in ${list(candidates)}`),
    db.execute(sql`select ${LIGHT} from subjects where ${SCOPE} and authority in ${list(candidates)}`),
    db.execute(sql`select ${LIGHT} from subjects where ${SCOPE} and (facts->'multisig'->>'address') in ${list(candidates)}`),
  ]);
  add(controls as unknown as Light[]);
  add(multisig as unknown as Light[]);
  const deploys = deployed as unknown as { address: string; id: string }[];
  const missing = [...new Set(deploys.map((d) => d.id))].filter((id) => !programs.has(id));
  for (let i = 0; i < missing.length; i += CHUNK) {
    add((await db.execute(sql`select ${LIGHT} from subjects where ${SCOPE} and id in ${list(missing.slice(i, i + CHUNK))}`)) as unknown as Light[]);
  }
  for (const d of deploys) if (programs.has(d.id)) role(d.address, d.id, "deployed");
  for (const p of controls as unknown as Light[]) role(p.authority!, p.id, "controls");
  for (const p of multisig as unknown as Light[]) role(p.multisig!, p.id, "multisig");

  // which addresses are its own
  const accounts = await accountsOf([...programs.keys()], NET);
  const joined: { address: string; linked: number; of: number }[] = [];
  for (const [address, mine] of roles) {
    const live = [...mine.keys()].filter((id) => !programs.get(id)!.closed);
    const { found, owner } = accountsBehind(live, accounts);
    if (owner === account.id) joined.push({ address, linked: found[0]!.linked, of: live.length });
  }
  joined.sort((a, z) => z.linked - a.linked || a.address.localeCompare(z.address));

  const setups = joined.length
    ? ((await db.execute(sql`
        select multisig as address, max(threshold) as threshold, max(member_count) as members from multisig_members
        where network = ${NET} and multisig in ${list(joined.map((j) => j.address))} group by 1
        union all
        select distinct on (address) facts->'multisig'->>'address' as address, (facts->'multisig'->>'threshold')::int, (facts->'multisig'->>'members')::int
        from subjects where ${SCOPE} and (facts->'multisig'->>'address') in ${list(joined.map((j) => j.address))}`)) as unknown as {
        address: string;
        threshold: number | null;
        members: number | null;
      }[])
    : [];
  const setupOf = new Map<string, (typeof setups)[number]>();
  for (const s of setups) if (!setupOf.has(s.address)) setupOf.set(s.address, s); // the account's own reading first

  // what each joined address is to each program
  const by = new Map<string, { address: string; roles: BuilderRole[] }[]>();
  const shown = new Set(repoOf.keys());
  for (const { address } of joined) {
    const ms = vaultOf.get(address);
    for (const [id, rs] of roles.get(address)!) {
      shown.add(id);
      // a vault and its multisig say the same thing about a program once
      const said = ms != null && joined.some((j) => j.address === ms) && roles.get(ms)?.has(id);
      const keep = [...rs].filter((r) => !(said && r === "controls"));
      if (keep.length) by.set(id, [...(by.get(id) ?? []), { address, roles: keep }]);
    }
  }

  const all = [...shown].map((id) => programs.get(id)).filter((p) => p != null);
  const time = (v: string | Date | null) => (v ? new Date(v).getTime() : 0);
  all.sort((a, z) => Number(a.closed) - Number(z.closed) || time(z.at) - time(a.at) || a.id.localeCompare(z.id));
  const live = all.filter((p) => !p.closed);
  const sent = all.slice(0, MAX_PROGRAMS).map((p) => p.id);
  const rows = await db.select().from(schema.subjects).where(and(eq(schema.subjects.network, NET), inArray(schema.subjects.id, sent)));
  const serial = new Map((await serialize(rows)).map((p) => [p.id, p]));
  const firsts = all.map((p) => time(p.first_deploy_at)).filter((t) => t > 0);

  return {
    login: account.login,
    type: account.type === "Organization" ? "Organization" : "User",
    firstDeployAt: firsts.length ? new Date(Math.min(...firsts)).toISOString() : null,
    counts: {
      programs: all.length,
      live: live.length,
      linked: live.filter((p) => repoOf.has(p.id)).length,
      verified: live.filter((p) => p.verified).length,
    },
    addresses: joined.map(({ address, linked, of }) => {
      const s = setupOf.get(address);
      return {
        address,
        kind: s ? "multisig" : kindOf(address),
        threshold: s?.threshold ?? null,
        members: s?.members ?? null,
        vaultOf: vaultOf.get(address) ?? null,
        linked,
        of,
      };
    }),
    programs: sent.flatMap((id) => {
      const program = serial.get(id);
      return program ? [{ program, repo: repoOf.get(id) ?? null, by: by.get(id) ?? [] }] : [];
    }),
  };
}
