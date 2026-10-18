// ---------------------------------------------------------------------------
// What each rebuilt program is on chain right now, and so which ones On Record
// verifies (the current deployed hash equals a hash it rebuilt). Worked out
// for every rebuilt program at once and shared: GET /api/verify/list reads the
// list, /status and /any read one program's state, so the chain cost is the
// same however many requests come in.
//
// The current hash comes from the program's subject row when On Record has
// one (the poller rewrites it within minutes of an upgrade). Most rebuilt
// programs predate On Record and have no subject, so for those chain is read,
// cheaply: an upgrade always rewrites the ProgramData header's deploy slot, so
// a slot equal to the one the rebuilt bytes were read at means the bytes are
// still those. Where that slot isn't known yet, the program's bytes are read
// and hashed once, and a match records the slot for next time.
//
// Unknown is never "verified": a program chain couldn't be read for is left
// off the list.
// ---------------------------------------------------------------------------

import { createHash } from "node:crypto";
import { b58encode, type Rpc } from "@onrecord/core";
import type { ProgramNow } from "./verify-status.js";

export interface ListRow {
  programId: string;
  /** a hash On Record rebuilt for this program */
  hash: string;
  /** the deploy slot of the bytes with that hash, if read */
  deployedSlot: number | null;
  /** the subject's current hash; null when On Record has none */
  subjectHash: string | null;
  closed: boolean;
  /** the subject's upgrade authority is removed */
  frozen?: boolean;
}

/** current deploy slot, and whether the upgrade authority is removed;
 *  null = closed or not an upgradeable program */
export type Head = { programData: string; slot: number; frozen?: boolean } | null;

export interface ListChain {
  /** a key missing from the map = couldn't be read */
  heads(programIds: string[]): Promise<Map<string, Head>>;
  /** the program's current bytes, hashed; null = couldn't be read */
  bytes(programData: string): Promise<{ hash: string; slot: number } | "closed" | null>;
  /** remember the slot the rebuilt bytes were found at */
  learn(programId: string, hash: string, slot: number): Promise<void>;
}

/** OtterSec's /verified-programs order: by address, ignoring case. */
export function osecOrder(a: string, b: string): number {
  const x = a.toLowerCase();
  const y = b.toLowerCase();
  return x < y ? -1 : x > y ? 1 : a < b ? -1 : a > b ? 1 : 0;
}

/** Full reads that found no rebuilt hash, by program, so an unchanged
 *  program isn't hashed again on every refresh. */
const misses = new Map<string, { slot: number; hash: string }>();

/** Each rebuilt program's current state, by id. A program chain couldn't be
 *  read for is missing: unknown, never "changed". */
export async function currentState(rows: ListRow[], chain: ListChain, concurrency = 4): Promise<Map<string, ProgramNow>> {
  const byProgram = groupRows(rows);
  const state = new Map<string, ProgramNow>();
  const unread: string[] = [];
  for (const [id, rs] of byProgram) {
    const subject = rs[0]!;
    if (subject.subjectHash) state.set(id, { hash: subject.subjectHash, frozen: subject.frozen ?? false, closed: subject.closed });
    else unread.push(id);
  }

  const heads = unread.length ? await chain.heads(unread) : new Map<string, Head>();
  const toHash: { id: string; head: NonNullable<Head> }[] = [];
  for (const id of unread) {
    if (!heads.has(id)) continue; // unread
    const head = heads.get(id)!;
    if (!head) {
      state.set(id, CLOSED);
      continue;
    }
    const frozen = head.frozen ?? false;
    const same = byProgram.get(id)!.find((r) => r.deployedSlot === head.slot);
    const miss = misses.get(id);
    if (same) state.set(id, { hash: same.hash, frozen, closed: false });
    else if (miss?.slot === head.slot) state.set(id, { hash: miss.hash, frozen, closed: false });
    else toHash.push({ id, head });
  }

  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(concurrency, toHash.length) }, async () => {
      while (next < toHash.length) {
        const { id, head } = toHash[next++]!;
        const now = await chain.bytes(head.programData);
        if (!now) continue;
        if (now === "closed") {
          state.set(id, CLOSED);
          continue;
        }
        state.set(id, { hash: now.hash, frozen: head.frozen ?? false, closed: false });
        const match = byProgram.get(id)!.find((r) => r.hash === now.hash);
        if (!match) {
          misses.set(id, { slot: now.slot, hash: now.hash });
          continue;
        }
        misses.delete(id);
        await chain.learn(id, match.hash, now.slot);
      }
    }),
  );
  return state;
}

/** The programs whose current bytes are bytes On Record rebuilt, in OtterSec's order. */
export function verifiedIn(rows: ListRow[], state: Map<string, ProgramNow>): string[] {
  const verified: string[] = [];
  for (const [id, rs] of groupRows(rows)) {
    const now = state.get(id);
    if (now?.hash && !now.closed && rs.some((r) => r.hash === now.hash)) verified.push(id);
  }
  return verified.sort(osecOrder);
}

export async function currentlyVerified(rows: ListRow[], chain: ListChain, concurrency = 4): Promise<string[]> {
  return verifiedIn(rows, await currentState(rows, chain, concurrency));
}

const CLOSED: ProgramNow = { hash: null, frozen: false, closed: true };

function groupRows(rows: ListRow[]): Map<string, ListRow[]> {
  const byProgram = new Map<string, ListRow[]>();
  for (const r of rows) byProgram.set(r.programId, [...(byProgram.get(r.programId) ?? []), r]);
  return byProgram;
}

const UPGRADEABLE_LOADER = "BPFLoaderUpgradeab1e11111111111111111111111";
const PROGRAMDATA_HEADER = 45;

type Accounts = { value: ({ owner: string; data: [string, string] } | null)[] };

/** Program accounts, then ProgramData headers, 100 to a call, 13 bytes each:
 *  tag · deploy slot · whether an upgrade authority is set. */
export async function readHeads(rpc: Rpc, programIds: string[]): Promise<Map<string, Head>> {
  const out = new Map<string, Head>();
  for (let i = 0; i < programIds.length; i += 100) {
    const ids = programIds.slice(i, i + 100);
    try {
      const progs = await rpc<Accounts>("getMultipleAccounts", [ids, { encoding: "base64", dataSlice: { offset: 0, length: 36 } }]);
      const pds = new Map<string, string>();
      progs.value.forEach((a, j) => {
        const data = a ? Buffer.from(a.data[0], "base64") : null;
        if (!a || a.owner !== UPGRADEABLE_LOADER || !data || data.length < 36 || data.readUInt32LE(0) !== 2) out.set(ids[j]!, null);
        else pds.set(ids[j]!, b58encode(data.subarray(4, 36)));
      });
      const pdIds = [...pds.keys()];
      const heads = await rpc<Accounts>("getMultipleAccounts", [
        pdIds.map((id) => pds.get(id)!),
        { encoding: "base64", dataSlice: { offset: 0, length: 13 } },
      ]);
      heads.value.forEach((a, j) => {
        const id = pdIds[j]!;
        const data = a ? Buffer.from(a.data[0], "base64") : null;
        out.set(
          id,
          a && data && data.length >= 13
            ? { programData: pds.get(id)!, slot: Number(data.readBigUInt64LE(4)), frozen: data[12] === 0 }
            : null,
        );
      });
    } catch {
      // this batch stays unread: left off the list, not called changed
    }
  }
  return out;
}

export async function readBytes(rpc: Rpc, programData: string): Promise<{ hash: string; slot: number } | "closed" | null> {
  try {
    const res = await rpc<{ value: { data: [string, string] } | null }>("getAccountInfo", [programData, { encoding: "base64" }]);
    if (!res.value) return "closed";
    const data = Buffer.from(res.value.data[0], "base64");
    let end = data.length;
    while (end > PROGRAMDATA_HEADER && data[end - 1] === 0) end--;
    return {
      hash: createHash("sha256").update(data.subarray(PROGRAMDATA_HEADER, end)).digest("hex"),
      slot: Number(data.readBigUInt64LE(4)),
    };
  } catch {
    return null;
  }
}
