'use client';

import { useEffect, useState } from 'react';
import { CREDENTIALS_URL, savedLine } from '@/components/integration-credentials';
import { Notice } from '@/components/shared/pulse-ui';
import { type PodStatus, StatusBadge } from '@/components/status-badge';
import {
  CREDENTIALS_VIEWER_NOTICE,
  CREDENTIALS_WRITE_ONLY,
  type CredentialGate,
} from '@/lib/integrations/credential-catalog';
import type { CredentialPreview, CredentialSave } from '@/lib/integrations/credential-entry';
import {
  formatCheckedAt,
  MERCURY_GUIDANCE,
  MERCURY_READONLY,
  MERCURY_STATUS_URL,
  MERCURY_TEST_URL,
  MERCURY_TOKEN_KEY,
  type MercuryStatusName,
  type MercuryView,
  mercuryConfirmBody,
  mercuryPreviewBody,
  readMercuryAnswer,
  scrubProbeText,
} from '@/lib/integrations/mercury';

/**
 * Connect Mercury tile (PULSE-MERCURY-1). Same card chrome as the other Integrations tiles.
 * Viewers see status and the read-only copy, and no buttons. An admin pastes one read-only
 * token; Save uses the existing credentials route and names only MERCURY_BANK_TOKEN. Test runs
 * mercury_status and shows pass or fail. The token is read from the field once, the field is
 * cleared before the request returns, and it is never stored or rendered.
 */

const BADGE: Record<MercuryStatusName, PodStatus> = {
  'not configured': 'unknown',
  configured: 'unknown',
  healthy: 'healthy',
  error: 'down',
};

const primary =
  'touch-target inline-flex items-center gap-2 self-start rounded-full bg-brand-purple px-5 py-2 text-sm font-semibold text-brand-surface disabled:opacity-50';
const secondary =
  'touch-target min-h-11 rounded-lg border border-brand-border px-3 py-1 text-sm disabled:text-brand-ink-soft';

async function post(
  body: Record<string, unknown>,
): Promise<{ ok: true; data: unknown } | { ok: false; message: string }> {
  try {
    const res = await fetch(CREDENTIALS_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      cache: 'no-store',
      credentials: 'same-origin',
    });
    const json = (await res.json().catch(() => null)) as { error?: string } | null;
    if (!res.ok)
      return { ok: false, message: scrubProbeText(json?.error ?? `Pulse returned ${res.status}.`) };
    return { ok: true, data: json };
  } catch {
    return { ok: false, message: 'Pulse did not answer. Nothing on this page was kept.' };
  }
}

export interface MercuryTileViewProps {
  status: MercuryStatusName;
  checkedAt?: string | null;
  detail?: string | null;
  pass?: boolean | null;
  isAdmin: boolean;
  canConnect: boolean;
  unavailable?: string | null;
  connectNote?: string | null;
  connecting?: boolean;
  busy?: 'save' | 'test' | null;
  message?: string | null;
  saved?: string | null;
  onConnect?: () => void;
  onCancel?: () => void;
  onSave?: (token: string) => void;
  onTest?: () => void;
}

/** Pure presentation. The token field is uncontrolled and cleared before Save continues. */
export function MercuryTileView({
  status,
  checkedAt,
  detail,
  pass,
  isAdmin,
  canConnect,
  unavailable,
  connectNote,
  connecting,
  busy,
  message,
  saved,
  onConnect,
  onCancel,
  onSave,
  onTest,
}: MercuryTileViewProps) {
  const when = formatCheckedAt(checkedAt);
  const showActions = isAdmin && !unavailable;
  return (
    <section
      aria-label="Connect Mercury"
      data-integration="mercury"
      className="rounded-[var(--radius-card)] border border-brand-border bg-brand-surface-low p-5 shadow-[var(--shadow-brand-sm)]"
    >
      <div className="mb-3 flex items-center justify-between gap-3">
        <h2 className="flex items-center gap-2 text-base font-bold text-brand-purple">
          <span className="material-symbol text-lg">account_balance</span>
          Mercury
        </h2>
        <StatusBadge status={BADGE[status]} label={status} />
      </div>
      <p className="text-sm text-brand-ink-soft">{MERCURY_READONLY}</p>
      {when ? <p className="mt-2 text-xs text-brand-muted">Last check {when}</p> : null}
      {pass === true ? <p className="mt-2 text-sm text-brand-ink">Test passed.</p> : null}
      {pass === false ? <p className="mt-2 text-sm text-red-700">Test failed.</p> : null}
      {detail ? <p className="mt-1 text-xs text-brand-ink-soft">{detail}</p> : null}
      {saved ? <p className="mt-2 text-sm text-brand-ink">{saved}</p> : null}
      {unavailable ? (
        <Notice role="alert" tone="error" notice={unavailable} className="mt-2" />
      ) : null}
      {showActions && connecting ? (
        <form
          className="mt-3 max-w-xl space-y-2 text-sm"
          autoComplete="off"
          aria-label="Paste Mercury token"
          onSubmit={(e) => {
            e.preventDefault();
            const input = e.currentTarget.querySelector<HTMLInputElement>('input');
            const token = input?.value ?? '';
            if (input) input.value = '';
            onSave?.(token);
          }}
        >
          <p className="text-brand-ink-soft">
            {MERCURY_GUIDANCE} {CREDENTIALS_WRITE_ONLY}
          </p>
          <label className="block text-xs">
            <span className="font-mono font-semibold">{MERCURY_TOKEN_KEY}</span>
            <input
              type="password"
              name="mercury-token"
              data-credential-key={MERCURY_TOKEN_KEY}
              autoComplete="off"
              autoCorrect="off"
              autoCapitalize="off"
              spellCheck={false}
              data-1p-ignore="true"
              data-lpignore="true"
              disabled={busy === 'save'}
              className="mt-1 block min-h-10 w-full rounded border border-brand-border px-2 py-1 font-mono"
            />
          </label>
          <span className="flex flex-wrap gap-2">
            <button type="submit" disabled={busy === 'save'} className={primary}>
              {busy === 'save' ? 'Saving…' : 'Save'}
            </button>
            <button
              type="button"
              className={secondary}
              onClick={onCancel}
              disabled={busy === 'save'}
            >
              Cancel
            </button>
          </span>
        </form>
      ) : null}
      {showActions && !connecting ? (
        <div className="mt-3 flex flex-wrap gap-2">
          {canConnect ? (
            <button
              type="button"
              className={primary}
              onClick={onConnect}
              disabled={busy === 'test'}
            >
              Connect
            </button>
          ) : connectNote ? (
            <p className="text-xs text-brand-muted">{connectNote}</p>
          ) : null}
          <button type="button" className={secondary} onClick={onTest} disabled={busy != null}>
            {busy === 'test' ? 'Testing…' : 'Test'}
          </button>
        </div>
      ) : null}
      {message ? <Notice role="alert" tone="error" notice={message} className="mt-2" /> : null}
    </section>
  );
}

const unavailableView: MercuryView = {
  permitted: true,
  status: 'not configured',
  checkedAt: null,
  detail: null,
  pass: null,
};

export function MercuryTile({
  isAdmin,
  gate,
  controlApiConfigured,
}: {
  isAdmin: boolean;
  gate: CredentialGate;
  controlApiConfigured: boolean;
}) {
  const [view, setView] = useState<MercuryView | null>(
    controlApiConfigured ? null : unavailableView,
  );
  const [hidden, setHidden] = useState(false);
  const [connecting, setConnecting] = useState(false);
  const [busy, setBusy] = useState<'save' | 'test' | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [saved, setSaved] = useState<string | null>(null);

  useEffect(() => {
    if (!controlApiConfigured) return;
    let live = true;
    fetch(MERCURY_STATUS_URL, { cache: 'no-store', credentials: 'same-origin' })
      .then(async (res) => {
        const body = await res.json().catch(() => null);
        if (!live) return;
        if (res.status === 404) {
          setHidden(true);
          return;
        }
        if (!res.ok) {
          setView({
            ...unavailableView,
            detail: 'Status is unavailable right now.',
          });
          return;
        }
        const next = readMercuryAnswer(body);
        if (!next.permitted) {
          setHidden(true);
          return;
        }
        setView(next);
      })
      .catch(() => {
        if (!live) return;
        setView({ ...unavailableView, detail: 'Status is unavailable right now.' });
      });
    return () => {
      live = false;
    };
  }, [controlApiConfigured]);

  async function save(token: string) {
    const value = token.trim();
    if (!value) {
      setMessage('Paste the token first.');
      setConnecting(true);
      return;
    }
    setBusy('save');
    setMessage(null);
    setSaved(null);
    const preview = await post(mercuryPreviewBody());
    if (!preview.ok) {
      setBusy(null);
      setMessage(preview.message);
      setConnecting(true);
      return;
    }
    const item = (preview.data as CredentialPreview).items.find((i) => i.key === MERCURY_TOKEN_KEY);
    if (!item?.ok) {
      setBusy(null);
      setMessage(
        scrubProbeText(item && !item.ok ? item.notice : 'The hub did not confirm this token.'),
      );
      setConnecting(true);
      return;
    }
    const confirmed = await post(mercuryConfirmBody(value, item.confirmationId));
    setBusy(null);
    if (!confirmed.ok) {
      setMessage(confirmed.message);
      setConnecting(true);
      return;
    }
    const row = (confirmed.data as CredentialSave).results.find((r) => r.key === MERCURY_TOKEN_KEY);
    if (!row?.ok) {
      setMessage(scrubProbeText(row && !row.ok ? row.notice : 'The token was not saved.'));
      setConnecting(true);
      return;
    }
    setConnecting(false);
    setSaved(`Token ${savedLine(row.version, row.createdAt)}`);
    setView((current) => ({
      permitted: true,
      status: 'configured',
      checkedAt: current?.checkedAt ?? null,
      detail: null,
      pass: null,
    }));
  }

  async function runTest() {
    setBusy('test');
    setMessage(null);
    try {
      const res = await fetch(MERCURY_TEST_URL, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
        cache: 'no-store',
        credentials: 'same-origin',
      });
      const body = await res.json().catch(() => null);
      if (!res.ok) {
        const err =
          body && typeof body === 'object' && typeof (body as { error?: string }).error === 'string'
            ? (body as { error: string }).error
            : `Pulse returned ${res.status}.`;
        const detail = scrubProbeText(err) || 'Test failed.';
        setMessage(detail);
        setView((current) => ({
          permitted: true,
          status: 'error',
          checkedAt: current?.checkedAt ?? null,
          detail,
          pass: false,
        }));
        return;
      }
      setView(readMercuryAnswer({ ...(body as object), permitted: true }));
    } catch {
      setMessage('Pulse did not answer.');
    } finally {
      setBusy(null);
    }
  }

  if (hidden) return null;
  if (!view) {
    return (
      <section
        aria-label="Connect Mercury"
        data-integration="mercury"
        className="rounded-[var(--radius-card)] border border-brand-border bg-brand-surface-low p-5 shadow-[var(--shadow-brand-sm)]"
      >
        <h2 className="text-base font-bold text-brand-purple">Mercury</h2>
        <p className="text-sm text-brand-muted">Loading…</p>
      </section>
    );
  }
  return (
    <MercuryTileView
      status={view.status}
      checkedAt={view.checkedAt}
      detail={view.detail}
      pass={view.pass}
      isAdmin={isAdmin}
      canConnect={isAdmin && gate.enabled}
      unavailable={
        controlApiConfigured ? null : 'Unavailable: this Pulse is not connected to the hub.'
      }
      connectNote={isAdmin && !gate.enabled ? (gate.reason ?? CREDENTIALS_VIEWER_NOTICE) : null}
      connecting={connecting}
      busy={busy}
      message={message}
      saved={saved}
      onConnect={() => {
        setMessage(null);
        setConnecting(true);
      }}
      onCancel={() => {
        setMessage(null);
        setConnecting(false);
      }}
      onSave={(token) => {
        void save(token);
      }}
      onTest={() => {
        void runTest();
      }}
    />
  );
}
