import Link from 'next/link';
import { notFound } from 'next/navigation';
import { DiagnosticControl } from '@/components/hub/diagnostic-control';
import { HubHeader, HubNotice } from '@/components/hub/hub-ui';
import { ModelAuthView } from '@/components/hub/model-auth-view';
import { TenantDetailView } from '@/components/hub/tenant-detail-view';
import { getTenantLinks } from '@/lib/config';
import { resolveHubSlug } from '@/lib/hub/assistant';
import { SLUG_RE } from '@/lib/hub/control-api';
import { diagnosticGate } from '@/lib/hub/diagnostic-gate';
import { hubViewer, VIEWER_REQUIRED } from '@/lib/hub/gate';
import { hubCaller } from '@/lib/hub/human-token';
import { loadTenantModelAuth } from '@/lib/hub/model-auth';
import { modelAuthGate } from '@/lib/hub/model-auth-gate';
import { safeHref } from '@/lib/hub/queue';
import { loadTenantDetail } from '@/lib/hub/tenant-detail';
import { getServiceUrls, isSpokeDecommissionPreviewEnabled } from '@/lib/modules';

export const dynamic = 'force-dynamic';

/**
 * Tenant detail (`/fleet/<slug>`, hub mode only, viewer role). Under the `/fleet` hub prefix, so a spoke 404s it in
 * the middleware before this runs; hubViewer checks again. A slug that is not a Control API slug is a 404 too, before
 * any read.
 */
export default async function TenantDetailPage({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  if (typeof slug !== 'string' || !SLUG_RE.test(slug)) notFound();
  if (!(await hubViewer(`/fleet/${slug}`))) return <p role="alert">{VIEWER_REQUIRED}</p>;
  const hubSlug = resolveHubSlug();
  const caller = await hubCaller();
  const readOpts = caller.humanToken ? { humanToken: caller.humanToken } : {};
  const [result, modelAuth] = await Promise.all([
    loadTenantDetail(slug, readOpts),
    loadTenantModelAuth(slug, { ...readOpts, includeEmail: caller.admin, hubSlug }),
  ]);
  if (!result.found) notFound();
  const name = result.model.header.ok ? result.model.header.data.displayName : null;
  const authGate = modelAuthGate(caller, `/fleet/${slug}`);
  return (
    <div className="space-y-8 py-6">
      <p className="text-sm">
        <Link href="/fleet" className="text-brand-purple underline">
          Fleet
        </Link>{' '}
        / {slug} /{' '}
        <Link href={`/fleet/${slug}/specialists`} className="text-brand-purple underline">
          Specialists
        </Link>{' '}
        {caller.admin && isSpokeDecommissionPreviewEnabled() ? (
          <>
            {' '}
            /{' '}
            <Link href={`/fleet/${slug}/decommission`} className="text-brand-purple underline">
              Decommission preview
            </Link>
          </>
        ) : null}
      </p>
      <HubHeader
        title={name ? `${name} (${slug})` : slug}
        subtitle="Tenant detail from the Control API. No logs, ticket text or card titles."
      />
      {authGate.actions === 'disabled' && authGate.reason ? (
        <HubNotice>
          {authGate.reason}
          {authGate.signIn ? (
            <>
              {' '}
              <a href={authGate.signIn} className="font-semibold text-brand-purple underline">
                Sign in again
              </a>
            </>
          ) : null}
        </HubNotice>
      ) : null}
      <section aria-label="Diagnostic" className="space-y-3">
        <h2 className="text-xl font-semibold text-brand-purple">Diagnostic</h2>
        <p className="text-sm text-brand-ink-soft">
          A read-only health check run by the tenant&apos;s sidecar inside its gateway pod. Use it
          for a reported problem during the tenant&apos;s business hours.
        </p>
        <DiagnosticControl slug={slug} gate={diagnosticGate(caller, `/fleet/${slug}`)} />
      </section>
      <TenantDetailView
        model={result.model}
        argoBase={safeHref(getServiceUrls().argo)}
        tenantLinks={getTenantLinks()}
      />
      <section aria-label="Model sign-ins" className="space-y-3">
        <h2 className="text-xl font-semibold text-brand-purple">Model sign-ins</h2>
        <ModelAuthView
          rows={modelAuth.rows}
          gate={authGate}
          showTenant={false}
          showEmail={caller.admin}
          gatewayScope={slug === hubSlug ? 'hub' : 'spoke'}
        />
      </section>
    </div>
  );
}

export async function generateMetadata({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  return { title: `${SLUG_RE.test(slug) ? slug : 'Tenant'} · Fleet · Pulse` };
}
