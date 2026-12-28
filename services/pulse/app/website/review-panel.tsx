'use client';

import { useState } from 'react';
import { Notice } from '@/components/shared/pulse-ui';
import type { SiteReviewStatus } from '@/lib/control-api-types';
import { cn } from '@/lib/utils';
import { shortSha } from '@/lib/website/format';
import {
  approveGate,
  canCancel,
  canRequestPublish,
  canWithdraw,
  devCheckWarnings,
  requestPublishBlock,
  requestSha,
} from '@/lib/website/publish-status';
import { Panel, readJson } from './ui';

const btn =
  'touch-target inline-flex items-center gap-2 rounded-full px-5 py-2 text-sm font-semibold focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-purple/40 disabled:cursor-not-allowed disabled:opacity-50';

export interface Viewer {
  email: string | null;
  /** May approve a production publish or rollback (spoke-admin, hub-admin, or the transitional email list). */
  isPublisher: boolean;
  /** May file a publish request (spoke-user, an approver, or the transitional email list). */
  canRequest?: boolean;
  roles?: string[];
  /** Spoke admin of this tenant, or hub admin. The Control API re-checks the step-up token. */
  canCancel?: boolean;
}

/**
 * Review panel (PRD F5, F6): the pending request, Approve for production and
 * Request changes for listed publishers, or Request publish of the current dev
 * build when nothing is waiting. Every decision continues on the confirmation
 * page after a fresh sign-in; nothing here publishes directly.
 */
export function ReviewPanel({
  status,
  viewer,
  readinessBlock,
  onChanged,
}: {
  status: SiteReviewStatus;
  viewer: Viewer;
  readinessBlock?: string | null;
  onChanged: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [controlApiReason, setControlApiReason] = useState<string | null>(null);
  const [rejecting, setRejecting] = useState(false);
  const [note, setNote] = useState('');
  const gate = approveGate(status, viewer.email, {
    controlApiReason,
    readinessBlock,
    roles: viewer.roles,
  });
  const requestBlock = requestPublishBlock(status);
  const checkWarnings = devCheckWarnings(status);
  const pending = status.pending;
  const sha = requestSha(pending);
  const withdrawable = canWithdraw(status, viewer.email, viewer.roles);
  const canRequest = viewer.canRequest ?? viewer.isPublisher;

  const [cancelling, setCancelling] = useState(false);
  const [cancelReason, setCancelReason] = useState('');
  const cancellable = canCancel(status, Boolean(viewer.canCancel));

  async function prepare(action: 'approve' | 'reject' | 'withdraw' | 'cancel', reason?: string) {
    if (!pending) return;
    setBusy(true);
    setNotice(null);
    try {
      const body = await readJson<{ next?: string }>(
        await fetch('/api/website/publish/prepare', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            requestId: pending.id,
            action,
            note: action === 'approve' ? undefined : (reason ?? note) || undefined,
          }),
        }),
      );
      if (body.next) window.location.assign(body.next);
    } catch (e) {
      const msg =
        e instanceof Error
          ? e.message.replace(/^Control API: /, '')
          : 'The Control API refused the confirmation';
      setControlApiReason(msg);
      setBusy(false);
    }
  }

  async function requestPublish() {
    setBusy(true);
    setNotice(null);
    try {
      const body = await readJson<{ request?: { id?: string; status?: string | null } }>(
        await fetch('/api/website/request', { method: 'POST' }),
      );
      const id = String(body.request?.id ?? '').slice(0, 8);
      // The open gate (ADR-006 (4) interim) applies a filed request at once; otherwise it waits for the approval below.
      setNotice(
        body.request?.status === 'applied'
          ? `Publish request ${id} was applied by the open gate; production is building.`
          : `Publish request ${id} filed for the current dev build. Approve it below.`,
      );
      onChanged();
    } catch (e) {
      setNotice(e instanceof Error ? e.message : 'Could not file the request');
    } finally {
      setBusy(false);
    }
  }

  return (
    <Panel title="Review and publish" id="review">
      {pending ? (
        <p className="mb-3 text-sm text-brand-ink-soft">
          Request <span className="font-mono">{pending.id.slice(0, 8)}</span> asks to publish{' '}
          <span className="font-mono font-semibold">{shortSha(sha)}</span> to production
          {pending.status === 'needs-human' && pending.decisionNote ? (
            <> ({pending.decisionNote})</>
          ) : null}
          .
        </p>
      ) : (
        <p className="mb-3 text-sm text-brand-ink-soft">
          No publish request is waiting for this build.
        </p>
      )}

      {!viewer.isPublisher && (
        <Notice className="mb-3">
          {canRequest ? (
            <>
              You can request a publish. A spoke-admin of this spoke approves it
              {viewer.email ? <> (you are signed in as {viewer.email})</> : null}.
            </>
          ) : (
            <>
              Only a spoke-admin of this spoke can approve a production publish or rollback
              {viewer.email ? <> (you are signed in as {viewer.email})</> : null}. Share the dev
              link with a spoke-admin, or ask in chat.
            </>
          )}
        </Notice>
      )}

      {cancellable && pending && (
        <div className="mb-3 space-y-2">
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => setCancelling((v) => !v)}
              aria-expanded={cancelling}
              className={cn(
                btn,
                'border border-brand-border text-brand-purple hover:bg-brand-surface-mid',
              )}
            >
              <span aria-hidden className="material-symbol text-lg">
                cancel
              </span>
              Cancel request {pending.id.slice(0, 8)}
            </button>
          </div>
          {cancelling && (
            <form
              className="space-y-2 rounded-lg border border-brand-border bg-brand-surface-mid px-3 py-2 text-sm"
              onSubmit={(e) => {
                e.preventDefault();
                void prepare('cancel', cancelReason);
              }}
            >
              <p>
                This closes the waiting request and does not publish anything. You will confirm on
                the next screen.
              </p>
              <label className="flex flex-col text-xs font-semibold text-brand-muted">
                Why cancel this request?
                <textarea
                  value={cancelReason}
                  onChange={(e) => setCancelReason(e.target.value)}
                  required
                  maxLength={1000}
                  rows={2}
                  className="mt-1 rounded-lg border border-brand-border bg-brand-surface px-3 py-2 text-sm text-brand-ink"
                />
              </label>
              <button
                type="submit"
                disabled={busy || cancelReason.trim().length < 1}
                className={cn(
                  btn,
                  'mt-1 border border-brand-border text-brand-purple hover:bg-brand-surface',
                )}
              >
                Confirm cancel
              </button>
            </form>
          )}
        </div>
      )}

      {withdrawable && pending && (
        <div className="mb-3 flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => void prepare('withdraw')}
            disabled={busy}
            className={cn(
              btn,
              'border border-brand-border text-brand-purple hover:bg-brand-surface-mid',
            )}
          >
            <span aria-hidden className="material-symbol text-lg">
              undo
            </span>
            Withdraw request {pending.id.slice(0, 8)}
          </button>
          <p className="text-xs text-brand-ink-soft">
            {pending.status === 'needs-human'
              ? 'Changes were requested on it.'
              : 'The dev site has moved on to another build.'}{' '}
            Withdrawing closes it without publishing; you confirm on the next screen.
          </p>
        </div>
      )}

      {canRequest && canRequestPublish(status) && (
        <div className="space-y-2">
          {pending && (
            <p className="text-xs text-brand-ink-soft">
              The waiting request is for an older build; withdraw it, or file a new one for the
              build you see now.
            </p>
          )}
          <button
            type="button"
            onClick={() => void requestPublish()}
            disabled={busy || requestBlock !== null}
            aria-describedby={requestBlock ? 'request-reason' : undefined}
            className={cn(btn, 'bg-brand-purple text-brand-surface')}
          >
            <span aria-hidden className="material-symbol text-lg">
              outbox
            </span>
            Request publish of this dev build
          </button>
          {requestBlock && (
            <p id="request-reason" className="text-xs text-brand-ink-soft">
              {requestBlock}
            </p>
          )}
          {checkWarnings.length > 0 && (
            <div className="rounded-lg border border-amber-300 bg-amber-50 px-3 py-2 text-xs text-amber-800">
              <p className="font-semibold">
                Dev build checks to fix before this goes to production:
              </p>
              <ul className="mt-1 list-disc space-y-0.5 pl-4">
                {checkWarnings.map((w) => (
                  <li key={w}>{w}</li>
                ))}
              </ul>
            </div>
          )}
        </div>
      )}

      {gate.visible && pending && (
        <div className="space-y-3">
          {gate.warning && (
            <p className="rounded-lg border border-amber-300 bg-amber-50 px-3 py-2 text-xs text-amber-800">
              {gate.warning}
            </p>
          )}
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => void prepare('approve')}
              disabled={busy || !gate.enabled}
              aria-describedby={gate.reason ? 'approve-reason' : undefined}
              className={cn(btn, 'bg-brand-purple text-brand-surface')}
            >
              <span aria-hidden className="material-symbol text-lg">
                verified
              </span>
              Approve for production
            </button>
            <button
              type="button"
              onClick={() => setRejecting((v) => !v)}
              disabled={busy}
              aria-expanded={rejecting}
              className={cn(
                btn,
                'border border-brand-border text-brand-purple hover:bg-brand-surface-mid',
              )}
            >
              <span aria-hidden className="material-symbol text-lg">
                rate_review
              </span>
              Request changes
            </button>
          </div>
          {gate.reason && (
            <div id="approve-reason">
              <Notice role="alert" tone="error" what="Approval unavailable" notice={gate.reason} />
            </div>
          )}
          {rejecting && (
            <form
              onSubmit={(e) => {
                e.preventDefault();
                void prepare('reject');
              }}
              className="space-y-2"
            >
              <label className="flex flex-col text-xs font-semibold text-brand-muted">
                What should change?
                <textarea
                  value={note}
                  onChange={(e) => setNote(e.target.value)}
                  required
                  maxLength={1000}
                  rows={3}
                  className="mt-1 rounded-lg border border-brand-border bg-brand-surface px-3 py-2 text-sm text-brand-ink"
                />
              </label>
              <button
                type="submit"
                disabled={busy || !note.trim()}
                className={cn(
                  btn,
                  'border border-brand-border text-brand-purple hover:bg-brand-surface-mid',
                )}
              >
                Continue to confirm
              </button>
            </form>
          )}
          <p className="text-xs text-brand-muted">
            You confirm on the next screen with your Pulse session; the approval is bound to this
            exact build.
          </p>
        </div>
      )}
      {notice && <Notice notice={notice} className="mt-3" />}
    </Panel>
  );
}
