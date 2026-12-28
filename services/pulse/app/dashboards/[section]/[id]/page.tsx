import Link from 'next/link';
import { notFound, redirect } from 'next/navigation';
import { DashboardHeader } from '@/components/dashboards/dashboard-header';
import { DashboardRenderer } from '@/components/dashboards/renderer';
import { DashboardDocument } from '@/components/dashboards/v2/document';
import { auth } from '@/lib/auth';
import { isAdmin, type PulseUser } from '@/lib/auth-types';
import { loadBrandAsync } from '@/lib/brand/remote';
import { getDashboard } from '@/lib/dashboards/store';
import type { DashboardSpec } from '@/lib/dashboards/types';
import { convertV1ToV2 } from '@/lib/dashboards/v2/convert';
import { dataMapToObject, resolveDocumentData } from '@/lib/dashboards/v2/resolve';
import { isDashboardV2 } from '@/lib/dashboards/v2/types';
import { isDashboardsV2Enabled } from '@/lib/modules';

export const dynamic = 'force-dynamic';

/**
 * Single dashboard view: /dashboards/<section>/<id>?v=<shared|private>
 *
 * v1 grids render client-side (panels resolve their own data through the
 * query API). v2 documents render to HTML on the server from rows resolved
 * here. With featureFlags.dashboardsV2 on, `?render=v2` previews a v1 grid
 * through the converter without changing the stored document, and
 * `?theme=dark` selects the dark steps.
 */
export default async function DashboardView({
  params,
  searchParams,
}: {
  params: Promise<{ section: string; id: string }>;
  searchParams: Promise<{ v?: string; render?: string; theme?: string }>;
}) {
  if (process.env.FEATURE_DASHBOARDS !== 'true') redirect('/');
  const session = await auth();
  const user = session?.user as PulseUser | undefined;
  if (!user) redirect('/auth/signin');

  const { section, id } = await params;
  const { v, render, theme } = await searchParams;

  const visibility = v === 'private' ? 'private' : 'shared';
  const spec = await getDashboard(visibility, section, id, user.id);
  if (!spec) notFound();
  if (spec.visibility === 'private' && spec.owner !== user.id) {
    notFound();
  }

  // Internal view only loads shared|private paths; narrow for the header badge.
  const headerVisibility: 'shared' | 'private' =
    spec.visibility === 'private' ? 'private' : 'shared';

  const v2Enabled = isDashboardsV2Enabled();
  const isDoc = isDashboardV2(spec);
  const previewV2 = !isDoc && v2Enabled && render === 'v2';
  const mode = theme === 'dark' ? 'dark' : 'light';
  const here = `/dashboards/${section}/${id}?v=${visibility}`;

  const viewerOnly = user.viewerOnly === true;
  const linkPrefetch = viewerOnly ? false : undefined;

  let body: React.ReactNode;
  if (isDoc || previewV2) {
    const doc = isDoc ? spec : convertV1ToV2(spec as DashboardSpec);
    const [data, brand] = await Promise.all([resolveDocumentData(doc, { user }), loadBrandAsync()]);
    const banner = previewV2 ? (
      <>
        Preview of this dashboard as a <strong>document</strong> (converted from the stored v1 grid
        on the fly; nothing was changed).{' '}
        <Link href={here} prefetch={linkPrefetch} className="touch-target underline">
          Show the classic grid
        </Link>
        {' · '}
        <Link
          href={`${here}&render=v2&theme=${mode === 'dark' ? 'light' : 'dark'}`}
          prefetch={linkPrefetch}
          className="touch-target underline"
        >
          {mode === 'dark' ? 'Light' : 'Dark'} theme
        </Link>
      </>
    ) : (
      <>
        Dashboard document (pulse.dashboard.v2).{' '}
        <Link
          href={`${here}&theme=${mode === 'dark' ? 'light' : 'dark'}`}
          prefetch={linkPrefetch}
          className="touch-target underline"
        >
          {mode === 'dark' ? 'Light' : 'Dark'} theme
        </Link>
      </>
    );
    body = (
      <DashboardDocument
        doc={doc}
        data={dataMapToObject(data)}
        options={{ mode, brandPrimary: brand.cssVars['--color-brand-purple'], banner }}
      />
    );
  } else {
    body = (
      <>
        {v2Enabled ? (
          <p className="text-xs text-brand-muted">
            <Link
              href={`${here}&render=v2`}
              prefetch={linkPrefetch}
              className="touch-target font-medium text-brand-purple underline underline-offset-2"
            >
              Preview as a document
            </Link>{' '}
            (server-rendered HTML, converted from this grid; the stored dashboard is unchanged).
          </p>
        ) : null}
        <DashboardRenderer spec={spec as DashboardSpec} hideTitle />
      </>
    );
  }

  return (
    <div className="space-y-6">
      <DashboardHeader
        section={spec.section}
        id={spec.id}
        title={spec.title}
        visibility={headerVisibility}
        isAdmin={isAdmin(user)}
        viewerOnly={viewerOnly}
      />
      {body}
    </div>
  );
}
