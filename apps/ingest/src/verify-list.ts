// ---------------------------------------------------------------------------
// Which programs On Record verifies right now: the current deployed hash
// equals a hash it rebuilt. Feeds GET /api/verify/list.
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

export interface ListRow {
  programId: string;
  /** a hash On Record rebuilt for this program */
  hash: string;
  /** the deploy slot of the bytes with that hash, if read */
  deployedSlot: number | null;
  /** the subject's current hash; null when On Record has none */
  subjectHash: string | null;
  closed: boolean;
}

/** current deploy slot; null = closed or not an upgradeable program */
export type Head = { programData: string; slot: number } | null;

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

export async function currentlyVerified(rows: ListRow[], chain: ListChain, concurrency = 4): Promise<string[]> {
  const byProgram = new Map<string, ListRow[]>();
  for (const r of rows) byProgram.set(r.programId, [...(byProgram.get(r.programId) ?? []), r]);

  const verified: string[] = [];
  const unread: string[] = [];
  for (const [id, rs] of byProgram) {
    const subject = rs[0]!;
    if (subject.subjectHash) {
      if (!subject.closed && rs.some((r) => r.hash === subject.subjectHash)) verified.push(id);
    } else unread.push(id);
  }

  const heads = unread.length ? await chain.heads(unread) : new Map<string, Head>();
  const toHash: { id: string; head: NonNullable<Head> }[] = [];
  for (const id of unread) {
    const head = heads.get(id);
    if (!head) continue; // closed, not upgradeable, or unread
    const rs = byProgram.get(id)!;
    if (rs.some((r) => r.deployedSlot === head.slot)) verified.push(id);
    else if (misses.get(id)?.slot !== head.slot) toHash.push({ id, head });
  }

  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(concurrency, toHash.length) }, async () => {
      while (next < toHash.length) {
        const { id, head } = toHash[next++]!;
        const now = await chain.bytes(head.programData);
        if (!now || now === "closed") continue;
        const match = byProgram.get(id)!.find((r) => r.hash === now.hash);
        if (!match) {
          misses.set(id, { slot: now.slot, hash: now.hash });
          continue;
        }
        misses.delete(id);
        await chain.learn(id, match.hash, now.slot);
        verified.push(id);
      }
    }),
  );

  return verified.sort(osecOrder);
}

const UPGRADEABLE_LOADER = "BPFLoaderUpgradeab1e11111111111111111111111";
const PROGRAMDATA_HEADER = 45;

type Accounts = { value: ({ owner: string; data: [string, string] } | null)[] };

/** Program accounts, then ProgramData headers, 100 to a call, 13 bytes each. */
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
        out.set(id, a && data && data.length >= 12 ? { programData: pds.get(id)!, slot: Number(data.readBigUInt64LE(4)) } : null);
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
