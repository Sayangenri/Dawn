import type { NextConfig } from "next";

const apiUrl = process.env.NEXT_PUBLIC_API_URL ?? "http://localhost:4100";
const apiWs = apiUrl.replace(/^http/, "ws");

// Report-only until it has been exercised against a live Privy login, since a wrong directive here
// would silently break sign-in. Promote it to Content-Security-Policy once the reports are clean.
const solanaRpc = process.env.NEXT_PUBLIC_SOLANA_RPC_URL || "https://api.mainnet-beta.solana.com";
const csp = [
  "default-src 'self'",
  "script-src 'self' 'unsafe-inline' https://challenges.cloudflare.com",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob: https:",
  "font-src 'self'",
  `connect-src 'self' ${apiUrl} ${apiWs} https://auth.privy.io wss://relay.walletconnect.com wss://relay.walletconnect.org https://explorer-api.walletconnect.com https://*.rpc.privy.systems https://mainnet.base.org ${solanaRpc} ${solanaRpc.replace(/^http/, "ws")}`,
  "frame-src https://auth.privy.io https://verify.walletconnect.com https://verify.walletconnect.org https://challenges.cloudflare.com",
  "child-src https://auth.privy.io https://verify.walletconnect.com https://verify.walletconnect.org",
  "worker-src 'self'",
  "manifest-src 'self'",
  "base-uri 'self'",
  "form-action 'self'",
  `frame-ancestors 'self' http://localhost:3100 ${process.env.NEXT_PUBLIC_APP_URL ?? "https://firstlight.onrender.com"} https://auth.privy.io`,
].join("; ");

const config: NextConfig = {
  // Dev server only: let the site open on 127.0.0.1 as well as localhost. Next blocks its dev-only
  // requests from any other host, which leaves the page blank. Has no effect on production builds.
  allowedDevOrigins: ["127.0.0.1"],
  transpilePackages: ["@firstlight/core"],
  poweredByHeader: false,
  async headers() {
    return [
      {
        source: "/:path*",
        headers: [
          { key: "X-Frame-Options", value: "DENY" },
          { key: "X-Content-Type-Options", value: "nosniff" },
          { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
          { key: "Permissions-Policy", value: "camera=(), microphone=(), geolocation=()" },
          { key: "Content-Security-Policy-Report-Only", value: csp },
        ],
      },
      {
        source: "/sw.js",
        headers: [
          { key: "Cache-Control", value: "no-cache, no-store, must-revalidate" },
          { key: "Service-Worker-Allowed", value: "/" },
        ],
      },
    ];
  },
};

export default config;
