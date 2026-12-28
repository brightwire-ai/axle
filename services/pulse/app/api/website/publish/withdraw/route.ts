import type { NextRequest } from 'next/server';
import { decide } from '../_decide';

export const dynamic = 'force-dynamic';

/**
 * Withdraw a waiting request (rollout RO01): the publisher closes a request that a newer preview or build
 * superseded, after the same step-up sign-in as approve; nothing is published (Control API publisher-withdraw).
 */
export function POST(req: NextRequest) {
  return decide(req, 'withdraw');
}
