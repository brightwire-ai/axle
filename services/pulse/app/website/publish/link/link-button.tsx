'use client';

import { useState } from 'react';
import { Notice } from '@/components/shared/pulse-ui';
import type { LinkIntent } from '@/lib/website/approve-link';

/**
 * The one button on the approve link. The POST is same-origin JSON.
 * Nothing is filed until this click.
 */
export function LinkButton({
  intent,
  sha,
  label,
}: {
  intent: LinkIntent;
  sha: string;
  label: string;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit() {
    setBusy(true);
    setError(null);
    try {
      const res = await fetch('/api/website/publish/link', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ intent, sha }),
      });
      const body = (await res.json().catch(() => ({}))) as {
        error?: string;
        request?: { id?: string };
      };
      if (!res.ok) throw new Error(body.error || 'The request was refused');
      const id = body.request?.id;
      window.location.assign(id ? `/website?request=${encodeURIComponent(id)}` : '/website');
    } catch (e) {
      setError(e instanceof Error ? e.message : 'The request was refused');
      setBusy(false);
    }
  }

  return (
    <div className="space-y-3">
      <button
        type="button"
        onClick={submit}
        disabled={busy}
        className="touch-target inline-flex items-center gap-2 rounded-full bg-brand-purple px-6 py-2.5 text-sm font-semibold text-brand-surface disabled:opacity-60"
      >
        {busy ? 'Working…' : label}
      </button>
      {error ? <Notice role="alert" tone="error" notice={error} /> : null}
    </div>
  );
}
