import { NextResponse } from 'next/server';
import { safeSignInPath } from '@/lib/hub/model-auth-gate';
import { clearPulseSessionCookies } from '@/lib/session-policy';

export const dynamic = 'force-dynamic';

/**
 * Clear stale Auth.js session cookies when a server component or gate detects
 * an expired session (where response cookies cannot be mutated directly) and
 * send the user to `/auth/signin` with a validated relative `callbackUrl`.
 */
export async function GET(req: Request) {
  const url = new URL(req.url);
  const callbackUrl = safeSignInPath(url.searchParams.get('callbackUrl')) ?? '/';
  const base = (process.env.PULSE_PUBLIC_URL || process.env.AUTH_URL || url.origin).replace(
    /\/+$/,
    '',
  );
  const target = new URL(`${base}/auth/signin`);
  target.searchParams.set('callbackUrl', callbackUrl);
  const res = NextResponse.redirect(target, 302);
  res.headers.set('Cache-Control', 'no-store');
  clearPulseSessionCookies(res);
  return res;
}
