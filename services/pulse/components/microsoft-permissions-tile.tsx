'use client';

import { useCallback, useEffect, useState } from 'react';
import { cell, Notice, rowCls, StackTable } from '@/components/shared/pulse-ui';
import { type PodStatus, StatusBadge } from '@/components/status-badge';
import {
  type GraphPermissionApp,
  MICROSOFT_PERMISSIONS_URL,
  type MicrosoftPermissionsView,
  type OverallPermissionStatus,
  overallPermissionStatus,
  type PermissionGrantStatus,
  readMicrosoftPermissionsAnswer,
} from '@/lib/integrations/microsoft-permissions';

/**
 * Pulse Admin > Integrations > Microsoft permissions card (#1644, #1716).
 * Displays declared vs live Microsoft Graph permissions per Entra app registration
 * and provides a one-click Copy for Cloud Shell (Bash) block for Privileged Role or
 * Global Administrators. Read-only in Pulse; never stores or renders credentials.
 */

const OVERALL_BADGE: Record<OverallPermissionStatus, PodStatus> = {
  'all granted': 'healthy',
  'missing grants': 'down',
  'review extra': 'degraded',
  'declared only': 'unknown',
  'not configured': 'unknown',
};

const PERM_BADGE: Record<PermissionGrantStatus, PodStatus> = {
  granted: 'healthy',
  missing: 'down',
  unknown: 'unknown',
};

const primaryBtn =
  'inline-flex items-center gap-2 self-start rounded-full bg-brand-purple px-4 py-2 text-sm font-semibold text-brand-surface disabled:opacity-50';
const secondaryBtn =
  'inline-flex items-center gap-1.5 rounded-lg border border-brand-border px-3 py-1.5 text-xs font-semibold text-brand-ink hover:bg-brand-surface disabled:opacity-50';

export interface MicrosoftPermissionsTileViewProps {
  data: MicrosoftPermissionsView | null;
  error: string | null;
  loading: boolean;
  refreshing?: boolean;
  isAdmin: boolean;
  copiedKey?: string | null;
  copyError?: string | null;
  onRefresh?: () => void;
  onCopy?: (key: string, script: string) => void;
  spoke?: boolean;
}

function appBadge(app: GraphPermissionApp): { status: PodStatus; label: string } {
  if (app.status === 'ok') return { status: 'healthy', label: 'granted' };
  if (app.status === 'missing') return { status: 'down', label: `${app.counts.missing} missing` };
  if (app.status === 'extra') return { status: 'degraded', label: `${app.counts.extra} extra` };
  if (app.status === 'follow_up_only') return { status: 'unknown', label: 'follow-up only' };
  return { status: 'unknown', label: 'declared' };
}

/** Pure presentation, rendered in tests with renderToStaticMarkup. */
export function MicrosoftPermissionsTileView({
  data,
  error,
  loading,
  refreshing = false,
  isAdmin,
  copiedKey = null,
  copyError = null,
  onRefresh,
  onCopy,
  spoke = false,
}: MicrosoftPermissionsTileViewProps) {
  const overall = overallPermissionStatus(data);
  const configured = data?.configured === true;
  const primaryCls = spoke ? `touch-target ${primaryBtn}` : primaryBtn;
  const secondaryCls = spoke ? `touch-target ${secondaryBtn}` : secondaryBtn;

  return (
    <section
      aria-label="Microsoft Graph permissions"
      data-integration="microsoft-permissions"
      className="rounded-[var(--radius-card)] border border-brand-border bg-brand-surface-low p-5 shadow-[var(--shadow-brand-sm)] lg:col-span-2"
    >
      <div className="mb-3 flex flex-wrap items-center justify-between gap-3">
        <h2 className="flex items-center gap-2 text-base font-bold text-brand-purple">
          <span className="material-symbol text-lg">verified_user</span>
          Microsoft permissions
        </h2>
        <div className="flex items-center gap-2">
          {data ? <StatusBadge status={OVERALL_BADGE[overall]} label={overall} /> : null}
          {isAdmin && onRefresh && configured ? (
            <button
              type="button"
              onClick={onRefresh}
              disabled={refreshing}
              className={secondaryCls}
            >
              <span className="material-symbol text-sm">refresh</span>
              {refreshing ? 'Checking…' : 'Re-check'}
            </button>
          ) : null}
        </div>
      </div>

      {error ? (
        spoke ? (
          <Notice role="alert" tone="error" notice={error} />
        ) : (
          <p className="text-sm text-red-700">{error}</p>
        )
      ) : loading ? (
        <p className="text-sm text-brand-muted">Loading Microsoft Graph permissions…</p>
      ) : !configured || !data ? (
        spoke ? (
          <Notice detail="Run tools/fleet/new-fleet.py with Terraform's graph_permissions output to populate this checklist.">
            Microsoft Graph permissions have not been configured for this workspace yet.
          </Notice>
        ) : (
          <p className="text-sm text-brand-ink-soft">
            Microsoft Graph permissions have not been rendered into this fleet yet. Run{' '}
            <code className="font-mono text-xs">tools/fleet/new-fleet.py</code> with
            Terraform&apos;s <code className="font-mono text-xs">graph_permissions</code> output to
            populate this checklist.
          </p>
        )
      ) : (
        <div className="space-y-4 text-sm">
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-brand-border bg-brand-surface px-3 py-2 text-xs text-brand-ink-soft">
            <div className="space-y-0.5">
              <p>
                Entra tenant:{' '}
                <code className="font-mono text-brand-ink">{data.tenantId ?? '—'}</code>
                {data.sourceSha ? (
                  <>
                    {' '}
                    · fleet commit{' '}
                    <code className="font-mono text-brand-ink">{data.sourceSha.slice(0, 7)}</code>
                  </>
                ) : null}
              </p>
              <p>
                Required operator role:{' '}
                <span className="font-semibold text-brand-ink">{data.requiredOperatorRole}</span>
              </p>
            </div>
            {isAdmin && data.cloudShellScript ? (
              <button
                type="button"
                onClick={() => onCopy?.('all', data.cloudShellScript)}
                className={primaryCls}
              >
                <span className="material-symbol text-base">content_copy</span>
                {copiedKey === 'all' ? 'Copied for Cloud Shell' : 'Copy all for Cloud Shell'}
              </button>
            ) : null}
          </div>

          {copyError ? (
            spoke ? (
              <Notice role="alert" tone="error" notice={copyError} />
            ) : (
              <p className="text-xs text-red-700">{copyError}</p>
            )
          ) : null}

          {data.liveNotice ? (
            <p className="rounded-lg border border-amber-300 bg-amber-50 px-3 py-2 text-xs text-amber-900">
              {data.liveNotice}
            </p>
          ) : null}

          {data.terraformOwnershipNotice ? (
            <p className="text-xs text-brand-muted">{data.terraformOwnershipNotice}</p>
          ) : null}

          <div className="space-y-3">
            {data.apps.map((app) => {
              const badge = appBadge(app);
              const rows = [...app.applicationRoles, ...app.delegatedScopes];
              return (
                <div
                  key={app.key}
                  data-graph-app={app.key}
                  className="rounded-xl border border-brand-border bg-brand-surface p-4"
                >
                  <div className="mb-2 flex flex-wrap items-start justify-between gap-2">
                    <div>
                      <h3 className="font-semibold text-brand-ink">
                        {app.displayName}{' '}
                        <span className="font-mono text-xs font-normal text-brand-muted">
                          ({app.key})
                        </span>
                      </h3>
                      <p className="mt-0.5 font-mono text-[11px] text-brand-muted">
                        App ID: {app.appId || '—'} · SP: {app.servicePrincipalObjectId || '—'}
                      </p>
                    </div>
                    <div className="flex items-center gap-2">
                      <StatusBadge status={badge.status} label={badge.label} />
                      {isAdmin && app.cloudShellScript ? (
                        <button
                          type="button"
                          onClick={() => onCopy?.(app.key, app.cloudShellScript)}
                          className={secondaryCls}
                        >
                          <span className="material-symbol text-sm">content_copy</span>
                          {copiedKey === app.key ? 'Copied' : 'Copy for Cloud Shell'}
                        </button>
                      ) : null}
                    </div>
                  </div>

                  {rows.length > 0 ? (
                    spoke ? (
                      <StackTable
                        caption={`${app.displayName} permissions`}
                        captionSrOnly
                        columns={['Permission', 'Type', 'Status', 'Purpose']}
                        count={rows.length}
                        empty="No org-wide Graph application or delegated grants requested for this app."
                      >
                        {rows.map((p) => (
                          <tr key={`${p.type}:${p.name}`} className={rowCls}>
                            <th
                              scope="row"
                              className={`${cell} font-mono font-normal text-brand-ink`}
                            >
                              {p.name}
                              {p.id ? (
                                <div className="text-[10px] text-brand-muted">{p.id}</div>
                              ) : null}
                            </th>
                            <td className={`${cell} capitalize text-brand-ink-soft`}>{p.type}</td>
                            <td className={cell}>
                              <StatusBadge
                                status={PERM_BADGE[p.status]}
                                label={p.status === 'unknown' ? 'declared' : p.status}
                              />
                            </td>
                            <td className={`${cell} text-brand-ink-soft`}>{p.purpose}</td>
                          </tr>
                        ))}
                      </StackTable>
                    ) : (
                      <div className="overflow-x-auto">
                        <table className="w-full text-left text-xs">
                          <thead>
                            <tr className="border-b border-brand-border text-brand-muted">
                              <th className="py-1.5 pr-3 font-semibold">Permission</th>
                              <th className="py-1.5 pr-3 font-semibold">Type</th>
                              <th className="py-1.5 pr-3 font-semibold">Status</th>
                              <th className="py-1.5 font-semibold">Purpose</th>
                            </tr>
                          </thead>
                          <tbody className="divide-y divide-brand-border/60">
                            {rows.map((p) => (
                              <tr key={`${p.type}:${p.name}`}>
                                <td className="py-1.5 pr-3 font-mono text-brand-ink">
                                  {p.name}
                                  {p.id ? (
                                    <div className="text-[10px] text-brand-muted">{p.id}</div>
                                  ) : null}
                                </td>
                                <td className="py-1.5 pr-3 capitalize text-brand-ink-soft">
                                  {p.type}
                                </td>
                                <td className="py-1.5 pr-3">
                                  <StatusBadge
                                    status={PERM_BADGE[p.status]}
                                    label={p.status === 'unknown' ? 'declared' : p.status}
                                  />
                                </td>
                                <td className="py-1.5 text-brand-ink-soft">{p.purpose}</td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    )
                  ) : spoke ? (
                    <Notice>
                      No org-wide Graph application or delegated grants requested for this app.
                    </Notice>
                  ) : (
                    <p className="text-xs text-brand-muted">
                      No org-wide Graph application or delegated grants requested for this app.
                    </p>
                  )}

                  {app.extra.length > 0 ? (
                    <div className="mt-3 rounded-lg border border-amber-300 bg-amber-50 p-2.5 text-xs text-amber-900">
                      <p className="font-semibold">
                        Unexpected grants detected (preserved, not removed by Cloud Shell script):
                      </p>
                      <ul className="mt-1 list-disc space-y-0.5 pl-4">
                        {app.extra.map((ex) => (
                          <li
                            key={`${ex.type}:${ex.name}:${ex.id ?? ''}:${ex.consentType ?? ''}:${ex.resourceId ?? ''}`}
                          >
                            <code className="font-mono">{ex.name}</code> ({ex.type}
                            {ex.consentType ? `, ${ex.consentType}` : ''}) — {ex.reason}
                          </li>
                        ))}
                      </ul>
                    </div>
                  ) : null}

                  {app.followUps.length > 0 ? (
                    <div className="mt-3 rounded-lg border border-brand-border bg-brand-surface-low p-2.5 text-xs text-brand-ink-soft">
                      <p className="font-semibold text-brand-ink">
                        Resource-specific follow-ups (applied via{' '}
                        <code className="font-mono">m365-post-consent.ps1</code>, not org-wide Graph
                        consent):
                      </p>
                      <ul className="mt-1 list-disc space-y-0.5 pl-4">
                        {app.followUps.map((f) => (
                          <li key={`${f.kind}:${f.name}`}>
                            <code className="font-mono text-brand-ink">{f.name}</code> ({f.kind}) —{' '}
                            {f.purpose}
                          </li>
                        ))}
                      </ul>
                    </div>
                  ) : null}

                  {isAdmin && app.cloudShellScript ? (
                    <details className="mt-3 text-xs">
                      <summary
                        className={
                          spoke
                            ? 'touch-target cursor-pointer font-semibold text-brand-purple'
                            : 'cursor-pointer font-semibold text-brand-purple'
                        }
                      >
                        View Azure Cloud Shell (Bash) script for {app.key}
                      </summary>
                      <pre className="mt-2 max-h-64 overflow-auto rounded-lg border border-brand-border bg-brand-surface-low p-3 font-mono text-[11px] text-brand-ink">
                        {app.cloudShellScript}
                      </pre>
                    </details>
                  ) : null}
                </div>
              );
            })}
          </div>

          <p className="text-xs text-brand-muted">
            Paste into Azure Portal → Cloud Shell (Bash). The script validates your signed-in
            tenant, previews additions, asks for confirmation, preserves unrelated grants, and
            re-verifies effective permissions. Re-running it is a no-op.
          </p>
        </div>
      )}
    </section>
  );
}

export function MicrosoftPermissionsTile({
  isAdmin,
  controlApiConfigured,
  permissionsUrl = MICROSOFT_PERMISSIONS_URL,
  spoke = false,
}: {
  isAdmin: boolean;
  controlApiConfigured: boolean;
  permissionsUrl?: string;
  spoke?: boolean;
}) {
  const [data, setData] = useState<MicrosoftPermissionsView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [copyError, setCopyError] = useState<string | null>(null);

  const load = useCallback(async () => {
    if (!controlApiConfigured) return;
    setRefreshing(true);
    setError(null);
    try {
      const res = await fetch(permissionsUrl, { cache: 'no-store' });
      const body = (await res.json().catch(() => ({}))) as {
        permissions?: unknown;
        message?: string;
        error?: string;
      };
      if (!res.ok) {
        if (res.status === 401) throw new Error('Session expired: sign in again');
        throw new Error(body.message || body.error || `HTTP ${res.status}`);
      }
      const parsed = readMicrosoftPermissionsAnswer(body.permissions);
      if (!parsed) throw new Error('Invalid Microsoft permissions response from hub.');
      setData(parsed);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not load Microsoft Graph permissions');
    } finally {
      setRefreshing(false);
    }
  }, [controlApiConfigured, permissionsUrl]);

  useEffect(() => {
    void load();
  }, [load]);

  async function handleCopy(key: string, script: string) {
    setCopyError(null);
    try {
      await navigator.clipboard.writeText(script);
      setCopiedKey(key);
      setTimeout(() => setCopiedKey((cur) => (cur === key ? null : cur)), 2_500);
    } catch {
      setCopyError('Clipboard access was denied. Expand the script below to copy it manually.');
    }
  }

  return (
    <MicrosoftPermissionsTileView
      data={data}
      error={controlApiConfigured ? error : 'Unavailable: this Pulse is not connected to the hub.'}
      loading={controlApiConfigured && !data && !error}
      refreshing={refreshing}
      isAdmin={isAdmin}
      copiedKey={copiedKey}
      copyError={copyError}
      onRefresh={() => void load()}
      onCopy={(k, s) => void handleCopy(k, s)}
      spoke={spoke}
    />
  );
}
