'use client';

import { useCallback, useEffect, useState } from 'react';
import { Button } from '@/components/ui/button';
import {
  type MintedObserverToken,
  OBSERVER_CONFIG_REPOS_SCOPES,
  OBSERVER_DEFAULT_SCOPES,
  OBSERVER_TTL_OPTIONS,
  type ObserverTokenRow,
} from '@/lib/hub/observer-tokens';
import { formatUtc } from '@/lib/model-auth';

export const OBSERVER_TOKENS_URL = '/api/hub/observer-tokens';

type ScopePreset = 'config-repos' | 'standard';

function tokenStatus(row: ObserverTokenRow, now = Date.now()): 'active' | 'revoked' | 'expired' {
  if (row.revokedAt) return 'revoked';
  if (row.expiresAt && Date.parse(row.expiresAt) <= now) return 'expired';
  return 'active';
}

export function observerTokensTileCopy(hasWriteScopes: boolean) {
  if (hasWriteScopes) {
    return {
      ariaLabel: 'Scoped Axle MCP tokens',
      heading: 'Scoped Axle MCP tokens',
      subtitlePrefix: 'Mint scoped, revocable bearer tokens (',
      subtitleSuffix:
        ') for auditors, monitoring, or testbed verification agents. Read-only by default; testbed workflow dispatch and allowlisted non-core repo writes are opt-in below. Zero emails, and zero chat or document content.',
      presetLegend: 'Base read scope preset',
      submitLabel: 'Mint scoped token',
      emptyText: 'No scoped MCP tokens minted yet.',
    };
  }
  return {
    ariaLabel: 'Read-only MCP tokens',
    heading: 'Read-only Axle MCP tokens',
    subtitlePrefix: 'Mint scoped, revocable read-only bearer tokens (',
    subtitleSuffix:
      ') for auditors, monitoring, or external verification agents. Zero writes, zero emails, and zero chat or document content.',
    presetLegend: 'Read-only scope preset',
    submitLabel: 'Mint read-only token',
    emptyText: 'No read-only MCP tokens minted yet.',
  };
}

export function ObserverTokensTile({
  mcpUrl,
}: {
  /** Optional public MCP endpoint URL (`https://mcp.<domain>/mcp`) shown in the copy snippet. */
  mcpUrl?: string | null;
}) {
  const [loading, setLoading] = useState(true);
  const [enabled, setEnabled] = useState<boolean | null>(null);
  const [handoffEnabled, setHandoffEnabled] = useState(false);
  const [testbedVerifyEnabled, setTestbedVerifyEnabled] = useState(false);
  const [allowWorkflowDispatch, setAllowWorkflowDispatch] = useState(false);
  const [allowRepoWrites, setAllowRepoWrites] = useState(false);
  const [tokens, setTokens] = useState<ObserverTokenRow[]>([]);
  const [error, setError] = useState<string | null>(null);

  const [label, setLabel] = useState('');
  const [expiresInDays, setExpiresInDays] = useState<number>(30);
  const [scopePreset, setScopePreset] = useState<ScopePreset>('config-repos');
  const [includeLogs, setIncludeLogs] = useState(false);
  const [includeSecretNames, setIncludeSecretNames] = useState(false);
  const [includeHandoff, setIncludeHandoff] = useState(false);
  const [includeTestbedVerify, setIncludeTestbedVerify] = useState(false);
  const [includeWorkflowDispatch, setIncludeWorkflowDispatch] = useState(false);
  const [includeRepoWrites, setIncludeRepoWrites] = useState(false);
  const [minting, setMinting] = useState(false);
  const [minted, setMinted] = useState<MintedObserverToken | null>(null);
  const [copied, setCopied] = useState(false);
  const [revokingId, setRevokingId] = useState<string | null>(null);
  const copy = observerTokensTileCopy(allowWorkflowDispatch || allowRepoWrites);

  const refresh = useCallback(async () => {
    setError(null);
    try {
      const res = await fetch(OBSERVER_TOKENS_URL, { cache: 'no-store' });
      const body = (await res.json().catch(() => null)) as {
        enabled?: boolean;
        handoffEnabled?: boolean;
        testbedVerifyEnabled?: boolean;
        allowWorkflowDispatch?: boolean;
        allowRepoWrites?: boolean;
        tokens?: ObserverTokenRow[];
        error?: string;
      } | null;
      if (!res.ok) {
        setError(body?.error || `Could not load read-only MCP tokens (HTTP ${res.status}).`);
        return;
      }
      setEnabled(body?.enabled === true);
      setHandoffEnabled(body?.handoffEnabled === true);
      setTestbedVerifyEnabled(body?.testbedVerifyEnabled === true);
      setAllowWorkflowDispatch(body?.allowWorkflowDispatch === true);
      setAllowRepoWrites(body?.allowRepoWrites === true);
      setTokens(Array.isArray(body?.tokens) ? body.tokens : []);
    } catch {
      setError('Pulse did not answer while loading read-only MCP tokens.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    let active = true;
    fetch(OBSERVER_TOKENS_URL, { cache: 'no-store' })
      .then(async (res) => {
        const body = (await res.json().catch(() => null)) as {
          enabled?: boolean;
          handoffEnabled?: boolean;
          testbedVerifyEnabled?: boolean;
          allowWorkflowDispatch?: boolean;
          allowRepoWrites?: boolean;
          tokens?: ObserverTokenRow[];
          error?: string;
        } | null;
        if (!active) return;
        if (!res.ok) {
          setError(body?.error || `Could not load read-only MCP tokens (HTTP ${res.status}).`);
          return;
        }
        setEnabled(body?.enabled === true);
        setHandoffEnabled(body?.handoffEnabled === true);
        setTestbedVerifyEnabled(body?.testbedVerifyEnabled === true);
        setAllowWorkflowDispatch(body?.allowWorkflowDispatch === true);
        setAllowRepoWrites(body?.allowRepoWrites === true);
        setTokens(Array.isArray(body?.tokens) ? body.tokens : []);
      })
      .catch(() => {
        if (active) setError('Pulse did not answer while loading read-only MCP tokens.');
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, []);

  async function handleMint(e: React.FormEvent) {
    e.preventDefault();
    const clean = label.trim();
    if (!clean) {
      setError('Enter a short label for who or what will use this token.');
      return;
    }
    setMinting(true);
    setError(null);
    setCopied(false);
    const baseScopes =
      scopePreset === 'standard' ? OBSERVER_DEFAULT_SCOPES : OBSERVER_CONFIG_REPOS_SCOPES;
    const scopes: string[] = [...baseScopes];
    if (includeLogs) scopes.push('observer:logs');
    if (includeSecretNames) scopes.push('secrets:read-meta');
    if (handoffEnabled && includeHandoff) scopes.push('observer:handoff');
    if (testbedVerifyEnabled && includeTestbedVerify) scopes.push('testbed:verify');
    if (allowWorkflowDispatch && includeWorkflowDispatch) scopes.push('repos:workflow-dispatch');
    if (allowRepoWrites && includeRepoWrites) scopes.push('repos:write');
    try {
      const res = await fetch(OBSERVER_TOKENS_URL, {
        method: 'POST',
        cache: 'no-store',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ label: clean, expiresInDays, scopes }),
      });
      const body = (await res.json().catch(() => null)) as
        | (MintedObserverToken & { error?: string })
        | null;
      if (!res.ok || !body?.token) {
        setError(body?.error || `Mint failed (HTTP ${res.status}).`);
        return;
      }
      setMinted(body);
      setLabel('');
      setScopePreset('config-repos');
      setIncludeLogs(false);
      setIncludeSecretNames(false);
      setIncludeHandoff(false);
      setIncludeTestbedVerify(false);
      setIncludeWorkflowDispatch(false);
      setIncludeRepoWrites(false);
      await refresh();
    } catch {
      setError('Pulse did not answer while minting the token.');
    } finally {
      setMinting(false);
    }
  }

  async function handleRevoke(id: string) {
    setRevokingId(id);
    setError(null);
    try {
      const res = await fetch(`${OBSERVER_TOKENS_URL}/${encodeURIComponent(id)}/revoke`, {
        method: 'POST',
        cache: 'no-store',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      });
      const body = (await res.json().catch(() => null)) as { error?: string } | null;
      if (!res.ok) {
        setError(body?.error || `Revoke failed (HTTP ${res.status}).`);
        return;
      }
      if (minted?.id === id) setMinted(null);
      await refresh();
    } catch {
      setError('Pulse did not answer while revoking the token.');
    } finally {
      setRevokingId(null);
    }
  }

  async function copyToken() {
    if (!minted?.token) return;
    try {
      await navigator.clipboard.writeText(minted.token);
      setCopied(true);
    } catch {
      setCopied(false);
    }
  }

  return (
    <section
      aria-label={copy.ariaLabel}
      className="rounded-lg border border-brand-border bg-brand-surface-low p-5 space-y-4"
    >
      <div>
        <h2 className="text-lg font-semibold text-brand-purple">{copy.heading}</h2>
        <p className="text-sm text-brand-ink-soft">
          {copy.subtitlePrefix}
          <code>axo_…</code>
          {copy.subtitleSuffix}
        </p>
      </div>

      {error ? (
        <p role="alert" className="text-sm font-medium text-[var(--color-status-down-fg)]">
          {error}
        </p>
      ) : null}

      {loading && enabled === null ? (
        <p className="text-sm text-brand-ink-soft">Loading read-only MCP tokens…</p>
      ) : enabled === false ? (
        <p className="text-sm text-brand-ink-soft">
          Read-only MCP tokens are disabled on this hub. Set{' '}
          <code>observerTokens.enabled: true</code> in your hub chart values to enable minting.
        </p>
      ) : (
        <>
          {minted ? (
            <div
              role="status"
              className="rounded-md border border-brand-border bg-brand-surface p-4 space-y-2 text-sm"
            >
              <p className="font-semibold text-brand-purple">
                Token minted for &ldquo;{minted.label}&rdquo; — copy it now. It will not be shown
                again.
              </p>
              <div className="flex flex-wrap items-center gap-2">
                <code className="break-all rounded bg-brand-surface-low px-2 py-1 font-mono text-xs">
                  {minted.token}
                </code>
                <Button type="button" size="sm" variant="outline" onClick={copyToken}>
                  {copied ? 'Copied' : 'Copy token'}
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  onClick={() => {
                    setMinted(null);
                    setCopied(false);
                  }}
                >
                  Dismiss
                </Button>
              </div>
              <p className="text-xs text-brand-ink-soft">
                Send as <code>Authorization: Bearer &lt;token&gt;</code> to{' '}
                <code>{mcpUrl || 'https://mcp.<your-hub-domain>/mcp'}</code>.
              </p>
            </div>
          ) : null}

          <form onSubmit={handleMint} className="space-y-3">
            <div className="grid gap-3 sm:grid-cols-3">
              <label className="block text-sm sm:col-span-2">
                <span className="font-medium">Label</span>
                <input
                  type="text"
                  maxLength={80}
                  placeholder="e.g. Testbed verifier or SOC2 auditor"
                  value={label}
                  onChange={(e) => setLabel(e.target.value)}
                  className="mt-1 block w-full rounded border border-brand-border bg-brand-surface px-2.5 py-1.5 text-sm"
                />
              </label>
              <label className="block text-sm">
                <span className="font-medium">Expires in</span>
                <select
                  value={expiresInDays}
                  onChange={(e) => setExpiresInDays(Number(e.target.value))}
                  className="mt-1 block w-full rounded border border-brand-border bg-brand-surface px-2.5 py-1.5 text-sm"
                >
                  {OBSERVER_TTL_OPTIONS.map((days) => (
                    <option key={days} value={days}>
                      {days} days
                    </option>
                  ))}
                </select>
              </label>
            </div>

            <fieldset className="space-y-1.5 text-sm">
              <legend className="font-medium">{copy.presetLegend}</legend>
              <div className="flex flex-wrap gap-4">
                <label className="flex items-center gap-2">
                  <input
                    type="radio"
                    name="observer-scope-preset"
                    value="config-repos"
                    checked={scopePreset === 'config-repos'}
                    onChange={() => setScopePreset('config-repos')}
                  />
                  <span>
                    Config &amp; repos only (default — omits <code>requests:read</code>)
                  </span>
                </label>
                <label className="flex items-center gap-2">
                  <input
                    type="radio"
                    name="observer-scope-preset"
                    value="standard"
                    checked={scopePreset === 'standard'}
                    onChange={() => setScopePreset('standard')}
                  />
                  <span>Standard read-only (all 9 read scopes)</span>
                </label>
              </div>
            </fieldset>

            <div className="flex flex-wrap gap-4 text-sm">
              <label className="flex items-center gap-2">
                <input
                  type="checkbox"
                  checked={includeLogs}
                  onChange={(e) => setIncludeLogs(e.target.checked)}
                />
                <span>
                  Include pod logs (<code>observer:logs</code>)
                </span>
              </label>
              <label className="flex items-center gap-2">
                <input
                  type="checkbox"
                  checked={includeSecretNames}
                  onChange={(e) => setIncludeSecretNames(e.target.checked)}
                />
                <span>
                  Include secret names, metadata only (<code>secrets:read-meta</code>)
                </span>
              </label>
              {handoffEnabled ? (
                <label className="flex items-center gap-2">
                  <input
                    type="checkbox"
                    checked={includeHandoff}
                    onChange={(e) => setIncludeHandoff(e.target.checked)}
                  />
                  <span>
                    Allow async handoffs to Hub Admin Assistant (<code>observer:handoff</code>)
                  </span>
                </label>
              ) : null}
              {testbedVerifyEnabled ? (
                <label className="flex items-center gap-2">
                  <input
                    type="checkbox"
                    checked={includeTestbedVerify}
                    onChange={(e) => setIncludeTestbedVerify(e.target.checked)}
                  />
                  <span>
                    Allow testbed verification checks (<code>testbed:verify</code>)
                  </span>
                </label>
              ) : null}
              {allowWorkflowDispatch ? (
                <label className="flex items-center gap-2">
                  <input
                    type="checkbox"
                    checked={includeWorkflowDispatch}
                    onChange={(e) => setIncludeWorkflowDispatch(e.target.checked)}
                  />
                  <span>
                    Allow allowlisted fleet workflows (<code>repos:workflow-dispatch</code>)
                  </span>
                </label>
              ) : null}
              {allowRepoWrites ? (
                <label className="flex items-center gap-2">
                  <input
                    type="checkbox"
                    checked={includeRepoWrites}
                    onChange={(e) => setIncludeRepoWrites(e.target.checked)}
                  />
                  <span>
                    Allow allowlisted fleet repo writes &amp; non-core merge (
                    <code>repos:write</code>)
                  </span>
                </label>
              ) : null}
            </div>

            <div>
              <Button type="submit" size="sm" disabled={minting}>
                {minting ? 'Minting…' : copy.submitLabel}
              </Button>
            </div>
          </form>

          {tokens.length === 0 ? (
            <p className="text-sm text-brand-ink-soft">{copy.emptyText}</p>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left text-sm">
                <thead>
                  <tr className="border-b border-brand-border text-xs text-brand-ink-soft">
                    <th className="py-2 pr-3">Label</th>
                    <th className="py-2 pr-3">Status</th>
                    <th className="py-2 pr-3">Scopes</th>
                    <th className="py-2 pr-3">Expires</th>
                    <th className="py-2 pr-3">Last used</th>
                    <th className="py-2">Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {tokens.map((row) => {
                    const st = tokenStatus(row);
                    return (
                      <tr key={row.id} className="border-b border-brand-border/60">
                        <td className="py-2 pr-3 font-medium">
                          {row.label}
                          {row.createdBy ? (
                            <div className="text-xs font-normal text-brand-ink-soft">
                              by {row.createdBy}
                            </div>
                          ) : null}
                        </td>
                        <td className="py-2 pr-3 capitalize">{st}</td>
                        <td className="py-2 pr-3 text-xs text-brand-ink-soft">
                          {row.scopes.join(', ')}
                        </td>
                        <td className="py-2 pr-3 text-xs">
                          {row.expiresAt ? formatUtc(row.expiresAt) : '—'}
                        </td>
                        <td className="py-2 pr-3 text-xs">
                          {row.lastUsedAt ? formatUtc(row.lastUsedAt) : 'Never'}
                        </td>
                        <td className="py-2">
                          {st === 'active' ? (
                            <Button
                              type="button"
                              size="sm"
                              variant="outline"
                              disabled={revokingId === row.id}
                              onClick={() => handleRevoke(row.id)}
                            >
                              {revokingId === row.id ? 'Revoking…' : 'Revoke'}
                            </Button>
                          ) : (
                            <span className="text-xs text-brand-ink-soft">—</span>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </>
      )}
    </section>
  );
}
