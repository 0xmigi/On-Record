import type { AnchorBuild, AnchorLine, Framework } from "@/lib/api";

// ---------------------------------------------------------------------------
// Framework knowledge base — the developer-learning layer. Each entry is a
// compact, accurate profile of a Solana program framework: what it is, the
// on-chain trade-off it makes, and — crucially — how (un)reliably it can be
// recognized from the deployed binary. On Record is on-chain-first and honest
// about its labels, so detectability is a first-class field, not a footnote.
// ---------------------------------------------------------------------------

/** confirmed = provable on-chain · inferred = binary shape · source = the
 *  program's own repo says so, where the binary can't */
export type Confidence = "confirmed" | "inferred" | "source";

export interface FrameworkInfo {
  key: Framework;
  label: string;
  /** One-line positioning — the sensible version of a "difficulty" tag. It's a
   *  property of the framework, not the program. */
  positioning: string;
  /** What the choice signals about the program (headline summary). */
  read: string;
  /** The on-chain trade-off the choice makes. */
  tradeoff: string;
  /** How we recognize it in the binary — written honestly. */
  detection: string;
  /** Long-form "What's X?" explainer (the Orb-style collapsible). */
  explainer: {
    author: string;
    whatIs: string;
    whenToPick: string;
    onChain: string;
    docsUrl?: string;
  };
}

// Whether the framework can be *positively* fingerprinted on-chain. Only Anchor
// enforces a layout (discriminators + IDL) that proves what built it; everyone
// else is inference from binary shape.
export const DETECTION_RELIABLE: Record<Framework, boolean> = {
  anchor: true,
  pinocchio: false,
  native: false,
  quasar: false,
  lean: false,
  custom: false,
  unknown: false,
};

// ---------------------------------------------------------------------------
// Anchor lines. The profiler only claims as much as the bytes prove, so 1.x
// has no line of its own: a 1.x build and a 0.x build with `no-idl` are
// indistinguishable on-chain.
// ---------------------------------------------------------------------------
export const ANCHOR_LINE: Record<AnchorLine, { label: string; note: string }> = {
  "2.x": {
    label: "v2",
    note: "Anchor 2 — a rewrite on Pinocchio (2.0.0-rc.1, on crates.io since August 2026). It drops v1's error strings and calls other programs through the C ABI, so before this label existed it read as Pinocchio.",
  },
  "0.x-1.x": {
    label: "0.x or 1.x",
    note: "The v1 runtime without the legacy IDL instructions: Anchor 1.x, or a 0.x build compiled with no-idl. The binary can't tell those two apart.",
  },
  "0.x": {
    label: "0.x",
    note: "The legacy IDL instructions are compiled in. Anchor 1.0.0 removed them in April 2026, so this binary was built with 0.x.",
  },
};

/** The short "built with" value for a radar card. Only v2 is named: it's the
 *  line that used to be mislabelled, and the others would just be noise. */
export function builtWith(framework: Framework | null, anchor: AnchorBuild | null): string | null {
  if (!framework || framework === "unknown") return null;
  if (framework === "anchor" && anchor?.line === "2.x") return "anchor v2";
  if (framework === "custom") return "custom toolchain";
  if (framework === "lean") return "Lean";
  return framework;
}

export const FRAMEWORK_INFO: Record<Framework, FrameworkInfo> = {
  anchor: {
    key: "anchor",
    label: "Anchor",
    positioning: "ecosystem standard · beginner-friendly",
    read: "Batteries-included Rust framework. Ships account-validation codegen, 8-byte instruction discriminators, and an on-chain IDL — the program describes itself.",
    tradeoff:
      "Bigger binary and higher rent in exchange for safety rails, introspection, and dev speed. The choice of a team optimizing for correctness over on-chain footprint.",
    detection:
      "Confirmed. 0.x and 1.x builds carry Anchor's error table (AnchorError, Constraint* messages). v2 builds carry none of it, and are recognised by the message its account validation logs (\"require_eq violation\") plus handler names that match Anchor's discriminators.",
    explainer: {
      author: "Originally Coral (Armani Ferrante); now community-maintained.",
      whatIs:
        "The de facto standard. Rust macros (#[program], #[derive(Accounts)]) eliminate boilerplate: it auto-generates 8-byte account and instruction discriminators — SHA256(\"account:<Name>\")[..8] and SHA256(\"global:<ix>\")[..8] — handles Borsh (de)serialization, enforces account constraints declaratively (mut, has_one, seeds, init), and emits a JSON IDL that client libraries consume directly. The cost: Borsh copies data on every deserialize (not zero-copy), and the macro machinery adds binary bloat and compute overhead — irrelevant for ~99% of programs.",
      whenToPick:
        "Building a new protocol, moving fast, or wanting maximum ecosystem compatibility. It's the beginner default and stays the right call for most production programs.",
      onChain:
        "The most recognizable framework. Every account it owns begins with an 8-byte discriminator, and the IDL is often published on-chain — in a legacy account derived from the program id up to 0.x, in the Program Metadata program from 1.0 on. Anchor 2 is a rewrite on Pinocchio: same discriminators, but none of v1's error strings, so a detector that only knows v1 reads it as Pinocchio.",
      docsUrl: "https://www.anchor-lang.com",
    },
  },
  pinocchio: {
    key: "pinocchio",
    label: "Pinocchio",
    positioning: "performance · hot-path · advanced",
    read: "Zero-dependency, no-std entrypoint. No codegen, no IDL — the developer hand-writes account parsing against the raw C ABI (sol_invoke_signed_c).",
    tradeoff:
      "Tiny binary and low compute-unit cost, at the price of manual safety and no self-description. The choice for a hot path — routing, MEV, high-frequency — where every CU and lamport of rent is optimized.",
    detection:
      "Inferred — the program invokes the C ABI (sol_invoke_signed_c) and ships no framework markers, which fits Pinocchio. But native, Steel and Quasar programs can look the same; treat this as a strong hint, not proof. A Quasar program is only labelled Quasar when its source says so.",
    explainer: {
      author: "Built by Anza (the Agave client team).",
      whatIs:
        "A drop-in replacement for the solana-program crate — not an Anchor-style framework. Its core innovation is zero-copy AccountInfo: instead of deserializing account data into an owned struct, it returns a pointer directly into the input buffer, eliminating a major class of memory copies and cutting CU usage on hot instructions. It has zero external dependencies and is no_std. It's completely unopinionated — no IDL, no account-validation helpers, no standard layout — so you bring Shank + Codama to generate IDLs and clients yourself. Still unaudited and not at full feature parity with solana-program.",
      whenToPick:
        "Programs that process enormous volume where CU cost is the bottleneck — token programs, AMM hot paths, Ore-style mining. Not beginner-friendly.",
      onChain:
        "No enforced discriminator or account layout, and no on-chain IDL — so it can't be positively identified from account data. The tiny, dependency-free binary is the main tell, which is why we label it 'inferred'.",
      docsUrl: "https://github.com/anza-xyz/pinocchio",
    },
  },
  native: {
    key: "native",
    label: "Native",
    positioning: "no abstraction · advanced",
    read: "Built directly on the solana-program SDK with no framework layer. Bespoke account handling and dispatch.",
    tradeoff:
      "Footprint sits between Anchor and Pinocchio. The choice of a developer who wants control without Anchor's overhead and doesn't need its guardrails.",
    detection:
      "Inferred — Solana syscalls with none of Anchor's or a known framework's markers. Native, Steel, and other minimal setups are hard to tell apart from the binary alone.",
    explainer: {
      author: "Raw Rust against the official solana-program crate.",
      whatIs:
        "No framework. You handle account deserialization, discriminators, security checks, CPI construction, and IDL generation yourself. Maximum control, maximum verbosity, and no abstraction overhead.",
      whenToPick:
        "A small utility program, tooling, or when you have a specific reason to avoid all dependencies. Few new production protocols start here from scratch.",
      onChain:
        "No enforced layout — nothing to fingerprint. Indistinguishable from other minimal frameworks (Steel, hand-rolled setups) by account data alone.",
      docsUrl: "https://docs.rs/solana-program",
    },
  },
  quasar: {
    key: "quasar",
    label: "Quasar",
    positioning: "performance · Anchor-style macros · beta",
    read: "Zero-copy, no_std framework with Anchor-style macros (#[program], #[account], #[derive(Accounts)]). Accounts are read straight out of the input buffer — no deserialization, no heap allocation.",
    tradeoff:
      "Close to hand-written compute cost without hand-writing account parsing. The price: it's in beta and unaudited, and the binary can't prove what built it.",
    detection:
      "From source. A Quasar binary reads as Pinocchio — no framework strings or panic paths survive the build. On Record calls a program Quasar only when the crate in its repo that declares its address depends on quasar-lang.",
    explainer: {
      author: "Built by Blueshift (blueshift-gg).",
      whatIs:
        "A no_std program framework that keeps Anchor's way of writing programs — macros for instructions, accounts and validation — but compiles to near hand-written efficiency. Accounts are pointer-cast directly from the SVM input buffer, so nothing is deserialized or copied. Discriminators are numbers you choose (#[instruction(discriminator = 0)]) rather than Anchor's 8-byte hashes, and framework errors start at 3000. It ships a CLI (init, build, test, deploy) and a static compute-unit profiler.",
      whenToPick:
        "When you want Pinocchio-level compute cost with Anchor-style ergonomics, and can accept a framework that is still in beta and has not been audited.",
      onChain:
        "Indistinguishable from Pinocchio in the binary: the same C-ABI calls, and PDAs hashed in-program (sol_sha256 + sol_curve_validate_point) the way Pinocchio's address crate also does. Its short, developer-chosen discriminators don't prove anything either. That's why the label has to come from the source.",
      docsUrl: "https://quasar-lang.com",
    },
  },
  lean: {
    key: "lean",
    label: "Lean",
    positioning: "proofs · lean-svm · experimental",
    read: "Written in Lean 4 and compiled straight to sBPF by lean-svm, with no Rust or LLVM in between. The same code can carry machine-checked proofs.",
    tradeoff:
      "Proofs about the exact functions that run, and very small, cheap code. In exchange: a compiler from November 2026, almost no tooling, and proofs that only cover what their statements say.",
    detection:
      "Never from the binary: a lean-svm build has the same minimal shape as C or hand-written assembly. On Record calls a program Lean only on evidence outside it: a verified build from a Lean repo, or its authors' own deploy list naming it.",
    explainer: {
      author: "Lean 4, compiled by lean-svm (toly, November 2026).",
      whatIs:
        "Lean is a programming language and proof assistant. lean-svm compiles Lean code to Solana's sBPF directly, so properties proven about a function are proven about the code that runs on chain.",
      whenToPick:
        "When you want machine-checked guarantees about the program itself, and can live with research-grade tooling. Proofs are not an audit: they say what their statements say, nothing more.",
      onChain:
        "No Rust panic paths and, in a v3 build, no readable text at all. Lean Verify (leanclient.app/verify) lets OtterSec's verifier rebuild one from source, which is how a Lean program earns the verified mark.",
      docsUrl: "https://github.com/aeyakovenko/lean-svm",
    },
  },
  custom: {
    key: "custom",
    label: "Custom toolchain",
    positioning: "not Rust · experimental",
    read: "The binary wasn't laid out by Solana's Rust/LLVM toolchain. The entrypoint is the first instruction, and the file holds only the sections the loader needs.",
    tradeoff:
      "Whoever wrote the compiler or assembler decides everything the Rust toolchain normally would. That can mean very small, cheap code, and it means none of the usual tooling or fingerprints apply.",
    detection:
      "Inferred from the ELF layout: .text straight after the program headers, the entrypoint at its first byte, and none of the sections or section order LLVM's linker always writes. Lean 4 built with lean-svm, C, and hand-written sBPF assembly all look like this, so the binary alone can't say which one built it. A language is shown only where something outside the binary says: a verified build, the authors' own deploy list, or the source repo.",
    explainer: {
      author: "Any toolchain other than Solana's platform-tools (Rust/LLVM).",
      whatIs:
        "Most Solana programs are Rust compiled through LLVM. A few are written another way: in sBPF assembly by hand, in C, or in Lean 4 and compiled straight to sBPF by lean-svm, toly's compiler from November 2026, which lets the same Lean code carry machine-checked proofs.",
      whenToPick:
        "Squeezing out the last compute unit, or proving properties of the exact code that runs. Both are research territory, and neither comes with an audit.",
      onChain:
        "No Rust panic paths, so no source tree can be recovered; a Lean v3 build carries no readable text at all. What gives the toolchain away is the shape of the file, not anything written in it.",
      docsUrl: "https://github.com/aeyakovenko/lean-svm",
    },
  },
  unknown: {
    key: "unknown",
    label: "Unknown",
    positioning: "unrecognized toolchain",
    read: "No Anchor or Pinocchio markers in the binary, and a stripped or unusual symbol table.",
    tradeoff:
      "Framework can't be read off the ELF — either heavily stripped, a niche framework, or a non-Rust toolchain.",
    detection:
      "Not identified — no framework signature we recognize survived in the binary.",
    explainer: {
      author: "Unknown toolchain.",
      whatIs:
        "The binary didn't carry a framework signature we recognize — no Anchor error table, no Pinocchio C-ABI tell, and no readable symbols to work from.",
      whenToPick:
        "Not applicable — this is a detection gap, not a developer choice.",
      onChain:
        "Nothing to fingerprint. Could be a stripped build, a niche or new framework, or a non-Rust toolchain.",
    },
  },
};

// Frameworks we don't classify yet — surfaced in the explainer so the page
// reads as a complete learning resource, and so the detection limits are honest.
export const OTHER_FRAMEWORKS_NOTE =
  "Others in the wild: Steel (Ore team — near-native performance on solana-program), Seahorse (Python → Anchor) and Poseidon (TypeScript → Anchor). Transpilers inherit their target's fingerprint: a Seahorse or Poseidon program compiles to Anchor, so it looks like Anchor on-chain — discriminators and all.";
