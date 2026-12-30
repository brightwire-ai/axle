'use client';

import { useEffect, useRef, useState } from 'react';
import { Notice } from '@/components/shared/pulse-ui';
import {
  CREDENTIALS_VIEWER_NOTICE,
  CREDENTIALS_WRITE_ONLY,
  type CredentialGate,
  type CredentialServer,
  TENANT_CREDENTIAL_SERVERS,
} from '@/lib/integrations/credential-catalog';
import type { CredentialPreview, CredentialSave } from '@/lib/integrations/credential-entry';

/**
 * "Use your own credentials" on Admin -> Integrations (spoke secret entry, Casey 2026-10-09). One form per integration
 * server, in two steps: Enter credentials -> preview (the Control API checks each name for this person and opens a
 * one-use confirmation per key) -> type the values -> Confirm and save -> "saved, version N, <time>" per key.
 *
 * Values are never React state: the password inputs are uncontrolled, read once from the DOM on Confirm and cleared at
 * once, before the answer arrives (and on Cancel). They go only in the JSON body of a same-origin POST to
 * /api/admin/integrations/credentials; never in a URL, never rendered back, never in an error. This component holds no
 * token: the route reads the person's token on the server.
 */

export const CREDENTIALS_URL = '/api/admin/integrations/credentials';

type State =
  | { at: 'idle' }
  | { at: 'busy'; step: 'preview' | 'confirm' }
  | { at: 'preview'; preview: CredentialPreview }
  | { at: 'done'; save: CredentialSave }
  | { at: 'error'; message: string; signIn?: string };

const btn =
  'touch-target min-h-11 rounded-lg border border-brand-border px-3 py-1 text-sm disabled:text-brand-ink-soft';
const field = 'mt-1 block min-h-10 w-full rounded border border-brand-border px-2 py-1 font-mono';

async function post(
  body: Record<string, unknown>,
): Promise<{ ok: true; data: unknown } | { ok: false; message: string; signIn?: string }> {
  try {
    const res = await fetch(CREDENTIALS_URL, {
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
    return {
      ok: false,
      message:
        'Pulse did not answer. Some values may have been saved; open the form again to see the versions.',
    };
  }
}

export const savedLine = (version: string | null, createdAt: string | null) =>
  `saved, version ${version ?? 'unknown'}${createdAt ? `, ${createdAt.slice(0, 16).replace('T', ' ')} UTC` : ''}`;

/** The whole credentials section: one form per tenant server, grouped by provider; a notice instead for others. */
export function IntegrationCredentials({
  gate,
  servers = TENANT_CREDENTIAL_SERVERS,
  spoke = false,
}: {
  gate: CredentialGate;
  servers?: readonly CredentialServer[];
  spoke?: boolean;
}) {
  const providers = [...new Set(servers.map((s) => s.provider))];
  return (
    <section className="rounded-[var(--radius-card)] border border-brand-border bg-brand-surface-low p-5 shadow-[var(--shadow-brand-sm)] lg:col-span-2">
      <h2 className="mb-1 flex items-center gap-2 text-base font-bold text-brand-purple">
        <span className="material-symbol text-lg">key</span>
        Use your own credentials
      </h2>
      <p className="mb-3 text-sm text-brand-ink-soft">
        Enter this workspace&apos;s own app registration or API keys for an integration.{' '}
        {CREDENTIALS_WRITE_ONLY}
      </p>
      {!gate.enabled ? (
        spoke ? (
          <Notice>
            {gate.reason ?? CREDENTIALS_VIEWER_NOTICE}
            {gate.signIn ? (
              <>
                {' '}
                <a className="touch-target underline" href={gate.signIn}>
                  Sign in again
                </a>
              </>
            ) : null}
          </Notice>
        ) : (
          <p
            role="note"
            className="rounded-lg border border-brand-border bg-brand-surface-soft px-3 py-2 text-sm text-brand-ink"
          >
            {gate.reason ?? CREDENTIALS_VIEWER_NOTICE}
            {gate.signIn ? (
              <>
                {' '}
                <a className="touch-target underline" href={gate.signIn}>
                  Sign in again
                </a>
              </>
            ) : null}
          </p>
        )
      ) : (
        <div className="space-y-4">
          {providers.map((provider) => (
            <div key={provider}>
              <h3 className="mb-1 text-xs font-bold uppercase tracking-wide text-brand-muted">
                {provider}
              </h3>
              <div className="space-y-2">
                {servers
                  .filter((s) => s.provider === provider)
                  .map((s) => (
                    <details
                      key={s.server}
                      className="rounded-lg border border-brand-border px-3 py-2"
                    >
                      <summary
                        className={
                          spoke
                            ? 'touch-target cursor-pointer text-sm font-semibold'
                            : 'cursor-pointer text-sm font-semibold'
                        }
                      >
                        {s.label}{' '}
                        <span className="font-mono text-xs text-brand-muted">({s.server})</span>
                      </summary>
                      <div className="pt-2">
                        <CredentialForm server={s} spoke={spoke} />
                      </div>
                    </details>
                  ))}
              </div>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}

// biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
const time = (ms: number) => new Date(ms).toISOString().slice(11, 16) + ' UTC';

/** One server's two-step form. Exported for tests. */
export function CredentialForm({
  server,
  spoke = false,
}: {
  server: CredentialServer;
  spoke?: boolean;
}) {
  const [state, setState] = useState<State>({ at: 'idle' });
  const formRef = useRef<HTMLFormElement>(null);
  const headingRef = useRef<HTMLParagraphElement>(null);

  useEffect(() => {
    if (state.at === 'preview') headingRef.current?.focus();
  }, [state]);

  const inputs = () => [
    ...(formRef.current?.querySelectorAll<HTMLInputElement>('input[data-credential-key]') ?? []),
  ];
  const clear = () => {
    for (const input of inputs()) input.value = '';
  };

  const preview = async () => {
    setState({ at: 'busy', step: 'preview' });
    const r = await post({ step: 'preview', server: server.server, keys: [...server.keys] });
    setState(
      r.ok
        ? { at: 'preview', preview: r.data as CredentialPreview }
        : { at: 'error', message: r.message, signIn: r.signIn },
    );
  };

  const confirm = async (p: CredentialPreview) => {
    const values: Record<string, string> = {};
    const confirmationIds: Record<string, string> = {};
    for (const input of inputs()) {
      const key = input.dataset.credentialKey ?? '';
      const item = p.items.find((i) => i.key === key);
      if (input.value.trim() && item?.ok) {
        values[key] = input.value;
        confirmationIds[key] = item.confirmationId;
      }
    }
    // Clear every field before anything else: no value stays on the page whatever the answer is.
    clear();
    if (!Object.keys(values).length) {
      setState({ at: 'error', message: 'Type at least one value first.' });
      return;
    }
    setState({ at: 'busy', step: 'confirm' });
    const r = await post({ step: 'confirm', server: server.server, values, confirmationIds });
    setState(
      r.ok
        ? { at: 'done', save: r.data as CredentialSave }
        : { at: 'error', message: r.message, signIn: r.signIn },
    );
  };

  const cancel = () => {
    clear();
    setState({ at: 'idle' });
  };

  const live = (
    <span aria-live="polite" role="status" className="sr-only">
      {state.at === 'busy'
        ? state.step === 'preview'
          ? 'Checking these names…'
          : 'Saving…'
        : state.at === 'done'
          ? 'Saved.'
          : ''}
    </span>
  );

  if (state.at === 'preview') {
    const p = state.preview;
    const expires = Math.min(
      ...p.items.filter((i) => i.ok).map((i) => (i.ok ? i.expiresAt : Infinity)),
    );
    const anyOk = p.items.some((i) => i.ok);
    return (
      <form
        ref={formRef}
        aria-label={`Credentials for ${server.label}`}
        className="max-w-xl space-y-3 text-sm"
        autoComplete="off"
        onSubmit={(e) => {
          e.preventDefault();
          void confirm(p);
        }}
      >
        {live}
        <p ref={headingRef} tabIndex={-1} className="font-semibold">
          Credentials for {server.label}
        </p>
        {p.items.map((item) => (
          <div key={item.key}>
            {item.ok ? (
              <label className="block text-xs">
                <span className="font-mono font-semibold">{item.key}</span>
                {item.exists
                  ? ` (has ${item.versionCount ?? 'some'} version${item.versionCount === 1 ? '' : 's'}; a new value replaces it)`
                  : ' (not set yet)'}
                <input
                  type="password"
                  name={`credential-${item.key}`}
                  data-credential-key={item.key}
                  autoComplete="off"
                  autoCorrect="off"
                  autoCapitalize="off"
                  spellCheck={false}
                  data-1p-ignore="true"
                  data-lpignore="true"
                  className={field}
                />
              </label>
            ) : (
              <p className="text-xs">
                <span className="font-mono font-semibold">{item.key}</span>: {item.notice}
              </p>
            )}
          </div>
        ))}
        <p className="text-xs text-brand-ink-soft">
          Leave a field empty to keep it as it is. Each save is recorded in the audit as{' '}
          <code>secret.value.set</code> with you as the actor; the value is not recorded.{' '}
          {CREDENTIALS_WRITE_ONLY}
          {anyOk && Number.isFinite(expires) ? ` Confirm before ${time(expires)}.` : ''}
        </p>
        <span className="flex flex-wrap gap-2">
          <button type="submit" disabled={!anyOk} className={`${btn} font-semibold`}>
            Confirm and save
          </button>
          <button type="button" className={btn} onClick={cancel}>
            Cancel
          </button>
        </span>
      </form>
    );
  }

  if (state.at === 'done') {
    const s = state.save;
    return (
      <div className="space-y-1 text-sm">
        {live}
        <ul className="space-y-1">
          {s.results.map((r) => (
            <li key={r.key}>
              <span className="font-mono font-semibold">{r.key}</span>:{' '}
              {r.ok ? (
                savedLine(r.version, r.createdAt)
              ) : (
                <span className="text-red-700">{r.notice}</span>
              )}
            </li>
          ))}
        </ul>
        {s.skipped.length ? (
          <p className="text-xs text-brand-ink-soft">Unchanged: {s.skipped.join(', ')}.</p>
        ) : null}
        <p className="text-xs text-brand-ink-soft">{CREDENTIALS_WRITE_ONLY}</p>
        <button type="button" className={btn} onClick={() => setState({ at: 'idle' })}>
          Done
        </button>
      </div>
    );
  }

  const busy = state.at === 'busy';
  return (
    <div aria-busy={busy} className="space-y-1">
      {live}
      <p className="text-xs text-brand-ink-soft">
        Keys: <span className="font-mono">{server.keys.join(', ')}</span>
      </p>
      <button type="button" disabled={busy} className={btn} onClick={preview}>
        Enter credentials
      </button>
      {state.at === 'error' ? (
        spoke ? (
          <Notice role="alert" tone="error" notice={state.message} className="mt-1">
            {state.signIn ? (
              <a className="touch-target underline" href={state.signIn}>
                Sign in again
              </a>
            ) : null}
          </Notice>
        ) : (
          <span
            role="alert"
            className="mt-1 block rounded border border-brand-border bg-brand-surface-soft p-2 text-xs text-brand-ink"
          >
            {state.message}
            {state.signIn ? (
              <>
                {' '}
                <a className="touch-target underline" href={state.signIn}>
                  Sign in again
                </a>
              </>
            ) : null}
          </span>
        )
      ) : null}
    </div>
  );
}
