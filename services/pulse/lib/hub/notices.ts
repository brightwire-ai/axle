/**
 * Plain-language notices for the hub pages (HP18). Shared plain-notice translation lives in
 * lib/shared/notices.ts (#2299) and is re-exported here; hub-specific fixed hints and Today tile wording
 * stay in this module.
 */

import {
  type PlainNotice,
  plainNotice,
  SCOPE_WORDS,
  scopeWords,
  sectionNotice,
} from '@/lib/shared/notices';
import { NOT_CONFIGURED } from './control-api';

export { type PlainNotice, plainNotice, SCOPE_WORDS, scopeWords, sectionNotice };

/** Fixed plain hints shown on the hub pages (technical wording kept as the detail). */
export const PLAIN = {
  viewerDecision: {
    text: 'Decisions are for hub admins. Ask a hub admin if you need to decide requests.',
    detail: 'Pulse admin role: hub realm group hub-admins.',
  },
  adminRequired: {
    text: 'This page is for hub admins. Ask a hub admin to give you access, then sign out and in again.',
    detail: 'Hub realm group `hub-admins`.',
  },
  tokensNote: {
    text: 'Creating and revoking access tokens is not available to people yet.',
    detail: 'Control API `POST /api/tokens` is hub/hub-agent only.',
  },
  viewerDiagnostic: {
    text: 'Running a diagnostic is for hub admins.',
    detail: 'Pulse admin role: hub realm group hub-admins.',
  },
  identityConsoleMissing: {
    text: 'Keycloak hub console access is not granted for this account. Hub admin membership alone does not open Keycloak (that group includes automated responders). Ask a Keycloak administrator to grant least-privilege console roles to your named human account, then sign out and in again.',
    detail:
      'Keycloak AdminConsole.whoAmI returns 403 unless the signed-in account holds a hub realm-management client role (read-only: view-users, query-users, query-groups, view-realm; write: manage-users). Assign roles to a named human operator or a dedicated human-only group, never to hub-admins. Runbook: docs/runbooks/hub-pulse.md.',
  },
} as const satisfies Record<string, PlainNotice>;

/**
 * Today tile wording (lib/hub/today.ts): who can fix it matters more than which scope failed. A viewer reads with
 * the Pulse service token, an admin as themself.
 */
export function tileNotice(
  what: string,
  r: { status: number; notice: string },
  admin: boolean,
): string {
  if (r.notice === NOT_CONFIGURED)
    return `${what} unavailable — the hub Control API is not configured for Pulse.`;
  if (r.status === 401 || r.status === 403) {
    return admin
      ? `${what} unavailable — your hub sign-in was not accepted. Sign in again.`
      : `${what} unavailable — sign in as a hub admin.`;
  }
  if (r.status === 404) return `${what} unavailable — the Control API does not offer this yet.`;
  if (r.status === 0) return `${what} unavailable — the Control API did not answer.`;
  return `${what} unavailable right now (the Control API answered ${r.status}).`;
}
