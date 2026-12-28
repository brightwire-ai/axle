import { notFound, redirect } from 'next/navigation';
import { auth } from '@/lib/auth';
import { isAdmin, type PulseUser } from '@/lib/auth-types';
import { hubClient } from '@/lib/hub/control-api';
import { getHumanAccess } from '@/lib/hub/human-token';
import { pulseMode } from '@/lib/modules';
import { ObserverConsentView } from './observer-consent-view';

export const dynamic = 'force-dynamic';

function parseHttpsCallback(raw: string | undefined): { url: string; origin: string } | null {
  try {
    const u = new URL(String(raw ?? '').trim());
    if (u.protocol !== 'https:' || u.username || u.password) return null;
    return { url: u.toString(), origin: u.origin };
  } catch {
    return null;
  }
}

export default async function ObserverConsentPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  if (pulseMode() !== 'hub') notFound();
  const session = await auth();
  const user = session?.user as PulseUser | undefined;
  if (!user) redirect('/auth/signin?callbackUrl=%2Fadmin%2Fobserver-consent');
  if (!isAdmin(user)) {
    return (
      <main className="mx-auto max-w-xl px-4 py-10">
        <p className="rounded-lg border border-red-300 bg-red-50 p-4 text-sm text-red-700">
          Only signed-in Hub Admins can authorize Axle Observer access.
        </p>
      </main>
    );
  }
  const sp = await searchParams;
  const rawCallback = typeof sp.consumer_callback === 'string' ? sp.consumer_callback : '';
  const state = typeof sp.state === 'string' ? sp.state.trim() : '';
  const initialLabel = typeof sp.label === 'string' ? sp.label.trim().slice(0, 80) : '';
  const rawScopes = typeof sp.scopes === 'string' ? sp.scopes : '';
  const requestedScopes = rawScopes
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

  const callback = parseHttpsCallback(rawCallback);
  if (!callback || !/^[A-Za-z0-9._-]{8,128}$/.test(state)) {
    return (
      <main className="mx-auto max-w-xl px-4 py-10">
        <p className="rounded-lg border border-red-300 bg-red-50 p-4 text-sm text-red-700">
          Invalid observer consent request: missing a valid HTTPS callback URL or state token.
        </p>
      </main>
    );
  }

  const access = await getHumanAccess();
  const meta = await hubClient({ humanToken: access.token }).read<{
    handoffEnabled?: boolean;
    deploymentTier?: 'production' | 'testbed';
    testbedVerifyEnabled?: boolean;
    allowWorkflowDispatch?: boolean;
    allowRepoWrites?: boolean;
  }>('/api/observer-tokens');

  return (
    <ObserverConsentView
      consumerCallback={callback.url}
      consumerOrigin={callback.origin}
      state={state}
      initialLabel={initialLabel}
      requestedScopes={requestedScopes}
      deploymentTier={meta.ok && meta.data.deploymentTier === 'testbed' ? 'testbed' : 'production'}
      testbedVerifyEnabled={Boolean(meta.ok && meta.data.testbedVerifyEnabled)}
      allowWorkflowDispatch={Boolean(meta.ok && meta.data.allowWorkflowDispatch)}
      allowRepoWrites={Boolean(meta.ok && meta.data.allowRepoWrites)}
      handoffEnabled={Boolean(meta.ok && meta.data.handoffEnabled)}
      error={meta.ok ? null : meta.notice}
    />
  );
}
