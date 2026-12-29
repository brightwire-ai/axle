import { notFound, redirect } from 'next/navigation';
import { ADMIN_REQUIRED, ADMIN_REQUIRED_DETAIL } from '@/components/hub/admin-view';
import { ApprovalActionCard } from '@/components/hub/approval-action-card';
import { HubHeader, HubNotice } from '@/components/hub/hub-ui';
import { auth } from '@/lib/auth';
import { isAdmin, type PulseUser } from '@/lib/auth-types';
import { isValidApprovalId, loadApprovalById } from '@/lib/hub/approvals';
import { hubCaller } from '@/lib/hub/human-token';
import { pulseMode } from '@/lib/modules';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'Verified Approval · Hub Admin Assistant · Pulse' };

const SUBTITLE =
  'Review and decide an assistant action under your verified hub-admin session. Chat text never grants approval.';

/**
 * Hub-admin-only deep-link approval page for Hub Admin Assistant chat links (/assistant/approvals/[id], #70).
 * Solves Open WebUI's confined OIDC audience (PRD N13) by executing the approval strictly via Hub Pulse's
 * server-held verified hub-admin `control-api` OIDC token.
 */
export default async function AssistantApprovalDetailPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  if (pulseMode() !== 'hub') notFound();
  const { id } = await params;
  const safeCallback = isValidApprovalId(id) ? `/assistant/approvals/${id}` : '/assistant';
  const signInHref = `/auth/signin?callbackUrl=${encodeURIComponent(safeCallback)}`;

  const session = await auth();
  const user = session?.user as PulseUser | undefined;
  if (!user) redirect(signInHref);

  const operator =
    (session as { operator?: unknown } | null)?.operator === true || user.operator === true;
  const viewerOnly = user.viewerOnly === true;
  if (!isAdmin(user) || operator || viewerOnly) {
    return (
      <div className="space-y-6 py-6">
        <HubHeader title="Verified Approval" subtitle={SUBTITLE} />
        <p role="alert" title={ADMIN_REQUIRED_DETAIL}>
          {ADMIN_REQUIRED}
        </p>
      </div>
    );
  }

  if (!isValidApprovalId(id)) notFound();

  const caller = await hubCaller();
  const approverLabel = user.email ?? user.name ?? null;
  const approvalResult = caller.humanToken
    ? await loadApprovalById({ humanToken: caller.humanToken }, id)
    : null;

  return (
    <div className="space-y-6 py-6">
      <HubHeader title="Verified Approval" subtitle={SUBTITLE}>
        <div className="flex flex-wrap items-center gap-4 text-sm">
          <a href="/assistant" className="font-semibold text-brand-purple underline">
            ← Back to Assistant
          </a>
          <a href="/support" className="font-semibold text-brand-purple underline">
            Open Support
          </a>
        </div>
      </HubHeader>

      {!caller.humanToken ? (
        caller.humanState === 'retry' ? (
          <HubNotice role="status" tone="warn">
            Your hub sign-in could not be refreshed just now. Reload the page in a moment to review
            and decide this approval.
          </HubNotice>
        ) : (
          <HubNotice role="alert" tone="warn">
            Your hub admin sign-in has expired. Sign in again to review and decide this approval (no
            service-token fallback is used).{' '}
            <a href={signInHref} className="font-semibold text-brand-purple underline">
              Sign in again
            </a>
          </HubNotice>
        )
      ) : !approvalResult || !approvalResult.ok ? (
        approvalResult?.status === 404 ? (
          <HubNotice role="status" tone="neutral">
            Approval <code>{id}</code> was not found or is no longer available.
          </HubNotice>
        ) : (
          <HubNotice
            what="Approval"
            notice={approvalResult?.notice ?? 'Could not load approval details.'}
          />
        )
      ) : (
        <div className="max-w-2xl">
          <ApprovalActionCard
            approval={approvalResult.data}
            surface="pulse-chat"
            approverLabel={approverLabel}
            signInHref={signInHref}
          />
        </div>
      )}
    </div>
  );
}
