// Facts about the two older loaders (BPFLoader1…/BPFLoader2…) that can't change:
// nothing can be deployed with them any more, and every launch below is in the
// archive with its transaction. Kept here because the live tables read launch
// dates from ProgramData, which these programs never had.

/** Programs with a live page whose launch used an older loader, and when
 *  (null: Solana holds no date for that block). */
export const LEGACY_LAUNCHES: Record<string, { at: string | null }> = {
  TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA: { at: null },
  EUqojwWA2rd19FZrzeBncJsm38Jm1hEhE3zsmX3bRc2o: { at: null },
  TokenSVp5gheXUvJ6jGWGeCsgPKgnE3YgdGKRVCMY9o: { at: null },
  Memo1UhkJRfHyvLMcVucJwxXeuD728EqVDDwQDxFMNo: { at: null },
  ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL: { at: "2020-11-05T22:12:00.000Z" },
  MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr: { at: "2021-02-01T21:12:32.000Z" },
  DjVE6JNiYqPL2QXyCUUh8rNjHrbz9hXHNYt99MQ59qw1: { at: "2021-02-14T03:27:56.000Z" },
};

/** Older-loader programs whose account no longer exists (read 2026-12-03). No
 *  close is on record because these loaders have none, so a count of programs
 *  still live has to leave them out by name. */
export const LEGACY_GONE = [
  "t31zsgDmRntje65uXV3LrnWaJtJJpMd4LyJxq2R2VrU",
  "nTokHfnBtpt4V6xiEbBSduiGCrQ6wSF3rxC8WeWAQ9F",
  "nTok2oJvx1CgbYA2SznfJLmnKLEL6sYdh2ypZms2nhm",
  "nata4apBRD9S9256v3X8RxDQ7jmK7wLEsGNHhRNWFq3",
  "NToK4t5AQzxPNpUA84DkxgfXaVDbDQQjpHKCqsbY46B",
  "NatA1Zyo48dJ7yuwR7cGURwhskKA8ywUyxb9GvG7mTC",
];

/** The launch date to show: the older loader's where there is one (null =
 *  no date on chain), else the one given. */
export function launchAt(id: string, network: string, fallback: string | null): string | null {
  const l = network === "mainnet" ? LEGACY_LAUNCHES[id] : undefined;
  return l ? l.at : fallback;
}
