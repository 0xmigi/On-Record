import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // Local only: several dev servers run from this folder at once (one per
  // session), and sharing .next makes them overwrite each other's build.
  // NEXT_DIST_DIR gives one its own; unset everywhere else, Vercel included.
  ...(process.env.NEXT_DIST_DIR ? { distDir: process.env.NEXT_DIST_DIR } : {}),
  // the og share card reads its fonts off disk at runtime — trace them into
  // the deployed function (path resolution isn't statically analyzable)
  outputFileTracingIncludes: {
    "/p/[id]/opengraph-image": ["./assets/og/*.ttf"],
  },
  // One site for search engines: the old domain sends every page to the same
  // path (query string and ?ref tag included) on solanaprograms.dev
  // (lib/site.ts). /api stays on both, because the ingest service still calls
  // /api/revalidate on the old domain.
  async redirects() {
    return [
      {
        source: "/:path((?!api/).*)",
        has: [{ type: "host", value: "on-record.azuolas.xyz" }],
        destination: "https://solanaprograms.dev/:path",
        permanent: true,
      },
    ];
  },
};

export default nextConfig;
