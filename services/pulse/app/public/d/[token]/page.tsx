import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { PublicShareTokenProvider } from '@/components/dashboards/public-share-context';
import { DashboardRenderer } from '@/components/dashboards/renderer';
import { getPublicDashboard, isValidShareToken } from '@/lib/dashboards/store';
import type { DashboardSpec } from '@/lib/dashboards/types';
import { isDashboardV2 } from '@/lib/dashboards/v2/types';

export const dynamic = 'force-dynamic';

export const metadata: Metadata = {
  robots: { index: false, follow: false, nocache: true },
};

export default async function PublicDashboardPage({
  params,
}: {
  params: Promise<{ token: string }>;
}) {
  if (process.env.FEATURE_PUBLIC_DASHBOARDS !== 'true') {
    notFound();
  }

  const { token } = await params;
  if (!isValidShareToken(token)) {
    notFound();
  }

  // biome-ignore lint/suspicious/noImplicitAnyLet: inferred any is existing; annotating changes types
  let dashboard;
  try {
    dashboard = await getPublicDashboard(token);
  } catch {
    notFound();
  }
  // biome-ignore lint/complexity/useOptionalChain: rewrite can change short-circuit behavior
  if (!dashboard || dashboard.visibility !== 'public') {
    notFound();
  }
  // Documents (v2) on the token-gated public path are Phase 2 (server-side
  // resolution must apply the publicSafe allowlist); not minted before then.
  if (isDashboardV2(dashboard)) {
    notFound();
  }
  const spec = dashboard as DashboardSpec;

  const kioskOnly = spec.panels.length === 1 && spec.panels[0]?.type === 'html-kiosk';

  return (
    <PublicShareTokenProvider token={token}>
      <div
        className={kioskOnly ? 'public-kiosk-root w-full max-w-none' : 'mx-auto w-full max-w-6xl'}
        data-kiosk={kioskOnly ? '1' : '0'}
      >
        {!kioskOnly ? (
          <h1 className="mb-6 text-2xl font-bold text-brand-ink">{spec.title}</h1>
        ) : null}
        <DashboardRenderer spec={spec} hideTitle />
      </div>
    </PublicShareTokenProvider>
  );
}
