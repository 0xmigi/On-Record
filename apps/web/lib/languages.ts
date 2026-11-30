import type { ProgramLanguage } from "@/lib/api";

/**
 * How a custom-toolchain program's language is known. The language itself
 * comes from the API (`program.language`, packages/core/src/language.ts):
 * never read off the binary, only from a verified build from a Lean repo, the
 * authors' own deploy list, or a declared source repo.
 */
export const EVIDENCE_LABEL: Record<ProgramLanguage["evidence"], string> = {
  verified: "verified build",
  authors: "per its authors",
  source: "per its source",
};
