import type { NextConfig } from "next";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

// local development only: use the repository's own model key (root .env), without copying it anywhere. Only this one value is read.
if (process.env.NODE_ENV === "development" && !process.env.ANTHROPIC_API_KEY) {
  try {
    const key = /^ANTHROPIC_API_KEY=["']?([^"'\n]+)/m.exec(readFileSync(new URL("../../.env", import.meta.url), "utf8"))?.[1];
    if (key) process.env.ANTHROPIC_API_KEY = key.trim();
  } catch { /* no root .env: the app says automatic reading isn't set up */ }
}

const config: NextConfig = {
  transpilePackages: ["@job-radar/core"],
  outputFileTracingRoot: fileURLToPath(new URL("../..", import.meta.url)),
  poweredByHeader: false,
  agentRules: false,
  // resume uploads go through a server action (files up to 4 MB)
  experimental: { serverActions: { bodySizeLimit: "4.5mb" } },
  outputFileTracingIncludes: { "/**": ["../../data/metros.yaml"] },
  // @job-radar/core is TypeScript source that imports with .js extensions
  webpack: (c) => {
    c.resolve.extensionAlias = { ".js": [".ts", ".tsx", ".js"] };
    return c;
  },
  async headers() {
    return [{ source: "/:path*", headers: [{ key: "X-Frame-Options", value: "DENY" }, { key: "Referrer-Policy", value: "same-origin" }, { key: "X-Content-Type-Options", value: "nosniff" }] }];
  },
};
export default config;
