import { decompress } from "fzstd";
import { env } from "./config.js";
import type { Network } from "./types.js";
import { MAX_TX_VERSION } from "./verify/chain.js";
import { sbpfVersionOf } from "./profile.js";
import { paceEvents, paceRpc } from "./rpc-pace.js";

// ---------------------------------------------------------------------------
// Thin Helius RPC client. Everything the pipeline reads from chain goes
// through here: ProgramData bytes (base64+zstd), transaction existence checks,
// and account existence checks for receipt verification.
// ---------------------------------------------------------------------------

export const LOADER_PROGRAM_ID = "BPFLoaderUpgradeab1e11111111111111111111111";
/** The two pre-upgradeable BPF loaders. Their programs are immutable and have
 *  no ProgramData account — the program account itself holds the ELF. */
export const LOADER_V1_PROGRAM_ID = "BPFLoader1111111111111111111111111111111111";
export const LOADER_V2_PROGRAM_ID = "BPFLoader2111111111111111111111111111111111";
/** Built into the validator (Vote, Compute Budget). No bytecode exists on
 *  chain at all — the account data is just the program's name. */
export const NATIVE_LOADER_PROGRAM_ID = "NativeLoader1111111111111111111111111111111";

export function rpcUrl(network: Network): string {
  const host = network === "mainnet" ? "mainnet.helius-rpc.com" : "devnet.helius-rpc.com";
  return `https://${host}/?api-key=${env.HELIUS_API_KEY}`;
}

let rpcSeq = 0;

const RPC_MAX_ATTEMPTS = Number(process.env.HELIUS_RPC_MAX_ATTEMPTS ?? 5);
const RPC_BASE_DELAY_MS = Number(process.env.HELIUS_RPC_BASE_DELAY_MS ?? 400);
// Generous — getProgramAccounts over the loader is legitimately slow — but a
// hung socket must not stall a poll tick forever (ticks are overlap-guarded,
// so one stall would otherwise stop ingestion entirely).
export const RPC_TIMEOUT_MS = Number(process.env.HELIUS_RPC_TIMEOUT_MS ?? 60_000);

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// Retry transient RPC failures with exponential backoff + jitter. 429 (shared
// rate limit) and 5xx are the ones worth retrying — the burst backfill and the
// poller's bootstrap tick will hit 429s, and dropping those programs silently
// leaves permanent gaps (the poller's high-water mark never revisits them).
export async function rpc<T>(network: Network, method: string, params: unknown[]): Promise<T> {
  let lastErr: unknown;
  for (let attempt = 1; attempt <= RPC_MAX_ATTEMPTS; attempt++) {
    await paceRpc(); // shared with every other caller in the process (rpc-pace.ts)
    try {
      const res = await fetch(rpcUrl(network), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcSeq, method, params }),
        signal: AbortSignal.timeout(RPC_TIMEOUT_MS),
      });
      if (res.status === 429 || res.status >= 500) {
        if (attempt === RPC_MAX_ATTEMPTS) {
          throw new Error(`helius rpc ${method}: HTTP ${res.status} (after ${attempt} attempts)`);
        }
        const retryAfter = Number(res.headers.get("retry-after"));
        const backoff = Number.isFinite(retryAfter) && retryAfter > 0
          ? retryAfter * 1000
          : RPC_BASE_DELAY_MS * 2 ** (attempt - 1) + Math.floor(Math.random() * 250);
        await sleep(backoff);
        continue;
      }
      if (!res.ok) throw new Error(`helius rpc ${method}: HTTP ${res.status}`);
      const json = (await res.json()) as { result?: T; error?: { message: string } };
      if (json.error) throw new Error(`helius rpc ${method}: ${json.error.message}`);
      return json.result as T;
    } catch (err) {
      // network-level failure (fetch threw): retry with backoff, else rethrow.
      // fetch network errors are TypeError; the timeout signal aborts with a
      // DOMException named TimeoutError — both are transient, both retryable.
      lastErr = err;
      const retryable =
        err instanceof TypeError ||
        (err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError"));
      if (!retryable || attempt === RPC_MAX_ATTEMPTS) throw err;
      await sleep(RPC_BASE_DELAY_MS * 2 ** (attempt - 1) + Math.floor(Math.random() * 250));
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error(`helius rpc ${method}: exhausted retries`);
}

/** One instruction from Parsed Events: top-level and inner alike, in execution
 *  order. stackHeight 1 is top-level, deeper is a CPI. */
export interface ParsedEventIx {
  programId: string;
  rawData: string; // base58
  rawAccounts: string[];
  stackHeight: number | null;
}

export interface ParsedEventTx {
  signature: string;
  blockTime: number | null;
  feePayer: string | null;
  instructions: ParsedEventIx[];
}

/** Helius Parsed Events: up to 100 signatures per call, 10 credits. Replaced
 *  the Enhanced Transactions API (100 credits, maintenance mode) 2026-10-07;
 *  the fields read here matched it on every transaction compared. Mainnet only
 *  — devnet returns 404, so devnet throws here rather than sending its
 *  signatures to the mainnet API (which the old code did, silently). Items the
 *  parser could not read are dropped, so the caller's count stays honest. */
export async function parseEvents(network: Network, signatures: string[]): Promise<ParsedEventTx[]> {
  if (network !== "mainnet") throw new Error(`parsed events: ${network} is not supported`);
  await paceEvents();
  const res = await fetch(`https://mainnet.helius-rpc.com/v1/parsed-events/transactions?api-key=${env.HELIUS_API_KEY}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ transactions: signatures }),
    signal: AbortSignal.timeout(RPC_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`parsed events: HTTP ${res.status}`);
  const items = (await res.json()) as {
    signature: string;
    parserStatus: "OK" | "ERROR";
    parsed?: { blockTime: number | null; feePayer: string | null; instructions?: ParsedEventIx[] };
  }[];
  return items
    .filter((i) => i.parserStatus === "OK" && i.parsed)
    .map((i) => ({
      signature: i.signature,
      blockTime: i.parsed!.blockTime,
      feePayer: i.parsed!.feePayer,
      instructions: i.parsed!.instructions ?? [],
    }));
}

interface AccountInfo {
  data: [string, string]; // [payload, encoding]
  owner: string;
  lamports: number;
}

/** Fetch raw account bytes, requesting zstd compression on the wire —
 *  ProgramData accounts run to megabytes and this is the cheap way to move
 *  them (spec §4.1). */
export async function getAccountBytes(network: Network, address: string): Promise<Buffer | null> {
  return (await getAccountWithBalance(network, address))?.data ?? null;
}

/** getAccountBytes plus the account's balance, which the same response carries. */
export async function getAccountWithBalance(
  network: Network,
  address: string,
): Promise<{ data: Buffer; lamports: number } | null> {
  const result = await rpc<{ value: AccountInfo | null }>(network, "getAccountInfo", [
    address,
    { encoding: "base64+zstd", commitment: "confirmed" },
  ]);
  if (!result.value) return null;
  const [payload, encoding] = result.value.data;
  const raw = Buffer.from(payload, "base64");
  const data = encoding === "base64+zstd" ? Buffer.from(decompress(raw)) : raw;
  return { data, lamports: result.value.lamports };
}

/** Balances of many accounts, 100 per getMultipleAccounts call, no data read.
 *  A missing account is left out. */
export async function getBalances(network: Network, addresses: string[]): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  for (let i = 0; i < addresses.length; i += 100) {
    const chunk = addresses.slice(i, i + 100);
    const result = await rpc<{ value: (AccountInfo | null)[] }>(network, "getMultipleAccounts", [
      chunk,
      { encoding: "base64", dataSlice: { offset: 0, length: 0 }, commitment: "confirmed" },
    ]);
    chunk.forEach((address, j) => {
      const acc = result.value[j];
      if (acc) out.set(address, acc.lamports);
    });
  }
  return out;
}

/** Fetch several small accounts in one round-trip (getMultipleAccounts).
 *  For metadata-sized accounts — do not use for ProgramData (no zstd here). */
export async function getMultipleAccountBytes(
  network: Network,
  addresses: string[],
): Promise<(Buffer | null)[]> {
  if (!addresses.length) return [];
  const result = await rpc<{ value: (AccountInfo | null)[] }>(network, "getMultipleAccounts", [
    addresses,
    { encoding: "base64", commitment: "confirmed" },
  ]);
  return result.value.map((acc) => (acc ? Buffer.from(acc.data[0], "base64") : null));
}

/** Is a ProgramData account still a live program image? Closing a program
 *  does NOT remove the account — it leaves a 4-byte husk (state tag 0 =
 *  Uninitialized, 0 lamports), so a bare existence check reads "alive"
 *  forever. Alive = account present, funded, and state tag 3 (ProgramData). */
export async function programDataAlive(network: Network, address: string): Promise<boolean> {
  const result = await rpc<{ value: (AccountInfo & { lamports: number }) | null }>(
    network,
    "getAccountInfo",
    [address, { encoding: "base64", dataSlice: { offset: 0, length: 4 }, commitment: "confirmed" }],
  );
  if (!result.value || result.value.lamports === 0) return false;
  const head = Buffer.from(result.value.data[0], "base64");
  return head.length >= 4 && head.readUInt32LE(0) === 3;
}

/** programDataAlive for many addresses, 100 per getMultipleAccounts call —
 *  one credit per hundred instead of one per program. Same alive rule. Throws
 *  on RPC error, so a transient failure skips rather than false-marks. */
export async function programDataAliveMany(
  network: Network,
  addresses: string[],
  /** filled with each account's balance, which the same response carries */
  balances?: Map<string, number>,
): Promise<Map<string, boolean>> {
  const out = new Map<string, boolean>();
  for (let i = 0; i < addresses.length; i += 100) {
    const chunk = addresses.slice(i, i + 100);
    const result = await rpc<{ value: ((AccountInfo & { lamports: number }) | null)[] }>(
      network,
      "getMultipleAccounts",
      [chunk, { encoding: "base64", dataSlice: { offset: 0, length: 4 }, commitment: "confirmed" }],
    );
    chunk.forEach((address, j) => {
      const acc = result.value[j];
      if (acc) balances?.set(address, acc.lamports);
      if (!acc || acc.lamports === 0) return out.set(address, false);
      const head = Buffer.from(acc.data[0], "base64");
      out.set(address, head.length >= 4 && head.readUInt32LE(0) === 3);
    });
  }
  return out;
}

/** sBPF version (ELF e_flags) for many ProgramData addresses, read from a
 *  97-byte slice — the 45-byte ProgramData header plus the ELF header — so a
 *  whole corpus costs one getMultipleAccounts per hundred. Missing, closed and
 *  non-ELF accounts are left out of the map. */
export async function programDataSbpfMany(
  network: Network,
  addresses: string[],
): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  for (let i = 0; i < addresses.length; i += 100) {
    const chunk = addresses.slice(i, i + 100);
    const result = await rpc<{ value: ((AccountInfo & { lamports: number }) | null)[] }>(
      network,
      "getMultipleAccounts",
      [chunk, { encoding: "base64", dataSlice: { offset: 0, length: 97 }, commitment: "confirmed" }],
    );
    chunk.forEach((address, j) => {
      const acc = result.value[j];
      if (!acc || acc.lamports === 0) return;
      const head = Buffer.from(acc.data[0], "base64");
      if (head.length < 97 || head.readUInt32LE(0) !== 3) return;
      const v = sbpfVersionOf(head.subarray(45));
      if (v != null) out.set(address, v);
    });
  }
  return out;
}

export async function accountExists(network: Network, address: string): Promise<boolean> {
  const result = await rpc<{ value: AccountInfo | null }>(network, "getAccountInfo", [
    address,
    { encoding: "base64", dataSlice: { offset: 0, length: 0 }, commitment: "confirmed" },
  ]);
  return result.value !== null;
}

export async function transactionExists(network: Network, signature: string): Promise<boolean> {
  const result = await rpc<unknown>(network, "getTransaction", [
    signature,
    { maxSupportedTransactionVersion: MAX_TX_VERSION, encoding: "json", commitment: "confirmed" },
  ]);
  return result !== null;
}

// ---------------------------------------------------------------------------
// Backfill — ProgramData enumeration (SPEC §3). The loader's *signature*
// history is not queryable (getSignaturesForAddress rejects the native loader),
// so we read chain state instead: every ProgramData account is owned by the
// loader and its 45-byte header encodes the last-deployed slot + authority.
// getProgramAccounts(loader, memcmp tag=3) + a header-only dataSlice enumerates
// every deploy without touching megabytes of bytecode.
// ---------------------------------------------------------------------------

export interface ProgramDataHeader {
  programDataAddress: string;
  deployedSlot: number;
  upgradeAuthority: string | null;
}

export async function getSlot(network: Network): Promise<number> {
  return rpc<number>(network, "getSlot", [{ commitment: "confirmed" }]);
}

/** Unix seconds a slot was produced, or null for skipped/pruned slots. */
export async function getBlockTime(network: Network, slot: number): Promise<number | null> {
  try {
    return await rpc<number | null>(network, "getBlockTime", [slot]);
  } catch {
    return null; // skipped slot — callers fall back to a default clock
  }
}

/** Rough slots per second, for estimates only. Devnet runs ~1.6× faster than
 *  mainnet (4.1/s measured 2026-10-23); dating devnet at the mainnet rate put
 *  every devnet deploy ~1.6× further in the past than it happened. */
export const SLOTS_PER_SECOND: Record<Network, number> = { mainnet: 2.5, devnet: 4.1 };

/** When a slot was produced: the chain's own block time, or — when the node
 *  can't say (pruned, or the call failed) — an estimate from the slot gap to
 *  `currentSlot`. */
export async function slotDate(network: Network, slot: number, currentSlot: number): Promise<Date> {
  const t = await getBlockTime(network, slot);
  if (t != null) return new Date(t * 1000);
  return new Date(Date.now() - (currentSlot - slot) * (1000 / SLOTS_PER_SECOND[network]));
}

export interface ProgramAccountRef {
  programId: string;
  programDataAddress: string;
}

type RawProgramAccount = { pubkey: string; account: { data: [string, string] } };

/** Loader account enumeration — paginated V2 on both networks.
 *
 *  Mainnet used the monolithic V1 call until 2026-08-20, when Helius began
 *  refusing it outright: "Request deprioritized due to number of accounts
 *  requested." Every poll tick failed, which stops the radar seeing deploys at
 *  all, so there is no V1 path left here. (Small V1 calls against ordinary
 *  programs still work — the refusal is about the size of the owned set, and
 *  the loader's is the biggest on the chain.)
 *
 *  V2 scan-pages: `limit` bounds how many owned accounts the server WALKS, not
 *  how many it returns, so a page can come back empty and still have more after
 *  it. Terminate on a null paginationKey and nothing else — measured against
 *  the mainnet loader, page 1 of 4 returned zero matches (2026-08-20).
 *
 *  `changedSinceSlot` is the reason this stays cheap: it drops rows the server
 *  would otherwise serialize for us, so an incremental caller pays for the walk
 *  (~4 pages on mainnet) instead of ~19k header rows every tick.
 *
 *  Rows STREAM through `onAccount` — callers keep only their compact parse.
 *  Accumulating 400k raw base64 rows OOM'd the Railway container (256MB heap)
 *  on 2026-07-13; don't reintroduce an accumulator here. */
async function programAccountsPaged(
  network: Network,
  config: Record<string, unknown>,
  onAccount: (row: RawProgramAccount) => void,
  opts: { changedSinceSlot?: number } = {},
): Promise<void> {
  let paginationKey: string | null = null;
  do {
    const page: Record<string, unknown> = { ...config, limit: 10_000 };
    if (opts.changedSinceSlot != null) page.changedSinceSlot = opts.changedSinceSlot;
    if (paginationKey) page.paginationKey = paginationKey;
    const result: { accounts?: RawProgramAccount[]; paginationKey?: string | null } = await rpc(
      network,
      "getProgramAccountsV2",
      [LOADER_PROGRAM_ID, page],
    );
    for (const row of result.accounts ?? []) onAccount(row);
    paginationKey = result.paginationKey ?? null;
  } while (paginationKey);
}

/** Enumerate Program accounts (loader enum tag 2, 36 bytes: tag + ProgramData
 *  pointer). Gives the programId ↔ ProgramData mapping the backfill joins
 *  against the ProgramData slot headers. */
/** `keep`: only retain refs whose ProgramData address is in the set — callers
 *  that already know their fresh cohort avoid holding devnet's ~400k refs
 *  (which is most of what OOM'd the 256MB Railway container). */
export async function enumerateProgramAccounts(
  network: Network,
  opts: { keep?: Set<string> } = {},
): Promise<ProgramAccountRef[]> {
  const out: ProgramAccountRef[] = [];
  await programAccountsPaged(
    network,
    {
      encoding: "base64",
      filters: [{ dataSize: 36 }], // Program account is exactly 36 bytes
      commitment: "confirmed",
    },
    (row) => {
      const buf = Buffer.from(row.account.data[0], "base64");
      const parsed = parseProgramAccount(buf);
      if (!parsed) return;
      const programDataAddress = base58Encode(parsed.programDataAddress);
      if (opts.keep && !opts.keep.has(programDataAddress)) return;
      out.push({ programId: row.pubkey, programDataAddress });
    },
  );
  return out;
}

/** Enumerate ProgramData account headers. Returns the deploy slot + authority
 *  for every program on the network; filter by slot window for a backfill.
 *  UpgradeableLoaderState::ProgramData is bincode enum variant 3 → u32 LE
 *  [3,0,0,0] at offset 0; the memcmp tag is computed at call time (not module
 *  load) so it can't drift and doesn't trip the base58Encode temporal dead zone. */
/** `minSlot`: discard headers older than the cutoff DURING the stream —
 *  devnet's 402k headers as JS objects alone blow the 256MB container heap,
 *  and every caller slot-filters anyway. */
export async function enumerateProgramData(
  network: Network,
  opts: { minSlot?: number; changedSinceSlot?: number } = {},
): Promise<ProgramDataHeader[]> {
  const programDataTag = base58Encode(Buffer.from([3, 0, 0, 0]));
  const out: ProgramDataHeader[] = [];
  await programAccountsPaged(
    network,
    {
      encoding: "base64",
      // ProgramData variant tag (enum 3) at offset 0, header-only slice
      filters: [{ memcmp: { offset: 0, bytes: programDataTag } }],
      dataSlice: { offset: 0, length: PROGRAMDATA_HEADER_LEN },
      commitment: "confirmed",
    },
    (row) => {
      const buf = Buffer.from(row.account.data[0], "base64");
      const parsed = parseProgramDataHeader(buf);
      if (!parsed) return;
      if (opts.minSlot != null && parsed.deployedSlot < opts.minSlot) return;
      out.push({ programDataAddress: row.pubkey, ...parsed });
    },
    { changedSinceSlot: opts.changedSinceSlot },
  );
  return out;
}

/** Parse only the 45-byte ProgramData header (no bytecode). */
export function parseProgramDataHeader(
  data: Buffer,
): { deployedSlot: number; upgradeAuthority: string | null } | null {
  if (data.length < PROGRAMDATA_HEADER_LEN || data.readUInt32LE(0) !== 3) return null;
  const deployedSlot = Number(data.readBigUInt64LE(4));
  const hasAuthority = data[12] === 1;
  const upgradeAuthority = hasAuthority ? base58Encode(data.subarray(13, 45)) : null;
  return { deployedSlot, upgradeAuthority };
}

/** ELF magic. The only thing that distinguishes a loader-v1/v2 program account
 *  (raw ELF) from a native one (a short name string) without trusting the owner. */
const ELF_MAGIC = Buffer.from([0x7f, 0x45, 0x4c, 0x46]);

export type ProgramAccount =
  /** upgradeable loader: bytecode lives in a separate ProgramData account */
  | { kind: "upgradeable"; programDataAddress: string }
  /** loader v1/v2: immutable, and the program account IS the ELF */
  | { kind: "immutable"; bytecode: Buffer }
  /** built into the validator — there is no bytecode to fingerprint */
  | { kind: "native" }
  | { kind: "absent" }
  | { kind: "unrecognized"; owner: string; executable: boolean };

/** What kind of program account this is — and, for the immutable loaders whose
 *  program account holds the ELF directly, the bytecode itself.
 *
 *  `getProgramDataAddress` answers this for the upgradeable loader only, and
 *  returns a bare null for everything else. That null is why SPL Token, Memo
 *  and the Associated Token Account program were unreachable: they are ordinary
 *  BPF programs with real, fingerprintable bytecode, just deployed before the
 *  upgradeable loader existed. One getAccountInfo tells the cases apart. */
export async function inspectProgramAccount(
  network: Network,
  programId: string,
): Promise<ProgramAccount> {
  const result = await rpc<{ value: AccountInfo | null }>(network, "getAccountInfo", [
    programId,
    { encoding: "base64+zstd", commitment: "confirmed" },
  ]);
  if (!result.value) return { kind: "absent" };
  const { owner } = result.value;
  const [payload, encoding] = result.value.data;
  const raw = Buffer.from(payload, "base64");
  const data = encoding === "base64+zstd" ? Buffer.from(decompress(raw)) : raw;

  if (owner === LOADER_PROGRAM_ID) {
    const parsed = parseProgramAccount(data);
    return parsed
      ? { kind: "upgradeable", programDataAddress: base58Encode(parsed.programDataAddress) }
      : { kind: "unrecognized", owner, executable: true };
  }
  if (owner === NATIVE_LOADER_PROGRAM_ID) return { kind: "native" };
  if (owner === LOADER_V1_PROGRAM_ID || owner === LOADER_V2_PROGRAM_ID) {
    // Trust the bytes, not the owner: a v1/v2-owned account that isn't an ELF
    // is not something we can fingerprint, and silently hashing a name string
    // would put a garbage neighbor into the lineage corpus.
    if (data.subarray(0, 4).equals(ELF_MAGIC)) return { kind: "immutable", bytecode: data };
    return { kind: "unrecognized", owner, executable: true };
  }
  return { kind: "unrecognized", owner, executable: false };
}

/** The Program account (enum tag 2) points at its ProgramData address. Used to
 *  resolve programId ↔ ProgramData during backfill. */
export async function getProgramDataAddress(
  network: Network,
  programId: string,
): Promise<string | null> {
  const bytes = await getAccountBytes(network, programId);
  if (!bytes) return null;
  const parsed = parseProgramAccount(bytes);
  return parsed ? base58Encode(parsed.programDataAddress) : null;
}

// ---------------------------------------------------------------------------
// Scoring reads: early usage + deployer funding trail (SPEC §2).
// ---------------------------------------------------------------------------

interface SignatureInfo {
  signature: string;
  slot: number;
  blockTime: number | null;
}

export async function getSignaturesForAddress(
  network: Network,
  address: string,
  opts: { limit?: number; before?: string; until?: string } = {},
): Promise<SignatureInfo[]> {
  return rpc<SignatureInfo[]>(network, "getSignaturesForAddress", [
    address,
    { limit: opts.limit ?? 1000, before: opts.before, until: opts.until, commitment: "confirmed" },
  ]);
}

export interface DeployHistory {
  firstDeployAt: Date | null;
  firstDeploySlot: number | null;
  /** oldest deploy/upgrade transaction — the original deploy (genesis) */
  firstSignature: string | null;
  lastDeploySlot: number | null;
  /** newest deploy/upgrade transaction — the tx that shipped the current code */
  lastSignature: string | null;
  /** every transaction that touched the ProgramData. NOT deploys + upgrades:
   *  extends, authority changes, closes, failed attempts and calls that pass the
   *  account in to check the admin are all here. Upgrade counts come from the
   *  loader record (apps/ingest/src/loader-history.ts). */
  txCount: number;
  /** true when the page cap was hit — txCount is a FLOOR, not the real total.
   *  Bx7T8… reported 5000 here against a true 5576. Anything rendering txCount
   *  (or upgradeCount) must say "5,000+" rather than assert an exact number. */
  truncated: boolean;
}

/** Every signature that has touched a ProgramData account, newest first.
 *
 *  This is NOT one entry per code change. The loader writes ProgramData on
 *  deploy, upgrade, extend, set-authority and close, failed attempts leave a
 *  signature too, and programs that check their own upgrade authority (Anchor's
 *  `ProgramData` constraint) pass it into every admin call. Measured on mainnet
 *  2026-10-06, counting these as upgrades overstated 5,079 of 5,767 programs.
 *  The oldest is still almost always the genesis deploy. To know what each one
 *  did, decode them: apps/ingest/src/loader-history.ts.
 *
 *  getDeployHistory has always walked exactly this list and then kept only the
 *  first, the last and the count. Exposing it is what lets the record show a
 *  program's real history on a cluster we never polled live, instead of a
 *  single synthetic row standing in for twenty-five upgrades. */
export async function listDeployHistory(
  network: Network,
  programDataAddress: string,
): Promise<{ signatures: SignatureInfo[]; truncated: boolean }> {
  const PAGES = 5;
  const all: SignatureInfo[] = [];
  let before: string | undefined;
  let truncated = false;
  for (let page = 0; page < PAGES; page++) {
    const sigs = await getSignaturesForAddress(network, programDataAddress, { limit: 1000, before });
    if (!sigs.length) break;
    all.push(...sigs);
    if (sigs.length < 1000) break;
    before = sigs[sigs.length - 1]!.signature;
    // a full final page means there is more history we didn't walk
    if (page === PAGES - 1) truncated = true;
  }
  return { signatures: all, truncated };
}

export async function getDeployHistory(
  network: Network,
  programDataAddress: string,
): Promise<DeployHistory> {
  const { signatures: all, truncated } = await listDeployHistory(network, programDataAddress);
  if (!all.length) {
    return {
      firstDeployAt: null,
      firstDeploySlot: null,
      firstSignature: null,
      lastDeploySlot: null,
      lastSignature: null,
      txCount: 0,
      truncated: false,
    };
  }
  const oldest = all[all.length - 1]!;
  return {
    // when truncated, "oldest" is only the oldest we REACHED — not the genesis
    firstDeployAt: truncated ? null : oldest.blockTime ? new Date(oldest.blockTime * 1000) : null,
    firstDeploySlot: truncated ? null : oldest.slot,
    firstSignature: truncated ? null : oldest.signature,
    lastDeploySlot: all[0]!.slot,
    lastSignature: all[0]!.signature,
    txCount: all.length,
    truncated,
  };
}

/** Early-usage proxy: how many transactions hit the program in its first
 *  `windowHours`. (Distinct-signer counting needs per-tx fetches; signature
 *  count is the cheap, honest proxy the score treats as "early activity".) */
export async function getEarlyActivity(
  network: Network,
  programId: string,
  deployedAtMs: number,
  windowHours: number,
): Promise<number> {
  try {
    const cutoff = deployedAtMs + windowHours * 3_600_000;
    let count = 0;
    let before: string | undefined;
    // page back from newest until we pass the window or run dry (cap 5 pages)
    for (let page = 0; page < 5; page++) {
      const sigs = await getSignaturesForAddress(network, programId, { limit: 1000, before });
      if (sigs.length === 0) break;
      for (const s of sigs) {
        if (s.blockTime && s.blockTime * 1000 <= cutoff) count++;
      }
      before = sigs[sigs.length - 1]?.signature;
      // if the oldest on this page is already before deploy, we've covered it
      const oldest = sigs[sigs.length - 1]?.blockTime;
      if (oldest && oldest * 1000 < deployedAtMs) break;
      if (sigs.length < 1000) break;
    }
    return count;
  } catch {
    return 0;
  }
}

// Known Solana funding sources — a small curated set is enough to separate
// "credible team" from "fresh bot wallet" for the score (SPEC §2).
const KNOWN_SOURCES: Record<string, "cex" | "bridge" | "known_multisig"> = {
  // exchanges (hot wallets)
  "5tzFkiKscXHK5ZXCGbXZxdw7gTjjD1mBwuoFbhUvuAi9": "cex", // Binance
  H8sMJSCQxfKiFTCfDR3DUMLPwcRbM61LGFJ8N4dK3WjS: "cex", // Coinbase
  "2ojv9BAiHUrvsm9gxDe7fJSzbNZSJcxZvf8dqmWGHG8S": "cex", // Coinbase 2
  AC5RDfQFmDS1deWZos921JfqscXdByf8BKHs5ACWjtW2: "cex", // Bybit
  // bridges
  "8s3jH5aM6zBLYQkYSCPTd7GXwKY4WNbT7BwqL7Wt7RSs": "bridge",
};

export type FundingClass = "cex" | "bridge" | "known_multisig" | "fresh" | "unknown";

export interface FundingTrail {
  source: FundingClass;
  /** the wallet that sent the authority its first SOL (largest balance drop) */
  funderAddress: string | null;
  /** lamports the authority received in that transaction */
  fundingLamports: number | null;
}

const NO_TRAIL: FundingTrail = { source: "unknown", funderAddress: null, fundingLamports: null };

/** Trace where the deploy authority's SOL first came from. Best-effort: reads
 *  the oldest signature and inspects the funding transfer's balances. */
export async function getFundingTrail(
  network: Network,
  authority: string | null,
): Promise<FundingTrail> {
  if (!authority) return NO_TRAIL;
  try {
    // walk to the oldest page of signatures
    let before: string | undefined;
    let oldest: SignatureInfo | undefined;
    for (let page = 0; page < 3; page++) {
      const sigs = await getSignaturesForAddress(network, authority, { limit: 1000, before });
      if (sigs.length === 0) break;
      oldest = sigs[sigs.length - 1];
      if (sigs.length < 1000) break;
      before = oldest?.signature;
    }
    if (!oldest) return NO_TRAIL;
    const tx = await rpc<{
      transaction: { message: { accountKeys: string[] } };
      meta: { preBalances: number[]; postBalances: number[] } | null;
    } | null>(network, "getTransaction", [
      oldest.signature,
      { maxSupportedTransactionVersion: MAX_TX_VERSION, encoding: "json", commitment: "confirmed" },
    ]);
    if (!tx?.meta) return NO_TRAIL;
    const keys = tx.transaction.message.accountKeys;
    const { preBalances, postBalances } = tx.meta;

    // how much the authority received in its first transaction
    const authorityIdx = keys.indexOf(authority);
    const received = authorityIdx >= 0 ? (postBalances[authorityIdx] ?? 0) - (preBalances[authorityIdx] ?? 0) : 0;

    // the funder is the account whose balance dropped the most (fee payer in a
    // plain transfer; still correct when a program routed the SOL)
    let funderAddress: string | null = null;
    let biggestDrop = 0;
    for (let i = 0; i < keys.length; i++) {
      const key = keys[i]!;
      if (key === authority) continue;
      const drop = (preBalances[i] ?? 0) - (postBalances[i] ?? 0);
      if (drop > biggestDrop) {
        biggestDrop = drop;
        funderAddress = key;
      }
    }

    let source: FundingClass = "fresh";
    for (const key of keys) {
      const known = KNOWN_SOURCES[key];
      if (known) {
        source = known;
        break;
      }
    }
    return { source, funderAddress, fundingLamports: received > 0 ? received : null };
  } catch {
    return NO_TRAIL;
  }
}

// --- Upgradeable-loader account parsing -------------------------------------

/** Program account layout: u32 enum tag (2 = Program) + programdata address. */
export function parseProgramAccount(data: Buffer): { programDataAddress: Buffer } | null {
  if (data.length < 36 || data.readUInt32LE(0) !== 2) return null;
  return { programDataAddress: data.subarray(4, 36) };
}

/** ProgramData metadata header: u32 tag (3) + u64 slot + Option<Pubkey>. */
export const PROGRAMDATA_HEADER_LEN = 4 + 8 + 1 + 32; // 45 bytes

export interface ProgramData {
  deployedSlot: number;
  upgradeAuthority: string | null;
  /** raw bytecode with the metadata header stripped and zero-padding trimmed,
   *  so re-deploys with a different maxDataLen fingerprint identically */
  bytecode: Buffer;
}

export function parseProgramDataAccount(data: Buffer): ProgramData | null {
  if (data.length < PROGRAMDATA_HEADER_LEN || data.readUInt32LE(0) !== 3) return null;
  const deployedSlot = Number(data.readBigUInt64LE(4));
  const hasAuthority = data[12] === 1;
  const upgradeAuthority = hasAuthority ? base58Encode(data.subarray(13, 45)) : null;
  let end = data.length;
  while (end > PROGRAMDATA_HEADER_LEN && data[end - 1] === 0) end--;
  return { deployedSlot, upgradeAuthority, bytecode: data.subarray(PROGRAMDATA_HEADER_LEN, end) };
}

// Minimal base58 (no dependency cycle with bs58 usage elsewhere is fine, but
// keep encode local for account parsing).
const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

export function base58Encode(bytes: Uint8Array): string {
  let num = BigInt("0x" + Buffer.from(bytes).toString("hex").padStart(2, "0"));
  let out = "";
  while (num > 0n) {
    out = B58[Number(num % 58n)] + out;
    num /= 58n;
  }
  for (const b of bytes) {
    if (b === 0) out = "1" + out;
    else break;
  }
  return out || "1";
}
