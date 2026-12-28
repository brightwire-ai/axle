'use client';

import { useCallback, useEffect, useState } from 'react';
import { Button } from '@/components/ui/button';
import { safeSignInPath } from '@/lib/hub/model-auth-gate';
import { type ModelAuthDirectiveView, toMs } from '@/lib/model-auth';

/**
 * Shared pieces of the model sign-in dialog: hub Pulse `/models` (MS03, components/hub/model-auth-view.tsx) and spoke
 * Pulse Admin -> Status (MS04b, components/model-subscriptions-tile.tsx). The device code shown large with Copy, the
 * provider link (https on the provider's own hosts only, checked by lib/model-auth.ts directiveView), the expiry
 * countdown, the phishing warning, and the 2 s poll of one sign-in until it ends.
 */

export const PHISHING_WARNING =
  "Only enter this code on the provider's own sign-in page. Brightwire will never ask you for it.";
export const LINK_SECURITY_WARNING =
  "Only sign in on the provider's own page shown below. OAuth tokens stay strictly on the runtime and never enter Pulse.";
export const POLL_MS = 2000;

export type PulsePost =
  | { ok: true; data: ModelAuthDirectiveView }
  | { ok: false; message: string; signIn?: string };

export type CodeSubmitResult = { ok: true } | { ok: false; message: string; signIn?: string };

/** fetch a Pulse model-auth route; the answer is a directive view or `{error, signInPath?}`. */
export async function callPulse(url: string, init?: RequestInit): Promise<PulsePost> {
  try {
    const res = await fetch(url, { cache: 'no-store', ...init });
    const json = (await res.json().catch(() => null)) as
      | (ModelAuthDirectiveView & { error?: string; signInPath?: string })
      | null;
    if (!res.ok || !json)
      return {
        ok: false,
        message: json?.error ?? `Pulse returned ${res.status}.`,
        signIn: safeSignInPath(json?.signInPath) ?? undefined,
      };
    return { ok: true, data: json };
  } catch {
    return { ok: false, message: 'Pulse did not answer. Reload the page before trying again.' };
  }
}

/** Polls one sign-in every 2 s (via `read`) until it is terminal or `active` turns false (dialog closed). */
export function useDirectivePoll(read: (id: string) => Promise<PulsePost>, active: boolean) {
  const [view, setView] = useState<ModelAuthDirectiveView | null>(null);
  const [error, setError] = useState<{ message: string; signIn?: string } | null>(null);
  const id = view?.id ?? null;
  const terminal = view?.terminal ?? false;
  useEffect(() => {
    if (!active || !id || terminal) return;
    let stopped = false;
    const timer = setInterval(async () => {
      const r = await read(id);
      if (stopped) return;
      if (r.ok) setView(r.data);
      else setError({ message: r.message, signIn: r.signIn });
    }, POLL_MS);
    return () => {
      stopped = true;
      clearInterval(timer);
    };
  }, [active, id, terminal, read]);
  const reset = useCallback(() => {
    setView(null);
    setError(null);
  }, []);
  return { view, setView, error, setError, reset };
}

export function Countdown({ until }: { until: string | null }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, []);
  const end = toMs(until);
  if (end === null) return null;
  const left = Math.max(0, Math.floor((end - now) / 1000));
  return (
    <p className="text-sm">
      {left > 0 ? (
        <>
          Code expires in{' '}
          <strong>
            {Math.floor(left / 60)}:{String(left % 60).padStart(2, '0')}
          </strong>
        </>
      ) : (
        'The code has expired. Close this and start again.'
      )}
    </p>
  );
}

function safeHost(url: string | null): string | null {
  if (!url) return null;
  try {
    return new URL(url).host;
  } catch {
    return null;
  }
}

function WaitingSpinner({ label }: { label: string }) {
  return (
    <p role="status" className="flex items-center gap-2 text-sm text-brand-ink-soft">
      <span
        aria-hidden="true"
        data-testid="signin-spinner"
        className="inline-block h-4 w-4 animate-spin rounded-full border-2 border-brand-purple border-t-transparent"
      />
      <span>{label}</span>
    </p>
  );
}

/** Browser-link sign-in step (e.g. Cursor Agent): clickable sign-in link button + waiting spinner. */
export function BrowserLinkStep({ view }: { view: ModelAuthDirectiveView }) {
  const host = safeHost(view.verificationUrl);
  return (
    <div className="space-y-3" data-testid="browser-link-step">
      <p
        role="alert"
        className="rounded-lg border border-[var(--color-status-down-fg)] bg-[var(--color-status-down-bg)] p-3 text-sm font-semibold text-[var(--color-status-down-fg)]"
      >
        {LINK_SECURITY_WARNING}
      </p>
      {view.verificationUrl ? (
        <div className="flex flex-wrap items-center gap-3">
          <a
            href={view.verificationUrl}
            target="_blank"
            rel="noopener noreferrer"
            data-testid="open-signin-link"
            className="touch-target inline-flex items-center justify-center rounded-lg bg-brand-purple px-4 py-2 text-sm font-semibold text-brand-surface hover:opacity-95"
          >
            Open sign-in page
          </a>
          {host ? (
            <span className="text-xs text-brand-ink-soft">
              Verified host: <code>{host}</code>
            </span>
          ) : null}
        </div>
      ) : null}
      <WaitingSpinner
        label={
          host ? `Waiting for sign-in to complete on ${host}…` : 'Waiting for sign-in to complete…'
        }
      />
      <Countdown until={view.codeExpiresAt} />
    </div>
  );
}

/** Code-paste sign-in step (e.g. Claude Code): clickable sign-in button + one-time confirmation code form. */
export function CodePasteStep({
  view,
  onSubmitCode,
}: {
  view: ModelAuthDirectiveView;
  onSubmitCode?: (code: string) => Promise<CodeSubmitResult>;
}) {
  const host = safeHost(view.verificationUrl);
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [submitted, setSubmitted] = useState(false);
  const [submitErr, setSubmitErr] = useState<{ message: string; signIn?: string } | null>(null);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = code.trim();
    if (!trimmed || !onSubmitCode) return;
    setBusy(true);
    setSubmitErr(null);
    const res = await onSubmitCode(trimmed);
    setBusy(false);
    if (res.ok) {
      setCode('');
      setSubmitted(true);
    } else {
      setSubmitErr({ message: res.message, signIn: res.signIn });
    }
  };

  const submitSignIn = safeSignInPath(submitErr?.signIn);

  return (
    <div className="space-y-3" data-testid="code-paste-step">
      <p
        role="alert"
        className="rounded-lg border border-[var(--color-status-down-fg)] bg-[var(--color-status-down-bg)] p-3 text-sm font-semibold text-[var(--color-status-down-fg)]"
      >
        {LINK_SECURITY_WARNING}
      </p>
      {view.verificationUrl ? (
        <div className="flex flex-wrap items-center gap-3">
          <a
            href={view.verificationUrl}
            target="_blank"
            rel="noopener noreferrer"
            data-testid="open-signin-link"
            className="touch-target inline-flex items-center justify-center rounded-lg bg-brand-purple px-4 py-2 text-sm font-semibold text-brand-surface hover:opacity-95"
          >
            Open sign-in page
          </a>
          {host ? (
            <span className="text-xs text-brand-ink-soft">
              Verified host: <code>{host}</code>
            </span>
          ) : null}
        </div>
      ) : null}
      {host === 'accounts.google.com' ? (
        <p className="text-xs text-brand-ink-soft">
          Individual Google Antigravity subscriptions are for single-admin hubs only; multi-admin
          hubs should use API-key mode (<code>GEMINI_API_KEY</code>) or an Enterprise license.
        </p>
      ) : null}
      {submitted ? (
        <WaitingSpinner label="Confirmation code sent. Waiting for the runtime to finish sign-in…" />
      ) : (
        <form onSubmit={(e) => void handleSubmit(e)} className="space-y-2">
          <label htmlFor={`auth-code-${view.id}`} className="block text-sm font-medium">
            Paste one-time confirmation code
          </label>
          <div className="flex flex-wrap items-center gap-2">
            <input
              id={`auth-code-${view.id}`}
              type="text"
              data-testid="auth-code-input"
              value={code}
              disabled={busy}
              autoComplete="off"
              spellCheck={false}
              placeholder="Paste confirmation code from sign-in page"
              onChange={(e) => {
                setCode(e.target.value);
                setSubmitErr(null);
              }}
              className="touch-target min-w-[240px] flex-1 rounded-lg border border-brand-border bg-brand-surface px-3 py-1.5 font-mono text-sm"
            />
            <Button
              type="submit"
              className="touch-target"
              disabled={busy || code.trim().length < 4 || !onSubmitCode}
            >
              {busy ? 'Submitting…' : 'Submit'}
            </Button>
          </div>
          <p className="text-xs text-brand-ink-soft">
            The one-time code is forwarded once to the runtime and never logged or stored.
          </p>
        </form>
      )}
      {submitErr ? (
        <p
          role="alert"
          className="rounded border border-brand-border bg-brand-surface-soft p-2 text-sm"
        >
          {submitErr.message}
          {submitSignIn ? (
            <>
              {' '}
              <a className="touch-target underline" href={submitSignIn}>
                Sign in again
              </a>
            </>
          ) : null}
        </p>
      ) : null}
      <Countdown until={view.codeExpiresAt} />
    </div>
  );
}

/**
 * Shared sign-in step rendered for all three directive flow modes:
 * - `device-code`: copyable user code + clickable verification URL + phishing warning
 * - `browser-link`: clickable "Open sign-in page" button + waiting spinner (Cursor Agent)
 * - `awaiting-code` (`code-paste`): clickable "Open sign-in page" button + one-time code input + Submit (Claude Code)
 */
export function DeviceCodeStep({
  view,
  onSubmitCode,
}: {
  view: ModelAuthDirectiveView;
  onSubmitCode?: (code: string) => Promise<CodeSubmitResult>;
}) {
  const [copied, setCopied] = useState(false);
  if (view.stage === 'browser-link') return <BrowserLinkStep view={view} />;
  if (view.stage === 'awaiting-code')
    return <CodePasteStep view={view} onSubmitCode={onSubmitCode} />;

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(view.userCode ?? '');
      setCopied(true);
    } catch {
      setCopied(false);
    }
  };
  const host = safeHost(view.verificationUrl);
  return (
    <div className="space-y-3" data-testid="device-code-step">
      <p
        role="alert"
        className="rounded-lg border border-[var(--color-status-down-fg)] bg-[var(--color-status-down-bg)] p-3 text-sm font-semibold text-[var(--color-status-down-fg)]"
      >
        {PHISHING_WARNING}
      </p>
      {view.userCode ? (
        <div className="flex flex-wrap items-center gap-3">
          <code
            data-testid="user-code"
            className="rounded-lg bg-brand-surface-soft px-4 py-2 font-mono text-3xl font-bold tracking-widest"
          >
            {view.userCode}
          </code>
          <Button type="button" variant="secondary" onClick={copy}>
            {copied ? 'Copied' : 'Copy code'}
          </Button>
        </div>
      ) : null}
      {view.verificationUrl ? (
        <p className="text-sm">
          Open{' '}
          <a
            href={view.verificationUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="font-semibold text-brand-purple underline"
          >
            {host}
          </a>{' '}
          in a new tab and enter the code there.
        </p>
      ) : null}
      <Countdown until={view.codeExpiresAt} />
    </div>
  );
}
