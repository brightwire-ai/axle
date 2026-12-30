'use client';

import { useState } from 'react';
import type { ApprovalItem } from '@/lib/hub/approvals-model';

type PendingConfirm = {
  approvalId: string;
  decision: 'approve' | 'reject';
  confirmationId: string;
  payloadHash: string;
};

export function PendingApprovals({ initial }: { initial: ApprovalItem[] }) {
  const [items, setItems] = useState(initial);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [pending, setPending] = useState<PendingConfirm | null>(null);

  async function postDecision(
    item: ApprovalItem,
    decision: 'approve' | 'reject',
    confirmationId = '',
  ) {
    setBusy(item.approvalId);
    setError(null);
    try {
      const res = await fetch(
        `/api/hub/approvals/${encodeURIComponent(item.approvalId)}/decision`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            decision,
            payloadHash: item.payloadHash,
            ...(confirmationId ? { confirmationId } : {}),
          }),
        },
      );
      const body = (await res.json().catch(() => ({}))) as {
        error?: string;
        confirmationId?: string;
      };
      if (res.status === 403 && typeof body.confirmationId === 'string' && body.confirmationId) {
        setPending({
          approvalId: item.approvalId,
          decision,
          confirmationId: body.confirmationId,
          payloadHash: item.payloadHash,
        });
        return;
      }
      if (!res.ok) {
        setError(body.error || `Decision failed (${res.status})`);
        return;
      }
      setPending(null);
      setItems((prev) => prev.filter((row) => row.approvalId !== item.approvalId));
    } catch {
      setError('Decision failed');
    } finally {
      setBusy(null);
    }
  }

  return (
    <section
      data-testid="pending-approvals"
      className="space-y-3 rounded-xl border border-brand-border bg-brand-surface p-4"
    >
      <h2 className="text-sm font-semibold uppercase tracking-wide text-brand-muted">
        Pending Approvals
      </h2>
      <p className="text-xs text-brand-ink-soft">
        Approvals use your signed-in hub admin session. Chat text alone never approves. Request
        decisions need a second Confirm click.
      </p>
      {error ? (
        <p role="alert" className="text-sm text-red-700">
          {error}
        </p>
      ) : null}
      {items.length === 0 ? (
        <p className="text-sm text-brand-muted">No pending approvals.</p>
      ) : (
        <ul className="space-y-2">
          {items.map((item) => (
            <li
              key={item.approvalId}
              className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-brand-border p-3"
            >
              <div>
                <a
                  href={`/assistant/approvals/${encodeURIComponent(item.approvalId)}`}
                  className="font-medium text-brand-purple underline"
                >
                  {item.summary || item.approvalId}
                </a>
                <p className="text-xs text-brand-muted">
                  {item.tierCode} · {item.action} · {item.status}
                </p>
              </div>
              <div className="flex gap-2">
                {pending?.approvalId === item.approvalId ? (
                  <button
                    type="button"
                    disabled={busy === item.approvalId}
                    onClick={() => postDecision(item, pending.decision, pending.confirmationId)}
                    className="rounded bg-brand-purple px-3 py-1 text-sm text-white"
                  >
                    Confirm {pending.decision}
                  </button>
                ) : (
                  <>
                    <button
                      type="button"
                      disabled={busy === item.approvalId}
                      onClick={() => postDecision(item, 'approve')}
                      className="rounded bg-brand-purple px-3 py-1 text-sm text-white"
                    >
                      Approve
                    </button>
                    <button
                      type="button"
                      disabled={busy === item.approvalId}
                      onClick={() => postDecision(item, 'reject')}
                      className="rounded border border-brand-border px-3 py-1 text-sm"
                    >
                      Reject
                    </button>
                  </>
                )}
              </div>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
