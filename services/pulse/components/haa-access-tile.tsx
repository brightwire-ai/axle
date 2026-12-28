'use client';

import { useCallback, useEffect, useState } from 'react';
import { type PodStatus, StatusBadge } from '@/components/status-badge';
import {
  HAA_ACCESS_URL,
  type HaaAccessView,
  type HaaGrantStatus,
  type HaaOverallStatus,
  overallHaaStatus,
  readHaaAccessAnswer,
} from '@/lib/integrations/haa-access';

/**
 * Pulse Admin > Integrations > Hub Admin Assistant access (#2199).
 * Shows granted, missing, and extra entries. Copy for Cloud Shell yields an
 * add-only gcloud or az script. Console-only steps stay a checklist.
 */

const OVERALL_BADGE: Record<HaaOverallStatus, PodStatus> = {
  'all granted': 'healthy',
  'missing grants': 'down',
  'review extra': 'degraded',
  'declared only': 'unknown',
  'not configured': 'unknown',
};

const GRANT_BADGE: Record<HaaGrantStatus, PodStatus> = {
  granted: 'healthy',
  missing: 'down',
  unknown: 'unknown',
  'needs-scope': 'degraded',
};

const secondaryBtn =
  'inline-flex items-center gap-1.5 rounded-lg border border-brand-border px-3 py-1.5 text-xs font-semibold text-brand-ink hover:bg-brand-surface disabled:opacity-50';

export interface HaaAccessTileViewProps {
  data: HaaAccessView | null;
  error: string | null;
  loading: boolean;
  refreshing?: boolean;
  isAdmin: boolean;
  copied?: boolean;
  copyError?: string | null;
  onRefresh?: () => void;
  onCopy?: (script: string) => void;
}

export function HaaAccessTileView({
  data,
  error,
  loading,
  refreshing = false,
  isAdmin,
  copied = false,
  copyError = null,
  onRefresh,
  onCopy,
}: HaaAccessTileViewProps) {
  const overall = overallHaaStatus(data);
  const configured = data?.configured === true;
  const target =
    data?.cloud === 'azure'
      ? data.subscriptionId || 'subscription not set'
      : data?.project || 'project not set';

  return (
    <section
      aria-label="Hub Admin Assistant access"
      data-integration="haa-access"
      className="rounded-[var(--radius-card)] border border-brand-border bg-brand-surface-low p-5 shadow-[var(--shadow-brand-sm)] lg:col-span-2"
    >
      <div className="mb-3 flex flex-wrap items-center justify-between gap-3">
        <h2 className="flex items-center gap-2 text-base font-bold text-brand-purple">
          <span className="material-symbol text-lg">admin_panel_settings</span>
          Hub Admin Assistant access
        </h2>
        <div className="flex items-center gap-2">
          {data ? <StatusBadge status={OVERALL_BADGE[overall]} label={overall} /> : null}
          {isAdmin && onRefresh && configured ? (
            <button
              type="button"
              onClick={onRefresh}
              disabled={refreshing}
              className={secondaryBtn}
            >
              <span className="material-symbol text-sm">refresh</span>
              {refreshing ? 'Checking…' : 'Re-check'}
            </button>
          ) : null}
        </div>
      </div>

      {error ? (
        <p className="text-sm text-red-700">{error}</p>
      ) : loading ? (
        <p className="text-sm text-brand-muted">Loading Hub Admin Assistant access…</p>
      ) : !configured || !data ? (
        <p className="text-sm text-brand-ink-soft">
          This card is the hub access template. A spoke does not grant the hub assistant.
        </p>
      ) : (
        <div className="space-y-4 text-sm">
          <p className="text-xs text-brand-ink-soft">
            Template <code className="font-mono text-brand-ink">{data.templatePath}</code>. Enabled
            tiers: {data.enabledTiers.join(', ') || 'least'}.{' '}
            {data.cloud === 'azure' ? 'Subscription' : 'Project'}:{' '}
            <code className="font-mono text-brand-ink">{target}</code>.
            {data.principal ? (
              <>
                {' '}
                Principal: <code className="font-mono text-brand-ink">{data.principal}</code>.
              </>
            ) : null}
          </p>
          {data.liveNotice ? (
            <p className="text-xs text-brand-ink-soft">{data.liveNotice}</p>
          ) : null}

          <table className="w-full text-left text-xs">
            <thead>
              <tr className="border-b border-brand-border text-brand-muted">
                <th className="py-1 pr-2 font-semibold">Access</th>
                <th className="py-1 pr-2 font-semibold">State</th>
                <th className="py-1 font-semibold">Reason</th>
              </tr>
            </thead>
            <tbody>
              {data.grants.map((grant) => (
                <tr key={grant.id} className="border-b border-brand-border/70 align-top">
                  <td className="py-1.5 pr-2 font-mono text-brand-ink">{grant.role}</td>
                  <td className="py-1.5 pr-2">
                    <StatusBadge status={GRANT_BADGE[grant.status]} label={grant.status} />
                  </td>
                  <td className="py-1.5 text-brand-ink-soft">{grant.reason}</td>
                </tr>
              ))}
            </tbody>
          </table>

          {data.extra.length > 0 ? (
            <div>
              <h3 className="mb-1 text-xs font-semibold text-brand-ink">Extra (not removed)</h3>
              <ul className="space-y-1 text-xs text-brand-ink-soft">
                {data.extra.map((row) => (
                  <li key={`${row.role}:${row.scope}`}>
                    <code className="font-mono text-brand-ink">{row.role}</code> — {row.reason}
                  </li>
                ))}
              </ul>
            </div>
          ) : null}

          {data.checklist.length > 0 ? (
            <div>
              <h3 className="mb-1 text-xs font-semibold text-brand-ink">Console checklist</h3>
              <ul className="space-y-2 text-xs text-brand-ink-soft">
                {data.checklist.map((item) => (
                  <li key={item.id}>
                    <span className="font-semibold text-brand-ink">
                      {item.surface} {item.name}:{item.level}
                    </span>{' '}
                    — {item.reason}
                    <ol className="mt-1 list-decimal pl-4">
                      {item.steps.map((step) => (
                        <li key={step}>{step}</li>
                      ))}
                    </ol>
                  </li>
                ))}
              </ul>
            </div>
          ) : null}

          {data.off.length > 0 ? (
            <details>
              <summary className="cursor-pointer text-xs font-semibold text-brand-ink">
                Opt-in tiers that are off
              </summary>
              <ul className="mt-2 space-y-1 text-xs text-brand-ink-soft">
                {data.off.map((row) => (
                  <li key={row.id}>
                    <span className="font-semibold text-brand-ink">{row.tier}</span> {row.role} —{' '}
                    {row.reason}
                  </li>
                ))}
              </ul>
            </details>
          ) : null}

          {isAdmin && data.cloudShellScript ? (
            <div className="space-y-2">
              <button
                type="button"
                className={secondaryBtn}
                onClick={() => onCopy?.(data.cloudShellScript)}
              >
                <span className="material-symbol text-sm">content_copy</span>
                {copied ? 'Copied for Cloud Shell' : 'Copy for Cloud Shell'}
              </button>
              {copyError ? <p className="text-xs text-red-700">{copyError}</p> : null}
              <details>
                <summary className="cursor-pointer text-xs text-brand-muted">
                  View {data.scriptKind || 'Cloud Shell'} script
                </summary>
                <pre className="mt-2 overflow-x-auto rounded-lg bg-brand-surface p-3 font-mono text-[11px] text-brand-ink">
                  {data.cloudShellScript}
                </pre>
              </details>
            </div>
          ) : null}
        </div>
      )}
    </section>
  );
}

export function HaaAccessTile({
  isAdmin,
  controlApiConfigured,
  accessUrl = HAA_ACCESS_URL,
}: {
  isAdmin: boolean;
  controlApiConfigured: boolean;
  accessUrl?: string;
}) {
  const [data, setData] = useState<HaaAccessView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [copied, setCopied] = useState(false);
  const [copyError, setCopyError] = useState<string | null>(null);

  const load = useCallback(async () => {
    if (!controlApiConfigured) return;
    setRefreshing(true);
    setError(null);
    try {
      const res = await fetch(accessUrl, { cache: 'no-store' });
      const body = (await res.json().catch(() => ({}))) as {
        access?: unknown;
        message?: string;
        error?: string;
      };
      if (!res.ok) {
        if (res.status === 401) throw new Error('Session expired: sign in again');
        throw new Error(body.message || body.error || `HTTP ${res.status}`);
      }
      const parsed = readHaaAccessAnswer(body.access);
      if (!parsed) throw new Error('Invalid Hub Admin Assistant access response from the hub.');
      setData(parsed);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not load Hub Admin Assistant access');
    } finally {
      setRefreshing(false);
    }
  }, [accessUrl, controlApiConfigured]);

  useEffect(() => {
    void load();
  }, [load]);

  async function handleCopy(script: string) {
    setCopyError(null);
    try {
      await navigator.clipboard.writeText(script);
      setCopied(true);
      setTimeout(() => setCopied(false), 2_500);
    } catch {
      setCopyError('Clipboard access was denied. Expand the script below to copy it manually.');
    }
  }

  return (
    <HaaAccessTileView
      data={data}
      error={controlApiConfigured ? error : 'Unavailable: this Pulse is not connected to the hub.'}
      loading={controlApiConfigured && !data && !error}
      refreshing={refreshing}
      isAdmin={isAdmin}
      copied={copied}
      copyError={copyError}
      onRefresh={() => void load()}
      onCopy={(script) => void handleCopy(script)}
    />
  );
}
