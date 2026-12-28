import { buildPwaManifest } from '@/lib/pwa-manifest';

export const dynamic = 'force-dynamic';

/** Alias path kept for installers / layout metadata that request /site.webmanifest. */
export function GET() {
  const body = JSON.stringify(buildPwaManifest(), null, 2);
  return new Response(body, {
    status: 200,
    headers: {
      'Content-Type': 'application/manifest+json; charset=utf-8',
      'Cache-Control': 'no-store',
    },
  });
}
