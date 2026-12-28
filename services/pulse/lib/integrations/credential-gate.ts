import 'server-only';
import { isAdmin, type PulseUser } from '@/lib/auth-types';
import { humanAccessFor } from '@/lib/human/token';
import { CREDENTIALS_VIEWER_NOTICE, type CredentialGate } from './credential-catalog';

export type { CredentialGate };

export const CREDENTIALS_SPOKE_ADMIN_NOTICE =
  'Entering credentials needs the spoke-admins group in this workspace. Ask a hub admin to add you.';
export const CREDENTIALS_REAUTH_NOTICE = 'Sign in again to enter credentials: saving runs as you.';
export const CREDENTIALS_RETRY_NOTICE =
  'Your sign-in could not be refreshed just now. Reload the page in a moment.';

/**
 * The gate for Admin -> Integrations credential forms (spoke mode). Enabled only for a Pulse admin in `spoke-admins`
 * whose session holds a usable token (lib/auth.ts captures it at sign-in for those roles only). A viewer, an operator
 * session or a Pulse admin outside `spoke-admins` gets a notice instead of a form.
 */
export async function credentialGate(user: PulseUser | undefined): Promise<CredentialGate> {
  if (!user || !isAdmin(user)) return { enabled: false, reason: CREDENTIALS_VIEWER_NOTICE };
  if (!user.roles?.includes('spoke-admin'))
    return { enabled: false, reason: CREDENTIALS_SPOKE_ADMIN_NOTICE };
  const access = await humanAccessFor('spoke');
  if (access.token) return { enabled: true };
  if (access.state === 'retry') return { enabled: false, reason: CREDENTIALS_RETRY_NOTICE };
  return {
    enabled: false,
    reason: CREDENTIALS_REAUTH_NOTICE,
    signIn: '/auth/signin?callbackUrl=%2Fadmin',
  };
}
