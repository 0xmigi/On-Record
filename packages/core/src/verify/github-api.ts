import { createGunzip } from "node:zlib";
import { pipeline, Readable } from "node:stream";

// ---------------------------------------------------------------------------
// The GitHub reads behind a program↔account link. Every answer is either known
// or an Unavailable: a rate limit, a timeout or a 5xx must never read as "the
// repo doesn't say so", because that would take a name off a page.
// ---------------------------------------------------------------------------

export class Unavailable extends Error {}

const API = "https://api.github.com";

export interface GithubRepo {
  id: number;
  fullName: string;
  fork: boolean;
  /** the top of the fork network, when this is a fork */
  source: string | null;
  defaultBranch: string;
  createdAt: string;
  owner: { id: number; login: string; type: "User" | "Organization" };
}

export interface GithubApi {
  repo(owner: string, name: string): Promise<GithubRepo | null>;
  /** the full hash a ref names, or null when the repo has no such commit */
  commit(repo: string, ref: string): Promise<string | null>;
  /** is the commit part of one of the repo's own branches or tags? GitHub
   *  serves a fork's commits under the parent's URL, so existing isn't enough.
   *  null = more branches and tags than we'll compare. */
  owns(repo: GithubRepo, sha: string): Promise<boolean | null>;
  /** every text file at a commit, in archive order */
  files(repo: string, sha: string, visit: (path: string, text: string) => void, wanted: (path: string, size: number) => boolean): Promise<void>;
}

/** Refs compared one by one after the cheap answers fail. */
const MAX_REFS = 150;
/** An archive larger than this is given up on rather than read into memory. */
const MAX_ARCHIVE_BYTES = 600 * 1024 * 1024;

export function githubApi(token: string): GithubApi {
  const headers = {
    accept: "application/vnd.github+json",
    authorization: `Bearer ${token}`,
    "user-agent": "on-record",
    "x-github-api-version": "2022-11-28",
  };

  /** null = GitHub says there is no such thing */
  async function get<T>(path: string): Promise<T | null> {
    for (let attempt = 0; ; attempt++) {
      let res: Response;
      try {
        res = await fetch(`${API}${path}`, { headers, signal: AbortSignal.timeout(20_000) });
      } catch (err) {
        if (attempt < 2) continue;
        throw new Unavailable(`GitHub unreachable: ${String(err)}`);
      }
      if (res.ok) return (await res.json()) as T;
      // 409 is an empty repo
      if (res.status === 404 || res.status === 409 || res.status === 422 || res.status === 451) return null;
      if (res.status >= 500 && attempt < 2) continue;
      throw new Unavailable(`GitHub answered HTTP ${res.status} for ${path}`);
    }
  }

  async function contains(repo: string, ref: string, sha: string): Promise<boolean> {
    const c = await get<{ status?: string }>(
      `/repos/${repo}/compare/${encodeURIComponent(ref)}...${sha}?per_page=1`,
    );
    return c?.status === "behind" || c?.status === "identical";
  }

  const owned = new Map<string, Promise<boolean | null>>();

  async function ownsUncached(repo: GithubRepo, sha: string): Promise<boolean | null> {
    const r = repo.fullName;
    if (await contains(r, repo.defaultBranch, sha)) return true;
    const heads = await get<{ name: string }[]>(`/repos/${r}/commits/${sha}/branches-where-head`);
    if (heads?.length) return true;
    const refs: string[] = [];
    let more = false;
    for (const kind of ["branches", "tags"] as const) {
      for (let page = 1; ; page++) {
        const rows = await get<{ name: string; commit: { sha: string } }[]>(`/repos/${r}/${kind}?per_page=100&page=${page}`);
        if (rows?.some((x) => x.commit.sha === sha)) return true;
        for (const x of rows ?? []) if (x.name !== repo.defaultBranch) refs.push(kind === "tags" ? `refs/tags/${x.name}` : x.name);
        if ((rows?.length ?? 0) < 100) break;
        if (page === 5) {
          more = true;
          break;
        }
      }
    }
    for (const ref of refs.slice(0, MAX_REFS)) if (await contains(r, ref, sha)) return true;
    return more || refs.length > MAX_REFS ? null : false;
  }

  return {
    async repo(owner, name) {
      type Raw = {
        id: number;
        full_name: string;
        fork: boolean;
        source?: { full_name: string };
        default_branch: string;
        created_at: string;
        owner: { id: number; login: string; type: string };
      };
      const r = await get<Raw>(`/repos/${owner}/${name}`);
      if (!r) return null;
      return {
        id: r.id,
        fullName: r.full_name,
        fork: r.fork,
        source: r.source?.full_name ?? null,
        defaultBranch: r.default_branch,
        createdAt: r.created_at,
        owner: { id: r.owner.id, login: r.owner.login, type: r.owner.type === "Organization" ? "Organization" : "User" },
      };
    },

    async commit(repo, ref) {
      return (await get<{ sha: string }>(`/repos/${repo}/commits/${encodeURIComponent(ref)}`))?.sha ?? null;
    },

    owns(repo, sha) {
      const key = `${repo.fullName}@${sha}`;
      let p = owned.get(key);
      if (!p) {
        p = ownsUncached(repo, sha);
        owned.set(key, p);
        p.catch(() => owned.delete(key));
      }
      return p;
    },

    async files(repo, sha, visit, wanted) {
      let res: Response;
      try {
        res = await fetch(`${API}/repos/${repo}/tarball/${sha}`, { headers, signal: AbortSignal.timeout(180_000) });
      } catch (err) {
        throw new Unavailable(`GitHub unreachable: ${String(err)}`);
      }
      if (!res.ok || !res.body) throw new Unavailable(`GitHub answered HTTP ${res.status} for the source archive`);
      try {
        // pipeline, not pipe: a connection dropped halfway must end the read
        // with an error here, not as an unhandled one that ends the process
        const gunzip = createGunzip();
        pipeline(Readable.fromWeb(res.body as Parameters<typeof Readable.fromWeb>[0]), gunzip, () => {});
        await readTar(gunzip, visit, wanted);
      } catch (err) {
        throw new Unavailable(`source archive unreadable: ${String(err)}`);
      }
    },
  };
}

/** A tar reader for GitHub's archives: 512-byte headers, long names in pax
 *  records. Paths lose the archive's top folder. Unwanted files are skipped
 *  without being held in memory. */
export async function readTar(
  stream: AsyncIterable<Buffer>,
  visit: (path: string, text: string) => void,
  wanted: (path: string, size: number) => boolean,
): Promise<void> {
  // what has arrived and not been used yet. Joined only when a whole header or
  // file is there: joining per chunk copies a large file over and over
  let held: Buffer[] = [];
  let heldBytes = 0;
  const take = (n: number): Buffer => {
    const all = held.length === 1 ? held[0]! : Buffer.concat(held);
    const rest = all.subarray(n);
    held = rest.length ? [rest] : [];
    heldBytes = rest.length;
    return all.subarray(0, n);
  };
  const drop = (n: number): void => {
    heldBytes -= n;
    while (n) {
      const first = held[0]!;
      if (first.length > n) {
        held[0] = first.subarray(n);
        return;
      }
      n -= first.length;
      held.shift();
    }
  };
  let total = 0;
  let skip = 0; // bytes of the current entry left to discard
  let paxPath: string | null = null;
  let entry: { size: number; path: string; pax: boolean } | null = null;
  const padded = (n: number): number => Math.ceil(n / 512) * 512;

  for await (const chunk of stream) {
    total += chunk.length;
    if (total > MAX_ARCHIVE_BYTES) throw new Error("archive too large");
    held.push(chunk);
    heldBytes += chunk.length;
    for (;;) {
      if (skip) {
        const n = Math.min(skip, heldBytes);
        drop(n);
        skip -= n;
        if (skip) break;
      }
      if (entry) {
        const need = padded(entry.size);
        if (heldBytes < need) break;
        const body = take(need).subarray(0, entry.size);
        if (entry.pax) paxPath = body.toString("utf8").match(/(?:^|\n)?\d+ path=([^\n]*)\n/)?.[1] ?? null;
        else visit(entry.path, body.toString("utf8"));
        entry = null;
        continue;
      }
      if (heldBytes < 512) break;
      const h = take(512);
      if (h[0] === 0) continue; // the closing blank blocks
      const str = (from: number, len: number): string => {
        const s = h.subarray(from, from + len);
        const end = s.indexOf(0);
        return s.subarray(0, end < 0 ? len : end).toString("utf8");
      };
      const size = parseInt(str(124, 12).trim() || "0", 8) || 0;
      const type = String.fromCharCode(h[156]!);
      const prefix = str(345, 155);
      const raw = paxPath ?? (prefix ? `${prefix}/${str(0, 100)}` : str(0, 100));
      const path = raw.slice(raw.indexOf("/") + 1);
      if (type === "x") entry = { size, path, pax: true };
      else {
        paxPath = null;
        if ((type === "0" || type === "\0") && wanted(path, size)) entry = { size, path, pax: false };
        else skip = padded(size);
      }
    }
  }
}
