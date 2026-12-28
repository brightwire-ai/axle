import type { NextConfig } from 'next';

const nextConfig: NextConfig = {
  output: 'standalone',
  // Edge rewrites (charts/axle-spoke edge.rewrites) land on the kiosk prefix with a trailing slash
  // (/kiosk/<bundle>/). Next's default trailing-slash redirect would 308 that to the no-slash form and the
  // edge would rewrite the redirect target a second time (live: tenant-b-shall / -> 404, 2026-10-07). Serve the
  // slash form instead; kiosk-paths.ts maps the trailing empty segment to index.html.
  skipTrailingSlashRedirect: true,
  // Kiosk bundle files are served from the tenant dashboards bucket through
  // app/kiosk/[...path]; the sandboxed iframe (opaque origin) needs CORS/CORP.
  async headers() {
    return [
      {
        source: '/kiosk/:path*',
        headers: [
          { key: 'Access-Control-Allow-Origin', value: '*' },
          { key: 'Cross-Origin-Resource-Policy', value: 'cross-origin' },
        ],
      },
      {
        source: '/(.*)',
        headers: [
          { key: 'X-Content-Type-Options', value: 'nosniff' },
          { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
          { key: 'X-Frame-Options', value: 'SAMEORIGIN' },
        ],
      },
    ];
  },
  // Native / non-bundleable server deps. DuckDB ships per-platform native
  // bindings via optional deps.
  serverExternalPackages: ['@duckdb/node-api', '@duckdb/node-bindings', 'jszip'],
};

export default nextConfig;
