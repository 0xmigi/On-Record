// ---------------------------------------------------------------------------
// Share routes for the stats page: solanaprograms.dev/sbpf, /frameworks, …
//
// Each one is the stats page opened at one chart, and its link preview is that
// chart drawn as a card (app/[stat]/card). Paste the link and the chart shows
// in the post or the chat. The page and the card read the same funnel, on the
// same window and network, so what the preview shows is what the link opens.
// ---------------------------------------------------------------------------

/** id of a stats-page heading, from its title: "sBPF version" → "sbpf-version" */
export function statAnchor(title: string): string {
  return title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");
}

export interface StatRoute {
  /** the path: solanaprograms.dev/<slug> */
  slug: string;
  /** card and tab title — the chart's own heading on the stats page */
  title: string;
  /** heading the page scrolls to */
  anchor: string;
  /** Toolchain card tab to open on */
  tab?: "time" | "integrations";
}

export const STAT_ROUTES: StatRoute[] = [
  { slug: "deploys", title: "Deploys over time", anchor: statAnchor("Deploys over time") },
  { slug: "frameworks", title: "Frameworks", anchor: "toolchain", tab: "time" },
  { slug: "integrations", title: "Integrations", anchor: "toolchain", tab: "integrations" },
  { slug: "sbpf", title: "sBPF version", anchor: statAnchor("sBPF version") },
  { slug: "build-machine", title: "Build machine", anchor: statAnchor("Build machine") },
  { slug: "authority", title: "Upgrade authority", anchor: statAnchor("Upgrade authority") },
  { slug: "published", title: "Published", anchor: statAnchor("Published") },
  { slug: "verified", title: "Verified builds", anchor: statAnchor("Verified builds") },
  { slug: "lifecycle", title: "Still live vs closed", anchor: "lifecycle" },
  { slug: "upgrades", title: "Upgrade rate", anchor: statAnchor("Upgrade rate") },
  { slug: "clones", title: "Byte-clones", anchor: statAnchor("Byte-clones") },
  { slug: "lifespan", title: "How fast they closed", anchor: statAnchor("How fast they closed") },
];

export const statRoute = (slug: string): StatRoute | undefined => STAT_ROUTES.find((r) => r.slug === slug);

/** A share link opens on 30 days: long enough for a trend to show, and every
 *  panel on the page has data for it. */
export const SHARE_DEFAULT_WINDOW = "30d";
export const SHARE_WINDOWS = ["24h", "48h", "7d", "30d", "90d", "1y", "all"] as const;

/** Window and network a share link (page and card alike) reads. The network is
 *  mainnet unless the link says devnet: the card can't see the viewer's
 *  setting, so the page doesn't follow it either. */
export function shareView(sp: { window?: string; network?: string }): {
  window: string;
  network: "mainnet" | "devnet";
} {
  const window = (SHARE_WINDOWS as readonly string[]).includes(sp.window ?? "") ? sp.window! : SHARE_DEFAULT_WINDOW;
  const network = sp.network === "devnet" ? "devnet" : "mainnet";
  // devnet has no 1y (no archive): its "all" is the same months
  return { window: network === "devnet" && window === "1y" ? "all" : window, network };
}
