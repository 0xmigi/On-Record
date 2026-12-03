// Run the program↔GitHub check over a list of programs and write one JSON line
// each. Reads the chain, OtterSec and GitHub; writes nothing anywhere else.
//
//   GITHUB_TOKEN=… tsx github-link-dryrun.ts <ids.txt> <out.jsonl>
//
// Each line of ids.txt is a program id, optionally followed by the repo URL in
// its on-chain security metadata. Programs already in the output are skipped.
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { PUBLIC_MAINNET_RPC, rpcClient } from "./chain.js";
import { githubApi } from "./github-api.js";
import { checkGithubLink } from "./github-link.js";

const [idsFile, outFile] = process.argv.slice(2);
const token = process.env.GITHUB_TOKEN;
if (!idsFile || !outFile || !token) throw new Error("usage: GITHUB_TOKEN=… github-link-dryrun <ids.txt> <out.jsonl>");

const done = new Set(
  existsSync(outFile)
    ? readFileSync(outFile, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as { programId: string; verdict: string }).map((r) => r.programId)
    : [],
);
const queue = readFileSync(idsFile, "utf8").split("\n").map((l) => l.trim().split(/\s+/)).filter(([id]) => id && !done.has(id));
const rpc = rpcClient(process.env.RPC_URL ?? PUBLIC_MAINNET_RPC);
const github = githubApi(token);
let n = 0;

async function worker(): Promise<void> {
  for (let next = queue.shift(); next; next = queue.shift()) {
    const [id, pmpSource] = next;
    const r = await checkGithubLink(id!, { rpc, github, pmpSource: pmpSource ?? null });
    appendFileSync(outFile!, JSON.stringify(r) + "\n");
    if (++n % 25 === 0) console.log(`${n} checked, ${queue.length} left`);
  }
}
await Promise.all([worker(), worker(), worker()]);
console.log(`done: ${n}`);
