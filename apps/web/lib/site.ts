/** The one address On Record is published under. Canonicals, the sitemap,
 *  llms.txt and dossier links all use it, and next.config.ts redirects the old
 *  domain here, so search engines see one site instead of two copies.
 *  Chosen 30 Nov 2026: Google was already indexing solanaprograms.dev while
 *  every page still named on-record.azuolas.xyz as canonical. */
export const SITE_HOST = "solanaprograms.dev";
export const SITE_URL = `https://${SITE_HOST}`;

/** The previous address. It redirects to SITE_URL (pages only, not /api, which
 *  the ingest service still calls there). */
export const OLD_HOST = "on-record.azuolas.xyz";
