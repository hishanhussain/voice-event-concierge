import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  /* config options here */
  cacheComponents: true,
  partialPrefetching: true,
  reactCompiler: true,
  // lib/tools reads these at runtime (lib/tools/data.ts); ship them with the chat route.
  outputFileTracingIncludes: {
    "/api/chat": ["./data/agenda.csv", "./data/exhibitors.csv", "./data/speakers.md"],
  },
  turbopack: {
    rules: {
      "*.css": {
        loaders: ["@tailwindcss/turbopack"],
        as: "*.css",
      },
    },
  },
};

export default nextConfig;
