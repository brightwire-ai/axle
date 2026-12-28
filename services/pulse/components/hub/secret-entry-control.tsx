'use client';

import { useEffect, useRef, useState } from 'react';
import type { SecretEntryOutcome, SecretEntryPreview } from '@/lib/hub/secret-entry';
import { VALUES_WRITE_ONLY } from '@/lib/hub/secret-entry-copy';

/**
 * "Enter value" on one secret name (hub Secrets page, Casey 2026-10-09). Two steps: Enter value -> preview (the
 * Control API checks the name for this admin and opens a one-use confirmation; the admin sees what happens and the
 * audit event) -> type the value -> Confirm -> the version and time.
 *
 * The value is never React state: the password input is uncontrolled, read once from its DOM node on Confirm, and
 * cleared at once, before the answer arrives. It is sent only as the JSON body of a same-origin POST; never in a URL,
 * never rendered back, never in an error. Receives no token: the route handler reads the admin's token on the server.
 */

export interface SecretEntryGate {
  enabled: boolean;
  reason?: string;
  signIn?: string;
}

type State =
  | { at: 'idle' }
  | { at: 'busy'; step: 'preview' | 'confirm' }
  | { at: 'preview'; preview: SecretEntryPreview }
  | { at: 'done'; outcome: SecretEntryOutcome }
  | { at: 'error'; message: string; signIn?: string };

const btn =
  'touch-target min-h-11 rounded-lg border border-brand-border px-3 py-1 disabled:text-brand-ink-soft';
const field = 'mt-1 block min-h-10 w-full rounded border border-brand-border px-2 py-1';

async function post(
  body: Record<string, unknown>,
): Promise<{ ok: true; data: unknown } | { ok: false; message: string; signIn?: string }> {
  try {
    const res = await fetch('/api/hub/secrets/value', {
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
        'Pulse did not answer. Nothing may have been saved; reload the page and check the version count.',
    };
  }
}

// biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
const time = (ms: number) => new Date(ms).toISOString().slice(11, 16) + ' UTC';

export function SecretEntryControl({ name, gate }: { name: string; gate: SecretEntryGate }) {
  const [state, setState] = useState<State>({ at: 'idle' });
  const [note, setNote] = useState('');
  const valueRef = useRef<HTMLInputElement>(null);
  const headingRef = useRef<HTMLParagraphElement>(null);
  const id = `secret-entry-${name}`;

  useEffect(() => {
    if (state.at === 'preview') headingRef.current?.focus();
  }, [state]);

  if (!gate.enabled) {
    return (
      <span className="block">
        <button type="button" disabled aria-describedby={id} className={btn}>
          Enter value
        </button>
        <span id={id} className="block text-xs text-brand-ink-soft">
          {gate.reason}
          {gate.signIn ? (
            <>
              {' '}
              <a className="touch-target underline" href={gate.signIn}>
                Sign in again
              </a>
            </>
          ) : null}
        </span>
      </span>
    );
  }

  const preview = async () => {
    setState({ at: 'busy', step: 'preview' });
    const r = await post({ step: 'preview', name });
    setState(
      r.ok
        ? { at: 'preview', preview: r.data as SecretEntryPreview }
        : { at: 'error', message: r.message, signIn: r.signIn },
    );
  };
  const confirm = async (p: SecretEntryPreview) => {
    const input = valueRef.current;
    const value = input?.value ?? '';
    if (!value.trim()) {
      setState({ at: 'error', message: 'Type a value first.' });
      return;
    }
    // Clear the field before anything else: the value must not stay on the page whatever the answer is.
    if (input) input.value = '';
    setState({ at: 'busy', step: 'confirm' });
    const r = await post({ step: 'confirm', name, confirmationId: p.confirmationId, value, note });
    setNote('');
    setState(
      r.ok
        ? { at: 'done', outcome: r.data as SecretEntryOutcome }
        : { at: 'error', message: r.message, signIn: r.signIn },
    );
  };
  const cancel = () => {
    if (valueRef.current) valueRef.current.value = '';
    setNote('');
    setState({ at: 'idle' });
  };

  const live = (
    <span aria-live="polite" role="status" className="sr-only">
      {state.at === 'busy'
        ? state.step === 'preview'
          ? 'Checking this name…'
          : 'Saving the value…'
        : state.at === 'done'
          ? `Saved version ${state.outcome.version ?? 'unknown'}.`
          : ''}
    </span>
  );

  if (state.at === 'preview') {
    const p = state.preview;
    return (
      <form
        aria-label={`Enter a value for ${p.name}`}
        className="w-full max-w-md space-y-2 text-sm"
        autoComplete="off"
        onSubmit={(e) => {
          e.preventDefault();
          void confirm(p);
        }}
      >
        {live}
        <p ref={headingRef} tabIndex={-1} className="break-all font-semibold">
          Enter a value for {p.name}
        </p>
        <p>{p.effect}</p>
        <p className="text-xs">
          Audit: <code>{p.auditEvent}</code> on the <code>{p.auditStream}</code> stream, with you as
          the actor. The value is not recorded.
        </p>
        <label className="block text-xs">
          Value
          <input
            ref={valueRef}
            type="password"
            name="secret-entry-value"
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
        <label className="block text-xs">
          Note (optional, recorded in the audit)
          <input
            className={field}
            value={note}
            maxLength={300}
            autoComplete="off"
            onChange={(e) => setNote(e.target.value)}
          />
        </label>
        <p className="text-xs text-brand-ink-soft">
          {VALUES_WRITE_ONLY} Confirmation expires at {time(p.expiresAt)}.
        </p>
        <span className="flex flex-wrap gap-2">
          <button type="submit" className={`${btn} font-semibold`}>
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
    const o = state.outcome;
    return (
      <div className="space-y-1 text-sm">
        {live}
        <p className="font-semibold">
          Saved: version {o.version ?? 'unknown'}
          {o.createdAt ? (
            <>
              {' '}
              at{' '}
              <time dateTime={o.createdAt}>{o.createdAt.slice(0, 16).replace('T', ' ')} UTC</time>
            </>
          ) : null}
          .
        </p>
        <p className="text-xs text-brand-ink-soft">{VALUES_WRITE_ONLY}</p>
        <a className="touch-target text-xs underline" href="/admin/secrets">
          Reload the list
        </a>
      </div>
    );
  }
  const busy = state.at === 'busy';
  return (
    <div aria-busy={busy}>
      {live}
      <button type="button" disabled={busy} className={btn} onClick={preview}>
        Enter value
      </button>
      {state.at === 'error' ? (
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
      ) : null}
    </div>
  );
}
