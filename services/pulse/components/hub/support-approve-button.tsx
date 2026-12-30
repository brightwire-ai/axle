'use client';

import { useState } from 'react';
import type { SupportPendingApproval } from '@/lib/hub/support-model';

export function SupportApproveButton({
  approval,
  disabled = false,
}: {
  approval: SupportPendingApproval;
  disabled?: boolean;
}) {
  const [busy, setBusy] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [confirmationId, setConfirmationId] = useState<string | null>(null);
  const [previewEffect, setPreviewEffect] = useState(approval.effect);
  const [previewStream, setPreviewStream] = useState(approval.auditStream);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState(false);

  async function post(body: Record<string, unknown>) {
    const res = await fetch('/api/hub/support/approve', {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      cache: 'no-store',
      body: JSON.stringify(body),
    });
    const data = (await res.json().catch(() => null)) as {
      error?: string;
      confirmationId?: string;
      preview?: { effect?: string; auditStream?: string };
      status?: string;
    } | null;
    return { res, data };
  }

  async function approveOnce() {
    if (disabled || busy || done) return;
    setBusy(true);
    setError(null);
    try {
      if (approval.requiresConfirmationStep && !confirming) {
        const preview = await post({
          id: approval.requestId,
          step: 'preview',
        });
        if (!preview.res.ok || !preview.data?.confirmationId) {
          setError(preview.data?.error || `Could not start confirmation (${preview.res.status}).`);
          return;
        }
        setConfirmationId(preview.data.confirmationId);
        if (preview.data.preview?.effect) setPreviewEffect(preview.data.preview.effect);
        if (preview.data.preview?.auditStream) setPreviewStream(preview.data.preview.auditStream);
        setConfirming(true);
        return;
      }
      const result = await post({
        id: approval.requestId,
        step: approval.requiresConfirmationStep ? 'confirm' : 'approve',
        payloadHash: approval.payloadHash,
        updatedAt: approval.updatedAt,
        ...(confirmationId ? { confirmationId } : {}),
      });
      if (!result.res.ok) {
        setError(result.data?.error || `Approve failed (${result.res.status}).`);
        return;
      }
      setDone(true);
    } catch {
      setError('Could not reach Hub Pulse to approve.');
    } finally {
      setBusy(false);
    }
  }

  if (done) return <span className="text-xs font-semibold text-brand-ink">Approved</span>;

  return (
    <div className="space-y-1">
      <p className="text-xs text-brand-ink-soft">
        {approval.kind} · {approval.slug} · {approval.summary}
      </p>
      <p className="text-xs text-brand-ink">
        Effect: {previewEffect || approval.effect || 'Marks the support ticket applied.'}
      </p>
      <p className="text-xs text-brand-ink-soft">
        Audit stream: {previewStream || approval.auditStream || approval.slug}
      </p>
      <p className="text-xs text-brand-ink-soft">
        Scope: {approval.scope.target} · {approval.riskTier}
      </p>
      {confirming ? (
        <p className="text-xs text-brand-ink">
          High-risk or unknown tier: confirm to approve {approval.kind} for {approval.slug}.
        </p>
      ) : null}
      <button
        type="button"
        className="touch-target min-h-9 rounded-lg border border-brand-border px-3 py-1 text-xs font-semibold text-brand-purple disabled:opacity-50"
        disabled={disabled || busy}
        onClick={() => void approveOnce()}
      >
        {busy ? 'Working…' : confirming ? 'Confirm approve' : 'Approve'}
      </button>
      {error ? (
        <p role="alert" className="text-xs text-red-700">
          {error}
        </p>
      ) : null}
    </div>
  );
}
