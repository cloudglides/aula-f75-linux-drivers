import type { NextConfig } from "next";

// AULA_STATIC_EXPORT=1 produces a fully static build in web/out/ for the
// desktop shell (desktop/). Unset, this is the normal server build, so
// `bun dev`, `bun run build` / `bun start` and the Vercel deploy are unchanged.
const staticExport = process.env.AULA_STATIC_EXPORT === "1";

const nextConfig: NextConfig = {
  reactCompiler: true,
  ...(staticExport && {
    output: "export",
    // next/image has no optimizer in a static export.
    images: { unoptimized: true },
  }),
};

export default nextConfig;
