import { notFound, redirect } from 'next/navigation';
import { BuildAcceptanceView } from '@/components/build-acceptance-view';
import { auth } from '@/lib/auth';
import type { PulseUser } from '@/lib/auth-types';
import {
  decideBuildAcceptanceViewer,
  isValidBuildId,
  isValidCommitSha,
  normalizeBuildAcceptanceRecord,
} from '@/lib/build-acceptance';
import { getConfig } from '@/lib/config';
import { controlApi } from '@/lib/control-api';

export const dynamic = 'force-dynamic';

export const metadata = {
  title: 'Build acceptance · Pulse',
  description: 'Review build acceptance lines and record commit-bound requester acceptance.',
};

export default async function BuildAcceptancePage({
  params,
  searchParams,
}: {
  params: Promise<{ buildId: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { buildId } = await params;
  if (!isValidBuildId(buildId)) notFound();

  const session = await auth();
  const user = session?.user as PulseUser | undefined;
  if (!user) {
    redirect(`/auth/signin?callbackUrl=${encodeURIComponent(`/builds/${buildId}`)}`);
  }

  const sp = await searchParams;
  const rawSha =
    typeof sp.sha === 'string' ? sp.sha : typeof sp.commit === 'string' ? sp.commit : '';
  const currentCommitSha = isValidCommitSha(rawSha) ? rawSha.trim().toLowerCase() : '';
  const targetParam = typeof sp.target === 'string' ? sp.target.trim().slice(0, 64) : '';
  const requesterParam = typeof sp.requester === 'string' ? sp.requester.trim().slice(0, 254) : '';

  const cfg = getConfig();
  let acceptance = normalizeBuildAcceptanceRecord(null, {
    slug: cfg.tenant.slug,
    buildId,
  });
  if (cfg.controlApi.tokenPresent) {
    try {
      acceptance = await controlApi().getBuildAcceptance(buildId, {
        currentCommitSha: currentCommitSha || null,
      });
    } catch {
      // Render pending fallback state when Control API is temporarily unreachable.
    }
  }

  const effectiveRequester = acceptance.requester ?? requesterParam;
  const effectiveTarget = targetParam || acceptance.target || 'build';
  const effectiveSha = currentCommitSha || acceptance.voidedByCommit || acceptance.commitSha || '';
  const viewer = decideBuildAcceptanceViewer(user, effectiveRequester);

  return (
    <main className="mx-auto max-w-3xl space-y-6 p-6">
      <BuildAcceptanceView
        buildId={buildId}
        target={effectiveTarget}
        currentCommitSha={effectiveSha}
        requester={effectiveRequester}
        acceptanceLines={acceptance.acceptanceLines}
        initialAcceptance={acceptance}
        viewer={viewer}
      />
    </main>
  );
}
