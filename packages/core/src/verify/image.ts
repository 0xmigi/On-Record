// ---------------------------------------------------------------------------
// The Docker image a verified build ran in, read from its on-chain recipe.
//
// OtterSec's verifier rebuilds a program inside a Docker image and compares
// the result with the chain. Without --base-image it picks the official image
// for the Solana version in Cargo.lock. With it, the recipe names any image at
// all, and the verifier runs `cargo build-sbf` inside it without checking what
// that command is: Lean Verify's image runs a Lean build there. So the green
// mark means "this repo, built in THIS image, gives these bytes", and only the
// recipe says which image.
//
// Measured 30 Nov 2026 over all 711 verified mainnet programs: 402 name no
// image, 293 an official one, 9 depend on a third-party image
// (research/verify-images/).
// ---------------------------------------------------------------------------

export type ImageKind = "default" | "official" | "custom";

export interface BuildImage {
  /** as the recipe names it; null = the verifier's default for the Solana version */
  image: string | null;
  kind: ImageKind;
  /** named by sha256 digest, so it can't be swapped later; a tag can be re-pointed */
  pinned: boolean;
}

/** Images published by the Solana Foundation, Ellipsis Labs (solana-verify's
 *  authors), OtterSec (the verifier's operator), or Anchor's maintainers
 *  (backpackapp/build: `anchor build --verifiable` before Anchor 0.30). */
const OFFICIAL = /^(?:(?:docker\.io|ghcr\.io)\/)?(?:solanafoundation\/|ellipsislabs\/solana\b|backpackapp\/build\b)|^quay\.io\/ottersec\//i;

/** The image a recipe's CLI args name (`--base-image X`, `--base-image=X`, `-b X`). */
export function buildImageOf(args: readonly string[]): BuildImage {
  let image: string | null = null;
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === "--base-image" || a === "-b") image = args[i + 1] ?? null;
    else if (a.startsWith("--base-image=")) image = a.slice("--base-image=".length);
  }
  if (!image) return { image: null, kind: "default", pinned: true };
  return { image, kind: OFFICIAL.test(image) ? "official" : "custom", pinned: /@sha256:[0-9a-f]{64}$/i.test(image) };
}
