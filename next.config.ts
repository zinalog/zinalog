import type { NextConfig } from "next";

const securityHeaders = [
  {
    key: "X-Content-Type-Options",
    value: "nosniff",
  },
  {
    key: "X-Frame-Options",
    value: "DENY",
  },
  {
    key: "Referrer-Policy",
    value: "strict-origin-when-cross-origin",
  },
  {
    key: "Permissions-Policy",
    value: "camera=(), microphone=(), geolocation=()",
  },
];

// proxy.ts runs on every /api request, so Next buffers request bodies with a
// 10 MB default cap. Backup restores upload the whole database, so raise it
// to the restore limit (plus room for multipart framing).
const backupMaxUploadMb =
  Number.parseInt(process.env.BACKUP_MAX_UPLOAD_MB ?? "", 10) || 512;

const nextConfig: NextConfig = {
  output: "standalone",
  experimental: {
    proxyClientMaxBodySize: `${backupMaxUploadMb + 1}mb`,
  },
  turbopack: {},
  images: {
    qualities: [75, 95],
  },
  async headers() {
    return [
      {
        source: "/(.*)",
        headers: securityHeaders,
      },
      {
        // Keep authenticated pages out of the browser's HTTP cache and
        // back/forward cache, so hitting "back" after a session ends
        // (logout, expiry) can't render a stale page without the server
        // re-checking auth and redirecting to /login.
        source: "/dashboard/:path*",
        headers: [
          {
            key: "Cache-Control",
            value: "no-store, must-revalidate",
          },
        ],
      },
    ];
  },
};

export default nextConfig;
