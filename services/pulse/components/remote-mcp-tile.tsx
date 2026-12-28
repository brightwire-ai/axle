'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { Notice } from '@/components/shared/pulse-ui';
import { StatusBadge } from '@/components/status-badge';
import {
  defaultSelectedReadOnlyTools,
  REMOTE_MCP_PRESETS,
  REMOTE_MCP_URL,
  type RemoteMcpAuthType,
  type RemoteMcpConnector,
  type RemoteMcpDiscoverResult,
  type RemoteMcpPreset,
  scrubRemoteMcpError,
  statusBadgeFor,
  validateRemoteMcpInput,
} from '@/lib/integrations/remote-mcp';

/**
 * Admin -> Integrations "Remote MCP Servers" tile (docs/plan/remote-mcp-integrations-plan.md, U5).
 * Lets a spoke admin connect read-only external MCP servers (Bearer/API Key, None, or OAuth 2.1 /
 * Axle Observer in U6/U7) with one-click tool discovery, read-only tool selection, and disconnect.
 * Bearer credentials live in an uncontrolled password input cleared immediately on submit.
 */

const primaryBtn =
  'touch-target inline-flex items-center gap-2 self-start rounded-full bg-brand-purple px-5 py-2 text-sm font-semibold text-brand-surface disabled:opacity-50';
const secondaryBtn =
  'touch-target inline-flex items-center gap-1.5 rounded-lg border border-brand-border px-3 py-1.5 text-sm font-medium text-brand-ink hover:bg-brand-surface disabled:opacity-50';
const dangerBtn =
  'touch-target inline-flex items-center gap-1 rounded-lg border border-red-300 px-3 py-1.5 text-xs font-semibold text-red-700 hover:bg-red-50 disabled:opacity-50';

export interface RemoteMcpTileViewProps {
  enabled: boolean;
  loading: boolean;
  connectors: readonly RemoteMcpConnector[];
  isAdmin: boolean;
  error?: string | null;
  notice?: string | null;
  adding?: boolean;
  busy?: 'discover' | 'connect' | 'update' | 'delete' | null;
  selectedPresetId?: string;
  draftName?: string;
  draftUrl?: string;
  draftAuthType?: RemoteMcpAuthType;
  discoverResult?: RemoteMcpDiscoverResult | null;
  selectedTools?: readonly string[];
  editingConnectorId?: string | null;
  editingTools?: readonly string[];
  onStartAdd?: () => void;
  onCancelAdd?: () => void;
  onSelectPreset?: (preset: RemoteMcpPreset) => void;
  onChangeName?: (v: string) => void;
  onChangeUrl?: (v: string) => void;
  onChangeAuthType?: (v: RemoteMcpAuthType) => void;
  onDiscover?: (bearerToken: string) => void;
  onToggleTool?: (toolName: string) => void;
  onCreate?: (bearerToken: string) => void;
  onStartEditTools?: (connector: RemoteMcpConnector) => void;
  onCancelEditTools?: () => void;
  onToggleEditTool?: (toolName: string) => void;
  onSaveEditTools?: (connectorId: string) => void;
  onDisconnect?: (connector: RemoteMcpConnector) => void;
  onStartOAuth?: () => void;
  onReconnect?: (connector: RemoteMcpConnector) => void;
}

/** Pure presentation component, tested with renderToStaticMarkup. */
export function RemoteMcpTileView({
  enabled,
  loading,
  connectors,
  isAdmin,
  error,
  notice,
  adding = false,
  busy = null,
  selectedPresetId = 'custom',
  draftName = '',
  draftUrl = '',
  draftAuthType = 'bearer',
  discoverResult = null,
  selectedTools = [],
  editingConnectorId = null,
  editingTools = [],
  onStartAdd,
  onCancelAdd,
  onSelectPreset,
  onChangeName,
  onChangeUrl,
  onChangeAuthType,
  onDiscover,
  onToggleTool,
  onCreate,
  onStartEditTools,
  onCancelEditTools,
  onToggleEditTool,
  onSaveEditTools,
  onDisconnect,
  onStartOAuth,
  onReconnect,
}: RemoteMcpTileViewProps) {
  const tokenInputRef = useRef<HTMLInputElement | null>(null);
  const activeCount = connectors.filter((c) => c.status === 'active').length;
  const headerBadge = !enabled
    ? { status: 'unknown' as const, label: 'off' }
    : activeCount > 0
      ? { status: 'healthy' as const, label: `${activeCount} connected` }
      : { status: 'unknown' as const, label: 'none connected' };

  const readAndClearToken = (): string => {
    const val = tokenInputRef.current?.value ?? '';
    if (tokenInputRef.current) tokenInputRef.current.value = '';
    return val;
  };

  return (
    <section
      aria-label="Remote MCP Servers"
      data-integration="remote-mcp"
      className="rounded-[var(--radius-card)] border border-brand-border bg-brand-surface-low p-5 shadow-[var(--shadow-brand-sm)] lg:col-span-2"
    >
      <div className="mb-3 flex flex-wrap items-center justify-between gap-3">
        <h2 className="flex items-center gap-2 text-base font-bold text-brand-purple">
          <span className="material-symbol text-lg">hub</span>
          Remote MCP Servers
        </h2>
        <div className="flex items-center gap-2">
          <StatusBadge status={headerBadge.status} label={headerBadge.label} />
          {enabled && isAdmin && !adding ? (
            <button type="button" onClick={onStartAdd} className={primaryBtn}>
              <span className="material-symbol text-lg">add</span>
              Add MCP Server
            </button>
          ) : null}
        </div>
      </div>

      <p className="text-sm text-brand-ink-soft">
        Connect external HTTPS MCP servers to this workspace with read-only tool allowlists enforced
        by the governed gateway. Credentials are stored write-only in Secret Manager.
      </p>

      {error ? <Notice role="alert" tone="error" notice={error} className="mt-3" /> : null}
      {notice ? <Notice className="mt-3">{notice}</Notice> : null}

      {loading ? (
        <p className="mt-3 text-sm text-brand-muted">Loading remote MCP servers…</p>
      ) : !enabled ? (
        <Notice className="mt-3" detail="Helm chart flag: remoteMcp.enabled">
          Remote MCP servers are turned off for this deployment. Ask your Hub Admin to enable them.
        </Notice>
      ) : (
        <div className="mt-4 space-y-4">
          {adding && isAdmin ? (
            <form
              aria-label="Add Remote MCP Server"
              autoComplete="off"
              className="space-y-4 rounded-xl border border-brand-border bg-brand-surface p-4 text-sm"
              onSubmit={(e) => {
                e.preventDefault();
                onCreate?.(readAndClearToken());
              }}
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h3 className="font-bold text-brand-purple">Add Remote MCP Server</h3>
                <button type="button" onClick={onCancelAdd} className={secondaryBtn}>
                  Cancel
                </button>
              </div>

              <div>
                <p className="mb-2 text-xs font-semibold uppercase tracking-wide text-brand-muted">
                  Presets
                </p>
                <div className="flex flex-wrap gap-2">
                  {REMOTE_MCP_PRESETS.map((preset) => (
                    <button
                      key={preset.id}
                      type="button"
                      onClick={() => onSelectPreset?.(preset)}
                      className={`touch-target rounded-full border px-3 py-1 text-xs font-semibold ${
                        selectedPresetId === preset.id
                          ? 'border-brand-purple bg-brand-purple text-brand-surface'
                          : 'border-brand-border bg-brand-surface-low text-brand-ink'
                      }`}
                    >
                      {preset.label}
                    </button>
                  ))}
                </div>
              </div>

              <div className="grid gap-3 sm:grid-cols-2">
                <label className="block text-xs">
                  <span className="font-semibold text-brand-ink">Connector name</span>
                  <input
                    type="text"
                    name="connector-name"
                    value={draftName}
                    onChange={(e) => onChangeName?.(e.target.value)}
                    placeholder="github-ro"
                    disabled={busy !== null}
                    className="touch-target mt-1 block w-full rounded border border-brand-border bg-brand-surface-low px-2.5 py-1.5 font-mono text-sm md:min-h-10"
                  />
                </label>
                <label className="block text-xs">
                  <span className="font-semibold text-brand-ink">Server URL (HTTPS)</span>
                  <input
                    type="url"
                    name="connector-url"
                    value={draftUrl}
                    onChange={(e) => onChangeUrl?.(e.target.value)}
                    placeholder="https://mcp.example.com/mcp"
                    disabled={busy !== null}
                    className="touch-target mt-1 block w-full rounded border border-brand-border bg-brand-surface-low px-2.5 py-1.5 font-mono text-sm md:min-h-10"
                  />
                </label>
              </div>

              <fieldset className="space-y-2">
                <legend className="text-xs font-semibold text-brand-ink">Authentication</legend>
                <div className="flex flex-wrap gap-3 text-xs">
                  {(
                    [
                      ['none', 'None (public read-only)'],
                      ['bearer', 'Bearer / API Key'],
                      ['oauth2', 'OAuth 2.1 (browser sign-in)'],
                    ] as const
                  ).map(([val, label]) => (
                    <label key={val} className="touch-target inline-flex items-center gap-1.5">
                      <input
                        type="radio"
                        name="remote-mcp-auth"
                        value={val}
                        checked={draftAuthType === val}
                        onChange={() => onChangeAuthType?.(val)}
                        disabled={busy !== null}
                      />
                      <span>{label}</span>
                    </label>
                  ))}
                </div>
              </fieldset>

              {draftAuthType === 'bearer' ? (
                <label className="block text-xs">
                  <span className="font-semibold text-brand-ink">
                    Bearer token / API key (write-only)
                  </span>
                  <input
                    ref={tokenInputRef}
                    type="password"
                    name="remote-mcp-bearer"
                    autoComplete="off"
                    autoCorrect="off"
                    autoCapitalize="off"
                    spellCheck={false}
                    data-1p-ignore="true"
                    data-lpignore="true"
                    disabled={busy !== null}
                    placeholder="Paste token — cleared immediately on submit"
                    className="touch-target mt-1 block w-full rounded border border-brand-border bg-brand-surface-low px-2.5 py-1.5 font-mono text-sm md:min-h-10"
                  />
                </label>
              ) : null}

              {draftAuthType === 'oauth2' ? (
                <p className="rounded-lg border border-brand-border bg-brand-surface-low px-3 py-2 text-xs text-brand-ink-soft">
                  Click <strong>Authenticate in browser</strong> to sign in with OAuth 2.1 + PKCE
                  (or Axle Observer Consent when connecting to another Axle Hub). Tokens are stored
                  directly in Secret Manager and read-only tools are selected automatically.
                </p>
              ) : null}

              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  disabled={busy !== null || !draftUrl.trim()}
                  onClick={() => onDiscover?.(tokenInputRef.current?.value ?? '')}
                  className={secondaryBtn}
                >
                  <span className="material-symbol text-base">travel_explore</span>
                  {busy === 'discover' ? 'Discovering…' : 'Test & Discover Tools'}
                </button>
                {draftAuthType === 'oauth2' ? (
                  <button
                    type="button"
                    disabled={busy !== null || !draftName.trim() || !draftUrl.trim()}
                    onClick={() => onStartOAuth?.()}
                    className={primaryBtn}
                  >
                    <span className="material-symbol text-base">open_in_new</span>
                    {busy === 'connect' ? 'Redirecting…' : 'Authenticate in browser'}
                  </button>
                ) : (
                  <button type="submit" disabled={busy !== null} className={primaryBtn}>
                    {busy === 'connect' ? 'Connecting…' : 'Connect (Read-Only)'}
                  </button>
                )}
              </div>

              {discoverResult ? (
                <div className="space-y-2 rounded-lg border border-brand-border bg-brand-surface-low p-3">
                  <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                    <span className="font-semibold text-brand-ink">
                      Discovered {discoverResult.tools.length} tool
                      {discoverResult.tools.length === 1 ? '' : 's'} on{' '}
                      <code className="break-all font-mono">{discoverResult.host}</code> (
                      {discoverResult.readOnlyCount} read-only, {discoverResult.writeCount} write)
                    </span>
                    {!discoverResult.hostAllowed ? (
                      <span className="rounded bg-amber-100 px-2 py-0.5 font-semibold text-amber-900">
                        Requires Hub Admin approval
                      </span>
                    ) : null}
                  </div>
                  {discoverResult.requiresAuth ? (
                    <p className="text-xs text-amber-800">
                      Server requested authentication ({discoverResult.authHint.type}). Enter a
                      token and re-run discovery to preview tools.
                    </p>
                  ) : discoverResult.tools.length === 0 ? (
                    <p className="text-xs text-brand-muted">No tools reported by this server.</p>
                  ) : (
                    <ul className="max-h-56 space-y-1.5 overflow-y-auto pr-1 text-xs">
                      {discoverResult.tools.map((tool) => {
                        const checked = selectedTools.includes(tool.name);
                        return (
                          <li
                            key={tool.name}
                            className="flex items-start justify-between gap-2 rounded border border-brand-border/60 px-2 py-1.5"
                          >
                            <label className="touch-target flex flex-1 items-start gap-2 py-1 md:min-w-0">
                              <input
                                type="checkbox"
                                checked={checked}
                                disabled={!tool.readOnly || busy !== null}
                                onChange={() => onToggleTool?.(tool.name)}
                                className="mt-0.5 shrink-0"
                              />
                              <span className="min-w-0 break-words">
                                <code className="break-all font-mono font-semibold text-brand-ink">
                                  {tool.name}
                                </code>
                                {tool.description ? (
                                  <span className="block text-brand-muted">{tool.description}</span>
                                ) : null}
                              </span>
                            </label>
                            <span
                              className={`shrink-0 rounded px-1.5 py-0.5 text-[10px] font-semibold uppercase ${
                                tool.readOnly
                                  ? 'bg-emerald-100 text-emerald-800'
                                  : 'bg-amber-100 text-amber-900'
                              }`}
                            >
                              {tool.readOnly ? 'read-only' : 'write (blocked)'}
                            </span>
                          </li>
                        );
                      })}
                    </ul>
                  )}
                </div>
              ) : null}
            </form>
          ) : null}

          {connectors.length === 0 ? (
            <Notice>
              No remote MCP servers connected yet.
              {!isAdmin ? ' Ask a workspace admin to connect one.' : ''}
            </Notice>
          ) : (
            <ul className="divide-y divide-brand-border rounded-xl border border-brand-border bg-brand-surface">
              {connectors.map((c) => {
                const badge = statusBadgeFor(c.status);
                const isEditing = editingConnectorId === c.id;
                return (
                  <li key={c.id} className="space-y-3 p-4">
                    <div className="flex flex-wrap items-start justify-between gap-3">
                      <div className="min-w-0 flex-1 space-y-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="break-all font-mono text-sm font-bold text-brand-ink">
                            {c.name}
                          </span>
                          <StatusBadge status={badge.status} label={badge.label} />
                          <span className="rounded bg-brand-surface-low px-2 py-0.5 text-[11px] font-semibold text-brand-ink-soft">
                            {c.mode}
                          </span>
                          <span className="rounded bg-brand-surface-low px-2 py-0.5 text-[11px] text-brand-muted">
                            auth: {c.authType}
                          </span>
                        </div>
                        <p className="break-all font-mono text-xs text-brand-muted">{c.url}</p>
                        <p className="break-words text-xs text-brand-ink-soft">
                          {c.allowedTools.length} allowlisted tool
                          {c.allowedTools.length === 1 ? '' : 's'} · personas:{' '}
                          <code className="break-all font-mono">
                            {c.allowedPersonas.join(', ')}
                          </code>
                        </p>
                        {c.lastError ? (
                          <Notice role="alert" tone="error" notice={c.lastError} className="mt-2" />
                        ) : null}
                      </div>

                      {isAdmin ? (
                        <div className="flex flex-wrap items-center gap-2">
                          {c.status === 'needs_reauth' && c.authType === 'oauth2' ? (
                            <button
                              type="button"
                              disabled={busy !== null}
                              onClick={() => onReconnect?.(c)}
                              className={primaryBtn}
                            >
                              Reconnect
                            </button>
                          ) : null}
                          {c.discoveredTools.length > 0 ? (
                            <button
                              type="button"
                              disabled={busy !== null}
                              onClick={() =>
                                isEditing ? onCancelEditTools?.() : onStartEditTools?.(c)
                              }
                              className={secondaryBtn}
                            >
                              {isEditing ? 'Close tools' : 'Manage tools'}
                            </button>
                          ) : null}
                          <button
                            type="button"
                            disabled={busy !== null}
                            onClick={() => onDisconnect?.(c)}
                            className={dangerBtn}
                          >
                            Disconnect
                          </button>
                        </div>
                      ) : null}
                    </div>

                    {isEditing && isAdmin ? (
                      <div className="space-y-2 rounded-lg border border-brand-border bg-brand-surface-low p-3 text-xs">
                        <p className="font-semibold text-brand-ink">
                          Allowlisted read-only tools for{' '}
                          <code className="font-mono">{c.name}</code>
                        </p>
                        <ul className="max-h-48 space-y-1 overflow-y-auto">
                          {c.discoveredTools.map((tool) => (
                            <li key={tool.name} className="flex items-center justify-between gap-2">
                              <label className="touch-target flex flex-1 items-center gap-2 md:min-w-0">
                                <input
                                  type="checkbox"
                                  checked={editingTools.includes(tool.name)}
                                  disabled={
                                    (!tool.readOnly && c.mode === 'read-only') || busy !== null
                                  }
                                  onChange={() => onToggleEditTool?.(tool.name)}
                                  className="shrink-0"
                                />
                                <code className="min-w-0 break-all font-mono">{tool.name}</code>
                              </label>
                              <span className="shrink-0 text-[10px] uppercase text-brand-muted">
                                {tool.readOnly ? 'read-only' : 'write'}
                              </span>
                            </li>
                          ))}
                        </ul>
                        <div className="flex flex-wrap gap-2 pt-1">
                          <button
                            type="button"
                            disabled={busy !== null}
                            onClick={() => onSaveEditTools?.(c.id)}
                            className={primaryBtn}
                          >
                            {busy === 'update' ? 'Saving…' : 'Save tools'}
                          </button>
                          <button
                            type="button"
                            disabled={busy !== null}
                            onClick={onCancelEditTools}
                            className={secondaryBtn}
                          >
                            Cancel
                          </button>
                        </div>
                      </div>
                    ) : null}
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      )}
    </section>
  );
}

export function RemoteMcpTile({
  isAdmin,
  controlApiConfigured,
  baseUrl = REMOTE_MCP_URL,
}: {
  isAdmin: boolean;
  controlApiConfigured: boolean;
  baseUrl?: string;
}) {
  const [enabled, setEnabled] = useState(true);
  const [loading, setLoading] = useState(controlApiConfigured);
  const [connectors, setConnectors] = useState<RemoteMcpConnector[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const [adding, setAdding] = useState(false);
  const [busy, setBusy] = useState<'discover' | 'connect' | 'update' | 'delete' | null>(null);
  const [selectedPresetId, setSelectedPresetId] = useState('custom');
  const [draftName, setDraftName] = useState('');
  const [draftUrl, setDraftUrl] = useState('');
  const [draftAuthType, setDraftAuthType] = useState<RemoteMcpAuthType>('bearer');
  const [discoverResult, setDiscoverResult] = useState<RemoteMcpDiscoverResult | null>(null);
  const [selectedTools, setSelectedTools] = useState<string[]>([]);

  const [editingConnectorId, setEditingConnectorId] = useState<string | null>(null);
  const [editingTools, setEditingTools] = useState<string[]>([]);

  const load = useCallback(async () => {
    if (!controlApiConfigured) {
      setLoading(false);
      setEnabled(false);
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const res = await fetch(baseUrl, { cache: 'no-store', credentials: 'same-origin' });
      const json = (await res.json().catch(() => null)) as {
        enabled?: boolean;
        connectors?: RemoteMcpConnector[];
        error?: string;
      } | null;
      if (!res.ok) {
        throw new Error(json?.error ?? `Pulse returned HTTP ${res.status}`);
      }
      setEnabled(json?.enabled !== false);
      setConnectors(Array.isArray(json?.connectors) ? json.connectors : []);
    } catch (e) {
      setError(
        e instanceof Error ? scrubRemoteMcpError(e.message) : 'Failed to load Remote MCP servers.',
      );
    } finally {
      setLoading(false);
    }
  }, [baseUrl, controlApiConfigured]);

  useEffect(() => {
    void load();
  }, [load]);

  function handleSelectPreset(preset: RemoteMcpPreset) {
    setSelectedPresetId(preset.id);
    if (preset.defaultName) setDraftName(preset.defaultName);
    if (preset.defaultUrl) setDraftUrl(preset.defaultUrl);
    setDraftAuthType(preset.suggestedAuth === 'axle-observer' ? 'bearer' : preset.suggestedAuth);
    setDiscoverResult(null);
    setSelectedTools([]);
    setError(null);
  }

  async function handleDiscover(bearerToken: string) {
    setError(null);
    setNotice(null);
    setBusy('discover');
    try {
      const res = await fetch(`${baseUrl}/discover`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        credentials: 'same-origin',
        cache: 'no-store',
        body: JSON.stringify({
          url: draftUrl.trim(),
          ...(bearerToken.trim() ? { bearerToken: bearerToken.trim() } : {}),
        }),
      });
      const json = (await res.json().catch(() => null)) as
        | (RemoteMcpDiscoverResult & { error?: string })
        | null;
      if (!res.ok || !json) {
        throw new Error(json?.error ?? `Discovery failed (HTTP ${res.status})`);
      }
      setDiscoverResult(json);
      setSelectedTools(defaultSelectedReadOnlyTools(json.tools ?? []));
    } catch (e) {
      setError(e instanceof Error ? scrubRemoteMcpError(e.message) : 'Discovery failed.');
    } finally {
      setBusy(null);
    }
  }

  async function handleCreate(bearerToken: string) {
    setError(null);
    setNotice(null);
    const problem = validateRemoteMcpInput({
      name: draftName,
      url: draftUrl,
      authType: draftAuthType,
      bearerToken,
    });
    if (problem) {
      setError(problem);
      return;
    }
    setBusy('connect');
    try {
      const res = await fetch(baseUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        credentials: 'same-origin',
        cache: 'no-store',
        body: JSON.stringify({
          name: draftName.trim().toLowerCase(),
          url: draftUrl.trim(),
          authType: draftAuthType,
          mode: 'read-only',
          allowedTools: selectedTools,
          discoveredTools: discoverResult?.tools ?? [],
          ...(draftAuthType === 'bearer' ? { bearerToken: bearerToken.trim() } : {}),
        }),
      });
      const json = (await res.json().catch(() => null)) as {
        connector?: RemoteMcpConnector;
        error?: string;
      } | null;
      if (!res.ok || !json?.connector) {
        throw new Error(json?.error ?? `Could not connect server (HTTP ${res.status})`);
      }
      const created = json.connector;
      setConnectors((prev) => [created, ...prev]);
      setAdding(false);
      setDraftName('');
      setDraftUrl('');
      setDiscoverResult(null);
      setSelectedTools([]);
      setNotice(
        created.status === 'pending_approval'
          ? `Added ${created.name}. Waiting for Hub Admin approval before agents can use it.`
          : `Connected ${created.name} in read-only mode.`,
      );
    } catch (e) {
      setError(e instanceof Error ? scrubRemoteMcpError(e.message) : 'Could not connect server.');
    } finally {
      setBusy(null);
    }
  }

  async function handleSaveEditTools(connectorId: string) {
    setError(null);
    setNotice(null);
    setBusy('update');
    try {
      const res = await fetch(`${baseUrl}/${encodeURIComponent(connectorId)}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        credentials: 'same-origin',
        cache: 'no-store',
        body: JSON.stringify({ allowedTools: editingTools }),
      });
      const json = (await res.json().catch(() => null)) as {
        connector?: RemoteMcpConnector;
        error?: string;
      } | null;
      if (!res.ok || !json?.connector) {
        throw new Error(json?.error ?? `Could not save tools (HTTP ${res.status})`);
      }
      const updated = json.connector;
      setConnectors((prev) => prev.map((c) => (c.id === connectorId ? updated : c)));
      setEditingConnectorId(null);
      setNotice(`Updated allowlisted tools for ${updated.name}.`);
    } catch (e) {
      setError(e instanceof Error ? scrubRemoteMcpError(e.message) : 'Could not update tools.');
    } finally {
      setBusy(null);
    }
  }

  async function handleDisconnect(connector: RemoteMcpConnector) {
    setError(null);
    setNotice(null);
    setBusy('delete');
    try {
      const res = await fetch(`${baseUrl}/${encodeURIComponent(connector.id)}`, {
        method: 'DELETE',
        headers: { 'content-type': 'application/json' },
        credentials: 'same-origin',
        cache: 'no-store',
      });
      const json = (await res.json().catch(() => null)) as { error?: string } | null;
      if (!res.ok) {
        throw new Error(json?.error ?? `Could not disconnect server (HTTP ${res.status})`);
      }
      setConnectors((prev) => prev.filter((c) => c.id !== connector.id));
      if (editingConnectorId === connector.id) setEditingConnectorId(null);
      setNotice(`Disconnected ${connector.name}.`);
    } catch (e) {
      setError(
        e instanceof Error ? scrubRemoteMcpError(e.message) : 'Could not disconnect server.',
      );
    } finally {
      setBusy(null);
    }
  }

  async function handleStartOAuth(target?: { id?: string; name: string; url: string }) {
    setError(null);
    setNotice(null);
    const name = (target?.name ?? draftName).trim().toLowerCase();
    const url = (target?.url ?? draftUrl).trim();
    const problem = validateRemoteMcpInput({ name, url, authType: 'oauth2' });
    if (problem) {
      setError(problem);
      return;
    }
    setBusy('connect');
    try {
      const res = await fetch(`${baseUrl}/oauth/start`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        credentials: 'same-origin',
        cache: 'no-store',
        body: JSON.stringify({
          name,
          url,
          mode: 'read-only',
          ...(target?.id ? { connectorId: target.id } : {}),
        }),
      });
      const json = (await res.json().catch(() => null)) as {
        mode?: string;
        authorizeUrl?: string;
        consentUrl?: string;
        error?: string;
      } | null;
      if (!res.ok || !json) {
        throw new Error(json?.error ?? `Could not start browser sign-in (HTTP ${res.status})`);
      }
      if (json.mode === 'axle-observer' && json.consentUrl) {
        const dest = new URL(json.consentUrl);
        dest.searchParams.set('label', name);
        window.location.assign(dest.toString());
        return;
      }
      if (!json.authorizeUrl) {
        throw new Error('OAuth server did not return an authorization URL.');
      }
      window.location.assign(json.authorizeUrl);
    } catch (e) {
      setError(e instanceof Error ? scrubRemoteMcpError(e.message) : 'OAuth sign-in failed.');
      setBusy(null);
    }
  }

  return (
    <RemoteMcpTileView
      enabled={enabled}
      loading={loading}
      connectors={connectors}
      isAdmin={isAdmin}
      error={error}
      notice={notice}
      adding={adding}
      busy={busy}
      selectedPresetId={selectedPresetId}
      draftName={draftName}
      draftUrl={draftUrl}
      draftAuthType={draftAuthType}
      discoverResult={discoverResult}
      selectedTools={selectedTools}
      editingConnectorId={editingConnectorId}
      editingTools={editingTools}
      onStartAdd={() => {
        setAdding(true);
        setError(null);
        setNotice(null);
      }}
      onCancelAdd={() => {
        setAdding(false);
        setDiscoverResult(null);
        setSelectedTools([]);
        setError(null);
      }}
      onSelectPreset={handleSelectPreset}
      onChangeName={setDraftName}
      onChangeUrl={setDraftUrl}
      onChangeAuthType={setDraftAuthType}
      onDiscover={(tok) => void handleDiscover(tok)}
      onToggleTool={(name) =>
        setSelectedTools((prev) =>
          prev.includes(name) ? prev.filter((t) => t !== name) : [...prev, name],
        )
      }
      onCreate={(tok) => void handleCreate(tok)}
      onStartEditTools={(c) => {
        setEditingConnectorId(c.id);
        setEditingTools([...c.allowedTools]);
      }}
      onCancelEditTools={() => setEditingConnectorId(null)}
      onToggleEditTool={(name) =>
        setEditingTools((prev) =>
          prev.includes(name) ? prev.filter((t) => t !== name) : [...prev, name],
        )
      }
      onSaveEditTools={(id) => void handleSaveEditTools(id)}
      onDisconnect={(c) => void handleDisconnect(c)}
      onStartOAuth={() => void handleStartOAuth()}
      onReconnect={(c) => void handleStartOAuth({ id: c.id, name: c.name, url: c.url })}
    />
  );
}
