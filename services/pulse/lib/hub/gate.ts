import { notFound, redirect } from 'next/navigation';
import { auth } from '@/lib/auth';
import { isViewer, type PulseUser } from '@/lib/auth-types';
import { pulseMode } from '@/lib/modules';

/**
 * Hub page gate (as HP00 Fleet): 404 outside hub mode, sign-in redirect without a session.
 * Returns false when the user lacks the viewer role; the page then renders its alert.
 */
export async function hubViewer(path: string): Promise<boolean> {
  if (pulseMode() !== 'hub') notFound();
  const user = (await auth())?.user as PulseUser | undefined;
  if (!user) redirect(`/auth/signin?callbackUrl=${encodeURIComponent(path)}`);
  return isViewer(user);
}

export const VIEWER_REQUIRED = 'A Pulse viewer role is required to view this page.';
