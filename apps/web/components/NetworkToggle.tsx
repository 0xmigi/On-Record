"use client";

import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { usePathname, useSearchParams } from "next/navigation";
import { STAT_ROUTES } from "@/lib/stat-routes";

type Net = "all" | "mainnet" | "devnet";

/** Gear menu in the top nav (Orb-style): a settings dropdown with a NETWORK
 *  section — All / Mainnet / Devnet, checkmark on the active one.
 *
 *  "All" is the default and the merged radar: one feed across both clusters,
 *  devnet rows labelled inline rather than living on a separate page. The other
 *  two narrow the same feed to one surface. */
export function NetworkToggle() {
  const pathname = usePathname();
  const search = useSearchParams();
  const [open, setOpen] = useState(false);
  const [cookieNet, setCookieNet] = useState<Net | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);

  const onRadar = pathname === "/";
  // a stat share route (solanaprograms.dev/sbpf, …) shows mainnet unless its
  // URL says otherwise: its link preview can't see this setting, so the page
  // doesn't follow it either (lib/stat-routes.ts)
  const onShare = STAT_ROUTES.some((r) => pathname === `/${r.slug}`);
  // active cluster: an explicit ?network= wins, else the page's own default
  // (mainnet on a share route), else the persisted cookie
  const paramNet = search.get("network");
  const current: Net =
    paramNet === "devnet" || paramNet === "mainnet" || paramNet === "all"
      ? paramNet
      : onShare
        ? "mainnet"
        : cookieNet ?? "all";

  // read the persisted cluster after mount (document.cookie is client-only)
  useEffect(() => {
    const m = document.cookie.match(/(?:^|;\s*)cluster=(devnet|mainnet|all)/);
    if (m) setCookieNet(m[1] as Net);
  }, []);

  // persist the choice so leaving the radar and returning keeps the cluster
  const choose = (net: Net) => {
    document.cookie = `cluster=${net}; path=/; max-age=31536000; samesite=lax`;
    setCookieNet(net);
    setOpen(false);
  };

  // Stay on the page: the radar, the stats page and its share routes follow
  // the switch, and keep their own params (window, filters) across the change.
  const href = (net: Net): string => {
    const stays = onRadar || pathname === "/funnel" || onShare;
    const params = new URLSearchParams(stays ? search : undefined);
    params.delete("network");
    // the page's default stays out of the URL: "all" everywhere, mainnet on a
    // share route
    if (net !== (onShare ? "mainnet" : "all")) params.set("network", net);
    const qs = params.toString();
    const base = stays ? pathname : "/";
    return qs ? `${base}?${qs}` : base;
  };

  // close on outside click / Escape
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  const Item = ({ net, label }: { net: Net; label: string }) => {
    const active = net === current;
    return (
      <Link className="net-menu-item" href={href(net)} onClick={() => choose(net)}>
        <span>{label}</span>
        {active ? (
          <span className="net-menu-check" aria-hidden="true">
            ✓
          </span>
        ) : null}
      </Link>
    );
  };

  return (
    <div className="net-menu" ref={rootRef}>
      <button
        type="button"
        className="net-menu-btn"
        aria-label="Settings"
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      >
        <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <circle cx="12" cy="12" r="3" />
          <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33h.01a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51h.01a1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82v.01a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z" />
        </svg>
      </button>
      {open ? (
        <div className="net-menu-panel" role="menu" aria-label="Settings">
          <div className="net-menu-head">Network</div>
          <Item net="all" label="All networks" />
          <Item net="mainnet" label="Mainnet" />
          <Item net="devnet" label="Devnet" />
        </div>
      ) : null}
    </div>
  );
}
