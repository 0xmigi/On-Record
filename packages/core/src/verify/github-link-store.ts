// ---------------------------------------------------------------------------
// Keeping the answers of checkGithubLink.
//
//   an answer      replaces the row
//   no answer      (outage, limit) keeps the row, and notes the failed try
//   program gone   keeps a link proven while it was live: the closed program
//                  was still theirs
//
// A check that started before the one already stored changes nothing.
// ---------------------------------------------------------------------------
import { and, eq, inArray, ne, sql } from "drizzle-orm";
import { db as defaultDb, type Db } from "../db/client.js";
import { githubAccounts, githubLinks } from "../db/schema.js";
import type { GithubLinkCheck } from "./github-link.js";

export interface LinkedAccount {
  id: number;
  /** null when somebody else now holds the name and the new one isn't known */
  login: string | null;
  type: string;
  repo: string;
}

/** `at` is when the check started, not when it is saved. `seen` is what On
 *  Record held about the program then. */
export async function saveGithubLink(check: GithubLinkCheck, at: Date, network = "mainnet", db: Db = defaultDb, seen: string | null = null): Promise<void> {
  const key = and(eq(githubLinks.network, network), eq(githubLinks.programId, check.programId));
  await db.transaction(async (tx) => {
    // one writer per program at a time, so the age check below can't be raced
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`github-link:${network}:${check.programId}`}, 0))`);
    const [old] = await tx.select().from(githubLinks).where(key);
    if (old && old.attemptedAt >= at) return;

    const keep = check.verdict === "unknown" || (check.reason === "not-live" && old?.verdict === "linked");
    if (keep) {
      const attemptError = `${check.reason}${check.note ? `: ${check.note}` : ""}`.slice(0, 500);
      const fails = check.verdict === "unknown" ? (old?.fails ?? 0) + 1 : 0;
      const tried = { attemptedAt: at, attemptError, fails, seen };
      if (old) await tx.update(githubLinks).set(tried).where(key);
      else await tx.insert(githubLinks).values({ network, programId: check.programId, verdict: "unknown", reason: check.reason, ...tried });
      return;
    }

    const linked = check.verdict === "linked";
    if (linked && !check.account) throw new Error(`linked without an account: ${check.programId}`);
    if (linked) await seeAccount(tx, check.account!, at);

    const row = {
      verdict: check.verdict,
      reason: check.reason,
      accountId: linked ? check.account!.id : null,
      mode: check.mode,
      pointer: check.pointer,
      signer: check.signer,
      repoId: check.repo?.id ?? null,
      repo: check.repo?.fullName ?? null,
      commit: check.commit,
      claimKind: check.claim?.kind ?? null,
      claimPath: check.claim?.path ?? null,
      authority: check.authority,
      hash: check.hash,
      note: check.note,
      checkedAt: at,
      attemptedAt: at,
      attemptError: null,
      fails: 0,
      seen,
    };
    await tx
      .insert(githubLinks)
      .values({ network, programId: check.programId, ...row })
      .onConflictDoUpdate({ target: [githubLinks.network, githubLinks.programId], set: row });
  });
}

/** Record who holds a login now. GitHub gives a login to one account at a time,
 *  so whoever held it before has another one we haven't seen yet. */
async function seeAccount(tx: Parameters<Parameters<Db["transaction"]>[0]>[0], a: NonNullable<GithubLinkCheck["account"]>, at: Date): Promise<void> {
  // logins move between rows, so accounts are written one at a time
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended('github-accounts', 0))`);
  const [mine] = await tx.select().from(githubAccounts).where(eq(githubAccounts.id, a.id));
  if (mine && mine.seenAt >= at) return;
  const sameLogin = sql`lower(${githubAccounts.login}) = lower(${a.login})`;
  const [holder] = await tx.select().from(githubAccounts).where(and(sameLogin, ne(githubAccounts.id, a.id)));
  // a newer reading already gave the name to somebody else: this one is stale
  const login = holder && holder.seenAt >= at ? null : a.login;
  if (holder && login) await tx.update(githubAccounts).set({ login: null }).where(eq(githubAccounts.id, holder.id));
  const row = { login, type: a.type, seenAt: at };
  await tx.insert(githubAccounts).values({ id: a.id, ...row }).onConflictDoUpdate({ target: githubAccounts.id, set: row });
}

/** The account behind each of these programs; a program with no proven link is absent. */
export async function accountsOf(programIds: string[], network = "mainnet", db: Db = defaultDb): Promise<Map<string, LinkedAccount>> {
  if (!programIds.length) return new Map();
  const rows = await db
    .select({ programId: githubLinks.programId, id: githubAccounts.id, login: githubAccounts.login, type: githubAccounts.type, repo: githubLinks.repo })
    .from(githubLinks)
    .innerJoin(githubAccounts, eq(githubAccounts.id, githubLinks.accountId))
    .where(and(eq(githubLinks.network, network), inArray(githubLinks.programId, programIds)));
  return new Map(rows.map(({ programId, repo, ...a }) => [programId, { ...a, repo: repo! }]));
}

/** An account by its login, and every program linked to it. */
export async function programsOf(
  login: string,
  network = "mainnet",
  db: Db = defaultDb,
): Promise<{ id: number; login: string; type: string; programs: { programId: string; repo: string; checkedAt: Date }[] } | null> {
  const [a] = await db.select().from(githubAccounts).where(sql`lower(${githubAccounts.login}) = lower(${login})`);
  if (!a?.login) return null;
  const rows = await db
    .select({ programId: githubLinks.programId, repo: githubLinks.repo, checkedAt: githubLinks.checkedAt })
    .from(githubLinks)
    .where(and(eq(githubLinks.accountId, a.id), eq(githubLinks.network, network)))
    .orderBy(githubLinks.programId);
  return { id: a.id, login: a.login, type: a.type, programs: rows.map((r) => ({ programId: r.programId, repo: r.repo!, checkedAt: r.checkedAt! })) };
}
