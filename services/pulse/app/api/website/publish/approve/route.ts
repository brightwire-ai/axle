import type { NextRequest } from 'next/server';
import { decide } from '../_decide';

export const dynamic = 'force-dynamic';

/** Approve for production with the fresh step-up ID token (plan 2.3 publisher-approve). */
export function POST(req: NextRequest) {
  return decide(req, 'approve');
}
