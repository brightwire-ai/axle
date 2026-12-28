import type { NextRequest, NextResponse } from 'next/server';
import type { PulseUser } from '@/lib/auth-types';
import { getConfig } from '@/lib/config';
import {
  STEPUP_COOKIE,
  type StepupCookie,
  sealStepup,
  stepupCookieOptions,
  unsealStepup,
} from '@/lib/website/stepup';

/** Canonical Pulse origin (redirect base, cookie Secure flag). */
export function pulseOrigin(): string {
  return (getConfig().tenant.publicUrl ?? process.env.AUTH_URL ?? '').replace(/\/+$/, '');
}

/** Same key material as the session (lib/auth.ts authSecret); the seal derives its own key from it. */
export function stepupSecret(): string | null {
  return process.env.PULSE_AUTH_SECRET || process.env.AUTH_SECRET || null;
}

/** The sealed step-up cookie of this request, only for this Pulse user. */
export function readStepup(req: NextRequest, user: PulseUser): StepupCookie | null {
  const secret = stepupSecret();
  if (!secret) return null;
  const c = unsealStepup(req.cookies.get(STEPUP_COOKIE)?.value, secret);
  if (!c || c.userId !== user.id) return null;
  return c;
}

export function writeStepup(res: NextResponse, c: StepupCookie): NextResponse {
  const secret = stepupSecret();
  if (!secret) throw new Error('PULSE_AUTH_SECRET is not set');
  res.cookies.set(
    STEPUP_COOKIE,
    sealStepup(c, secret),
    stepupCookieOptions(pulseOrigin(), (c.exp - Date.now()) / 1000),
  );
  return res;
}

export function clearStepup(res: NextResponse): NextResponse {
  res.cookies.set(STEPUP_COOKIE, '', stepupCookieOptions(pulseOrigin(), 0));
  return res;
}

export function confirmUrl(confirmationId: string, extra: Record<string, string> = {}): string {
  const q = new URLSearchParams({ c: confirmationId, ...extra });
  return `${pulseOrigin()}/website/publish/confirm?${q}`;
}

/**
 * Where the step-up flow returns: the publisher confirmation page, or for
 * website setup (WR17) the Website page with ?setup=signed-in | error-<code>.
 */
export function stepupReturnUrl(c: StepupCookie, error?: string): string {
  if (c.purpose === 'site-setup')
    return `${pulseOrigin()}/website?${new URLSearchParams({ setup: error ? `error-${error}` : 'signed-in' })}`;
  return confirmUrl(c.confirmationId, error ? { error } : {});
}
