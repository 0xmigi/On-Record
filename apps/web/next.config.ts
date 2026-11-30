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
};

export default nextConfig;
