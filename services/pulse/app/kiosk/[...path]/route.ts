import { type NextRequest, NextResponse } from 'next/server';
import { parseKioskPath, readKioskFile } from '@/lib/kiosk';
import { isDashboardsEnabled } from '@/lib/modules';

export const dynamic = 'force-dynamic';

/** Bundle files are public; CSP sandbox keeps a direct open off the Pulse origin. */
const BUNDLE_CSP = "sandbox allow-scripts; connect-src 'self'";

/**
 * Serves tenant kiosk bundle files from the tenant dashboards bucket
 * (kiosk/<bundleId>@<sha>/...). Public by design: every 200 carries a CSP
 * sandbox (allow-scripts; connect-src 'self') so a top-level open cannot run
 * as the Pulse origin with the viewer's session; the embedding iframe is also
 * sandboxed. Data reaches the bundle only through the parent's postMessage
 * bridge after dataset allow-listing. Content type comes from the file
 * extension allow-list, never from the object metadata.
 */
export async function GET(_req: NextRequest, { params }: { params: Promise<{ path: string[] }> }) {
  if (!isDashboardsEnabled()) return new NextResponse(null, { status: 404 });
  const { path } = await params;
  const ref = parseKioskPath(path);
  if (!ref) return NextResponse.json({ error: 'invalid kiosk path' }, { status: 400 });
  try {
    const hit = await readKioskFile(ref);
    if (!hit) return new NextResponse(null, { status: 404 });
    return new NextResponse(new Uint8Array(hit.body), {
      status: 200,
      headers: {
        'Content-Type': hit.contentType,
        // Pinned bundles are immutable; the unpinned form follows `current`.
        'Cache-Control': ref.sha ? 'public, max-age=31536000, immutable' : 'public, max-age=60',
        'Access-Control-Allow-Origin': '*',
        'Cross-Origin-Resource-Policy': 'cross-origin',
        'X-Content-Type-Options': 'nosniff',
        'X-Pulse-Kiosk-Sha': hit.sha,
        'Content-Security-Policy': BUNDLE_CSP,
      },
    });
  } catch (e) {
    const detail = e instanceof Error ? e.message : String(e);
    console.error(`kiosk read failed: ${detail}`);
    return NextResponse.json({ error: 'kiosk read failed' }, { status: 502 });
  }
}
