import type { NextRequest } from 'next/server';
import { handleKioskBridgePost } from '@/lib/kiosk-standalone';

export const dynamic = 'force-dynamic';

/**
 * Dataset batch bridge for the standalone kiosk host page. Reachable publicly
 * only as the middleware rewrite of POST /kiosk/<bundle>/api/batch; a direct
 * hit requires a session because /kiosk-api is not a public path.
 */
export async function POST(req: NextRequest, { params }: { params: Promise<{ bundle: string }> }) {
  const { bundle } = await params;
  return handleKioskBridgePost(req, bundle);
}
