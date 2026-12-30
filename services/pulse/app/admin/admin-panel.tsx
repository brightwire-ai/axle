'use client';

import { useCallback, useEffect, useState } from 'react';
import { DocumentsPanel } from '@/components/documents-panel';
import { IntegrationsPanel } from '@/components/integrations-panel';
import { ModelSubscriptionsTile } from '@/components/model-subscriptions-tile';
import {
  cell,
  ExportLink,
  Notice,
  requestStatusLabel,
  rowCls,
  StackTable,
} from '@/components/shared/pulse-ui';
import { StatusBadge } from '@/components/status-badge';
import { TelemetryOptInCard } from '@/components/telemetry-opt-in-card';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import type {
  ControlApiAuditEvent,
  ControlApiRequest,
  ControlApiTenant,
  RagDocuments,
  RagSourceAction,
  RagSourceName,
  RequestKind,
} from '@/lib/control-api-types';
import { RAG_SOURCE_ACTIONS, RAG_SOURCE_NAMES, REQUEST_KINDS } from '@/lib/control-api-types';
import type { CredentialGate } from '@/lib/integrations/credential-catalog';
import type { SpokeSubscriptionTile } from '@/lib/model-auth';
import { SPOKE_PLAIN } from '@/lib/shared/notices';

export type AdminTab = 'status' | 'documents' | 'requests' | 'audit' | 'integrations' | 'actions';

export const ADMIN_TABS: readonly AdminTab[] = [
  'status',
  'documents',
  'requests',
  'audit',
  'integrations',
  'actions',
];

interface Props {
  isAdmin: boolean;
  tenant: { slug: string; displayName: string; profile: string };
  modules: string[];
  features: Record<string, boolean>;
  controlApiConfigured: boolean;
  accountUrl: string;
  /** "Use your own credentials" on the Integrations tab (computed on the server; no token). */
  credentialGate?: CredentialGate;
  /** Optional initial tab selected via `?tab=`. */
  initialTab?: AdminTab;
}

// biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
async function readJson(res: Response): Promise<any> {
  const text = await res.text();
  if (res.status === 401) throw new Error('Session expired: sign in again');
  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
  let body: any = {};
  try {
    body = text ? JSON.parse(text) : {};
  } catch {
    if (res.status === 403) {
      throw new Error('Forbidden: this session does not have permission for this action.');
    }
    throw new Error(`Unexpected response (HTTP ${res.status})`);
  }
  if (res.status === 403) {
    throw new Error(
      body?.error || 'Forbidden: this session does not have permission for this action.',
    );
  }
  if (!res.ok) throw new Error(body?.error || `HTTP ${res.status}`);
  return body;
}

const PENDING_ACTIONS: { id: string; label: string; icon: string }[] = [
  { id: 'models.change', label: 'Change model defaults', icon: 'tune' },
  { id: 'secrets.manage', label: 'Manage integration credentials', icon: 'key' },
  { id: 'gateway.restart', label: 'Restart the agent gateway', icon: 'restart_alt' },
  { id: 'integration.enable', label: 'Enable an integration', icon: 'extension' },
];

export function AdminPanel({
  isAdmin,
  tenant,
  modules,
  features,
  controlApiConfigured,
  accountUrl,
  credentialGate,
  initialTab,
}: Props) {
  const defaultTab: AdminTab =
    initialTab &&
    ADMIN_TABS.includes(initialTab) &&
    (initialTab !== 'integrations' || Boolean(features.integrations))
      ? initialTab
      : 'status';
  const [tenantState, setTenantState] = useState<ControlApiTenant | null>(null);
  const [tenantLoaded, setTenantLoaded] = useState(!controlApiConfigured);
  const [tenantErr, setTenantErr] = useState<string | null>(null);
  const [audit, setAudit] = useState<ControlApiAuditEvent[]>([]);
  const [auditErr, setAuditErr] = useState<string | null>(null);
  const [requests, setRequests] = useState<ControlApiRequest[]>([]);
  const [requestsErr, setRequestsErr] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [noticeError, setNoticeError] = useState(false);
  const [kind, setKind] = useState<RequestKind>('support');
  const [summary, setSummary] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [documents, setDocuments] = useState<RagDocuments | null>(null);
  const [documentsErr, setDocumentsErr] = useState<string | null>(null);
  const [ragSource, setRagSource] = useState<RagSourceName>('fireflies');
  const [ragAction, setRagAction] = useState<RagSourceAction>('resync');
  const [modelTile, setModelTile] = useState<SpokeSubscriptionTile | null>(null);
  const [modelTileErr, setModelTileErr] = useState<string | null>(null);

  // Model subscriptions tile (MS04, MS04b): hidden on any failure. Pulse admins sign in from it; it reloads after
  // a sign-in, sign-out or refresh ends.
  const loadModelTile = useCallback(() => {
    if (!controlApiConfigured) return;
    fetch('/api/admin/model-auth', { cache: 'no-store' })
      .then(readJson)
      .then((b) => {
        setModelTile(b.tile ?? null);
        setModelTileErr(null);
      })
      .catch((e) => {
        setModelTile(null);
        setModelTileErr(e instanceof Error ? e.message : 'request failed');
      });
  }, [controlApiConfigured]);

  const load = useCallback(async () => {
    if (!controlApiConfigured) return;
    fetch('/api/admin/tenant', { cache: 'no-store' })
      .then(readJson)
      .then((b) => {
        setTenantState(b?.tenant ?? null);
        setTenantErr(null);
      })
      .catch((e) =>
        setTenantErr(
          e instanceof Error && e.message ? e.message : 'Could not load tenant details.',
        ),
      )
      .finally(() => setTenantLoaded(true));
    fetch('/api/admin/audit?limit=50', { cache: 'no-store' })
      .then(readJson)
      .then((b) => setAudit(Array.isArray(b.events) ? b.events : []))
      .catch((e) => setAuditErr(e.message));
    fetch('/api/admin/requests', { cache: 'no-store' })
      .then(readJson)
      .then((b) => setRequests(Array.isArray(b.requests) ? b.requests : []))
      .catch((e) => setRequestsErr(e.message));
    loadModelTile();
    fetch('/api/admin/documents', { cache: 'no-store' })
      .then(readJson)
      .then((b) => setDocuments(b.documents ?? null))
      .catch((e) => setDocumentsErr(e.message));
  }, [controlApiConfigured, loadModelTile]);

  useEffect(() => {
    void load();
  }, [load]);

  async function submitRequest(e: React.FormEvent) {
    e.preventDefault();
    setSubmitting(true);
    setNotice(null);
    setNoticeError(false);
    try {
      const body = await readJson(
        await fetch('/api/admin/requests', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ kind, summary }),
        }),
      );
      setNotice(`Request ${body.request?.id ?? ''} recorded (${body.request?.status ?? 'open'}).`);
      setSummary('');
      void load();
    } catch (err) {
      setNoticeError(true);
      setNotice(err instanceof Error ? err.message : 'Request failed');
    } finally {
      setSubmitting(false);
    }
  }

  async function submitRagSource(e: React.FormEvent) {
    e.preventDefault();
    setSubmitting(true);
    setNotice(null);
    setNoticeError(false);
    try {
      const body = await readJson(
        await fetch('/api/admin/requests', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            kind: 'rag-source',
            summary: `${ragAction} document source ${ragSource}`,
            payload: { source: ragSource, action: ragAction },
          }),
        }),
      );
      setNotice(
        `Request ${body.request?.id ?? ''} recorded (${body.request?.status ?? 'open'}); the hub applies it.`,
      );
      void load();
    } catch (err) {
      setNoticeError(true);
      setNotice(err instanceof Error ? err.message : 'Request failed');
    } finally {
      setSubmitting(false);
    }
  }

  async function pendingAction(id: string) {
    setNotice(null);
    setNoticeError(false);
    try {
      const res = await fetch(`/api/admin/actions/${encodeURIComponent(id)}`, { method: 'POST' });
      const body = await res.json();
      setNotice(body.message || 'Coming via the Control API');
    } catch {
      setNotice('Coming via the Control API');
    }
  }

  return (
    <div className="space-y-6">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <p className="text-xs font-semibold uppercase tracking-wider text-brand-gold-deep">
            Tenant admin
          </p>
          <h1 className="mt-1 text-3xl font-extrabold text-brand-purple">{tenant.displayName}</h1>
          <p className="mt-2 max-w-2xl text-sm text-brand-ink-soft">
            Slug <code className="font-mono">{tenant.slug}</code>, profile{' '}
            <code className="font-mono">{tenant.profile}</code>. This console talks to the Control
            API only; base configuration, network policy and packs are owned by the hub and cannot
            be changed here.
          </p>
        </div>
        <a
          href={accountUrl}
          target="_blank"
          rel="noopener noreferrer"
          className="touch-target inline-flex items-center gap-2 rounded-full border border-brand-border px-4 py-2 text-sm font-semibold text-brand-purple hover:bg-brand-surface-mid"
        >
          <span className="material-symbol text-lg">manage_accounts</span>
          My account
        </a>
      </div>

      {!controlApiConfigured && (
        <Notice
          tone="warn"
          notice={SPOKE_PLAIN.controlApiNotConfigured.text}
          detail={SPOKE_PLAIN.controlApiNotConfigured.detail}
        />
      )}
      {notice && (
        <Notice
          role={noticeError ? 'alert' : 'status'}
          tone={noticeError ? 'error' : 'neutral'}
          notice={notice}
        />
      )}

      <Tabs defaultValue={defaultTab}>
        <TabsList>
          <TabsTrigger value="status">Status</TabsTrigger>
          <TabsTrigger value="documents">Documents</TabsTrigger>
          <TabsTrigger value="requests">Requests</TabsTrigger>
          <TabsTrigger value="audit">Audit</TabsTrigger>
          {features.integrations && <TabsTrigger value="integrations">Integrations</TabsTrigger>}
          <TabsTrigger value="actions">Actions</TabsTrigger>
        </TabsList>

        <TabsContent value="status" className="space-y-4">
          <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-3">
            <Panel title="Features">
              <ul className="space-y-1 text-sm">
                {Object.entries(features).map(([k, v]) => (
                  <li key={k} className="flex items-center justify-between">
                    <span>{k}</span>
                    <StatusBadge status={v ? 'healthy' : 'unknown'} label={v ? 'on' : 'off'} />
                  </li>
                ))}
              </ul>
            </Panel>
            <Panel title="Modules">
              {modules.length ? (
                <ul className="space-y-1 text-sm">
                  {modules.map((m) => (
                    <li key={m} className="font-mono">
                      {m}
                    </li>
                  ))}
                </ul>
              ) : (
                <Notice>No modules opted in.</Notice>
              )}
            </Panel>
            <Panel title="Tenant (Control API)">
              {(() => {
                const scalarEntries = tenantState
                  ? Object.entries(tenantState)
                      .filter(
                        ([, v]) =>
                          typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean',
                      )
                      .slice(0, 12)
                  : [];
                if (tenantErr) {
                  return <Notice role="alert" tone="error" notice={tenantErr} />;
                }
                if (scalarEntries.length > 0) {
                  return (
                    <dl className="space-y-1 text-sm">
                      {scalarEntries.map(([k, v]) => (
                        <div key={k} className="flex justify-between gap-3">
                          <dt className="text-brand-muted">{k}</dt>
                          <dd className="min-w-0 break-words text-right font-mono">{String(v)}</dd>
                        </div>
                      ))}
                    </dl>
                  );
                }
                if (!controlApiConfigured) {
                  return (
                    <Notice detail={SPOKE_PLAIN.controlApiNotConfigured.detail}>
                      Tenant details are unavailable until the hub connection is configured.
                    </Notice>
                  );
                }
                if (tenantLoaded) {
                  return <Notice>Tenant details are unavailable from the Control API.</Notice>;
                }
                return <p className="text-sm text-brand-muted">Loading…</p>;
              })()}
            </Panel>
            {!features.integrations && (
              <ModelSubscriptionsTile
                tile={modelTile}
                onChanged={loadModelTile}
                loadError={modelTileErr}
                isAdmin={isAdmin}
              />
            )}
          </div>
          {controlApiConfigured && (
            <TelemetryOptInCard apiUrl="/api/admin/telemetry-opt-in" canEdit={isAdmin} spoke />
          )}
        </TabsContent>

        <TabsContent value="documents" className="space-y-4">
          {documentsErr ? (
            <Notice role="alert" tone="error" notice={documentsErr} />
          ) : (
            <DocumentsPanel documents={documents} />
          )}
          {isAdmin && (
            <Panel title="Request a source change">
              <form
                onSubmit={submitRagSource}
                className="flex flex-col gap-3 sm:flex-row sm:items-end"
              >
                <label className="flex flex-col text-xs font-semibold text-brand-muted">
                  Source
                  <select
                    value={ragSource}
                    onChange={(e) => setRagSource(e.target.value as RagSourceName)}
                    className="touch-target mt-1 rounded-lg border border-brand-border bg-brand-surface px-3 py-2 text-sm text-brand-ink"
                  >
                    {RAG_SOURCE_NAMES.map((s) => (
                      <option key={s} value={s}>
                        {s}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="flex flex-col text-xs font-semibold text-brand-muted">
                  Action
                  <select
                    value={ragAction}
                    onChange={(e) => setRagAction(e.target.value as RagSourceAction)}
                    className="touch-target mt-1 rounded-lg border border-brand-border bg-brand-surface px-3 py-2 text-sm text-brand-ink"
                  >
                    {RAG_SOURCE_ACTIONS.map((a) => (
                      <option key={a} value={a}>
                        {a}
                      </option>
                    ))}
                  </select>
                </label>
                <button
                  type="submit"
                  disabled={submitting || !controlApiConfigured}
                  className="touch-target rounded-full bg-brand-purple px-5 py-2 text-sm font-semibold text-brand-surface disabled:opacity-50"
                >
                  {submitting ? 'Sending…' : 'Request'}
                </button>
              </form>
            </Panel>
          )}
        </TabsContent>

        <TabsContent value="requests" className="space-y-4">
          <Panel title="New change request">
            {isAdmin ? (
              <form
                onSubmit={submitRequest}
                className="flex flex-col gap-3 sm:flex-row sm:items-end"
              >
                <label className="flex flex-col text-xs font-semibold text-brand-muted">
                  Kind
                  <select
                    value={kind}
                    onChange={(e) => setKind(e.target.value as RequestKind)}
                    className="touch-target mt-1 rounded-lg border border-brand-border bg-brand-surface px-3 py-2 text-sm text-brand-ink"
                  >
                    {REQUEST_KINDS.map((k) => (
                      <option key={k} value={k}>
                        {k}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="flex flex-1 flex-col text-xs font-semibold text-brand-muted">
                  Summary
                  <input
                    value={summary}
                    onChange={(e) => setSummary(e.target.value)}
                    required
                    maxLength={500}
                    placeholder="What should change and why"
                    className="touch-target mt-1 rounded-lg border border-brand-border bg-brand-surface px-3 py-2 text-sm text-brand-ink"
                  />
                </label>
                <button
                  type="submit"
                  disabled={submitting || !controlApiConfigured}
                  className="touch-target rounded-full bg-brand-purple px-5 py-2 text-sm font-semibold text-brand-surface disabled:opacity-50"
                >
                  {submitting ? 'Sending…' : 'Submit'}
                </button>
              </form>
            ) : (
              <Notice>Only pulse-admin users can open change requests.</Notice>
            )}
          </Panel>
          <Panel
            title="Requests"
            actions={
              controlApiConfigured && !requestsErr ? (
                <ExportLink href="/api/admin/export/requests" />
              ) : undefined
            }
          >
            {requestsErr ? (
              <Notice role="alert" tone="error" notice={requestsErr} />
            ) : requests.length ? (
              <StackTable
                caption="Requests"
                captionSrOnly
                columns={['Kind', 'Summary', 'Status']}
                count={requests.length}
                empty="No requests yet."
              >
                {requests.map((r) => (
                  <tr key={r.id} className={rowCls}>
                    <th scope="row" className={`${cell} font-mono font-normal`}>
                      {r.kind}
                    </th>
                    <td className={cell}>{r.summary}</td>
                    <td className={cell}>
                      <StatusBadge
                        status={
                          r.status === 'applied'
                            ? 'healthy'
                            : r.status === 'rejected'
                              ? 'down'
                              : 'unknown'
                        }
                        label={requestStatusLabel(r.status)}
                      />
                    </td>
                  </tr>
                ))}
              </StackTable>
            ) : (
              <Notice
                detail={!controlApiConfigured ? SPOKE_PLAIN.controlApiNotConfigured.detail : null}
              >
                {controlApiConfigured
                  ? 'No requests yet.'
                  : SPOKE_PLAIN.controlApiNotConfigured.text}
              </Notice>
            )}
          </Panel>
        </TabsContent>

        <TabsContent value="audit">
          <Panel
            title="Audit stream (latest 50)"
            actions={
              controlApiConfigured && isAdmin && !auditErr ? (
                <ExportLink href="/api/admin/export/audit" />
              ) : undefined
            }
          >
            {auditErr ? (
              <Notice role="alert" tone="error" notice={auditErr} />
            ) : audit.length ? (
              <StackTable
                caption="Audit stream (latest 50)"
                captionSrOnly
                columns={['Time', 'Event', 'Actor', 'Subject']}
                count={audit.length}
                empty="No events."
              >
                {audit.map((e, i) => (
                  <tr key={(e.id as string) ?? i} className={rowCls}>
                    <th
                      scope="row"
                      className={`${cell} font-mono text-xs font-normal text-brand-muted`}
                    >
                      {String(e.at ?? e.ts ?? '')}
                    </th>
                    <td className={`${cell} font-semibold text-brand-purple`}>{e.event}</td>
                    <td className={`${cell} text-brand-ink-soft`}>{e.actor || '—'}</td>
                    <td className={`${cell} text-brand-muted`}>{e.subject || '—'}</td>
                  </tr>
                ))}
              </StackTable>
            ) : (
              <Notice
                detail={!controlApiConfigured ? SPOKE_PLAIN.controlApiNotConfigured.detail : null}
              >
                {controlApiConfigured ? 'No events.' : SPOKE_PLAIN.controlApiNotConfigured.text}
              </Notice>
            )}
          </Panel>
        </TabsContent>

        {features.integrations && (
          <TabsContent value="integrations" className="space-y-4">
            {/* AI model subscriptions live with the other connections (Casey 2026-10-08); Status keeps them only when the
                Integrations tab is off. The default-model picker (C90.1) is an Integrations-tab control only. */}
            <ModelSubscriptionsTile
              tile={modelTile}
              onChanged={loadModelTile}
              loadError={modelTileErr}
              isAdmin={isAdmin}
              pickers
            />
            <IntegrationsPanel
              isAdmin={isAdmin}
              controlApiConfigured={controlApiConfigured}
              credentialGate={credentialGate}
              showMercury
              spoke
            />
          </TabsContent>
        )}

        <TabsContent value="actions">
          <Panel title="Actions moving to the Control API">
            <p className="mb-3 text-sm text-brand-ink-soft">
              These used to write to the cluster from Pulse. They now go through the Control API
              (PRD 12.3); each button reports the current state of that route.
            </p>
            {!isAdmin && <Notice className="mb-3">Only pulse-admin users can run actions.</Notice>}
            <div className="grid gap-3 sm:grid-cols-2">
              {PENDING_ACTIONS.map((a) => (
                <button
                  key={a.id}
                  type="button"
                  onClick={() => pendingAction(a.id)}
                  disabled={!isAdmin}
                  className="touch-target flex items-center gap-3 rounded-[var(--radius-card)] border border-brand-border bg-brand-surface p-4 text-left text-sm font-semibold text-brand-purple hover:bg-brand-surface-mid disabled:opacity-50"
                >
                  <span className="material-symbol text-lg">{a.icon}</span>
                  {a.label}
                  <span className="ml-auto rounded-full bg-brand-purple/10 px-2 py-0.5 text-[10px] font-semibold">
                    Control API
                  </span>
                </button>
              ))}
            </div>
          </Panel>
        </TabsContent>
      </Tabs>
    </div>
  );
}

function Panel({
  title,
  actions,
  children,
}: {
  title: string;
  actions?: React.ReactNode;
  children: React.ReactNode;
}) {
  return (
    <section className="rounded-[var(--radius-card)] border border-brand-border bg-brand-surface-low p-5 shadow-[var(--shadow-brand-sm)]">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-xs font-bold uppercase tracking-wide text-brand-muted">{title}</h2>
        {actions}
      </div>
      {children}
    </section>
  );
}
