'use client';

import { useEffect, useRef, useState } from 'react';
import type { DecisionAction, DecisionOutcome, DecisionPreview } from '@/lib/hub/decision';
import { requestStatusLabel } from './hub-ui';

/**
 * Approve / reject on one needs-human request (HP02). Two steps: Preview (what happens, the audit event, the PR;
 * the Control API opens a one-use confirmation bound to this request) -> Confirm -> result with the audit id.
 * Receives no token: the route handler reads the admin's token from the encrypted session on the server.
 *
 * Focus and announcements: the preview heading takes focus when the preview appears; Cancel returns focus to the
 * Approve or Reject button that opened it; the control is aria-busy while a call is in flight; a polite live region
 * announces progress and the result.
 */

export interface DecisionGate {
  enabled: boolean;
  /** Shown under disabled buttons. */
  reason?: string;
  /** Sign-in link when the sign-in expired. */
  signIn?: string;
}

export type State =
  | { at: 'idle' }
  | { at: 'busy'; action: DecisionAction }
  | { at: 'preview'; preview: DecisionPreview }
  | { at: 'done'; outcome: DecisionOutcome }
  | { at: 'error'; message: string; signIn?: string };

// min-h-11 (44 px) and flex-wrap keep Approve / Reject usable as touch targets on a 375 px screen (HP18).
const btn =
  'touch-target min-h-11 min-w-24 rounded-lg border border-brand-border px-3 py-1 disabled:text-brand-ink-soft';

async function post(
  requestId: string,
  body: Record<string, unknown>,
): Promise<{ ok: true; data: unknown } | { ok: false; message: string; signIn?: string }> {
  try {
    const res = await fetch(`/api/hub/requests/${encodeURIComponent(requestId)}/decision`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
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
    return { ok: false, message: 'Pulse did not answer. Nothing was decided; reload the queue.' };
  }
}

// biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
const time = (ms: number) => new Date(ms).toISOString().slice(11, 16) + ' UTC';

/** Text for the polite live region (empty when there is nothing to announce). */
export function liveMessage(state: State): string {
  if (state.at === 'busy')
    return state.action === 'approve' ? 'Working on the approval…' : 'Working on the rejection…';
  if (state.at === 'preview') return `Review the ${state.preview.action} before you confirm.`;
  if (state.at === 'done')
    return `${state.outcome.action === 'approve' ? 'Approved' : 'Rejected'}: request is ${requestStatusLabel(state.outcome.status)}.`;
  return '';
}

export function DecisionControl({ requestId, gate }: { requestId: string; gate: DecisionGate }) {
  const [state, setState] = useState<State>({ at: 'idle' });
  const [note, setNote] = useState('');
  const hintId = `decision-${requestId}`;
  const headingRef = useRef<HTMLParagraphElement>(null);
  const buttons = useRef<Partial<Record<DecisionAction, HTMLButtonElement | null>>>({});
  const returnFocus = useRef<DecisionAction | null>(null);

  useEffect(() => {
    if (state.at === 'preview') headingRef.current?.focus();
    if (state.at === 'idle' && returnFocus.current) {
      buttons.current[returnFocus.current]?.focus();
      returnFocus.current = null;
    }
  }, [state]);

  const live = (
    <span aria-live="polite" role="status" className="sr-only">
      {liveMessage(state)}
    </span>
  );

  if (!gate.enabled) {
    return (
      <>
        <span className="flex flex-wrap gap-2">
          <button type="button" disabled aria-describedby={hintId} className={btn}>
            Approve
          </button>
          <button type="button" disabled aria-describedby={hintId} className={btn}>
            Reject
          </button>
        </span>
        <span id={hintId} className="block text-xs text-brand-ink-soft">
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
      </>
    );
  }

  const preview = async (action: DecisionAction) => {
    setState({ at: 'busy', action });
    const r = await post(requestId, { step: 'preview', action });
    setState(
      r.ok
        ? { at: 'preview', preview: r.data as DecisionPreview }
        : { at: 'error', message: r.message, signIn: r.signIn },
    );
  };
  const confirm = async (p: DecisionPreview) => {
    setState({ at: 'busy', action: p.action });
    const r = await post(requestId, {
      step: 'confirm',
      action: p.action,
      confirmationId: p.confirmationId,
      note,
    });
    setState(
      r.ok
        ? { at: 'done', outcome: r.data as DecisionOutcome }
        : { at: 'error', message: r.message, signIn: r.signIn },
    );
  };

  if (state.at === 'preview') {
    const p = state.preview;
    return (
      // biome-ignore lint/a11y/useSemanticElements: element choice is existing markup
      <div
        role="group"
        aria-label={`${p.action === 'approve' ? 'Approve' : 'Reject'} request ${p.requestId.slice(0, 8)}`}
        className="w-full max-w-md space-y-2 text-sm"
      >
        {live}
        <p ref={headingRef} tabIndex={-1} className="font-semibold">
          {p.action === 'approve' ? 'Approve' : 'Reject'} {p.kind} for {p.slug}?
        </p>
        <p>{p.effect}</p>
        <p className="text-xs">
          Audit: <code>{p.auditEvent}</code> on the <code>{p.auditStream}</code> stream, with you as
          the actor.
        </p>
        {p.pr ? (
          <p className="text-xs">
            Pull request:{' '}
            <a className="touch-target underline" href={p.pr.url} target="_blank" rel="noreferrer">
              {p.pr.number ? `#${p.pr.number}` : p.pr.url}
            </a>
          </p>
        ) : null}
        <label className="block text-xs">
          Note (optional)
          <input
            className="mt-1 block min-h-10 w-full rounded border border-brand-border px-2 py-1"
            value={note}
            maxLength={1000}
            onChange={(e) => setNote(e.target.value)}
          />
        </label>
        <p className="text-xs text-brand-ink-soft">
          Confirmation expires at {time(p.expiresAt)}. If the request changes first, the Control API
          refuses it.
        </p>
        <span className="flex flex-wrap gap-2">
          <button type="button" className={`${btn} font-semibold`} onClick={() => confirm(p)}>
            Confirm {p.action}
          </button>
          <button
            type="button"
            className={btn}
            onClick={() => {
              returnFocus.current = p.action;
              setState({ at: 'idle' });
            }}
          >
            Cancel
          </button>
        </span>
      </div>
    );
  }
  if (state.at === 'done') {
    const o = state.outcome;
    return (
      <div className="space-y-1 text-sm">
        {live}
        <p className="font-semibold">
          {o.action === 'approve' ? 'Approved' : 'Rejected'}: request is{' '}
          {requestStatusLabel(o.status)}.
        </p>
        <p className="text-xs">
          Audit <code>{o.auditEvent}</code>
          {o.auditId ? (
            <>
              {' '}
              id <code>{o.auditId}</code>
            </>
          ) : (
            ' (id not readable from Pulse)'
          )}
          .
        </p>
        {o.pr ? (
          <p className="text-xs">
            <a className="touch-target underline" href={o.pr.url} target="_blank" rel="noreferrer">
              Pull request{o.pr.number ? ` #${o.pr.number}` : ''}
            </a>
          </p>
        ) : null}
        <a className="touch-target text-xs underline" href="/queue">
          Reload the queue
        </a>
      </div>
    );
  }
  const busy = state.at === 'busy';
  return (
    <div aria-busy={busy}>
      {live}
      <span className="flex flex-wrap gap-2">
        <button
          type="button"
          ref={(el) => {
            buttons.current.approve = el;
          }}
          disabled={busy}
          className={btn}
          onClick={() => preview('approve')}
        >
          Approve
        </button>
        <button
          type="button"
          ref={(el) => {
            buttons.current.reject = el;
          }}
          disabled={busy}
          className={btn}
          onClick={() => preview('reject')}
        >
          Reject
        </button>
      </span>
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
