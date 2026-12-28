'use client';

import { useState } from 'react';
import { StatusBadge } from '@/components/status-badge';

const DEFAULT_READ_SCOPES = [
  'tenants:read',
  'diagnostics:read',
  'audit:read',
  'requests:read',
  'repos:read',
] as const;

const OPT_IN_SCOPES = [
  {
    id: 'observer:logs',
    label: 'Pod logs (observer:logs)',
    note: 'Allows reading pod logs only for spokes whose telemetry opt-in is set to Config + logs.',
    testbedOnly: false,
  },
  {
    id: 'observer:handoff',
    label: 'Async handoff (observer:handoff)',
    note: 'Allows posting bounded async maintenance handoffs to this Hub Admin Assistant.',
    testbedOnly: false,
  },
  {
    id: 'testbed:verify',
    label: 'Testbed verification (testbed:verify)',
    note: 'Testbed hubs only: allows bounded diagnostic & render checks by the testbed-verifier persona. Never available on production hubs.',
    testbedOnly: true,
  },
  {
    id: 'repos:workflow-dispatch',
    label: 'Allowlisted fleet workflows (repos:workflow-dispatch)',
    note: 'Testbed hubs only: allows dispatching and checking runs for server-allowlisted fleet workflows (such as adopt-release). Never available on production hubs.',
    testbedOnly: true,
  },
  {
    id: 'repos:write',
    label: 'Allowlisted fleet repo writes (repos:write)',
    note: 'Testbed hubs only: allows PR comments, reviews, labels, and non-core merges on allowlisted fleet repositories within merge-class policy. Core paths always stay human-gated.',
    testbedOnly: true,
  },
] as const;

export interface ObserverConsentViewProps {
  consumerCallback: string;
  consumerOrigin: string;
  state: string;
  initialLabel: string;
  requestedScopes: readonly string[];
  deploymentTier: 'production' | 'testbed';
  testbedVerifyEnabled: boolean;
  allowWorkflowDispatch?: boolean;
  allowRepoWrites?: boolean;
  handoffEnabled: boolean;
  error?: string | null;
}

export function ObserverConsentView({
  consumerCallback,
  consumerOrigin,
  state,
  initialLabel,
  requestedScopes,
  deploymentTier,
  testbedVerifyEnabled,
  allowWorkflowDispatch = false,
  allowRepoWrites = false,
  handoffEnabled,
  error: initialError = null,
}: ObserverConsentViewProps) {
  const [label, setLabel] = useState(initialLabel || `Remote Observer (${consumerOrigin})`);
  const [scopes, setScopes] = useState<string[]>(() => {
    const base = new Set<string>(DEFAULT_READ_SCOPES);
    for (const s of requestedScopes) {
      if (s === 'testbed:verify' && !testbedVerifyEnabled) continue;
      if (s === 'repos:workflow-dispatch' && !allowWorkflowDispatch) continue;
      if (s === 'repos:write' && !allowRepoWrites) continue;
      if (s === 'observer:handoff' && !handoffEnabled) continue;
      base.add(s);
    }
    return [...base];
  });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(initialError);

  function toggleScope(scope: string) {
    setScopes((prev) =>
      prev.includes(scope) ? prev.filter((s) => s !== scope) : [...prev, scope],
    );
  }

  async function handleApprove() {
    setBusy(true);
    setError(null);
    try {
      const res = await fetch('/api/hub/observer-consent/approve', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        credentials: 'same-origin',
        cache: 'no-store',
        body: JSON.stringify({
          label: label.trim(),
          scopes,
          consumerCallback,
          state,
        }),
      });
      const json = (await res.json().catch(() => null)) as {
        redirectUrl?: string;
        error?: string;
      } | null;
      if (!res.ok || !json?.redirectUrl) {
        throw new Error(json?.error ?? `Approval failed (HTTP ${res.status})`);
      }
      window.location.assign(json.redirectUrl);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Approval failed.');
      setBusy(false);
    }
  }

  function handleDeny() {
    const u = new URL(consumerCallback);
    u.searchParams.set('error', 'access_denied');
    u.searchParams.set('state', state);
    window.location.assign(u.toString());
  }

  return (
    <main className="mx-auto max-w-xl px-4 py-10">
      <section className="space-y-5 rounded-[var(--radius-card)] border border-brand-border bg-brand-surface-low p-6 shadow-[var(--shadow-brand-sm)]">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h1 className="flex items-center gap-2 text-lg font-bold text-brand-purple">
            <span className="material-symbol text-xl">verified_user</span>
            Authorize Axle Observer Access
          </h1>
          <StatusBadge
            status={deploymentTier === 'testbed' ? 'unknown' : 'healthy'}
            label={deploymentTier}
          />
        </div>

        <p className="text-sm text-brand-ink-soft">
          Another Axle workspace at{' '}
          <code className="rounded bg-brand-surface px-1.5 py-0.5 font-mono text-xs text-brand-ink">
            {consumerOrigin}
          </code>{' '}
          is requesting a revocable, scoped Axle MCP token for this Hub. A one-time 60-second
          exchange code will be returned to the caller — no secret token ever appears in your
          browser address bar.
        </p>

        {error ? (
          <p
            role="alert"
            className="rounded-lg border border-red-300 bg-red-50 px-3 py-2 text-sm text-red-700"
          >
            {error}
          </p>
        ) : null}

        <label className="block text-xs">
          <span className="font-semibold text-brand-ink">Token label</span>
          <input
            type="text"
            value={label}
            onChange={(e) => setLabel(e.target.value)}
            maxLength={80}
            disabled={busy}
            className="mt-1 block min-h-10 w-full rounded border border-brand-border bg-brand-surface px-2.5 py-1.5 text-sm"
          />
        </label>

        <div className="space-y-2">
          <h2 className="text-xs font-bold uppercase tracking-wide text-brand-muted">
            Read-only default scopes
          </h2>
          <div className="flex flex-wrap gap-1.5">
            {DEFAULT_READ_SCOPES.map((s) => (
              <span
                key={s}
                className="rounded-full bg-brand-surface px-2.5 py-0.5 font-mono text-xs text-brand-ink"
              >
                {s}
              </span>
            ))}
          </div>
        </div>

        <fieldset className="space-y-2.5">
          <legend className="text-xs font-bold uppercase tracking-wide text-brand-muted">
            Optional scopes
          </legend>
          {OPT_IN_SCOPES.map((opt) => {
            const disabled =
              busy ||
              (opt.id === 'testbed:verify' && !testbedVerifyEnabled) ||
              (opt.id === 'repos:workflow-dispatch' && !allowWorkflowDispatch) ||
              (opt.id === 'repos:write' && !allowRepoWrites) ||
              (opt.id === 'observer:handoff' && !handoffEnabled);
            return (
              <label
                key={opt.id}
                className={`flex items-start gap-2.5 rounded-lg border border-brand-border bg-brand-surface p-3 text-xs ${
                  disabled ? 'opacity-60' : ''
                }`}
              >
                <input
                  type="checkbox"
                  checked={scopes.includes(opt.id)}
                  disabled={disabled}
                  onChange={() => toggleScope(opt.id)}
                />
                <span>
                  <span className="font-semibold text-brand-ink">{opt.label}</span>
                  <span className="mt-0.5 block text-brand-ink-soft">{opt.note}</span>
                  {opt.testbedOnly && deploymentTier !== 'testbed' ? (
                    <span className="mt-1 inline-block rounded bg-amber-100 px-1.5 py-0.5 text-[10px] font-semibold text-amber-900">
                      Blocked on production hubs
                    </span>
                  ) : null}
                </span>
              </label>
            );
          })}
        </fieldset>

        <div className="flex flex-wrap items-center gap-3 pt-2">
          <button
            type="button"
            disabled={busy || !label.trim()}
            onClick={() => void handleApprove()}
            className="inline-flex items-center gap-2 rounded-full bg-brand-purple px-5 py-2 text-sm font-semibold text-brand-surface disabled:opacity-50"
          >
            {busy ? 'Approving…' : 'Approve & Connect'}
          </button>
          <button
            type="button"
            disabled={busy}
            onClick={handleDeny}
            className="rounded-lg border border-brand-border px-4 py-2 text-sm font-medium text-brand-ink hover:bg-brand-surface disabled:opacity-50"
          >
            Deny
          </button>
        </div>
      </section>
    </main>
  );
}
