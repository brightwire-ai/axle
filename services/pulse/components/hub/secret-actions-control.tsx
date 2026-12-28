'use client';

import { useEffect, useRef, useState } from 'react';
import type { SecretCreateOutcome, SecretRevealOutcome } from '@/lib/hub/secret-entry';
import type { SecretEntryGate } from './secret-entry-control';

const btn =
  'touch-target min-h-9 rounded-lg border border-brand-border px-2.5 py-1 text-xs disabled:text-brand-ink-soft';
const primaryBtn =
  'touch-target min-h-10 rounded-lg bg-brand-purple px-3 py-1.5 text-sm font-semibold text-brand-surface disabled:opacity-50';
const field =
  'mt-1 block min-h-10 w-full rounded-lg border border-brand-border bg-brand-surface px-2 py-1 text-sm';

const REVEAL_AUTO_MASK_MS = 30_000;

async function postJson(
  url: string,
  body: Record<string, unknown>,
): Promise<{ ok: true; data: unknown } | { ok: false; message: string; signIn?: string }> {
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      cache: 'no-store',
      credentials: 'same-origin',
    });
    const json = (await res.json().catch(() => null)) as {
      error?: string;
      signInPath?: string;
    } | null;
    if (!res.ok)
      return {
        ok: false,
        message: json?.error ?? `Pulse returned ${res.status}.`,
        signIn: json?.signInPath,
      };
    return { ok: true, data: json };
  } catch {
    return { ok: false, message: 'Pulse did not answer. Try again in a moment.' };
  }
}

/**
 * Per-row on-demand Copy / View control for Hub Pulse `/admin/secrets` (#2303).
 * Never receives or renders a secret value during SSR; revealed values auto-mask after 30s.
 */
export function SecretRevealControl({ name, gate }: { name: string; gate: SecretEntryGate }) {
  const [busy, setBusy] = useState<'copy' | 'view' | null>(null);
  const [revealed, setRevealed] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState<{ message: string; signIn?: string } | null>(null);

  useEffect(() => {
    if (revealed === null) return;
    const timer = setTimeout(() => setRevealed(null), REVEAL_AUTO_MASK_MS);
    return () => clearTimeout(timer);
  }, [revealed]);

  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 2500);
    return () => clearTimeout(timer);
  }, [copied]);

  const fetchSecret = async (mode: 'copy' | 'view') => {
    setError(null);
    setBusy(mode);
    const r = await postJson('/api/hub/secrets/reveal', { name, mode });
    setBusy(null);
    if (!r.ok) {
      setError({ message: r.message, signIn: r.signIn });
      return;
    }
    const out = r.data as SecretRevealOutcome;
    if (mode === 'copy') {
      try {
        await navigator.clipboard.writeText(out.value);
        setCopied(true);
      } catch {
        setError({ message: 'Clipboard copy was blocked by the browser. Use View instead.' });
      }
      return;
    }
    setRevealed(out.value);
  };

  const copyRevealed = async () => {
    if (revealed === null) return;
    try {
      await navigator.clipboard.writeText(revealed);
      setCopied(true);
    } catch {
      setError({ message: 'Clipboard copy was blocked by the browser.' });
    }
  };

  return (
    <div className="mt-2 space-y-1">
      <div className="flex flex-wrap items-center gap-1.5">
        <button
          type="button"
          className={btn}
          disabled={!gate.enabled || busy !== null}
          onClick={() => void fetchSecret('copy')}
        >
          {busy === 'copy' ? 'Copying…' : copied ? 'Copied' : 'Copy'}
        </button>
        {revealed === null ? (
          <button
            type="button"
            className={btn}
            disabled={!gate.enabled || busy !== null}
            onClick={() => void fetchSecret('view')}
          >
            {busy === 'view' ? 'Loading…' : 'View'}
          </button>
        ) : (
          <button type="button" className={btn} onClick={() => setRevealed(null)}>
            Hide
          </button>
        )}
      </div>
      {revealed !== null ? (
        <div className="rounded-lg border border-brand-border bg-brand-surface-soft p-2 text-xs">
          <div className="flex items-center justify-between gap-2">
            <code
              data-testid="revealed-secret"
              className="break-all font-mono text-xs text-brand-ink"
            >
              {revealed}
            </code>
            <button type="button" className={btn} onClick={() => void copyRevealed()}>
              Copy
            </button>
          </div>
          <p className="mt-1 text-[11px] text-brand-ink-soft">
            Auto-hides in 30s. Audited as <code>secret.value_read</code>.
          </p>
        </div>
      ) : null}
      {error ? (
        <p role="alert" className="text-xs text-brand-ink">
          {error.message}
          {error.signIn ? (
            <>
              {' '}
              <a className="underline" href={error.signIn}>
                Sign in again
              </a>
            </>
          ) : null}
        </p>
      ) : null}
    </div>
  );
}

type Family = 'tenant' | 'int' | 'platform';

function buildCanonicalName(
  family: Family,
  tenant: string,
  server: string,
  group: string,
  key: string,
): string {
  const k = key
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9_]/g, '');
  if (family === 'tenant') return tenant.trim() && k ? `tenant--${tenant.trim()}--${k}` : '';
  if (family === 'int')
    return server.trim() && tenant.trim() && k
      ? `int--${server.trim()}--${tenant.trim()}--${k}`
      : '';
  return group.trim() && k ? `platform--${group.trim()}--${k}` : '';
}

/**
 * Add secret panel for Hub Pulse `/admin/secrets` (#2303).
 * Used both as the top-level "Add secret" control and pre-filled on absent rows in the Missing table.
 */
export function AddSecretControl({
  gate,
  tenants = [],
  initialName = '',
  label = 'Add secret',
}: {
  gate: SecretEntryGate;
  tenants?: string[];
  initialName?: string;
  label?: string;
}) {
  const [open, setOpen] = useState(false);
  const [family, setFamily] = useState<Family>('tenant');
  const [tenant, setTenant] = useState(tenants[0] ?? '');
  const [server, setServer] = useState('');
  const [group, setGroup] = useState('hub-agents');
  const [keyName, setKeyName] = useState('');
  const [generate, setGenerate] = useState(false);
  const [encoding, setEncoding] = useState<'base64' | 'hex' | 'base64url'>('base64');
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [outcome, setOutcome] = useState<SecretCreateOutcome | null>(null);
  const [error, setError] = useState<{ message: string; signIn?: string } | null>(null);
  const valueRef = useRef<HTMLInputElement>(null);

  const canonicalName = initialName || buildCanonicalName(family, tenant, server, group, keyName);

  const close = () => {
    if (valueRef.current) valueRef.current.value = '';
    setOpen(false);
    setError(null);
  };

  const submit = async () => {
    if (!canonicalName) {
      setError({ message: 'Complete the secret name fields first.' });
      return;
    }
    const input = valueRef.current;
    const value = input?.value ?? '';
    if (!generate && !value.trim()) {
      setError({ message: 'Enter a secret value or select Generate random value.' });
      return;
    }
    if (input) input.value = '';
    setError(null);
    setBusy(true);
    const payload: Record<string, unknown> = {
      name: canonicalName,
      ...(generate ? { generate: true, encoding } : { value }),
      ...(note.trim() ? { note: note.trim() } : {}),
    };
    const r = await postJson('/api/hub/secrets/create', payload);
    setBusy(false);
    if (!r.ok) {
      setError({ message: r.message, signIn: r.signIn });
      return;
    }
    setNote('');
    setKeyName('');
    setOutcome(r.data as SecretCreateOutcome);
  };

  if (!gate.enabled) {
    return (
      <button type="button" disabled className={initialName ? btn : primaryBtn} title={gate.reason}>
        {label}
      </button>
    );
  }

  if (outcome) {
    return (
      <div className="rounded-xl border border-brand-border bg-brand-surface-soft p-3 text-sm">
        <p className="font-semibold">
          Created <code className="break-all font-mono text-xs">{outcome.name}</code> (version{' '}
          {outcome.version ?? '1'}).
        </p>
        <div className="mt-2 flex flex-wrap gap-3 text-xs">
          <a className="text-brand-purple underline" href="/admin/secrets">
            Reload secrets list
          </a>
          <button
            type="button"
            className="underline"
            onClick={() => {
              setOutcome(null);
              setOpen(false);
            }}
          >
            Done
          </button>
        </div>
      </div>
    );
  }

  if (!open) {
    return (
      <button
        type="button"
        className={initialName ? btn : primaryBtn}
        onClick={() => setOpen(true)}
      >
        {label}
      </button>
    );
  }

  const datalistId = `add-secret-tenants-${initialName || 'top'}`;
  return (
    <form
      aria-label={initialName ? `Add secret ${initialName}` : 'Add a new secret'}
      autoComplete="off"
      className="max-w-xl space-y-3 rounded-xl border border-brand-border bg-brand-surface p-4 text-sm"
      onSubmit={(e) => {
        e.preventDefault();
        void submit();
      }}
    >
      <div className="flex items-center justify-between gap-2">
        <h2 className="font-semibold text-brand-purple">
          {initialName ? `Add ${initialName}` : 'Add a new secret'}
        </h2>
        <button type="button" className={btn} onClick={close}>
          Cancel
        </button>
      </div>
      {!initialName ? (
        <div className="grid gap-3 sm:grid-cols-2">
          <label className="block text-xs">
            Secret family
            <select
              value={family}
              onChange={(e) => setFamily(e.target.value as Family)}
              className={field}
            >
              <option value="tenant">Tenant (tenant--&lt;slug&gt;--&lt;KEY&gt;)</option>
              <option value="int">
                Integration (int--&lt;server&gt;--&lt;slug&gt;--&lt;KEY&gt;)
              </option>
              <option value="platform">Platform (platform--&lt;group&gt;--&lt;KEY&gt;)</option>
            </select>
          </label>
          {family !== 'platform' ? (
            <label className="block text-xs">
              Tenant slug
              <input
                list={datalistId}
                value={tenant}
                onChange={(e) => setTenant(e.target.value.toLowerCase())}
                placeholder="spoke-slug"
                required
                className={field}
              />
              {tenants.length ? (
                <datalist id={datalistId}>
                  {tenants.map((t) => (
                    <option key={t} value={t} />
                  ))}
                </datalist>
              ) : null}
            </label>
          ) : (
            <label className="block text-xs">
              Platform group
              <input
                value={group}
                onChange={(e) => setGroup(e.target.value.toLowerCase())}
                placeholder="hub-agents"
                required
                className={field}
              />
            </label>
          )}
          {family === 'int' ? (
            <label className="block text-xs">
              Integration server
              <input
                value={server}
                onChange={(e) => setServer(e.target.value.toLowerCase())}
                placeholder="github"
                required
                className={field}
              />
            </label>
          ) : null}
          <label className="block text-xs">
            Key name (UPPER_SNAKE_CASE)
            <input
              value={keyName}
              onChange={(e) => setKeyName(e.target.value.toUpperCase())}
              placeholder="API_KEY"
              required
              className={field}
            />
          </label>
        </div>
      ) : null}
      {canonicalName ? (
        <p className="text-xs text-brand-ink-soft">
          Canonical name:{' '}
          <code className="break-all font-mono text-brand-ink">{canonicalName}</code>
        </p>
      ) : null}
      <label className="flex items-center gap-2 text-xs">
        <input type="checkbox" checked={generate} onChange={(e) => setGenerate(e.target.checked)} />
        Generate a random 32-byte value on the server
      </label>
      {generate ? (
        <label className="block text-xs">
          Encoding
          <select
            value={encoding}
            onChange={(e) => setEncoding(e.target.value as 'base64' | 'hex' | 'base64url')}
            className={field}
          >
            <option value="base64">base64</option>
            <option value="base64url">base64url</option>
            <option value="hex">hex</option>
          </select>
        </label>
      ) : (
        <label className="block text-xs">
          Secret value
          <input
            ref={valueRef}
            type="password"
            name="new-secret-value"
            autoComplete="off"
            autoCorrect="off"
            autoCapitalize="off"
            spellCheck={false}
            data-1p-ignore="true"
            data-lpignore="true"
            required
            className={field}
          />
        </label>
      )}
      <label className="block text-xs">
        Note (optional, audited)
        <input
          value={note}
          maxLength={300}
          autoComplete="off"
          onChange={(e) => setNote(e.target.value)}
          className={field}
        />
      </label>
      {error ? (
        <p
          role="alert"
          className="rounded border border-brand-border bg-brand-surface-soft p-2 text-xs"
        >
          {error.message}
          {error.signIn ? (
            <>
              {' '}
              <a className="underline" href={error.signIn}>
                Sign in again
              </a>
            </>
          ) : null}
        </p>
      ) : null}
      <div className="flex flex-wrap gap-2">
        <button type="submit" disabled={busy} className={primaryBtn}>
          {busy ? 'Creating…' : 'Create secret'}
        </button>
        <button type="button" className={btn} onClick={close}>
          Cancel
        </button>
      </div>
    </form>
  );
}
