import type { Metadata } from "next";
import { StatsPage, type StatsSearch } from "@/components/StatsPage";

export const metadata: Metadata = {
  title: "Program Stats",
  description: "Stats on every program deployed to Solana, over a time window.",
};

export default async function FunnelPage({ searchParams }: { searchParams: Promise<StatsSearch> }) {
  return <StatsPage sp={await searchParams} />;
}
