import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { StatsPage, type StatsSearch } from "@/components/StatsPage";
import { StatFocus } from "@/components/StatFocus";
import { STAT_ROUTES, shareView, statRoute } from "@/lib/stat-routes";

// solanaprograms.dev/<stat>: the stats page opened at one chart, with that
// chart as the link preview. Only the slugs in STAT_ROUTES exist; any other
// top-level path is a 404, and the site's own routes (/p, /funnel, …) win.
export const dynamicParams = false;
export function generateStaticParams() {
  return STAT_ROUTES.map((r) => ({ stat: r.slug }));
}

type Props = { params: Promise<{ stat: string }>; searchParams: Promise<StatsSearch> };

export async function generateMetadata({ params, searchParams }: Props): Promise<Metadata> {
  const route = statRoute((await params).stat);
  if (!route) return {};
  const view = shareView(await searchParams);
  const label = `${route.title} · ${view.network} · last ${view.window === "all" ? "all time" : view.window}`;
  // the card is drawn per window and network, so the image URL carries both
  const card = `/${route.slug}/card?window=${view.window}&network=${view.network}`;
  return {
    title: `${route.title} — Program Stats`,
    description: label,
    openGraph: { title: route.title, description: label, images: [{ url: card, width: 1200, height: 630, alt: label }] },
    twitter: { card: "summary_large_image", title: route.title, description: label, images: [card] },
  };
}

export default async function StatSharePage({ params, searchParams }: Props) {
  const route = statRoute((await params).stat);
  if (!route) notFound();
  const sp = await searchParams;
  const view = shareView(sp);
  return (
    <>
      <StatsPage
        sp={{ window: view.window, network: sp.network }}
        basePath={`/${route.slug}`}
        defaultWindow={view.window}
        pinNetwork={view.network}
        toolchainTab={route.tab}
      />
      <StatFocus anchor={route.anchor} />
    </>
  );
}
