import { ImageResponse } from "next/og";
import type { ReactNode } from "react";
import { fetchFunnel, type ApiFunnel } from "@/lib/api";
import { groupNum } from "@/lib/format";
import { loadOgFont, OG } from "@/lib/og";
import { ORB_RING, MARK_CENTRE, MARK_DOT_R } from "@/components/Mark";
import { STAT_ROUTES, shareView, statRoute, type StatRoute } from "@/lib/stat-routes";

// ---------------------------------------------------------------------------
// The link preview of a stat share route: that one chart, drawn for an unfurl.
// Same funnel the page reads, same window and network (both in the query, put
// there by the page's metadata), so the card and the page agree.
//
// Not under /api/: robots.txt keeps link-preview bots off /api/, and a card
// they can't fetch is no card. Cached at the edge per URL for an hour — an
// unfurl draws a PNG, the most CPU-hungry render the site does.
// ---------------------------------------------------------------------------

export const dynamicParams = false;
export function generateStaticParams() {
  return STAT_ROUTES.map((r) => ({ stat: r.slug }));
}

const W = 1200;
const H = 630;
const BODY_W = 1200 - 2 * 48 - 2 * 52; // inside the card's padding

// shades of ink on white, the stats page's light-theme tokens resolved
const SHADE = { s1: "#cccccc", s2: "#a2a2a2", s3: "#747474", s4: "#3a3a3a", fill: "#5d5d5d", track: "#ececec" };
const SBPF_SHADE: Record<string, string> = { v0: SHADE.s1, v1: SHADE.s2, v2: SHADE.s3, v3: SHADE.s4 };
const FW_FILL: Record<string, string> = {
  anchor: "#333333",
  native: "#7f7f7f",
  pinocchio: "#bebebe",
  "anchor v2": "#999999",
  quasar: "#dedede",
  unknown: "#ebebeb",
  "c-style": "#a2a2a2",
  custom: "#d4d4d4",
};

const pct = (part: number, whole: number) => (whole > 0 ? Math.round((part / whole) * 1000) / 10 : 0);
const pctLabel = (part: number, whole: number) => `${pct(part, whole)}%`;

function fmtDuration(s: number): string {
  if (s < 3_600) return `${Math.max(1, Math.round(s / 60))} min`;
  if (s < 86_400) {
    const h = Math.round(s / 3_600);
    return `${h} hour${h === 1 ? "" : "s"}`;
  }
  const d = Math.round(s / 86_400);
  return `${d} day${d === 1 ? "" : "s"}`;
}

/** ordered buckets as cumulative "within" rows, as the stats page draws them */
function cumulative(buckets: number[], edges: string[]): { label: string; frac: number }[] {
  const n = buckets.reduce((a, b) => a + b, 0);
  let run = 0;
  return edges.map((label, i) => {
    run += buckets[i] ?? 0;
    return { label, frac: n ? run / n : 0 };
  });
}

// --- primitives -------------------------------------------------------------

function Row({ children, gap = 20 }: { children: ReactNode; gap?: number }) {
  return <div style={{ display: "flex", alignItems: "center", gap }}>{children}</div>;
}

/** one labelled bar: label, track with a fill, value */
function Meter({
  label,
  frac,
  value,
  note,
  fill = SHADE.fill,
  labelW = 250,
  valueW = 300,
}: {
  label: string;
  frac: number;
  value: string;
  note?: string;
  fill?: string;
  labelW?: number;
  valueW?: number;
}) {
  return (
    <Row>
      <div style={{ display: "flex", width: labelW, fontSize: 24, color: OG.ink, whiteSpace: "nowrap" }}>{label}</div>
      <div style={{ display: "flex", flex: 1, height: 18, background: SHADE.track, borderRadius: 3 }}>
        <div
          style={{
            display: "flex",
            width: `${Math.max(0, Math.min(1, frac)) * 100}%`,
            height: "100%",
            background: fill,
            borderRadius: 3,
          }}
        />
      </div>
      <div style={{ display: "flex", flexDirection: "column", alignItems: "flex-end", width: valueW }}>
        <div style={{ display: "flex", fontSize: 24, lineHeight: 1.15, color: OG.ink, whiteSpace: "nowrap" }}>{value}</div>
        {note ? (
          <div style={{ display: "flex", fontSize: 18, lineHeight: 1.15, color: OG.inkFaint, whiteSpace: "nowrap" }}>{note}</div>
        ) : null}
      </div>
    </Row>
  );
}

function Meters({ children }: { children: ReactNode }) {
  return <div style={{ display: "flex", flexDirection: "column", gap: 18 }}>{children}</div>;
}

/** a figure under the chart: label left, value right, faint rule above */
function Foot({ label, value }: { label: string; value: string }) {
  return (
    <div
      style={{
        display: "flex",
        justifyContent: "space-between",
        borderTop: `1px solid ${OG.border}`,
        paddingTop: 12,
        fontSize: 22,
        color: OG.inkSoft,
      }}
    >
      <span>{label}</span>
      <span style={{ color: OG.ink }}>{value}</span>
    </div>
  );
}

/** one bar split into parts, each part's share printed under it in a legend */
function SplitBar({ parts }: { parts: { label: string; n: number; fill: string; dark?: boolean }[] }) {
  const total = parts.reduce((a, p) => a + p.n, 0);
  const shown = parts.filter((p) => p.n > 0);
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 24 }}>
      <div style={{ display: "flex", height: 64, borderRadius: 4, overflow: "hidden" }}>
        {shown.map((p) => (
          <div
            key={p.label}
            style={{
              display: "flex",
              width: `${(p.n / total) * 100}%`,
              background: p.fill,
              alignItems: "center",
              justifyContent: "center",
              color: p.dark ? "#ffffff" : OG.ink,
              fontSize: 24,
            }}
          >
            {p.n / total >= 0.12 ? pctLabel(p.n, total) : ""}
          </div>
        ))}
      </div>
      <div style={{ display: "flex", flexDirection: "column", gap: 14 }}>
        {shown.map((p) => (
          <Row key={p.label} gap={16}>
            <div style={{ display: "flex", width: 22, height: 22, background: p.fill, borderRadius: 3, border: `1px solid ${OG.border}` }} />
            <span style={{ display: "flex", width: 260, fontSize: 24, color: OG.ink }}>{p.label}</span>
            <span style={{ display: "flex", width: 120, justifyContent: "flex-end", fontSize: 24, color: OG.ink }}>{pctLabel(p.n, total)}</span>
            <span style={{ display: "flex", width: 150, justifyContent: "flex-end", fontSize: 24, color: OG.inkFaint }}>{groupNum(p.n)}</span>
          </Row>
        ))}
      </div>
    </div>
  );
}

// --- one body per stat --------------------------------------------------------

type Body = { sub: string; chart: ReactNode } | null;

function deploysBody(f: ApiFunnel): Body {
  const vol = f.volume ?? [];
  if (!vol.length) return null;
  // at most ~90 bars: merge neighbouring buckets
  const per = Math.max(1, Math.ceil(vol.length / 90));
  const bars: { deploys: number; upgrades: number }[] = [];
  for (let i = 0; i < vol.length; i += per) {
    const g = vol.slice(i, i + per);
    bars.push({
      deploys: g.reduce((a, b) => a + (b.deploys ?? b.count), 0),
      upgrades: g.reduce((a, b) => a + (b.upgrades ?? 0), 0),
    });
  }
  const max = Math.max(1, ...bars.map((b) => b.deploys + b.upgrades));
  const chartH = 250;
  const step = BODY_W / bars.length;
  const bw = Math.max(2, step * 0.72);
  return {
    sub: `${groupNum(f.raw)} programs · ${groupNum(f.deploys)} new · ${groupNum(f.upgrades)} upgrades`,
    chart: (
      <div style={{ display: "flex", flexDirection: "column", gap: 14, flex: 1, justifyContent: "flex-end" }}>
        <svg width={BODY_W} height={chartH} viewBox={`0 0 ${BODY_W} ${chartH}`}>
          {bars.map((b, i) => {
            const hd = (b.deploys / max) * chartH;
            const hu = (b.upgrades / max) * chartH;
            const x = i * step + (step - bw) / 2;
            return (
              <g key={i}>
                <rect x={x} y={chartH - hd} width={bw} height={hd} fill={OG.accent} />
                <rect x={x} y={chartH - hd - hu} width={bw} height={hu} fill="#4a71c9" />
              </g>
            );
          })}
        </svg>
        <Row gap={28}>
          <Row gap={10}>
            <div style={{ display: "flex", width: 20, height: 20, background: OG.accent }} />
            <span style={{ fontSize: 22, color: OG.inkSoft }}>new</span>
          </Row>
          <Row gap={10}>
            <div style={{ display: "flex", width: 20, height: 20, background: "#4a71c9" }} />
            <span style={{ fontSize: 22, color: OG.inkSoft }}>upgrades</span>
          </Row>
        </Row>
      </div>
    ),
  };
}

function frameworksBody(f: ApiFunnel): Body {
  const trend = (f.frameworkTrend ?? []).filter((t) => t.current > 0);
  const pts = f.frameworkSeries?.points ?? [];
  if (!trend.length || pts.length < 2) return null;
  const order = trend.map((t) => t.framework);
  for (const p of pts) for (const k of Object.keys(p.counts)) if (!order.includes(k)) order.push(k);
  const chartH = 230;
  const rows = pts
    .map((p) => {
      const n = order.reduce((a, k) => a + (p.counts[k] ?? 0), 0);
      return n ? order.map((k) => (p.counts[k] ?? 0) / n) : null;
    })
    .filter((r): r is number[] => r != null);
  if (rows.length < 2) return null;
  const x = (i: number) => (i / (rows.length - 1)) * BODY_W;
  const bands = order.map((k, j) => {
    const lo = rows.map((r) => r.slice(0, j).reduce((a, b) => a + b, 0));
    const hi = rows.map((r, i) => lo[i]! + r[j]!);
    const top = hi.map((v, i) => `${x(i).toFixed(1)},${(chartH - v * chartH).toFixed(1)}`);
    const bottom = lo.map((v, i) => `${x(i).toFixed(1)},${(chartH - v * chartH).toFixed(1)}`).reverse();
    return { k, points: [...top, ...bottom].join(" ") };
  });
  const total = trend.reduce((a, t) => a + t.current, 0);
  return {
    // the page's frameworks chart counts new programs that are still live
    sub: `${groupNum(total)} new programs still live`,
    chart: (
      <div style={{ display: "flex", flexDirection: "column", gap: 18, flex: 1, justifyContent: "flex-end" }}>
        <svg width={BODY_W} height={chartH} viewBox={`0 0 ${BODY_W} ${chartH}`}>
          {bands.map((b) => (
            <polygon key={b.k} points={b.points} fill={FW_FILL[b.k] ?? "#d4d4d4"} />
          ))}
        </svg>
        <div style={{ display: "flex", flexWrap: "wrap", rowGap: 10, columnGap: 34 }}>
          {trend.slice(0, 6).map((t) => (
            <Row key={t.framework} gap={10}>
              <div style={{ display: "flex", width: 20, height: 20, background: FW_FILL[t.framework] ?? "#d4d4d4" }} />
              <span style={{ fontSize: 22, color: OG.ink }}>{t.framework}</span>
              <span style={{ fontSize: 22, color: OG.inkFaint }}>{pctLabel(t.current, total)}</span>
            </Row>
          ))}
        </div>
      </div>
    ),
  };
}

function integrationsBody(f: ApiFunnel): Body {
  const rows = Object.entries(f.byIntegration ?? {})
    .sort((a, b) => b[1] - a[1])
    .slice(0, 7);
  if (!rows.length) return null;
  const max = rows[0]![1];
  return {
    sub: "known programs referenced in new deploys",
    chart: (
      <Meters>
        {rows.map(([k, n]) => (
          <Meter key={k} label={k} frac={n / max} value={groupNum(n)} labelW={300} valueW={120} />
        ))}
      </Meters>
    ),
  };
}

/** half of a share window, for "first 15 days vs last 15 days" */
const HALF: Record<string, string> = {
  "24h": "12 hours",
  "48h": "24 hours",
  "7d": "3.5 days",
  "30d": "15 days",
  "90d": "45 days",
  "1y": "6 months",
};

/** a share change in percentage points, written as the stats page writes it
 *  ("↑ 9pp"); blank when it barely moved */
function Change({ delta }: { delta: number | null }) {
  if (delta == null) return <div style={{ display: "flex", width: 84 }} />;
  const pts = Math.round(delta * 100);
  const moved = Math.abs(pts) >= 2;
  return (
    <div
      style={{
        display: "flex",
        width: 84,
        justifyContent: "flex-end",
        fontSize: 22,
        color: OG.accent,
        whiteSpace: "nowrap",
      }}
    >
      {moved ? `${pts > 0 ? "↑" : "↓"} ${Math.abs(pts)}pp` : ""}
    </div>
  );
}

function sbpfBody(f: ApiFunnel, window: string): Body {
  const rows = f.sbpfTrend ?? [];
  const versions = ["v3", "v2", "v1", "v0"];
  const read = rows.filter((t) => versions.includes(t.version)).reduce((a, t) => a + t.current, 0);
  if (!read) return null;
  const v0Upgrades = f.sbpfUpgrades?.v0 ?? 0;
  const hasChange = rows.some((t) => t.delta != null);
  const half = HALF[window];
  return {
    // the panel counts programs deployed or upgraded in the window that are
    // still live (funnel.ts excludes closed ones)
    sub: `${groupNum(read)} live programs${
      hasChange ? ` · change: ${half ? `first ${half} vs last ${half}` : "first half vs second half"}` : ""
    }`,
    chart: (
      <div style={{ display: "flex", flexDirection: "column", gap: 18 }}>
        <div style={{ display: "flex", flexDirection: "column", gap: 26 }}>
          {versions.map((v) => {
            const t = rows.find((r) => r.version === v);
            const n = t?.current ?? 0;
            return (
              <Row key={v}>
                <div style={{ display: "flex", width: 70, fontSize: 26, color: OG.ink }}>{v}</div>
                <div style={{ display: "flex", flex: 1, height: 22, background: SHADE.track, borderRadius: 3 }}>
                  <div
                    style={{
                      display: "flex",
                      width: `${(n / read) * 100}%`,
                      height: "100%",
                      background: SBPF_SHADE[v],
                      borderRadius: 3,
                    }}
                  />
                </div>
                {/* the figures sit together, tight, at the right end */}
                <div style={{ display: "flex", alignItems: "center", gap: 12, marginLeft: 8 }}>
                  {/* change first, then the figures: the stats page's order */}
                  {hasChange ? <Change delta={t?.delta ?? null} /> : null}
                  <div style={{ display: "flex", width: 76, justifyContent: "flex-end", fontSize: 28, color: OG.ink }}>
                    {n / read > 0 && n / read < 0.01 ? (Math.round((n / read) * 1000) / 10).toString() : Math.round((n / read) * 100)}%
                  </div>
                  <div style={{ display: "flex", width: 76, justifyContent: "flex-end", fontSize: 22, color: OG.inkFaint }}>
                    {groupNum(n)}
                  </div>
                </div>
              </Row>
            );
          })}
        </div>
        {v0Upgrades > 0 ? <Foot label="upgraded, still on v0" value={groupNum(v0Upgrades)} /> : null}
      </div>
    ),
  };
}

function machineBody(f: ApiFunnel): Body {
  const rows = (f.buildSetup?.machine ?? []).filter((r) => r.total > 0);
  if (!rows.length) return null;
  const total = rows.reduce((a, r) => a + r.total, 0);
  const label: Record<string, string> = { mac: "Mac", linux: "Linux", unknown: "unknown" };
  return {
    sub: "machine that compiled each program, from paths left in its bytes",
    chart: (
      <Meters>
        {rows.map((r) => (
          <Meter
            key={r.version}
            label={label[r.version] ?? r.version}
            labelW={170}
            frac={r.total / total}
            value={`${pctLabel(r.total, total)} · ${groupNum(r.total)}`}
            note={`${pctLabel(r.verified, r.total)} verified`}
            valueW={340}
          />
        ))}
      </Meters>
    ),
  };
}

function authorityBody(f: ApiFunnel): Body {
  const a = f.authority;
  if (!a) return null;
  return {
    sub: "who can change the code",
    chart: (
      <SplitBar
        parts={[
          { label: "immutable", n: a.immutable, fill: SHADE.s4, dark: true },
          { label: "multisig", n: a.multisig, fill: SHADE.s3, dark: true },
          { label: "program", n: a.program, fill: SHADE.s2 },
          { label: "single key", n: a.singleKey, fill: SHADE.s1 },
          { label: "not read", n: a.unread, fill: SHADE.track },
        ]}
      />
    ),
  };
}

function publishedBody(f: ApiFunnel): Body {
  const d = f.disclosure;
  if (!d?.total) return null;
  return {
    sub: `of ${groupNum(d.total)} programs deployed or upgraded`,
    chart: (
      <Meters>
        <Meter label="IDL" frac={d.idl / d.total} value={pctLabel(d.idl, d.total)} valueW={150} />
        <Meter label="security.txt" frac={d.securityTxt / d.total} value={pctLabel(d.securityTxt, d.total)} valueW={150} />
        <Meter label="source repo" frac={(d.withRepo ?? 0) / d.total} value={pctLabel(d.withRepo ?? 0, d.total)} valueW={150} />
      </Meters>
    ),
  };
}

function verifiedBody(f: ApiFunnel): Body {
  const d = f.disclosure;
  if (!d?.total) return null;
  return {
    sub: `of ${groupNum(d.total)} programs deployed or upgraded`,
    chart: (
      <div style={{ display: "flex", flexDirection: "column", gap: 24 }}>
        <Meter
          label="verified build"
          frac={d.verified / d.total}
          value={`${pctLabel(d.verified, d.total)} · ${groupNum(d.verified)}`}
          valueW={260}
        />
        <Foot label="lost verification" value={groupNum(f.lostVerification ?? 0)} />
      </div>
    ),
  };
}

function lifecycleBody(f: ApiFunnel): Body {
  const lc = f.lifecycle;
  if (!lc || lc.live + lc.closed === 0) return null;
  return {
    sub: `${groupNum(lc.live + lc.closed)} programs deployed`,
    chart: (
      <SplitBar
        parts={[
          { label: "still live", n: lc.live, fill: SHADE.track },
          { label: "closed", n: lc.closed, fill: SHADE.fill, dark: true },
        ]}
      />
    ),
  };
}

function upgradesBody(f: ApiFunnel): Body {
  const g = f.lifecycle?.upgradeGap;
  if (!g?.n) return null;
  return {
    sub: `${groupNum(g.n)} upgrades: time since the program's previous code change`,
    chart: (
      <div style={{ display: "flex", flexDirection: "column", gap: 18 }}>
        <Meters>
          {cumulative(g.buckets, ["1 day", "1 week", "30 days", "90 days"]).map((r) => (
            <Meter key={r.label} label={`within ${r.label}`} frac={r.frac} value={`${Math.round(r.frac * 1000) / 10}%`} valueW={130} />
          ))}
        </Meters>
        {g.median != null ? <Foot label="median time between upgrades" value={fmtDuration(g.median)} /> : null}
      </div>
    ),
  };
}

function lifespanBody(f: ApiFunnel): Body {
  const l = f.lifecycle?.lifespan;
  if (!l?.n) return null;
  return {
    sub: `${groupNum(l.n)} programs closed`,
    chart: (
      <div style={{ display: "flex", flexDirection: "column", gap: 18 }}>
        <Meters>
          {cumulative(l.buckets, ["1 hour", "1 day", "1 week", "30 days"]).map((r) => (
            <Meter key={r.label} label={`within ${r.label}`} frac={r.frac} value={`${Math.round(r.frac * 1000) / 10}%`} valueW={130} />
          ))}
        </Meters>
        {l.median != null ? <Foot label="median lifespan of closed programs" value={fmtDuration(l.median)} /> : null}
      </div>
    ),
  };
}

function clonesBody(f: ApiFunnel): Body {
  const c = f.churn;
  if (!c || !f.deploys) return null;
  return {
    sub: `of ${groupNum(f.deploys)} new programs`,
    chart: (
      <Meters>
        <Meter
          label="identical to known code"
          labelW={380}
          frac={c.redeploys / f.deploys}
          value={`${pctLabel(c.redeploys, f.deploys)} · ${groupNum(c.redeploys)}`}
          valueW={250}
        />
        <Meter
          label="Pump.fun clones"
          labelW={380}
          frac={c.pumpfun / f.deploys}
          value={`${pctLabel(c.pumpfun, f.deploys)} · ${groupNum(c.pumpfun)}`}
          valueW={250}
        />
      </Meters>
    ),
  };
}

const BODY: Record<string, (f: ApiFunnel, window: string) => Body> = {
  deploys: deploysBody,
  frameworks: frameworksBody,
  integrations: integrationsBody,
  sbpf: sbpfBody,
  "build-machine": machineBody,
  authority: authorityBody,
  published: publishedBody,
  verified: verifiedBody,
  lifecycle: lifecycleBody,
  upgrades: upgradesBody,
  clones: clonesBody,
  lifespan: lifespanBody,
};

// --- the card -----------------------------------------------------------------

function Card({ route, view, body }: { route: StatRoute; view: { window: string; network: string }; body: Body }) {
  return (
    <div style={{ width: "100%", height: "100%", display: "flex", padding: 48, background: OG.bg, fontFamily: "Plex Mono" }}>
      <div
        style={{
          display: "flex",
          flexDirection: "column",
          flex: 1,
          background: OG.card,
          border: `1px solid ${OG.border}`,
          borderRadius: 8,
          padding: "30px 52px 32px",
          gap: 6,
        }}
      >
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", color: OG.inkFaint, fontSize: 20, letterSpacing: 2 }}>
          <Row gap={12}>
            <svg width={26} height={26} viewBox="0 0 329 329">
              <path d={ORB_RING} fill={OG.accent} />
              <circle cx={MARK_CENTRE} cy={MARK_CENTRE} r={MARK_DOT_R} fill={OG.accent} />
            </svg>
            <span>ON RECORD</span>
          </Row>
          <span>
            {view.network.toUpperCase()} · {view.window === "all" ? "ALL TIME" : `LAST ${view.window.toUpperCase()}`}
          </span>
        </div>
        <div style={{ display: "flex", fontSize: 46, fontWeight: 600, letterSpacing: -1, color: OG.ink, marginTop: 4 }}>
          {route.title}
        </div>
        {body ? (
          // one column: Satori lays a fragment's children out as a row
          <div style={{ display: "flex", flexDirection: "column", flex: 1 }}>
            <div style={{ display: "flex", fontSize: 21, color: OG.inkSoft, marginBottom: 22 }}>{body.sub}</div>
            {body.chart}
          </div>
        ) : (
          <div style={{ display: "flex", fontSize: 26, color: OG.inkFaint }}>no data for this window</div>
        )}
      </div>
    </div>
  );
}

export async function GET(req: Request, { params }: { params: Promise<{ stat: string }> }) {
  const route = statRoute((await params).stat);
  if (!route) return new Response("not found", { status: 404 });
  const q = new URL(req.url).searchParams;
  const view = shareView({ window: q.get("window") ?? undefined, network: q.get("network") ?? undefined });

  const [fontRegular, fontSemiBold, funnel] = await Promise.all([
    loadOgFont("IBMPlexMono-Regular.ttf"),
    loadOgFont("IBMPlexMono-SemiBold.ttf"),
    fetchFunnel(view.window, view.network).catch(() => null),
  ]);
  // long windows need an API that says where its counts start, like the page
  const usable = funnel && (!["90d", "1y", "all"].includes(view.window) || funnel.statsFrom) ? funnel : null;
  const body = usable ? BODY[route.slug]!(usable, view.window) : null;

  const img = new ImageResponse(<Card route={route} view={view} body={body} />, {
    width: W,
    height: H,
    fonts: [
      { name: "Plex Mono", data: fontRegular, weight: 400, style: "normal" },
      { name: "Plex Mono", data: fontSemiBold, weight: 600, style: "normal" },
    ],
  });
  // an empty card (API down) must not stick at the edge for an hour
  img.headers.set(
    "Cache-Control",
    body ? "public, s-maxage=3600, stale-while-revalidate=86400" : "public, s-maxage=60",
  );
  return img;
}
