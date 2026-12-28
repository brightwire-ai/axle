import type { NextRequest } from 'next/server';
import { decide } from '../_decide';

export const dynamic = 'force-dynamic';

/** Request changes: records the publisher's note on the request without publishing (plan 2.3 publisher-reject). */
export function POST(req: NextRequest) {
  return decide(req, 'reject');
}
