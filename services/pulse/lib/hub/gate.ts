import { headers } from 'next/headers';
import { notFound, redirect } from 'next/navigation';
import { auth } from '@/lib/auth';
import { isViewer, type PulseUser } from '@/lib/auth-types';
import { pulseMode } from '@/lib/modules';
import { hasSessionCookieHeader } from '@/lib/session-policy';

/** Build the sign-in redirect URL, routing through `/api/auth/session-expired` when a stale cookie must be cleared. */
export function signInRedirectPath(path: string, hasStaleCookie = false): string {
  const encoded = encodeURIComponent(path);
  return hasStaleCookie
    ? `/api/auth/session-expired?callbackUrl=${encoded}`
    : `/auth/signin?callbackUrl=${encoded}`;
}

async function requestHasSessionCookie(): Promise<boolean> {
  try {
    return hasSessionCookieHeader((await headers()).get('cookie'));
  } catch {
    return false;
  }
}

/** End an expired hub session cleanly (clearing any stale cookie before showing `/auth/signin`). */
export async function redirectExpiredHubSession(path: string): Promise<never> {
  redirect(signInRedirectPath(path, await requestHasSessionCookie()));
}

/**
 * Hub page gate (as HP00 Fleet): 404 outside hub mode, sign-in redirect without a session.
 * Returns false when the user lacks the viewer role; the page then renders its alert.
 */
export async function hubViewer(path: string): Promise<boolean> {
  if (pulseMode() !== 'hub') notFound();
  const user = (await auth())?.user as PulseUser | undefined;
  if (!user) await redirectExpiredHubSession(path);
  return isViewer(user);
}

export const VIEWER_REQUIRED = 'A Pulse viewer role is required to view this page.';
