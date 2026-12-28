import type { NextRequest } from 'next/server';
import { decide } from '../_decide';

export const dynamic = 'force-dynamic';

/** Cancel a pending publish after the same step-up sign-in as withdraw. Nothing is published. */
export function POST(req: NextRequest) {
  return decide(req, 'cancel');
}
