import type { Metadata } from "next";
import type { ReactNode } from "react";
import Link from "next/link";
import { notFound } from "next/navigation";
import { BackToRadar } from "@/components/BackToRadar";
import { GitHubIcon, ProgramRow } from "@/components/ProgramRow";
import { SectionHeader } from "@/components/SectionHeader";
import { builderHref, fetchGithubAccount, type ApiGithubAccount, type BuilderRole } from "@/lib/api";
import { dayStamp, truncateAddress } from "@/lib/format";

// One GitHub account: every address linked to it both ways, and everything
// those addresses deployed or control. Reached from a deployer's name or the
// title of one of its addresses; no nav item.

export const dynamic = "force-dynamic";

export async function generateMetadata({ params }: { params: Promise<{ owner: string }> }): Promise<Metadata> {
  const { owner } = await params;
  return {
    title: `${decodeURIComponent(owner)} · builder`,
    description: "The Solana programs and addresses linked to this GitHub account.",
    robots: { index: false, follow: true },
  };
}

const ROLE: Partial<Record<BuilderRole, string>> = { deployed: "deployed by", controls: "controlled by", multisig: "controlled by" };

function Metric({ value, label }: { value: ReactNode; label: string }) {
  return (
    <div className="comp-metric">
      <span className="comp-metric-v">{value}</span>
      <span className="comp-metric-k">{label}</span>
    </div>
  );
}

function kindOf(a: ApiGithubAccount["addresses"][number]): string {
  if (a.vaultOf) return `vault of ${truncateAddress(a.vaultOf)}`;
  if (a.kind === "multisig") return a.threshold != null && a.members != null ? `multisig ${a.threshold} of ${a.members}` : "multisig";
  return a.kind === "pda" ? "program-controlled" : "wallet";
}

export default async function GithubAccountPage({ params }: { params: Promise<{ owner: string }> }) {
  const { owner } = await params;
  const a = await fetchGithubAccount(decodeURIComponent(owner));
  if (!a) notFound();

  const n = a.counts;

  return (
    <>
      <BackToRadar fallbackHref="/" />

      <div className="dossier-head">
        <div className="dossier-head-main">
          <div className="dossier-band-line">
            <span className="cluster-note">GitHub {a.type === "Organization" ? "organization" : "user"}</span>
          </div>
          <div className="dossier-title-row">
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img className="radar-favicon" src={`https://github.com/${a.login}.png?size=64`} alt="" width={28} height={28} style={{ width: 28, height: 28, borderRadius: 8 }} />
            <h1 className="dossier-title">{a.login}</h1>
          </div>
          <div className="dossier-sub">
            <span className="dossier-links">
              <a className="receipt-link builder-github" href={`https://github.com/${a.login}`} target="_blank" rel="noopener noreferrer">
                <GitHubIcon />
                {a.login}
              </a>
            </span>
          </div>
          {a.firstDeployAt ? (
            <div className="dossier-deployed">
              <span>first deploy</span>
              <span className="dossier-deployed-date">{dayStamp(a.firstDeployAt)}</span>
            </div>
          ) : null}
        </div>
      </div>

      <div className="comp-metrics builder-tiles">
        <Metric value={n.live} label={n.programs > n.live ? `live programs · ${n.programs} in all` : "live programs"} />
        <Metric value={`${n.linked}/${n.live}`} label="linked to a repo" />
        <Metric value={`${n.verified}/${n.live}`} label="verified build" />
        <Metric value={a.addresses.length} label={a.addresses.length === 1 ? "address" : "addresses"} />
      </div>

      {a.addresses.length ? (
        <div className="builder-wallets">
          <SectionHeader
            title="Addresses"
            info="Addresses behind a linked program where this is the only GitHub account matched, on more than half of the address's live programs. A match means the program names a repo on this account and that repo lists the same program address as its own."
          />
          <div className="facts-panel">
            {a.addresses.map((x) => (
              <div key={x.address} className="fact-row">
                <span className="fact-label">{kindOf(x)}</span>
                <span className="fact-value">
                  <Link className="receipt-link" prefetch={false} href={builderHref(x.address)}>
                    {truncateAddress(x.address)}
                  </Link>
                  <span className="cell-dim" title="live programs linked to a repo on this account">
                    {" "}
                    · {x.linked}/{x.of} linked
                  </span>
                </span>
              </div>
            ))}
          </div>
        </div>
      ) : null}

      <SectionHeader title="Programs" info="Programs linked to a repo on this account, and everything else the addresses above deployed or control. The GitHub mark shows which repo a program is linked to." />
      <ol className="radar-list">
        {a.programs.map((p) => (
          <li key={p.program.id}>
            <div className="builder-roles">
              {p.repo ? (
                <span className="builder-role">
                  <a className="builder-github" href={`https://github.com/${p.repo}`} target="_blank" rel="noopener noreferrer">
                    <GitHubIcon />
                    {p.repo.split("/")[1]}
                  </a>
                </span>
              ) : null}
              {p.by.flatMap(({ address, roles }) =>
                roles.map((r) => (
                  <span key={`${address}${r}`} className="builder-role">
                    {ROLE[r]}{" "}
                    <Link prefetch={false} href={builderHref(address)}>
                      {truncateAddress(address)}
                    </Link>
                  </span>
                )),
              )}
            </div>
            <ProgramRow program={p.program} />
          </li>
        ))}
      </ol>
    </>
  );
}
