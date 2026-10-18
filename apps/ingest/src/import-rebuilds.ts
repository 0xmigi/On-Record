// One-shot: copy the hand-made table in apps/web/lib/rebuilds.ts into the
// rebuilds table, so the verify API can serve it.
//
// Two facts the file doesn't carry are read from GitHub, never guessed:
//   - rebuilt_at: when the matching build's job finished (the file only has
//     the date). If GitHub can't say, the row is skipped and named.
//   - a full commit id where the file has a short one (OtterSec shows full
//     ids). Tags and anything GitHub can't resolve are kept as written.
//
// Upserts on (network, program_id, hash), so re-running is safe.
//
//   set -a && . ../../.env && set +a && ./node_modules/.bin/tsx src/import-rebuilds.ts [--dry-run]

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { sql } from "drizzle-orm";
import { db, schema, env } from "@onrecord/core";
import { requireDatabaseTarget } from "./db-target.js";

interface FileRebuild {
  repo: string;
  commit: string;
  machine: string;
  solana: string;
  source: string;
  hash: string;
  run: string;
  at: string;
  size: number | null;
  clue: string;
  slot: number | null;
  attempts: { machine: string; solana: string; commit: string; result: string }[];
}

const FILE = path.join(path.dirname(fileURLToPath(import.meta.url)), "../../web/lib/rebuilds.ts");

/** The entries are one JSON object per line between the REBUILDS braces. */
export function parseRebuildsFile(text: string): Record<string, FileRebuild> {
  const start = text.indexOf("const REBUILDS");
  const open = text.indexOf("{", text.indexOf("=", start));
  const close = text.indexOf("\n};", open);
  if (start < 0 || open < 0 || close < 0) throw new Error("REBUILDS table not found");
  const body = text.slice(open, close + 2).replace(/,\s*}$/, "}");
  return JSON.parse(body) as Record<string, FileRebuild>;
}

async function github<T>(p: string): Promise<T | null> {
  const headers: Record<string, string> = { accept: "application/vnd.github+json", "user-agent": "onrecord" };
  if (env.GITHUB_TOKEN) headers.authorization = `Bearer ${env.GITHUB_TOKEN}`;
  const res = await fetch(`https://api.github.com${p}`, { headers, signal: AbortSignal.timeout(15_000) });
  return res.ok ? ((await res.json()) as T) : null;
}

const REBUILDER = "/repos/0xmigi/on-record-rebuilds/actions";

/** When the matching build finished. A batch link names its job; a titled
 *  verify.yml run links the run, which has one build job. */
async function finishedAt(link: string): Promise<string | null> {
  const job = link.match(/\/actions\/runs\/\d+\/job\/(\d+)/)?.[1];
  if (job) return (await github<{ completed_at: string | null }>(`${REBUILDER}/jobs/${job}`))?.completed_at ?? null;
  const run = link.match(/\/actions\/runs\/(\d+)\/?$/)?.[1];
  if (!run) return null;
  const jobs = (await github<{ jobs: { conclusion: string | null; completed_at: string | null }[] }>(`${REBUILDER}/runs/${run}/jobs`))?.jobs ?? [];
  const ok = jobs.filter((j) => j.conclusion === "success");
  return ok.length === 1 ? ok[0]!.completed_at : null;
}

async function main(): Promise<void> {
  const dry = process.argv.includes("--dry-run");
  const target = requireDatabaseTarget("import-rebuilds.ts");
  const entries = Object.entries(parseRebuildsFile(readFileSync(FILE, "utf8")));
  console.log(`${entries.length} rebuilds in ${path.relative(process.cwd(), FILE)} → ${target}${dry ? " (dry run)" : ""}`);

  const skipped: string[] = [];
  let written = 0;
  for (const [programId, r] of entries) {
    const finished = await finishedAt(r.run);
    if (!finished) {
      skipped.push(`${programId}: no finish time from GitHub for ${r.run}`);
      continue;
    }

    let commit = r.commit;
    const gh = r.repo.match(/github\.com\/([^/]+)\/([^/#?]+)/);
    if (gh && /^[0-9a-f]{7,39}$/i.test(commit)) {
      const c = await github<{ sha: string }>(`/repos/${gh[1]}/${gh[2]!.replace(/\.git$/, "")}/commits/${commit}`);
      if (c?.sha?.startsWith(commit.toLowerCase())) commit = c.sha;
    }

    const row = {
      network: "mainnet",
      programId,
      hash: r.hash,
      repo: r.repo,
      commit,
      machine: r.machine,
      solanaVersion: r.solana,
      platformTools: null,
      source: r.source,
      clue: r.clue,
      sizeBytes: r.size,
      deployedSlot: r.slot,
      buildLog: r.run,
      attempts: r.attempts,
      rebuiltAt: new Date(finished),
    };
    if (dry) {
      console.log(programId, commit, row.rebuiltAt.toISOString());
    } else {
      await db
        .insert(schema.rebuilds)
        .values(row)
        .onConflictDoUpdate({
          target: [schema.rebuilds.network, schema.rebuilds.programId, schema.rebuilds.hash],
          set: {
            repo: sql`excluded.repo`,
            commit: sql`excluded.commit`,
            machine: sql`excluded.machine`,
            solanaVersion: sql`excluded.solana_version`,
            source: sql`excluded.source`,
            clue: sql`excluded.clue`,
            sizeBytes: sql`excluded.size_bytes`,
            deployedSlot: sql`excluded.deployed_slot`,
            buildLog: sql`excluded.build_log`,
            attempts: sql`excluded.attempts`,
            rebuiltAt: sql`excluded.rebuilt_at`,
          },
        });
    }
    written++;
  }

  console.log(`${dry ? "would write" : "written"}: ${written}, skipped: ${skipped.length}`);
  for (const s of skipped) console.log(`  skipped ${s}`);
  process.exit(0);
}

const isMain = process.argv[1]?.endsWith("import-rebuilds.ts") || process.argv[1]?.endsWith("import-rebuilds.js");
if (isMain) await main();
