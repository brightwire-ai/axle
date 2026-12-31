import Link from 'next/link';
import { notFound } from 'next/navigation';
import { DecommissionPreviewView } from '@/components/hub/decommission-preview-view';
import { HubHeader, HubNotice } from '@/components/hub/hub-ui';
import { SLUG_RE } from '@/lib/hub/control-api';
import { loadDecommissionPreview } from '@/lib/hub/decommission-preview';
import { hubViewer, VIEWER_REQUIRED } from '@/lib/hub/gate';
import { hubReadOptions } from '@/lib/hub/human-token';

export const dynamic = 'force-dynamic';

/** Read-only spoke decommission preview (`/fleet/<slug>/decommission`, hub mode). */
export default async function DecommissionPreviewPage({
  params,
}: {
  params: Promise<{ slug: string }>;
}) {
  const { slug } = await params;
  if (typeof slug !== 'string' || !SLUG_RE.test(slug)) notFound();
  if (!(await hubViewer(`/fleet/${slug}/decommission`)))
    return <p role="alert">{VIEWER_REQUIRED}</p>;
  const result = await loadDecommissionPreview(slug, await hubReadOptions());
  return (
    <div className="space-y-8 py-6">
      <p className="text-sm">
        <Link href="/fleet" className="text-brand-purple underline">
          Fleet
        </Link>{' '}
        /{' '}
        <Link href={`/fleet/${slug}`} className="text-brand-purple underline">
          {slug}
        </Link>{' '}
        / Decommission preview
      </p>
      <HubHeader
        title={`Decommission preview (${slug})`}
        subtitle="Read-only dry run scoped to this hub. Nothing is deleted or retired."
      />
      {result.ok ? (
        <DecommissionPreviewView preview={result.data} />
      ) : (
        <HubNotice>{result.notice}</HubNotice>
      )}
    </div>
  );
}
