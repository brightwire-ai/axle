import { redirect } from 'next/navigation';
import { Suspense } from 'react';
import { auth } from '@/lib/auth';
import { isAdmin, type PulseUser } from '@/lib/auth-types';
import { getConfig, issuerUrl } from '@/lib/config';
import { credentialGate } from '@/lib/integrations/credential-gate';
import { pulseMode } from '@/lib/modules';
import { ADMIN_TABS, AdminPanel } from './admin-panel';
import { HubAdminPage } from './hub-admin-page';

export const dynamic = 'force-dynamic';

export const metadata = {
  title: 'Admin · Pulse',
  description: 'Tenant status, audit stream and change requests (Control API).',
};

/**
 * Tenant admin console (PRD 22). Server wrapper: derives non-secret display
 * values from the runtime config; every action goes through /api/admin/*
 * which proxies the Control API with the tenant token.
 *
 * In hub mode (`PULSE_MODE=hub`) the same path renders the hub Admin page instead (./hub-admin-page.tsx); the
 * spoke branch below is untouched.
 */
export default async function AdminPage({
  searchParams,
}: {
  searchParams?: Promise<Record<string, string | string[] | undefined>>;
} = {}) {
  if (pulseMode() === 'hub')
    return HubAdminPage({ searchParams: searchParams ?? Promise.resolve({}) });
  const session = await auth();
  const user = session?.user as PulseUser | undefined;
  if (!user) redirect('/auth/signin?callbackUrl=%2Fadmin');
  const cfg = getConfig();
  const accountUrl = `${issuerUrl(cfg)}/account/`;
  // Integrations credential forms (spoke secret entry): state only, never the token.
  const gate = cfg.features.integrations ? await credentialGate(user) : undefined;

  const params = searchParams ? await searchParams : {};
  const rawTab = Array.isArray(params.tab) ? params.tab[0] : params.tab;
  const initialTab = ADMIN_TABS.find((t) => t === rawTab);

  return (
    <Suspense fallback={<div className="py-10 text-sm text-brand-muted">Loading admin…</div>}>
      <AdminPanel
        isAdmin={isAdmin(user)}
        tenant={{
          slug: cfg.tenant.slug,
          displayName: cfg.tenant.displayName,
          profile: cfg.tenant.profile,
        }}
        modules={cfg.modules}
        features={cfg.features}
        controlApiConfigured={cfg.controlApi.tokenPresent}
        accountUrl={accountUrl}
        credentialGate={gate}
        initialTab={initialTab}
      />
    </Suspense>
  );
}
