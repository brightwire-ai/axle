import { notFound, redirect } from 'next/navigation';
import { ADMIN_REQUIRED, ADMIN_REQUIRED_DETAIL } from '@/components/hub/admin-view';
import { HubHeader } from '@/components/hub/hub-ui';
import { HubSecretsView } from '@/components/hub/secrets-view';
import { auth } from '@/lib/auth';
import { isAdmin, type PulseUser } from '@/lib/auth-types';
import { redirectExpiredHubSession } from '@/lib/hub/gate';
import { hubCaller } from '@/lib/hub/human-token';
import { ENTRY_REAUTH } from '@/lib/hub/secret-entry-copy';
import { loadHubSecrets, parseSecretFilters } from '@/lib/hub/secrets';
import { pulseMode } from '@/lib/modules';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'Secrets · Pulse' };

const SUBTITLE =
  'Secret names and their details across the platform and tenants, read as you. Values are never shown.';

/**
 * "Enter value" gate (secret entry, 2026-10-09): enabled while the admin's own hub sign-in is usable; otherwise shown
 * disabled with the reason. The token never leaves the server: the control posts to /api/hub/secrets/value.
 */
function entryGate(state: string): { enabled: boolean; reason?: string; signIn?: string } {
  if (state === 'active') return { enabled: true };
  if (state === 'retry')
    return {
      enabled: false,
      reason: 'The hub sign-in service did not answer just now. Reload the page in a moment.',
    };
  return {
    enabled: false,
    reason: ENTRY_REAUTH,
    signIn: '/auth/signin?callbackUrl=%2Fadmin%2Fsecrets',
  };
}

/**
 * Hub Secrets (card PULSE-SECRETS): hub mode only (404 on a spoke), Pulse admin role only (hub realm group
 * `hub-admins`). One Control API read, `GET /api/secrets?view=metadata`, as the signed-in admin; the Control API
 * audits it as `secrets.list`. Names and metadata only: no value is fetched, cached or rendered. `?request=<name>`
 * opens a prepared request for that name (text to hand to a hub agent); the page itself files nothing. Admins can
 * also enter a value (placeholders, missing integration credentials, names with no enabled version): write-only,
 * confirmed, through /api/hub/secrets/value and the Control API's POST /api/secrets/:name/value.
 */
export default async function HubSecretsPage({
  searchParams,
}: {
  searchParams?: Promise<Record<string, string | string[] | undefined>>;
} = {}) {
  if (pulseMode() !== 'hub') notFound();
  const user = (await auth())?.user as PulseUser | undefined;
  if (!user) redirect('/auth/signin?callbackUrl=%2Fadmin%2Fsecrets');
  if (!isAdmin(user)) {
    return (
      <div className="space-y-6 py-6">
        <HubHeader title="Secrets" subtitle={SUBTITLE} />
        <p role="alert" title={ADMIN_REQUIRED_DETAIL}>
          {ADMIN_REQUIRED}
        </p>
      </div>
    );
  }
  const { filters, errors, request } = parseSecretFilters((await searchParams) ?? {});
  const caller = await hubCaller();
  if (caller.admin && caller.humanState === 'reauth') {
    await redirectExpiredHubSession('/admin/secrets');
  }
  // The admin's token stays on the server; the view gets the allowlisted rows only.
  const model = await loadHubSecrets(
    filters,
    caller.humanToken ? { humanToken: caller.humanToken } : {},
  );
  const tenants = model.result.ok
    ? [
        ...new Set(
          model.result.data.rows.map((r) => r.tenant).filter((t): t is string => Boolean(t)),
        ),
      ].sort()
    : [];
  return (
    <div className="space-y-6 py-6">
      <HubHeader title="Secrets" subtitle={SUBTITLE}>
        <a href="/admin" className="text-sm font-semibold text-brand-purple underline">
          Back to Admin
        </a>
      </HubHeader>
      <HubSecretsView
        model={model}
        reauth={caller.humanState === 'reauth'}
        filterErrors={errors}
        request={request}
        entry={entryGate(caller.humanState)}
        tenants={tenants}
      />
    </div>
  );
}
