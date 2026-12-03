import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { db, schema, logger, readLanguage, type LanguageFact } from "@onrecord/core";
import { refreshDossier } from "./revalidate.js";

// ---------------------------------------------------------------------------
// The language of every custom-toolchain program, from evidence outside the
// binary (packages/core/src/language.ts), kept on subjects.facts.language.
//
// Small by nature: ~56 such programs exist on all of mainnet (30 Nov 2026), and
// only the verified ones cost a request (one raw.githubusercontent.com read for
// lean-toolchain at the verified commit). No RPC, no GitHub API budget.
//
// The verified build comes from the stamps On Record keeps on events
// (verification-stamps.ts): the newest version OtterSec matched, any version.
// A program that loses its evidence loses the label.
// ---------------------------------------------------------------------------

type StampLite = { repoUrl?: string; commit?: string };

export async function sweepLanguage(
  opts: { dry?: boolean; ids?: string[]; verbose?: boolean } = {},
): Promise<{ checked: number; labelled: number; changed: number }> {
  const rows = await db
    .select({ id: schema.subjects.id, network: schema.subjects.network, facts: schema.subjects.facts })
    .from(schema.subjects)
    .where(
      and(
        eq(schema.subjects.kind, "program"),
        sql`${schema.subjects.profile}->>'framework' = 'custom'`,
        opts.ids?.length ? inArray(schema.subjects.id, opts.ids) : undefined,
      ),
    );

  let checked = 0;
  let labelled = 0;
  let changed = 0;
  for (const row of rows) {
    const [stamped] = await db
      .select({ v: sql<StampLite | null>`${schema.events.enrichment}->'verification'` })
      .from(schema.events)
      .where(
        and(
          eq(schema.events.programId, row.id),
          eq(schema.events.network, row.network),
          sql`${schema.events.enrichment} ? 'verification'`,
        ),
      )
      .orderBy(desc(schema.events.slot))
      .limit(1);
    const lang = await readLanguage(row.id, stamped?.v ?? null);
    if (lang === undefined) continue; // GitHub didn't answer: keep what we had
    checked++;
    const before = ((row.facts ?? {}) as { language?: LanguageFact }).language ?? null;
    const same =
      (!before && !lang) ||
      (before && lang && before.language === lang.language && before.evidence === lang.evidence && before.detail === lang.detail);
    if (lang) labelled++;
    if (opts.verbose || !same) logger.info({ id: row.id, language: lang?.language ?? null, evidence: lang?.evidence ?? null, dry: Boolean(opts.dry) }, "program language");
    if (same || opts.dry) continue;
    changed++;
    await db
      .update(schema.subjects)
      .set({
        facts: lang
          ? sql`coalesce(${schema.subjects.facts}, '{}'::jsonb) || ${JSON.stringify({ language: { ...lang, checkedAt: new Date().toISOString() } satisfies LanguageFact })}::jsonb`
          : sql`coalesce(${schema.subjects.facts}, '{}'::jsonb) - 'language'`,
      })
      .where(eq(schema.subjects.id, row.id));
    refreshDossier(row.id);
  }
  return { checked, labelled, changed };
}

// `node dist/language.js [--dry] [ids…]` — run the sweep once by hand
if (process.argv[1]?.endsWith("language.js") || process.argv[1]?.endsWith("language.ts")) {
  const args = process.argv.slice(2);
  const dry = args.includes("--dry");
  const ids = args.filter((a) => !a.startsWith("--"));
  sweepLanguage({ dry, ids: ids.length ? ids : undefined, verbose: true })
    .then((r) => {
      logger.info(r, "language sweep done");
      process.exit(0);
    })
    .catch((err) => {
      logger.error({ err }, "language sweep failed");
      process.exit(1);
    });
}
