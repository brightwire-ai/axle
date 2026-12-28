'use client';

import { useState } from 'react';
import { Notice } from '@/components/shared/pulse-ui';

/** Approve or reject one specialist proposal. The route posts as the signed-in person. */
export function SpecialistDecision({
  action,
  id,
  touchTarget = false,
}: {
  action: string;
  id: string;
  /** Spoke /specialists opts into 44 px touch targets & shared Notice without altering Hub pages. */
  touchTarget?: boolean;
}) {
  const [notice, setNotice] = useState<string | null>(null);
  const [pending, setPending] = useState(false);

  async function send(decision: 'approve' | 'reject') {
    setPending(true);
    setNotice(null);
    try {
      const res = await fetch(action, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({ id, decision }),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) {
        setNotice(
          typeof body.error === 'string'
            ? body.error
            : `The decision was not recorded (${res.status}).`,
        );
        setPending(false);
        return;
      }
      window.location.reload();
    } catch {
      setNotice('The decision was not recorded.');
      setPending(false);
    }
  }

  return (
    <div className="flex flex-wrap items-center gap-2">
      <button
        type="button"
        className={
          touchTarget
            ? 'touch-target rounded bg-brand-purple px-3 py-1 text-sm text-white disabled:opacity-50'
            : 'rounded bg-brand-purple px-3 py-1 text-sm text-white disabled:opacity-50'
        }
        disabled={pending}
        onClick={() => send('approve')}
      >
        Approve
      </button>
      <button
        type="button"
        className={
          touchTarget
            ? 'touch-target rounded border border-brand-purple px-3 py-1 text-sm text-brand-purple disabled:opacity-50'
            : 'rounded border border-brand-purple px-3 py-1 text-sm text-brand-purple disabled:opacity-50'
        }
        disabled={pending}
        onClick={() => send('reject')}
      >
        Reject
      </button>
      {notice ? (
        touchTarget ? (
          <Notice role="alert" tone="error" notice={notice} />
        ) : (
          <p role="alert" className="text-sm text-brand-ink-soft">
            {notice}
          </p>
        )
      ) : null}
    </div>
  );
}
