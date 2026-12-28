import { redirect } from 'next/navigation';
import { DashboardDocument } from '@/components/dashboards/v2/document';
import { Notice } from '@/components/shared/pulse-ui';
import { auth } from '@/lib/auth';
import type { PulseUser } from '@/lib/auth-types';
import { loadBrandAsync } from '@/lib/brand/remote';
import {
  consumeDashboardPreview,
  DASHBOARD_PREVIEW_PATH,
  previewMayProceed,
} from '@/lib/dashboard-preview';
import { dataMapToObject, resolveDocumentData } from '@/lib/dashboards/v2/resolve';

export const dynamic = 'force-dynamic';

/**
 * Read-only dashboard PR preview view: /dashboards/preview?token=<single-use>&theme=light|dark
 *
 * Consumes a pre-validated candidate `pulse.dashboard.v2` document from the Control API once,
 * independently re-validates it (refusing `embed`, `html-kiosk`, `visibility: "public"`, and v1),
 * resolves dataset queries server-side, and renders it before merge without mutating any bucket.
 */
export default async function DashboardPreviewPage({
  searchParams,
}: {
  searchParams: Promise<{ token?: string; theme?: string }>;
}) {
  if (process.env.FEATURE_DASHBOARDS !== 'true') redirect('/');
  const session = await auth();
  const user = session?.user as PulseUser | undefined;
  if (!user) redirect('/auth/signin');

  const gate = previewMayProceed(user, DASHBOARD_PREVIEW_PATH);
  if (!gate.ok) {
    return (
      <Notice
        role="alert"
        tone="error"
        what="Dashboard preview unavailable"
        notice={gate.error}
        className="mx-auto max-w-2xl"
      />
    );
  }

  const { token, theme } = await searchParams;
  const loaded = await consumeDashboardPreview(token);
  if (!loaded.ok) {
    return (
      <Notice
        role="alert"
        tone="warn"
        what="Dashboard preview refused"
        notice={loaded.error}
        className="mx-auto max-w-2xl"
      />
    );
  }

  const mode = theme === 'dark' || loaded.meta.theme === 'dark' ? 'dark' : 'light';
  const [data, brand] = await Promise.all([
    resolveDocumentData(loaded.doc, { user }),
    loadBrandAsync(),
  ]);
  const shortSha = loaded.meta.sha ? loaded.meta.sha.slice(0, 8) : null;
  const prLabel = typeof loaded.meta.pr === 'number' ? `PR #${loaded.meta.pr}` : 'Pre-merge commit';
  const banner = (
    <>
      <strong>Pull request preview</strong> (read-only, before merge): {prLabel}
      {shortSha ? ` · ${shortSha}` : ''}
      {loaded.meta.path ? ` · ${loaded.meta.path}` : ''}
    </>
  );

  return (
    <div className="space-y-6" data-testid="dashboard-pr-preview">
      <DashboardDocument
        doc={loaded.doc}
        data={dataMapToObject(data)}
        options={{ mode, brandPrimary: brand.cssVars['--color-brand-purple'], banner }}
      />
    </div>
  );
}
