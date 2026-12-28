import type { HumanPrincipalState } from './human-session';
import { PLAIN } from './notices';

/**
 * Who may run a diagnostic from Pulse (HP18). Server-safe on purpose (as model-auth-gate.ts): pages compute it during
 * the server render and hand the client component a plain object. The route handler and the Control API check again.
 */
export interface DiagnosticGate {
  /** none: viewer (no action shown); disabled: admin whose hub sign-in is not usable now; enabled. */
  actions: 'none' | 'disabled' | 'enabled';
  reason?: string;
  signIn?: string;
}

export const DIAGNOSTIC_VIEWER_HINT = PLAIN.viewerDiagnostic.text;
export const DIAGNOSTIC_RETRY_HINT =
  'Your hub sign-in could not be refreshed just now; reload the page in a moment to run a diagnostic.';
export const DIAGNOSTIC_REAUTH_HINT =
  'A diagnostic runs as you, and your hub sign-in has ended. Sign in again to run one.';

export function diagnosticGate(
  caller: { admin: boolean; humanState: HumanPrincipalState },
  callbackPath = '/fleet',
): DiagnosticGate {
  if (!caller.admin) return { actions: 'none', reason: DIAGNOSTIC_VIEWER_HINT };
  if (caller.humanState === 'retry') return { actions: 'disabled', reason: DIAGNOSTIC_RETRY_HINT };
  if (caller.humanState !== 'active')
    return {
      actions: 'disabled',
      reason: DIAGNOSTIC_REAUTH_HINT,
      signIn: `/auth/signin?callbackUrl=${encodeURIComponent(callbackPath)}`,
    };
  return { actions: 'enabled' };
}

/** How long the browser polls a diagnostic's status before it stops and says so, and how often. */
export const POLL_SECONDS = 60;
export const POLL_INTERVAL_MS = 5_000;
export const DEFAULT_REASON = 'Run from Pulse';
