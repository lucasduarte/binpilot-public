import type { NextConfig } from "next";

// Local single-user terminal: never framed, never leaks the URL, no MIME
// sniffing. Same set on pages, assets and API responses.
const securityHeaders = [
  { key: "X-Frame-Options", value: "DENY" },
  { key: "Content-Security-Policy", value: "frame-ancestors 'none'" },
  { key: "Referrer-Policy", value: "no-referrer" },
  { key: "X-Content-Type-Options", value: "nosniff" },
];
const config: NextConfig = {
  turbopack: { root: process.cwd() },
  poweredByHeader: false,
  async headers() {
    return [{ source: "/:path*", headers: securityHeaders }];
  },
  outputFileTracingExcludes: {
    // Include non-route entrypoints (instrumentation and next-server) as well.
    "**": [
      "./data/**/*",
      "./artifacts/**/*",
      "./.env*",
      "./**/wallet-vault.json",
    ],
  },
  serverExternalPackages: [
    // Native (the engine's Telegram PnL card): never bundled.
    "@napi-rs/canvas",
    "@meteora-ag/dlmm",
    "@meteora-ag/zap-sdk",
    "@solana/web3.js",
    "@solana/spl-token",
  ],
};
export default config;
