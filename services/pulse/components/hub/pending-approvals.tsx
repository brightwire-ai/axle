'use client';

import { useState } from 'react';
import type { ApprovalItem } from '@/lib/hub/approvals-model';

export function PendingApprovals({ initial }: { initial: ApprovalItem[] }) {
  const [items, setItems] = useState(initial);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  async function decide(item: ApprovalItem, decision: 'approve' | 'reject') {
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
            surface: 'pulse-assistant',
          }),
        },
      );
      const body = (await res.json().catch(() => ({}))) as { error?: string };
      if (!res.ok) {
        setError(body.error || `Decision failed (${res.status})`);
        return;
      }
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
        Approvals use your signed-in hub admin session. Chat text alone never approves.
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
                <button
                  type="button"
                  disabled={busy === item.approvalId}
                  onClick={() => decide(item, 'approve')}
                  className="rounded bg-brand-purple px-3 py-1 text-sm text-white"
                >
                  Approve
                </button>
                <button
                  type="button"
                  disabled={busy === item.approvalId}
                  onClick={() => decide(item, 'reject')}
                  className="rounded border border-brand-border px-3 py-1 text-sm"
                >
                  Reject
                </button>
              </div>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
