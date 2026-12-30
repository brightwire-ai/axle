'use client';

import { useState } from 'react';
import type { HubAssistantSettings } from '@/lib/hub/assistant-settings';
import type { HubResult } from '@/lib/hub/control-api';

export function SupportAutoModePanel({
  initialResult,
  reauth = false,
}: {
  initialResult: HubResult<HubAssistantSettings> | null;
  reauth?: boolean;
}) {
  const [settings, setSettings] = useState<HubAssistantSettings | null>(
    initialResult?.ok ? initialResult.data : null,
  );
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(
    initialResult && !initialResult.ok ? initialResult.notice : null,
  );

  async function save(next: boolean) {
    if (!settings || saving || reauth) return;
    setSaving(true);
    setError(null);
    try {
      const res = await fetch('/api/hub/admin/assistant-settings', {
        method: 'PUT',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        cache: 'no-store',
        body: JSON.stringify({ needsAdminAutoMode: next, surface: 'pulse-support' }),
      });
      const body = (await res.json().catch(() => null)) as
        | HubAssistantSettings
        | { error?: string }
        | null;
      if (!res.ok) {
        setError(
          body && typeof body === 'object' && 'error' in body && typeof body.error === 'string'
            ? body.error
            : `Failed to save Auto mode (${res.status}).`,
        );
        return;
      }
      if (body && 'needsAdminAutoMode' in body) setSettings(body);
    } catch {
      setError('Could not reach Hub Pulse to save Auto mode.');
    } finally {
      setSaving(false);
    }
  }

  const on = Boolean(settings?.needsAdminAutoMode);
  return (
    <section
      aria-label="Auto mode"
      className="rounded-xl border border-brand-border bg-brand-surface-low p-4"
    >
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-sm font-semibold text-brand-ink">Auto mode</h2>
          <p className="text-xs text-brand-ink-soft">
            Opt-in. Off unless a stored setting or the legacy fallback turns it on. Human-only and
            high-risk items still wait for an admin. A stored value always wins.
          </p>
        </div>
        <button
          type="button"
          className="touch-target min-h-9 rounded-lg border border-brand-border px-3 py-1 text-xs font-semibold"
          disabled={!settings || saving || reauth}
          onClick={() => void save(!on)}
        >
          {saving ? 'Saving…' : on ? 'Turn Auto mode off' : 'Turn Auto mode on'}
        </button>
      </div>
      <p className="mt-2 text-xs text-brand-ink-soft">
        Current: {on ? 'On' : 'Off'}
        {settings?.source ? ` · source ${settings.source}` : ''}
      </p>
      {error ? (
        <p role="alert" className="mt-2 text-xs text-red-700">
          {error}
        </p>
      ) : null}
    </section>
  );
}
