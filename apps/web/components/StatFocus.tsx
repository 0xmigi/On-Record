"use client";

import { useEffect } from "react";

/** Scroll the stats page to one chart and mark its card for a moment — what a
 *  share route (app/[stat]) opens on. */
export function StatFocus({ anchor }: { anchor: string }) {
  useEffect(() => {
    const el = document.getElementById(anchor);
    if (!el) return;
    const card = el.closest(".stat-card, .stats-section") ?? el;
    card.scrollIntoView({ block: "start" });
    window.scrollBy(0, -16);
    card.classList.add("stat-focus");
    const t = window.setTimeout(() => card.classList.remove("stat-focus"), 2400);
    return () => window.clearTimeout(t);
  }, [anchor]);
  return null;
}
