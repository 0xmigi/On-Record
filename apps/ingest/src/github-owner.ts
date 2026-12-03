import type { LinkedAccount } from "@onrecord/core";

// The one rule for which GitHub account an address belongs under, used by its
// own page (builder.ts) and by the account's (github-account.ts): the account
// is the only one its live programs are linked to, and more than half are.

export interface AddressLink {
  id: number;
  /** null when somebody else now holds the name and the new one isn't known */
  login: string | null;
  linked: number;
}

/** The accounts an address's live programs are linked to, most programs first,
 *  and the one it belongs under, if the rule settles on one. `live` is every
 *  live program it deployed, controls or is the multisig of. */
export function accountsBehind(live: readonly string[], accounts: ReadonlyMap<string, LinkedAccount>): { found: AddressLink[]; owner: number | null } {
  const found = new Map<number, AddressLink>();
  for (const id of live) {
    const a = accounts.get(id);
    if (!a) continue;
    const f = found.get(a.id) ?? { id: a.id, login: a.login, linked: 0 };
    f.linked++;
    found.set(a.id, f);
  }
  const list = [...found.values()].sort((a, z) => z.linked - a.linked || a.id - z.id);
  const only = list.length === 1 ? list[0]! : null;
  return { found: list, owner: only && only.linked * 2 > live.length ? only.id : null };
}
