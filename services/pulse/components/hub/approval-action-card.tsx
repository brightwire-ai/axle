'use client';

import { useEffect, useRef, useState } from 'react';
import {
  type ApprovalDecisionAction,
  type ApprovalDecisionOutcome,
  type ApprovalDetail,
  type ApprovalPreviewData,
  type ApprovalSurface,
  formatExpiryCountdown,
  isApprovalExpired,
  type PendingApprovalItem,
  requiresTwoStepConfirmation,
  riskTierLabel,
  riskTierTone,
} from '@/lib/hub/approvals-model';
import { safeSignInPath } from '@/lib/hub/model-auth-gate';
import { StateBadge } from './hub-ui';

/**
 * Shared verified approval card/button (#95 Support one-click & #70 HAA in-chat approvals).
 *
 * Binds strictly to the server-verified hub-admin OIDC session via Pulse BFF
 * `POST /api/hub/approvals/:id/decision`. Never imports token/server modules (only types + pure
 * `approvals-model` helpers) and never accepts chat text as approval authority.
 *
 * - Low / medium risk (`requiresConfirmationStep === false`): 1-click Approve / Reject.
 * - High / human-only risk (or `requiresConfirmationStep === true`): 2-step ConfirmationStore
 *   preview -> explicit Confirm dialog -> approve.
 * - Handles `409` duplicate/drift and `410` expired cleanly without retrying.
 */

export interface ApprovalActionCardProps {
  approval: PendingApprovalItem | ApprovalDetail;
  surface: ApprovalSurface;
  disabled?: boolean;
  disabledReason?: string;
  signInHref?: string;
  approverLabel?: string | null;
  compact?: boolean;
  onBusyChange?: (busy: boolean) => void;
  onResolved?: (outcome: ApprovalDecisionOutcome) => void;
}

type CardState =
  | { at: 'idle' }
  | { at: 'busy'; action: ApprovalDecisionAction }
  | { at: 'preview'; preview: ApprovalPreviewData }
  | { at: 'done'; outcome: ApprovalDecisionOutcome }
  | {
      at: 'error';
      status: number;
      code?: string;
      message: string;
      signIn?: string | null;
      locked?: boolean;
    };

const btnBase =
  'touch-target min-h-9 rounded-lg border px-3 py-1 text-xs font-semibold transition disabled:cursor-not-allowed disabled:opacity-50';

function isDetail(a: PendingApprovalItem | ApprovalDetail): a is ApprovalDetail {
  return 'effect' in a || 'auditId' in a || 'decidedBy' in a;
}

function formatTimeUtc(ms: number): string {
  return `${new Date(ms).toISOString().slice(11, 16)} UTC`;
}

function formatResumeText(outcome: ApprovalDecisionOutcome): string {
  if (outcome.status === 'rejected') return 'Action rejected; waiting turn will not execute it.';
  if (outcome.resume.triggered) {
    const target = outcome.resume.target ? ` (${outcome.resume.target})` : '';
    const event = outcome.resume.eventId ? ` · event ${outcome.resume.eventId}` : '';
    return `Auto-resume triggered${target}${event}`;
  }
  return 'Approval recorded; waiting workflow notified.';
}

async function postDecision(
  approvalId: string,
  body: Record<string, unknown>,
): Promise<
  | { ok: true; data: unknown }
  | { ok: false; status: number; code?: string; message: string; signIn?: string | null }
> {
  try {
    const res = await fetch(`/api/hub/approvals/${encodeURIComponent(approvalId)}/decision`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      cache: 'no-store',
      body: JSON.stringify(body),
    });
    const json = (await res.json().catch(() => null)) as {
      error?: string;
      code?: string;
      signInPath?: string;
    } | null;
    if (!res.ok) {
      return {
        ok: false,
        status: res.status,
        code: typeof json?.code === 'string' ? json.code : undefined,
        message: json?.error ?? `Pulse returned ${res.status}.`,
        signIn: safeSignInPath(json?.signInPath),
      };
    }
    return { ok: true, data: json };
  } catch {
    return {
      ok: false,
      status: 0,
      message: 'Pulse did not answer. Nothing was recorded; refresh before retrying.',
    };
  }
}

export function ApprovalActionCard({
  approval,
  surface,
  disabled = false,
  disabledReason,
  signInHref,
  approverLabel,
  compact = false,
  onBusyChange,
  onResolved,
}: ApprovalActionCardProps) {
  const [state, setState] = useState<CardState>({ at: 'idle' });
  const [note, setNote] = useState('');
  const confirmHeadingRef = useRef<HTMLParagraphElement>(null);

  const twoStep = requiresTwoStepConfirmation(approval.riskTier, approval.requiresConfirmationStep);
  const expiry = formatExpiryCountdown(approval.expiresAt);
  const alreadyDecided = approval.status === 'approved' || approval.status === 'rejected';
  const expired = approval.status === 'expired' || isApprovalExpired(approval.expiresAt);

  const isBusy = state.at === 'busy' || state.at === 'preview';
  useEffect(() => {
    if (!isBusy) return;
    onBusyChange?.(true);
    return () => {
      onBusyChange?.(false);
    };
  }, [isBusy, onBusyChange]);

  useEffect(() => {
    if (state.at === 'preview') confirmHeadingRef.current?.focus();
  }, [state.at]);

  const handleError = (res: {
    status: number;
    code?: string;
    message: string;
    signIn?: string | null;
  }) => {
    const locked = res.status === 409 || res.status === 410;
    setState({
      at: 'error',
      status: res.status,
      code: res.code,
      message: res.message,
      signIn: res.signIn,
      locked,
    });
  };

  const handleApproveClick = async () => {
    if (disabled || alreadyDecided || expired) return;
    if (twoStep) {
      setState({ at: 'busy', action: 'approve' });
      const res = await postDecision(approval.approvalId, {
        step: 'preview',
        action: 'approve',
        surface,
        payloadHash: approval.payloadHash,
      });
      if (!res.ok) {
        handleError(res);
        return;
      }
      setState({ at: 'preview', preview: res.data as ApprovalPreviewData });
      return;
    }

    setState({ at: 'busy', action: 'approve' });
    const res = await postDecision(approval.approvalId, {
      step: 'approve',
      action: 'approve',
      surface,
      payloadHash: approval.payloadHash,
    });
    if (!res.ok) {
      handleError(res);
      return;
    }
    const outcome = res.data as ApprovalDecisionOutcome;
    setState({ at: 'done', outcome });
    onResolved?.(outcome);
  };

  const handleRejectClick = async () => {
    if (disabled || alreadyDecided || expired) return;
    setState({ at: 'busy', action: 'reject' });
    const res = await postDecision(approval.approvalId, {
      step: 'reject',
      action: 'reject',
      surface,
      payloadHash: approval.payloadHash,
    });
    if (!res.ok) {
      handleError(res);
      return;
    }
    const outcome = res.data as ApprovalDecisionOutcome;
    setState({ at: 'done', outcome });
    onResolved?.(outcome);
  };

  const handleConfirm = async (preview: ApprovalPreviewData) => {
    setState({ at: 'busy', action: preview.action });
    const res = await postDecision(approval.approvalId, {
      step: 'confirm',
      action: preview.action,
      surface,
      payloadHash: preview.payloadHash,
      confirmationId: preview.confirmationId,
      ...(note.trim() ? { note: note.trim().slice(0, 1000) } : {}),
    });
    if (!res.ok) {
      handleError(res);
      return;
    }
    const outcome = res.data as ApprovalDecisionOutcome;
    setState({ at: 'done', outcome });
    onResolved?.(outcome);
  };

  const detail = isDetail(approval) ? approval : null;
  const safeDisabledSignIn = safeSignInPath(signInHref);
  const scopeParts = [
    approval.scope.tenant ? `tenant: ${approval.scope.tenant}` : null,
    approval.scope.resource ? `resource: ${approval.scope.resource}` : null,
    approval.scope.target ? `target: ${approval.scope.target}` : null,
  ].filter((x): x is string => Boolean(x));

  const cardCls = compact
    ? 'space-y-2 rounded-lg border border-brand-border bg-brand-surface p-2.5 text-xs'
    : 'space-y-3 rounded-xl border border-brand-border bg-brand-surface p-4 text-sm shadow-[var(--shadow-brand-sm)]';

  return (
    <div
      data-testid={`approval-card-${approval.approvalId}`}
      data-risk-tier={approval.riskTier}
      className={cardCls}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-1.5">
          <StateBadge
            label={riskTierLabel(approval.riskTier)}
            tone={riskTierTone(approval.riskTier)}
          />
          {approval.tierCode ? (
            <code className="rounded bg-brand-surface-soft px-1.5 py-0.5 text-[11px] font-semibold text-brand-ink">
              {approval.tierCode}
            </code>
          ) : null}
          <code className="font-mono text-xs font-semibold text-brand-purple">
            {approval.action}
          </code>
        </div>
        <span
          data-testid="approval-expiry"
          className={
            expired
              ? 'text-xs font-semibold text-[var(--color-status-down-fg)]'
              : 'text-xs text-brand-ink-soft'
          }
        >
          {expiry.label}
        </span>
      </div>

      <p className={compact ? 'text-xs text-brand-ink' : 'text-sm text-brand-ink'}>
        {approval.summary}
      </p>

      {scopeParts.length > 0 ? (
        <p className="text-xs text-brand-ink-soft" data-testid="approval-scope">
          Scope: {scopeParts.join(' · ')}
        </p>
      ) : null}

      {!compact && (approval.requestId || approval.cardId || approval.planId || approval.turnId) ? (
        <dl className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-brand-ink-soft">
          {approval.requestId ? (
            <div>
              <dt className="inline font-semibold text-brand-ink">Ticket: </dt>
              <dd className="inline font-mono">{approval.requestId}</dd>
            </div>
          ) : null}
          {approval.cardId ? (
            <div>
              <dt className="inline font-semibold text-brand-ink">Card: </dt>
              <dd className="inline font-mono">{approval.cardId}</dd>
            </div>
          ) : null}
          {approval.planId ? (
            <div>
              <dt className="inline font-semibold text-brand-ink">Plan: </dt>
              <dd className="inline font-mono">{approval.planId}</dd>
            </div>
          ) : null}
          {approval.turnId ? (
            <div>
              <dt className="inline font-semibold text-brand-ink">Turn: </dt>
              <dd className="inline font-mono">{approval.turnId}</dd>
            </div>
          ) : null}
        </dl>
      ) : null}

      {!compact && detail?.effect ? (
        <p className="text-xs text-brand-ink-soft">
          <strong className="text-brand-ink">Effect:</strong> {detail.effect}
        </p>
      ) : null}
      {!compact && detail?.rollback ? (
        <p className="text-xs text-brand-ink-soft">
          <strong className="text-brand-ink">Rollback:</strong> {detail.rollback}
        </p>
      ) : null}

      <p className="text-[11px] text-brand-ink-soft" data-testid="verified-approver-notice">
        Verified hub-admin session
        {approverLabel ? ` (${approverLabel})` : ''} · audited · chat text never approves actions.
      </p>

      {alreadyDecided ? (
        <div
          role="status"
          data-testid="approval-already-decided"
          className="rounded-lg border border-brand-border bg-brand-surface-soft p-2.5 text-xs text-brand-ink"
        >
          <p className="font-semibold">
            Already {approval.status}
            {detail?.decidedBy ? ` by ${detail.decidedBy}` : ''}.
          </p>
          {detail?.auditId ? (
            <p className="mt-0.5">
              Audit id: <code>{detail.auditId}</code>
            </p>
          ) : null}
          {detail?.resumeStatus ? (
            <p className="mt-0.5">Resume status: {detail.resumeStatus}</p>
          ) : null}
        </div>
      ) : expired && state.at !== 'done' ? (
        <div
          role="alert"
          data-testid="approval-expired-notice"
          className="rounded-lg border border-amber-300 bg-amber-50 p-2.5 text-xs text-amber-950"
        >
          This approval has expired and can no longer be approved.
        </div>
      ) : state.at === 'done' ? (
        <div
          role="status"
          data-testid="approval-outcome"
          className="space-y-1 rounded-lg border border-emerald-300 bg-emerald-50 p-2.5 text-xs text-emerald-950"
        >
          <p className="font-semibold">
            {state.outcome.status === 'approved' ? 'Approved' : 'Rejected'}:{' '}
            <code>{state.outcome.action}</code>
          </p>
          {state.outcome.auditId ? (
            <p data-testid="approval-audit-id">
              Audit id: <code>{state.outcome.auditId}</code>
            </p>
          ) : null}
          {state.outcome.decidedBy ? <p>Approver: {state.outcome.decidedBy}</p> : null}
          <p data-testid="approval-resume-status">{formatResumeText(state.outcome)}</p>
        </div>
      ) : state.at === 'preview' ? (
        <div
          role="dialog"
          aria-label={`Confirm ${state.preview.action} for ${state.preview.actionName}`}
          data-testid="approval-confirm-dialog"
          className="space-y-2 rounded-lg border border-amber-300 bg-amber-50 p-3 text-xs text-amber-950"
        >
          <p ref={confirmHeadingRef} tabIndex={-1} className="font-semibold">
            Two-step confirmation required ({riskTierLabel(state.preview.riskTier)})
          </p>
          <p>
            Confirm <strong>{state.preview.action}</strong> for{' '}
            <code>{state.preview.actionName}</code>.
            {state.preview.effect ? ` ${state.preview.effect}` : ''}
          </p>
          <label className="block">
            Note (optional)
            <input
              type="text"
              value={note}
              maxLength={1000}
              onChange={(e) => setNote(e.target.value)}
              className="mt-1 block w-full rounded border border-brand-border bg-white px-2 py-1 text-xs text-brand-ink"
            />
          </label>
          <p className="text-[11px] text-amber-900">
            One-use confirmation expires at {formatTimeUtc(state.preview.expiresAt)}.
          </p>
          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              data-testid="approval-confirm-submit"
              onClick={() => void handleConfirm(state.preview)}
              className={`${btnBase} border-brand-purple bg-brand-purple text-brand-surface hover:opacity-95`}
            >
              Confirm approve
            </button>
            <button
              type="button"
              data-testid="approval-confirm-cancel"
              onClick={() => setState({ at: 'idle' })}
              className={`${btnBase} border-brand-border bg-brand-surface text-brand-ink`}
            >
              Cancel
            </button>
          </div>
        </div>
      ) : (
        <div className="space-y-2" aria-busy={state.at === 'busy'}>
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              data-testid="approval-approve-btn"
              disabled={disabled || state.at === 'busy' || (state.at === 'error' && state.locked)}
              onClick={() => void handleApproveClick()}
              className={`${btnBase} border-brand-purple bg-brand-purple text-brand-surface hover:opacity-95`}
            >
              {state.at === 'busy' && state.action === 'approve'
                ? 'Approving…'
                : twoStep
                  ? 'Review & Approve'
                  : 'Approve'}
            </button>
            <button
              type="button"
              data-testid="approval-reject-btn"
              disabled={disabled || state.at === 'busy' || (state.at === 'error' && state.locked)}
              onClick={() => void handleRejectClick()}
              className={`${btnBase} border-brand-border bg-brand-surface text-brand-ink hover:bg-brand-surface-soft`}
            >
              {state.at === 'busy' && state.action === 'reject' ? 'Rejecting…' : 'Reject'}
            </button>
          </div>

          {disabled && disabledReason ? (
            <p className="text-xs text-brand-ink-soft">
              {disabledReason}
              {safeDisabledSignIn ? (
                <>
                  {' '}
                  <a
                    href={safeDisabledSignIn}
                    className="font-semibold text-brand-purple underline"
                  >
                    Sign in again
                  </a>
                </>
              ) : null}
            </p>
          ) : null}

          {state.at === 'error' ? (
            <p
              role="alert"
              data-testid="approval-error"
              data-error-status={state.status}
              className={
                state.status === 409 || state.status === 410
                  ? 'rounded-lg border border-amber-300 bg-amber-50 p-2 text-xs text-amber-950'
                  : 'rounded-lg border border-red-200 bg-red-50 p-2 text-xs text-red-800'
              }
            >
              {state.message}
              {state.signIn ? (
                <>
                  {' '}
                  <a href={state.signIn} className="font-semibold text-brand-purple underline">
                    Sign in again
                  </a>
                </>
              ) : null}
            </p>
          ) : null}
        </div>
      )}
    </div>
  );
}
