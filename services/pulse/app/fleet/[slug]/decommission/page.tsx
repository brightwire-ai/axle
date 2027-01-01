import Link from 'next/link';
import { notFound, redirect } from 'next/navigation';
import { ADMIN_REQUIRED, ADMIN_REQUIRED_DETAIL } from '@/components/hub/admin-view';
import { DecommissionPreviewView } from '@/components/hub/decommission-preview-view';
import { HubHeader, HubNotice } from '@/components/hub/hub-ui';
import { auth } from '@/lib/auth';
import { isAdmin, type PulseUser } from '@/lib/auth-types';
import { SLUG_RE } from '@/lib/hub/control-api';
import { loadDecommissionPreview } from '@/lib/hub/decommission-preview';
import { hubCaller } from '@/lib/hub/human-token';
import { isSpokeDecommissionPreviewEnabled, pulseMode } from '@/lib/modules';

export const dynamic = 'force-dynamic';

/** Read-only spoke decommission preview (`/fleet/<slug>/decommission`, hub admin, flag on). */
export default async function DecommissionPreviewPage({
  params,
}: {
  params: Promise<{ slug: string }>;
}) {
  const { slug } = await params;
  if (typeof slug !== 'string' || !SLUG_RE.test(slug)) notFound();
  if (pulseMode() !== 'hub' || !isSpokeDecommissionPreviewEnabled()) notFound();
  const user = (await auth())?.user as PulseUser | undefined;
  if (!user)
    redirect(`/auth/signin?callbackUrl=${encodeURIComponent(`/fleet/${slug}/decommission`)}`);
  if (!isAdmin(user)) {
    return (
      <p role="alert" title={ADMIN_REQUIRED_DETAIL}>
        {ADMIN_REQUIRED}
      </p>
    );
  }
  const caller = await hubCaller();
  const result = await loadDecommissionPreview(
    slug,
    caller.humanToken ? { humanToken: caller.humanToken } : {},
  );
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
