// Replay the rebuilder's finished jobs (github.com/0xmigi/on-record-rebuilds)
// through POST /api/verify/rebuilds, the same door the workflows report through.
//
// Per recipes.yml run: the jobs (job URL, finish time, which step failed), the
// batch file the run was given (read at the run's own commit), and, for each
// match and each job that stopped at Plan, its result artifact. A match is
// only sent once the rebuilt program is shown to hash to the deployed hash:
// the .so in its artifact (which also gives the size), or, for the first runs
// (2026-10-15, before artifacts kept the .so), the hash the job printed next
// to the built file in its public log. Nothing is guessed:
//   - result: the artifact's result.json where downloaded, else the step that
//     failed (Fetch → fetch, Install → install, Build → build, Compare → differs)
//   - Solana version: result.json, else the Install step's name
//   - platform tools: a forced --tools-version, else null (only the job's log has it)
//   - source: "recipe" when an on-chain verification recipe for the program
//     names this repo today, else "security.txt"
//   - a short commit is expanded to the full one GitHub resolves it to
//
// Replays are safe: the API keys attempts by job URL.
//
//   set -a && . ../../.env && . ../../.env.rebuilds && set +a
//   ./node_modules/.bin/tsx src/backfill-rebuilds.ts --api http://localhost:3021 [--runs 1,2] [--dry-run]
//
// The API must be named; anything but localhost also needs --remote (prod
// writes are Ash's call). GitHub: GITHUB_TOKEN, else `gh auth token`.

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { b58encode, rpcClient, rpcUrl } from "@onrecord/core";

const REPO = "0xmigi/on-record-rebuilds";
const OTTER_VERIFY = "verifycLy8mB96wd9wqq3WDXQwM4oU6r42Th37Db9fC";

const args = process.argv.slice(2);
const flag = (name: string) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const API = flag("--api")?.replace(/\/+$/, "");
const DRY = args.includes("--dry-run");
const ONLY = flag("--runs")?.split(",").map(Number);
const WORK = flag("--work") ?? path.join(tmpdir(), "onrecord-rebuild-artifacts");

if (!API) fail("--api <base URL> is required (e.g. http://localhost:3021)");
if (!/^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(API) && !args.includes("--remote")) {
  fail(`${API} is not local. Writing anywhere else needs --remote, and Ash's OK.`);
}
const TOKEN = process.env.REBUILDS_TOKEN ?? "";
if (!DRY && !TOKEN) fail("REBUILDS_TOKEN is not set (source ../../.env.rebuilds)");
const GH_TOKEN = process.env.GITHUB_TOKEN || execFileSync("gh", ["auth", "token"], { encoding: "utf8" }).trim();

function fail(msg: string): never {
  process.stderr.write(`\nbackfill-rebuilds.ts: ${msg}\n\n`);
  process.exit(1);
}

// --- GitHub ------------------------------------------------------------------

async function gh<T>(p: string): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      const res = await fetch(`https://api.github.com${p}`, {
        headers: { accept: "application/vnd.github+json", authorization: `Bearer ${GH_TOKEN}`, "user-agent": "onrecord" },
        signal: AbortSignal.timeout(60_000),
      });
      if (res.ok) return (await res.json()) as T;
      if (res.status < 500 && res.status !== 429) throw new Error(`GitHub ${p}: HTTP ${res.status}`);
      if (attempt >= 5) throw new Error(`GitHub ${p}: HTTP ${res.status}`);
    } catch (err) {
      if (String(err).includes("HTTP 4") || attempt >= 5) throw err;
    }
    await new Promise((r) => setTimeout(r, 2_000 * 2 ** attempt));
  }
}

async function pages<T>(p: string, key: string): Promise<T[]> {
  const out: T[] = [];
  for (let page = 1; ; page++) {
    const body = await gh<Record<string, T[]>>(`${p}${p.includes("?") ? "&" : "?"}per_page=100&page=${page}`);
    out.push(...body[key]!);
    if (body[key]!.length < 100) return out;
  }
}

interface Run {
  id: number;
  head_sha: string;
  status: string;
  path: string;
}
interface Step {
  name: string;
  conclusion: string | null;
  completed_at: string | null;
}
interface Job {
  id: number;
  name: string;
  html_url: string;
  conclusion: string | null;
  completed_at: string | null;
  steps: Step[];
}
interface Artifact {
  id: number;
  name: string;
  expired: boolean;
  updated_at: string;
}
interface Entry {
  program: string;
  repo: string;
  commit: string;
  runner: string;
  expect: string;
  args?: string[];
  source?: string;
}

/** batches/*.json at a commit, read off raw.githubusercontent.com (no API quota). */
const batchCache = new Map<string, Map<string, Entry[]>>();
async function batchesAt(sha: string): Promise<Map<string, Entry[]>> {
  const hit = batchCache.get(sha);
  if (hit) return hit;
  const tree = await gh<{ tree: { path: string; type: string }[] }>(`/repos/${REPO}/git/trees/${sha}?recursive=1`);
  const out = new Map<string, Entry[]>();
  for (const f of tree.tree.filter((t) => t.type === "blob" && /^batches\/.+\.json$/.test(t.path))) {
    const res = await fetch(`https://raw.githubusercontent.com/${REPO}/${sha}/${f.path}`);
    if (res.ok) out.set(f.path, (await res.json()) as Entry[]);
  }
  batchCache.set(sha, out);
  return out;
}

const commitCache = new Map<string, string>();
async function fullCommit(repo: string, commit: string): Promise<string> {
  const m = repo.match(/github\.com\/([^/]+)\/([^/#?]+)/);
  if (!m || !/^[0-9a-f]{7,39}$/i.test(commit)) return commit;
  const key = `${m[1]}/${m[2]!.replace(/\.git$/, "")}@${commit}`;
  if (!commitCache.has(key)) {
    const c = await gh<{ sha: string }>(`/repos/${m[1]}/${m[2]!.replace(/\.git$/, "")}/commits/${commit}`).catch(() => null);
    commitCache.set(key, c?.sha?.startsWith(commit.toLowerCase()) ? c.sha : commit);
  }
  return commitCache.get(key)!;
}

/** The hashes a job printed in its Compare step ("<hash>  src/.../x.so"),
 *  and the deployed hash it printed ("deployed: <hash>"). */
async function loggedHashes(jobId: number): Promise<{ built: string[]; deployed: string | null }> {
  mkdirSync(WORK, { recursive: true });
  const file = path.join(WORK, `log-${jobId}.txt`);
  if (!existsSync(file)) {
    const res = await fetch(`https://api.github.com/repos/${REPO}/actions/jobs/${jobId}/logs`, {
      headers: { authorization: `Bearer ${GH_TOKEN}`, "user-agent": "onrecord" },
      signal: AbortSignal.timeout(120_000),
    });
    if (!res.ok) return { built: [], deployed: null };
    writeFileSync(file, await res.text());
  }
  const log = readFileSync(file, "utf8");
  return {
    built: [...log.matchAll(/^\S+ ([0-9a-f]{64})  src\/\S*target\/deploy\/\S+\.so$/gm)].map((m) => m[1]!),
    deployed: log.match(/^\S+ deployed: ([0-9a-f]{64})$/m)?.[1] ?? null,
  };
}

/** An artifact's result.json and the stripped sha256 + size of each .so in it.
 *  Zips are kept in WORK so a re-run doesn't download them again; each is
 *  unpacked into a fresh empty folder and only read. */
async function artifact(a: Artifact): Promise<{ result: Record<string, string>; built: { hash: string; size: number }[] }> {
  mkdirSync(WORK, { recursive: true });
  const zip = path.join(WORK, `${a.id}.zip`);
  if (!existsSync(zip)) {
    const res = await fetch(`https://api.github.com/repos/${REPO}/actions/artifacts/${a.id}/zip`, {
      headers: { authorization: `Bearer ${GH_TOKEN}`, "user-agent": "onrecord" },
      signal: AbortSignal.timeout(120_000),
    });
    if (!res.ok) throw new Error(`artifact ${a.name}: HTTP ${res.status}`);
    writeFileSync(zip, Buffer.from(await res.arrayBuffer()));
  }
  const dir = mkdtempSync(path.join(WORK, "x-"));
  try {
    execFileSync("unzip", ["-q", "-o", zip, "-d", dir]);
    const files = (readdirSync(dir, { recursive: true }) as string[]).map((f) => path.join(dir, f));
    const resultFile = files.find((f) => path.basename(f) === "result.json");
    return {
      result: resultFile ? JSON.parse(readFileSync(resultFile, "utf8")) : {},
      built: files
        .filter((f) => f.endsWith(".so"))
        .map((f) => {
          let data = readFileSync(f);
          let end = data.length;
          while (end > 0 && data[end - 1] === 0) end--;
          data = data.subarray(0, end);
          return { hash: createHash("sha256").update(data).digest("hex"), size: data.length };
        }),
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// --- chain: which programs have a recipe, naming which repo -------------------

const normRepo = (u: string) => u.trim().toLowerCase().replace(/\.git$/, "").replace(/\/+$/, "");

async function recipeRepos(): Promise<Map<string, Set<string>>> {
  const rpc = rpcClient(process.env.HELIUS_API_KEY ? rpcUrl("mainnet") : "https://api.mainnet-beta.solana.com");
  const accounts = await rpc<{ account: { data: [string, string] } }[]>("getProgramAccounts", [OTTER_VERIFY, { encoding: "base64" }]);
  const out = new Map<string, Set<string>>();
  for (const { account } of accounts) {
    const d = Buffer.from(account.data[0], "base64");
    if (d.length < 80) continue;
    try {
      let o = 72;
      const str = () => {
        const n = d.readUInt32LE(o);
        o += 4;
        const s = d.subarray(o, o + n).toString("utf8");
        o += n;
        return s;
      };
      str(); // cli version
      const program = b58encode(d.subarray(8, 40));
      out.set(program, (out.get(program) ?? new Set()).add(normRepo(str())));
    } catch {
      // truncated account: no repo to read
    }
  }
  return out;
}

// --- one job → one report -------------------------------------------------------

/** The step a failed job stopped at. Plan is ambiguous (a skip or a crash), so
 *  those are read from the artifact. */
function failedAt(job: Job): string | null {
  const step = job.steps.find((s) => s.conclusion === "failure")?.name ?? "";
  if (step.startsWith("Fetch source")) return "fetch";
  if (step.startsWith("Install Solana")) return "install";
  if (step === "Build") return "build";
  if (step.startsWith("Compare")) return "differs";
  return null;
}

function forcedTools(args: string[] | undefined, sbfArgs?: string): string | null {
  const text = sbfArgs ?? (args ?? []).find((a) => a.startsWith("--cargo-build-sbf-args"))?.split("=").slice(1).join("=") ?? "";
  return text.match(/--tools-version[= ]+"?(v\d+(?:\.\d+)*)/)?.[1] ?? null;
}

interface Tally {
  sent: number;
  matches: number;
  skipped: string[];
  refused: string[];
}

async function post(body: Record<string, unknown>, t: Tally): Promise<void> {
  if (DRY) {
    t.sent++;
    return;
  }
  const res = await fetch(`${API}/api/verify/rebuilds`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${TOKEN}` },
    body: JSON.stringify(body),
  });
  if (res.ok) t.sent++;
  else t.refused.push(`${body.job_url}: HTTP ${res.status} ${(await res.text()).slice(0, 200)}`);
}

const at = (s: string | null | undefined) => (s ? new Date(s).getTime() : NaN);
/** when the job's artifact upload step finished; the artifact's own
 *  timestamp lands within a second of it */
const uploaded = (j: Job) => at(j.steps.find((s) => s.name.startsWith("Run actions/upload-artifact"))?.completed_at ?? j.completed_at);
const PAIR_MS = 3_000;

/** One value if they all agree, else null. */
function agreed<T>(xs: T[]): T | null {
  return xs.length && xs.every((x) => x === xs[0]) ? xs[0]! : null;
}

type Art = Artifact & { index?: number; key: string; commit?: string };

async function replayRun(run: Run, recipes: Map<string, Set<string>>, t: Tally, matched: Set<string>): Promise<void> {
  const [jobs, artifacts, batches] = await Promise.all([
    pages<Job>(`/repos/${REPO}/actions/runs/${run.id}/jobs?filter=all`, "jobs"),
    pages<Artifact>(`/repos/${REPO}/actions/runs/${run.id}/artifacts`, "artifacts"),
    batchesAt(run.head_sha),
  ]);
  const builds = jobs.filter((j) => j.name.includes(" · "));

  // The run's batch: the file whose entries are exactly the jobs, by name. The
  // first runs named jobs without the commit. Job ids don't follow the matrix
  // order, and a batch can hold one name several times (the same commit with
  // different compiler args), so jobs are tied to entries through artifacts.
  const threePart = builds.some((j) => j.name.split(" · ").length === 3);
  const nameOf = (e: Entry) => (threePart ? `${e.program} · ${e.runner} · ${e.commit}` : `${e.program} · ${e.runner}`);
  const jobNames = builds.map((j) => j.name).sort().join("\n");
  const found = [...batches].filter(([, es]) => es.map(nameOf).sort().join("\n") === jobNames);
  // copies of one batch under two names are the same batch
  const same = (es: Entry[]) => es.map((e) => JSON.stringify(e)).sort().join("\n");
  const candidates = found.filter(([, es], i) => found.findIndex(([, o]) => same(o) === same(es)) === i);
  if (candidates.length !== 1) {
    t.skipped.push(`run ${run.id}: ${candidates.length} batch files hold exactly its ${builds.length} jobs; not replayed`);
    return;
  }
  const [batchName, entries] = candidates[0]!;
  const sameName = new Map<string, Entry[]>();
  for (const e of entries) sameName.set(nameOf(e), [...(sameName.get(nameOf(e)) ?? []), e]);

  // artifacts are result-<matrix index>-<program>-<runner>; earlier runs named
  // them result-<program>-<runner>[-<commit>]
  const arts: Art[] = [];
  for (const a of artifacts) {
    const m = a.name.match(/^result-(?:(\d+)-)?([1-9A-HJ-NP-Za-km-z]{32,44})-(ubuntu-latest|macos-15-intel|macos-15)(?:-(\S+))?$/);
    if (m && !a.expired) arts.push({ ...a, index: m[1] === undefined ? undefined : Number(m[1]), key: `${m[2]} · ${m[3]}`, commit: m[4] });
  }
  const keyOf = (j: Job) => j.name.split(" · ").slice(0, 2).join(" · ");
  const fits = (j: Job, a: Art) =>
    a.key === keyOf(j) &&
    (a.index === undefined || nameOf(entries[a.index]!) === j.name) &&
    (a.commit === undefined || a.commit === j.name.split(" · ")[2]);
  const near = (j: Job, a: Art) => Math.abs(uploaded(j) - at(a.updated_at)) <= PAIR_MS;

  // a job and an artifact are each other's only candidate within a few seconds
  const paired = new Map<number, Art>();
  const taken = new Set<number>();
  for (let progress = true; progress; ) {
    progress = false;
    for (const j of builds) {
      if (paired.has(j.id)) continue;
      const c = arts.filter((a) => !taken.has(a.id) && fits(j, a) && near(j, a));
      if (c.length !== 1) continue;
      const back = builds.filter((k) => !paired.has(k.id) && fits(k, c[0]!) && near(k, c[0]!));
      if (back.length !== 1) continue;
      paired.set(j.id, c[0]!);
      taken.add(c[0]!.id);
      progress = true;
    }
  }
  console.log(`run ${run.id}: ${builds.length} jobs from ${batchName}, ${paired.size} tied to their artifact by upload time`);

  let next = 0;
  await Promise.all(
    Array.from({ length: 6 }, async () => {
      while (next < builds.length) {
        const job = builds[next++]!;
        if (!job.completed_at || (job.conclusion !== "success" && job.conclusion !== "failure")) {
          t.skipped.push(`${job.html_url}: ${job.conclusion ?? "unfinished"}`);
          continue;
        }
        const same = sameName.get(job.name)!;
        const e = same[0]!;
        if (!same.every((x) => x.repo === e.repo && x.expect === e.expect && x.source === e.source)) {
          t.skipped.push(`${job.html_url}: entries with its name differ in repo, hash or source`);
          continue;
        }
        const art = paired.get(job.id);
        const entry = art?.index !== undefined ? entries[art.index] : same.length === 1 ? e : undefined;

        let result = job.conclusion === "success" ? "match" : failedAt(job);
        let solana = job.steps.find((s) => s.name.startsWith("Install Solana v"))?.name.replace("Install Solana v", "") ?? null;
        let tools = entry ? forcedTools(entry.args) : agreed(same.map((x) => forcedTools(x.args)));
        let rebuilt: string | null = null;
        let size: number | null = null;

        if (result === "match" || result === null) {
          // its own artifact, or else every unclaimed one it could have written
          // that says the same thing (they then differ only in compiler args)
          const pool = art ? [art] : arts.filter((a) => !taken.has(a.id) && fits(job, a));
          const read = [];
          for (const a of pool) read.push({ a, got: await artifact(a) });
          const said = read.filter(
            ({ got }) =>
              got.result.program === e.program &&
              got.result.runner === e.runner &&
              (!got.result.commit || got.result.commit === e.commit) &&
              (result === "match" ? got.result.result === "match" : got.result.result === "skip" || got.result.result === "plan") &&
              (!solana || !got.result.agave_tag || got.result.agave_tag.replace(/^v/, "") === solana),
          );
          const outcome = agreed(said.map(({ got }) => got.result.result));
          if (!outcome) {
            t.skipped.push(`${job.html_url}: no artifact says what it did`);
            continue;
          }
          const got = said[0]!.got;
          result = outcome;
          solana = agreed(said.map(({ got }) => got.result.agave_tag?.replace(/^v/, "") || null)) ?? solana;
          tools = agreed(said.map(({ got }) => forcedTools(undefined, got.result.sbf_args ?? "")));
          if (result === "match" && got.built.length) {
            const file = got.built.find((b) => b.hash === e.expect);
            if (!file) {
              t.skipped.push(`${job.html_url}: says match, but no .so in its artifact hashes to ${e.expect}`);
              continue;
            }
            rebuilt = file.hash;
            size = file.size;
          } else if (result === "match") {
            const logged = await loggedHashes(job.id);
            if (logged.deployed !== e.expect || !logged.built.includes(e.expect)) {
              t.skipped.push(`${job.html_url}: says match, but its log doesn't show a built file hashing to ${e.expect}`);
              continue;
            }
            rebuilt = e.expect;
          }
        }
        if (!result) {
          t.skipped.push(`${job.html_url}: can't tell where it stopped`);
          continue;
        }

        const source = e.source ?? (recipes.get(e.program)?.has(normRepo(e.repo)) ? "recipe" : "security.txt");
        await post(
          {
            program: e.program,
            repo: e.repo,
            commit: result === "match" ? await fullCommit(e.repo, e.commit) : e.commit,
            runner: e.runner,
            solana_version: solana,
            platform_tools: tools,
            result,
            deployed_hash: e.expect,
            rebuilt_hash: rebuilt,
            size,
            job_url: job.html_url,
            finished_at: job.completed_at,
            source,
          },
          t,
        );
        if (result === "match") {
          t.matches++;
          matched.add(e.program);
        }
      }
    }),
  );
}

async function main(): Promise<void> {
  const runs = (await pages<Run>(`/repos/${REPO}/actions/workflows/recipes.yml/runs?status=completed`, "workflow_runs")).filter(
    (r) => !ONLY || ONLY.includes(r.id),
  );
  console.log(`${runs.length} finished recipes.yml runs → ${API}${DRY ? " (dry run)" : ""}`);
  const recipes = await recipeRepos();
  console.log(`${recipes.size} programs have a verification recipe on chain`);

  const t: Tally = { sent: 0, matches: 0, skipped: [], refused: [] };
  const matched = new Set<string>();
  for (const run of runs.sort((a, b) => a.id - b.id)) await replayRun(run, recipes, t, matched);

  console.log(`\n${DRY ? "would send" : "sent"}: ${t.sent} jobs, ${t.matches} matches across ${matched.size} programs`);
  console.log(`skipped: ${t.skipped.length}, refused by the API: ${t.refused.length}`);
  const kinds = new Map<string, number>();
  for (const s of t.skipped) {
    const k = s.replace(/^\S+: /, "").replace(/[0-9a-f]{64}/, "<hash>").replace(/\d{6,}/g, "N");
    kinds.set(k, (kinds.get(k) ?? 0) + 1);
  }
  for (const [k, n] of kinds) console.log(`  ${n} × ${k}`);
  for (const s of t.skipped.filter((s) => !s.includes(": cancelled"))) console.log(`  skipped ${s}`);
  for (const r of t.refused) console.log(`  refused ${r}`);
}

await main();
