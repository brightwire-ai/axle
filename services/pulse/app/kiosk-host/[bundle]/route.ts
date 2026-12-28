import type { NextRequest } from 'next/server';
import { serveKioskHostPage } from '@/lib/kiosk-standalone';

export const dynamic = 'force-dynamic';

/**
 * Standalone kiosk host page. Reachable publicly only as the middleware
 * rewrite of the trailing-slash /kiosk/<bundle>/ root (the edge.rewrites
 * shape); a direct hit requires a session because /kiosk-host is not a public
 * path. Explicit bundle files stay with the /kiosk/[...path] catch-all.
 */
export async function GET(_req: NextRequest, { params }: { params: Promise<{ bundle: string }> }) {
  const { bundle } = await params;
  return serveKioskHostPage(bundle);
}
