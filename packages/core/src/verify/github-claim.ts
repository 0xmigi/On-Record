import { b58decode } from "./chain.js";

// ---------------------------------------------------------------------------
// Does a file in a repo claim a program address as the repo's own?
//
// An address appearing somewhere is not a claim: repos list the programs they
// call, test against or index. What counts depends on how much else is known:
//
//   built    the program's bytes were rebuilt from this exact commit, so any of
//            the ways a build is told its own address counts
//            (its README too, but only when the program's controller signed for
//            this repo: a README changes no bytes, so it is the weakest)
//   declared nothing was rebuilt; only the two places a program states its own
//            address count (declare_id! at a crate root, Anchor.toml [programs])
//
// Calibrated 2026-12-03 on the misses of a declare_id-only rule: 38 verified
// programs whose repo mentions them, read at the verified commit.
// ---------------------------------------------------------------------------

export type ClaimKind = "declare_id" | "anchor_toml" | "idl" | "rust_const" | "cargo_env" | "readme";
export type ClaimMode = "built" | "declared";

/** Generated, vendored or test copies, where a declaration is usually somebody
 *  else's address. */
const NOT_OWN = /(?:^|\/)(?:node_modules|vendor|vendored|third[_-]party|tests?|fixtures?|mocks?|examples?)\//i;

export function claimIn(path: string, text: string, programId: string, mode: ClaimMode, signed = false): ClaimKind | null {
  if (!text.includes(programId) || NOT_OWN.test(path)) return null;
  const name = path.slice(path.lastIndexOf("/") + 1);

  if (name === "Anchor.toml") return inAnchorPrograms(text, programId) ? "anchor_toml" : null;

  if (name.endsWith(".rs")) {
    const code = stripRustComments(text);
    if (mode === "declared") {
      return name === "lib.rs" && new RegExp(`(?<![\\w])declare_id!\\s*\\(\\s*"${programId}"`).test(code) ? "declare_id" : null;
    }
    // declare_id!(..), declare_program_keys!(..), and the env form with a default
    if (new RegExp(`\\bdeclare_(?:id|program_keys)!\\s*[({][^;]{0,300}?"${programId}"`).test(code)) return "declare_id";
    // the same thing written by hand
    if (new RegExp(`\\b(?:const|static)\\s+(?:PROGRAM_)?ID\\s*:\\s*[^;]{0,200}?"${programId}"`).test(code)) return "rust_const";
    return null;
  }

  if (mode === "declared") return null;

  if (/^readme\.md$/i.test(name)) return signed ? "readme" : null;

  // LayerZero-style builds take their address from the repo's own build config
  if (/(?:^|\/)\.cargo\/config(?:\.toml)?$/.test(path)) {
    return new RegExp(`^\\s*\\w*ID\\w*\\s*=\\s*(?:\\{[^}]*)?"${programId}"`, "m").test(text) ? "cargo_env" : null;
  }
  if (name.endsWith(".json")) return idlAddress(text) === programId ? "idl" : null;
  return null;
}

/** The address under a [programs.<cluster>] heading. Devnet and localnet count:
 *  the same address is used on every cluster far more often than not, and the
 *  address is the claim. [test.genesis] and friends do not. */
function inAnchorPrograms(text: string, programId: string): boolean {
  let section = "";
  for (const line of text.split("\n")) {
    const l = line.trim();
    if (l.startsWith("#")) continue;
    const head = l.match(/^\[+\s*([^\]]+?)\s*\]+/);
    if (head) section = head[1]!;
    else if (/^programs(?:\.|$)/.test(section) && l.split("#")[0]!.includes(`"${programId}"`)) return true;
  }
  return false;
}

/** The program an interface file describes: Anchor's `address` (or its older
 *  `metadata.address`), Codama's `program.publicKey`. Null for any other JSON. */
export function idlAddress(text: string): string | null {
  let j: unknown;
  try {
    j = JSON.parse(text);
  } catch {
    return null;
  }
  if (!j || typeof j !== "object") return null;
  const o = j as Record<string, unknown> & {
    metadata?: { address?: unknown };
    program?: { publicKey?: unknown; instructions?: unknown };
  };
  if (o.kind === "rootNode" && typeof o.program?.publicKey === "string") return o.program.publicKey;
  if (!Array.isArray(o.instructions)) return null;
  const a = o.address ?? o.metadata?.address;
  return typeof a === "string" ? a : null;
}

/** Comments gone, string contents kept (`//` inside "https://…" is not one). */
export function stripRustComments(src: string): string {
  return src.replace(/"(?:[^"\\]|\\.)*"|\/\/[^\n]*|\/\*[\s\S]*?\*\//g, (m) => (m.startsWith("/") ? " " : m));
}

/** Is this file the keypair of `programId`? Whoever holds it could have made
 *  the first deploy, so a repo that publishes it proves nothing. */
export function isKeypairOf(text: string, programId: string): boolean {
  if (text.length > 600 || !/^\s*\[/.test(text)) return false;
  try {
    const a = JSON.parse(text) as unknown;
    if (!Array.isArray(a) || a.length !== 64 || !a.every((n) => Number.isInteger(n) && n >= 0 && n < 256)) return false;
    return Buffer.from(a.slice(32) as number[]).equals(Buffer.from(b58decode(programId)));
  } catch {
    return false;
  }
}
