import type { Metadata } from "next";
import { Suspense } from "react";
import { IBM_Plex_Mono, IBM_Plex_Sans } from "next/font/google";
import Link from "next/link";
import { Analytics } from "@vercel/analytics/next";
import { ArrivalTracker } from "@/components/ArrivalTracker";
import { ClusterBanner } from "@/components/ClusterBanner";
import { Footer } from "@/components/Footer";
import { Mark } from "@/components/Mark";
import { NavMenu } from "@/components/NavMenu";
import { NetworkToggle } from "@/components/NetworkToggle";
import { SearchBox } from "@/components/SearchBox";
import { SITE_URL } from "@/lib/site";
import "./globals.css";

const plexSans = IBM_Plex_Sans({
  subsets: ["latin"],
  weight: ["400", "500", "600", "700"],
  variable: "--font-plex-sans",
  display: "swap",
});
const plexMono = IBM_Plex_Mono({
  subsets: ["latin"],
  weight: ["400", "500", "600"],
  variable: "--font-plex-mono",
  display: "swap",
});

export const metadata: Metadata = {
  metadataBase: new URL(SITE_URL),
  title: {
    default: "On Record — a Solana program radar",
    template: "%s — On Record",
  },
  description:
    "On Record watches every program deployed or upgraded on Solana mainnet and shows what each one is, where its code came from, and whether it still matches its published source.",
  // og:site_name — Discord/Slack show this above the title; without it the card reads anonymous
  openGraph: { siteName: "On Record", type: "website" },
  // X defaults to the small "summary" tile, which showed a placeholder icon
  // instead of the card. Set here so every route inherits it, not just dossiers.
  twitter: { card: "summary_large_image" },
};

export default function RootLayout({
  children,
}: Readonly<{ children: React.ReactNode }>) {
  return (
    <html lang="en" className={`${plexSans.variable} ${plexMono.variable}`}>
      <body>
        <a className="skip-link" href="#main">
          Skip to the radar
        </a>

        <header className="topbar">
          <div className="topbar-inner">
            <Link className="wordmark" href="/about">
              <Mark size={20} />
              <span>on record</span>
            </Link>
            <SearchBox />
            <nav className="topnav" aria-label="Main">
              <NavMenu />
              {/* useSearchParams needs a Suspense boundary in a layout */}
              <Suspense fallback={null}>
                <NetworkToggle />
              </Suspense>
            </nav>
          </div>
        </header>

        {/* dims the page while the nav sheet is open; a sibling of the bar so it
            sits behind it, toggled by NavMenu via a body class */}
        <div className="navmenu-scrim" aria-hidden="true" />

        <Suspense fallback={null}>
          <ClusterBanner />
        </Suspense>

        <main className="page" id="main">
          {children}
        </main>

        <Footer />

        <Analytics />
        <ArrivalTracker />
      </body>
    </html>
  );
}
