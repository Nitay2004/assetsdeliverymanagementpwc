import path from "node:path";
import type { NextConfig } from "next";

const isDev = process.env.NODE_ENV !== "production";
// Only opt in when the deployment actually terminates TLS. On an HTTP origin
// (staging at http://10.199.206.100:8001) this directive makes the browser
// rewrite same-origin requests to https://, which breaks the Next Image
// optimiser and Server Action POSTs with ERR_SSL_PROTOCOL_ERROR.
const upgradeInsecureRequests = process.env.CSP_UPGRADE_INSECURE_REQUESTS === "true";

// Next.js injects inline bootstrap scripts and inline styles, so a nonce-based
// policy would need middleware plumbing. This policy still blocks third-party
// script origins, framing and object embeds, which is the main clickjacking /
// injection surface. 'unsafe-eval' is only needed by the dev runtime.
const contentSecurityPolicy = [
  "default-src 'self'",
  `script-src 'self' 'unsafe-inline'${isDev ? " 'unsafe-eval'" : ""}`,
  "style-src 'self' 'unsafe-inline'",
  // Only the login page's decorative background photos are fetched externally.
  // Allow that single image host; scripts/styles stay restricted to this origin.
  "img-src 'self' data: blob: https://images.unsplash.com",
  "font-src 'self' data:",
  "connect-src 'self' blob:",
  "worker-src 'self' blob:",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
  ...(upgradeInsecureRequests ? ["upgrade-insecure-requests"] : []),
].join("; ");

const securityHeaders = [
  { key: "Content-Security-Policy", value: contentSecurityPolicy },
  { key: "X-Frame-Options", value: "DENY" },
  { key: "X-Content-Type-Options", value: "nosniff" },
  { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
  { key: "Permissions-Policy", value: "camera=(), microphone=(), geolocation=()" },
  { key: "Strict-Transport-Security", value: "max-age=63072000; includeSubDomains; preload" },
];

const serverActionsAllowedOrigins = (process.env.SERVER_ACTIONS_ALLOWED_ORIGINS ?? "")
  .split(",")
  .map((origin) => origin.trim())
  .filter(Boolean);

const nextConfig: NextConfig = {
  output: "standalone",
  // The folder above this repo (PWC/PWC) carries its own package-lock.json.
  // Turbopack uses the nearest lockfile to guess the workspace root, so without
  // this it would pick that folder and then warn that the lockfile sits outside
  // the git repository. Pin the root to this project instead.
  turbopack: {
    root: path.resolve(__dirname),
  },
  ...(serverActionsAllowedOrigins.length > 0
    ? {
        experimental: {
          serverActions: {
            // Extra origins allowed for Server Action CSRF checks (comma-separated env).
            // Use for public IP/proxy access where Origin host differs from app Host.
            allowedOrigins: serverActionsAllowedOrigins,
          },
        },
      }
    : {}),
  async headers() {
    return [
      {
        source: "/(.*)",
        headers: securityHeaders,
      },
    ];
  },
};

export default nextConfig;
