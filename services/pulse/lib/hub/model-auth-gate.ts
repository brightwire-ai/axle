import type { HumanPrincipalState } from '@/lib/hub/human-session';

/**
 * Who may act on the Model sign-ins table (MS03). Server-safe on purpose: the hub pages compute the gate during the
 * server render, so this must not live in the "use client" view module (calling a client export from a Server
 * Component throws at render time).
 */
export interface ModelAuthGate {
  /** none: viewer (no action column); disabled: admin whose hub sign-in is not usable now; enabled. */
  actions: 'none' | 'disabled' | 'enabled';
  reason?: string;
  signIn?: string;
}

export const MODEL_AUTH_RETRY_HINT =
  'Your hub sign-in could not be refreshed just now; reload the page in a moment to use these actions.';
export const MODEL_AUTH_REAUTH_HINT =
  'Your hub sign-in has expired: sign in again to connect or change subscriptions.';

/**
 * Validates that a sign-in path from an API payload or gate is a safe relative path
 * (starts with `/`, not protocol-relative `//`, no backslashes, and no ASCII control characters).
 */
export function safeSignInPath(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  if (!value.startsWith('/') || value.startsWith('//') || value.includes('\\')) return null;
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return null;
  }
  return value;
}

export function modelAuthGate(
  caller: { admin: boolean; humanState: HumanPrincipalState },
  callbackPath = '/models',
): ModelAuthGate {
  if (!caller.admin) return { actions: 'none' };
  if (caller.humanState === 'retry') return { actions: 'disabled', reason: MODEL_AUTH_RETRY_HINT };
  if (caller.humanState !== 'active')
    return {
      actions: 'disabled',
      reason: MODEL_AUTH_REAUTH_HINT,
      signIn: `/auth/signin?callbackUrl=${encodeURIComponent(callbackPath)}`,
    };
  return { actions: 'enabled' };
}
