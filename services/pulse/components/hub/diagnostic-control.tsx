'use client';

import { useEffect, useRef, useState } from 'react';
import type { DiagnosticPreview, DiagnosticStatus, DiagnosticSummary } from '@/lib/hub/diagnostic';
import {
  DEFAULT_REASON,
  type DiagnosticGate,
  POLL_INTERVAL_MS,
  POLL_SECONDS,
} from '@/lib/hub/diagnostic-gate';

/**
 * Run diagnostic on one tenant (HP18), as the signed-in hub admin. Two steps like a queue decision: Preview (what the
 * probe does; nothing is sent) -> Confirm (sends the run-diagnostic directive) -> the browser polls the status through
 * the Pulse route for up to POLL_SECONDS, then shows the safe summary. Receives no token: the route handler reads the
 * admin's token from the encrypted session on the server.
 */

export type DiagState =
  | { at: 'idle' }
  | { at: 'busy'; what: 'preview' | 'send' }
  | { at: 'preview'; preview: DiagnosticPreview }
  | { at: 'waiting'; status: DiagnosticStatus; since: number }
  | { at: 'done'; status: DiagnosticStatus }
  | { at: 'timeout'; status: DiagnosticStatus }
  | { at: 'error'; message: string; detail?: string; signIn?: string };

const btn =
  'touch-target min-h-11 rounded-lg border border-brand-border px-3 py-1 text-sm disabled:text-brand-ink-soft';

type PostResult =
  | { ok: true; data: unknown }
  | { ok: false; message: string; detail?: string; signIn?: string };

async function post(slug: string, body: Record<string, unknown>): Promise<PostResult> {
  try {
    const res = await fetch(`/api/hub/fleet/${encodeURIComponent(slug)}/diagnostic`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    const json = (await res.json().catch(() => null)) as {
      error?: string;
      detail?: string;
      signInPath?: string;
    } | null;
    if (!res.ok)
      return {
        ok: false,
        message: json?.error ?? `Pulse returned ${res.status}.`,
        detail: json?.detail,
        signIn: json?.signInPath,
      };
    return { ok: true, data: json };
  } catch {
    return {
      ok: false,
      message: 'Pulse did not answer. Reload the page to see whether the diagnostic was sent.',
    };
  }
}

/** Text for the polite live region. */
export function diagLiveMessage(state: DiagState): string {
  if (state.at === 'busy')
    return state.what === 'send' ? 'Sending the diagnostic…' : 'Preparing the diagnostic…';
  if (state.at === 'preview') return 'Review the diagnostic before you confirm.';
  if (state.at === 'waiting') return `Diagnostic ${state.status.status}; waiting for the result.`;
  if (state.at === 'done') return `Diagnostic ${state.status.status}.`;
  if (state.at === 'timeout') return `No result after ${POLL_SECONDS} seconds.`;
  return '';
}

const VERDICT: Record<DiagnosticSummary['verdict'], string> = {
  healthy: 'Healthy',
  attention: 'Needs attention',
  unknown: 'Inconclusive',
};

/** The safe summary as a definition list; only fields of DiagnosticSummary, never raw output. */
export function DiagnosticResultView({ status }: { status: DiagnosticStatus }) {
  const s = status.summary;
  if (!s) return <p className="text-xs">Status: {status.status}.</p>;
  const rows: [string, string][] = [
    ['Result', `${VERDICT[s.verdict]} (${status.status})`],
    [
      'Gateway',
      s.gatewayHealth
        ? `${s.gatewayHealth}${s.gatewayReady ? `, ready ${s.gatewayReady}` : ''}`
        : 'Not reported',
    ],
    ['Paused', s.paused === null ? 'Not reported' : s.paused ? 'Yes' : 'No'],
    [
      'Versions',
      [
        s.packVersion && `pack ${s.packVersion}`,
        s.openclawVersion &&
          (s.chartOpenclawVersion && s.chartOpenclawVersion !== s.openclawVersion
            ? `OpenClaw ${s.openclawVersion} (chart ${s.chartOpenclawVersion})`
            : `OpenClaw ${s.openclawVersion}`),
      ]
        .filter(Boolean)
        .join(', ') || 'Not reported',
    ],
    ['Layer drift', s.expectedMismatch.length ? s.expectedMismatch.join(', ') : 'None'],
    [
      'Plugins',
      s.plugins
        ? `${s.plugins.count} loaded${s.plugins.policyEngine ? ', policy engine on' : s.plugins.count ? ', policy engine missing' : ''}`
        : 'Not reported',
    ],
    [
      'Channels',
      s.channels
        ? s.channels.notConnected.length
          ? `Not connected: ${s.channels.notConnected.join(', ')}`
          : `${s.channels.total} connected`
        : 'Not reported',
    ],
    [
      'Scheduled jobs',
      s.cron
        ? s.cron.failing.length
          ? `Failing: ${s.cron.failing.join(', ')}`
          : `${s.cron.total}, none failing`
        : 'Not reported',
    ],
    ['Agents', s.agents.length ? s.agents.join(', ') : 'Not reported'],
    [
      'Last backup',
      s.backup
        ? `${s.backup.lastSuccessAt ? s.backup.lastSuccessAt.replace('T', ' ').replace(/\.\d+Z$|Z$/, ' UTC') : 'never'}${s.backup.failing ? ' (last attempt failed)' : ''}`
        : 'Not reported',
    ],
  ];
  if (s.webScrape) {
    rows.push([
      'Web scrape',
      s.webScrape.ok
        ? `ok (${s.webScrape.pages} page, ${s.webScrape.markdownBytes} B)`
        : `Failed${s.webScrape.status ? ` (status ${s.webScrape.status})` : ''}`,
    ]);
  }
  return (
    <div className="space-y-2 text-sm" data-diagnostic={status.id}>
      <dl className="grid gap-x-4 gap-y-1 sm:grid-cols-[max-content_1fr]">
        {rows.map(([k, v]) => (
          <div key={k} className="contents">
            <dt className="text-brand-ink-soft">{k}</dt>
            <dd className="break-words font-semibold">{v}</dd>
          </div>
        ))}
      </dl>
      {s.reasons.length ? (
        <ul className="list-disc pl-5 text-xs">
          {s.reasons.map((r) => (
            <li key={r}>{r}</li>
          ))}
        </ul>
      ) : null}
      {s.error ? <p className="text-xs">Error: {s.error}</p> : null}
      <p className="text-xs text-brand-ink-soft">
        Directive <code>{status.id.slice(0, 8)}</code>. Summary only; logs stay in the tenant.
      </p>
    </div>
  );
}

export function DiagnosticControl({
  slug,
  gate,
  compact = false,
}: {
  slug: string;
  gate: DiagnosticGate;
  compact?: boolean;
}) {
  const [state, setState] = useState<DiagState>({ at: 'idle' });
  const [reason, setReason] = useState(DEFAULT_REASON);
  const [ticket, setTicket] = useState('');
  const headingRef = useRef<HTMLParagraphElement>(null);
  const openRef = useRef<HTMLButtonElement>(null);
  const hintId = `diag-${slug}${compact ? '-row' : ''}`;

  useEffect(() => {
    if (state.at === 'preview') headingRef.current?.focus();
  }, [state.at]);

  // Poll while waiting: every POLL_INTERVAL_MS until the directive is terminal or POLL_SECONDS have passed.
  useEffect(() => {
    if (state.at !== 'waiting') return;
    const elapsed = Date.now() - state.since;
    const t = setTimeout(
      async () => {
        const r = await post(slug, { step: 'status', id: state.status.id });
        if (!r.ok)
          return setState({ at: 'error', message: r.message, detail: r.detail, signIn: r.signIn });
        const st = r.data as DiagnosticStatus;
        if (st.terminal) setState({ at: 'done', status: st });
        else if (Date.now() - state.since >= POLL_SECONDS * 1000)
          setState({ at: 'timeout', status: st });
        else setState({ at: 'waiting', status: st, since: state.since });
      },
      Math.min(POLL_INTERVAL_MS, Math.max(0, POLL_SECONDS * 1000 - elapsed)),
    );
    return () => clearTimeout(t);
  }, [state, slug]);

  if (gate.actions === 'none')
    return compact ? null : <p className="text-sm text-brand-ink-soft">{gate.reason}</p>;
  const live = (
    <span aria-live="polite" role="status" className="sr-only">
      {diagLiveMessage(state)}
    </span>
  );

  if (gate.actions === 'disabled') {
    return (
      <span className="block">
        <button type="button" disabled aria-describedby={hintId} className={btn}>
          Run diagnostic
        </button>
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
      </span>
    );
  }

  const preview = async () => {
    setState({ at: 'busy', what: 'preview' });
    const r = await post(slug, { step: 'preview' });
    setState(
      r.ok
        ? { at: 'preview', preview: r.data as DiagnosticPreview }
        : { at: 'error', message: r.message, detail: r.detail, signIn: r.signIn },
    );
  };
  const send = async () => {
    setState({ at: 'busy', what: 'send' });
    const r = await post(slug, { step: 'send', reason, ticket });
    if (!r.ok)
      return setState({ at: 'error', message: r.message, detail: r.detail, signIn: r.signIn });
    const st = r.data as DiagnosticStatus;
    setState(
      st.terminal ? { at: 'done', status: st } : { at: 'waiting', status: st, since: Date.now() },
    );
  };
  const reset = () => {
    setState({ at: 'idle' });
    setTimeout(() => openRef.current?.focus(), 0);
  };

  if (state.at === 'preview') {
    const p = state.preview;
    return (
      // biome-ignore lint/a11y/useSemanticElements: element choice is existing markup
      <div
        role="group"
        aria-label={`Run diagnostic on ${p.slug}`}
        className="w-full max-w-xl space-y-2 rounded-lg border border-brand-border p-3 text-sm"
      >
        {live}
        <p ref={headingRef} tabIndex={-1} className="font-semibold">
          Run a diagnostic on {p.displayName ? `${p.displayName} (${p.slug})` : p.slug}?
        </p>
        <p>{p.effect}</p>
        <p className="text-xs">
          Recorded as <code>{p.auditEvent}</code> on the <code>{p.auditStream}</code> audit stream,
          with you as the requester.
        </p>
        <label className="block text-xs">
          Reason
          <input
            className="mt-1 block min-h-10 w-full rounded border border-brand-border px-2 py-1"
            value={reason}
            minLength={3}
            maxLength={200}
            onChange={(e) => setReason(e.target.value)}
          />
        </label>
        <label className="block text-xs">
          Ticket or card (optional)
          <input
            className="mt-1 block min-h-10 w-full rounded border border-brand-border px-2 py-1"
            value={ticket}
            maxLength={120}
            onChange={(e) => setTicket(e.target.value)}
          />
        </label>
        <span className="flex flex-wrap gap-2">
          <button
            type="button"
            className={`${btn} font-semibold`}
            disabled={reason.trim().length < 3}
            onClick={send}
          >
            Confirm and run
          </button>
          <button type="button" className={btn} onClick={reset}>
            Cancel
          </button>
        </span>
      </div>
    );
  }
  if (state.at === 'waiting' || state.at === 'done' || state.at === 'timeout') {
    return (
      <div
        className="w-full max-w-xl space-y-2 rounded-lg border border-brand-border p-3"
        aria-busy={state.at === 'waiting'}
      >
        {live}
        {state.at === 'waiting' ? (
          <p className="text-sm">
            Diagnostic {state.status.status}. Waiting for the result (up to {POLL_SECONDS} seconds)…
          </p>
        ) : null}
        {state.at === 'timeout' ? (
          <p className="text-sm">
            No result after {POLL_SECONDS} seconds (status {state.status.status}). The diagnostic
            may still be queued behind another directive; reload the page later or ask a hub agent
            to read directive <code>{state.status.id.slice(0, 8)}</code>.
          </p>
        ) : null}
        {state.at === 'done' ? <DiagnosticResultView status={state.status} /> : null}
        {state.at !== 'waiting' ? (
          <button type="button" className={btn} onClick={reset}>
            Close
          </button>
        ) : null}
      </div>
    );
  }
  const busy = state.at === 'busy';
  return (
    <div aria-busy={busy} className="block">
      {live}
      <button type="button" ref={openRef} disabled={busy} className={btn} onClick={preview}>
        Run diagnostic
      </button>
      {state.at === 'error' ? (
        <span
          role="alert"
          title={state.detail}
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
