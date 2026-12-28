'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { callPulse, DeviceCodeStep, useDirectivePoll } from '@/components/model-auth-device-code';
import { Notice } from '@/components/shared/pulse-ui';
import { StatusBadge } from '@/components/status-badge';
import { SubscriptionModelPicker } from '@/components/subscription-model-picker';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import {
  formatUtc,
  type ModelAuthDirectiveType,
  type ModelAuthDirectiveView,
  type ModelAuthProviderKind,
  SPOKE_FALLBACK_NOTE,
  SPOKE_MANAGED_BY_HUB_NOTE,
  SPOKE_PROVIDER_NAMES,
  SPOKE_STALE_NOTICE,
  type SpokeSubscriptionLine,
  type SpokeSubscriptionTile,
  stateTone,
} from '@/lib/model-auth';

/**
 * Spoke Admin -> Status: "Model subscriptions" (MS04, MS04b). One line per subscription provider. Viewers: read-only,
 * no account email, no buttons. The spoke's own pulse-admins (`tile.canManage`): the signed-in account email and
 * Sign in / Sign in again / Sign out / Refresh per provider (ChatGPT, SuperGrok). Each action goes to
 * /api/admin/model-auth/directives, which uses the tenant token on the server; this component never sees a token.
 * Once hub admins manage the spoke's subscriptions (`tile.managedByHub`) the tile is read-only for
 * everyone: connection health and the effective default model, no buttons and no picker.
 * Copy is for tenant users: plain language.
 */

const JSON_POST = { method: 'POST', headers: { 'content-type': 'application/json' } } as const;

const startAction = (body: { type: ModelAuthDirectiveType; provider?: string }) =>
  callPulse('/api/admin/model-auth/directives', { ...JSON_POST, body: JSON.stringify(body) });
const readAction = (id: string) =>
  callPulse(`/api/admin/model-auth/directives/${encodeURIComponent(id)}`);
/** Best effort: the sign-in also ends by itself when the code expires. */
const cancelAction = (id: string) =>
  callPulse(`/api/admin/model-auth/directives/${encodeURIComponent(id)}/cancel`, {
    ...JSON_POST,
    body: '{}',
  });

const nameOf = (kind: ModelAuthProviderKind) => SPOKE_PROVIDER_NAMES[kind];

function badgeLabel(l: SpokeSubscriptionLine): string {
  if (!l.connected) return 'not connected';
  if (l.state === 'ok' || l.state === 'expiring') return 'signed in';
  if (l.state === 'cooldown') return 'limit reached';
  if (l.state === 'signin-required') return 'sign-in needed';
  return 'unknown';
}

const STAGE_TEXT: Record<string, string> = {
  starting: 'Getting a sign-in code…',
  'device-code': 'Waiting for you to enter the code…',
  waiting: 'Waiting for the provider to confirm…',
  saving: 'Saving your sign-in…',
};

/** Dialog body for a spoke sign-in, sign-out or refresh (exported for the markup tests). */
export function SpokeActionProgress({
  view,
  kind,
}: {
  view: ModelAuthDirectiveView;
  kind: ModelAuthProviderKind;
}) {
  const name = nameOf(kind);
  if (view.terminal) {
    if (view.status === 'done') {
      if (view.type === 'model-auth-logout')
        return (
          <p role="status" className="text-sm font-semibold">
            Signed out of {name}. Your assistant now uses Brightwire&apos;s pay-as-you-go models.
          </p>
        );
      if (view.type === 'model-auth-refresh')
        return (
          <p role="status" className="text-sm font-semibold">
            Status updated.
          </p>
        );
      const email = view.result?.accountEmail;
      return (
        <p role="status" className="text-sm font-semibold">
          Connected{email ? ` as ${email}` : ''}. Your assistant now uses your {name} subscription
          first.
        </p>
      );
    }
    if (view.cancelled)
      return (
        <p role="status" className="text-sm font-semibold">
          Cancelled.
        </p>
      );
    return (
      <p role="alert" className="text-sm font-semibold text-[var(--color-status-down-fg)]">
        That did not work: {view.message ?? 'the sign-in did not complete.'} You can try again.
      </p>
    );
  }
  if (view.type === 'model-auth-login' && view.stage === 'device-code')
    return <DeviceCodeStep view={view} />;
  return (
    <p role="status" className="text-sm">
      {(view.stage && STAGE_TEXT[view.stage]) ??
        (view.status === 'queued' ? 'Getting ready…' : 'Working…')}
    </p>
  );
}

type Mode = 'login' | 'logout';

function SpokeActionDialog({
  line,
  kind,
  mode,
  onClose,
}: {
  line: SpokeSubscriptionLine;
  kind: ModelAuthProviderKind;
  mode: Mode;
  onClose: (changed: boolean) => void;
}) {
  const [busy, setBusy] = useState(false);
  const { view, setView, error, setError } = useDirectivePoll(readAction, true);
  const started = useRef(false);
  const name = nameOf(kind);

  const start = useCallback(async () => {
    setBusy(true);
    setError(null);
    const r = await startAction({
      type: mode === 'login' ? 'model-auth-login' : 'model-auth-logout',
      provider: line.provider,
    });
    setBusy(false);
    if (r.ok) setView(r.data);
    else setError({ message: r.message });
  }, [line.provider, mode, setError, setView]);

  // A sign-in starts as the dialog opens; a sign-out waits for the confirm click.
  useEffect(() => {
    if (mode === 'login' && !started.current) {
      started.current = true;
      void start();
    }
  }, [mode, start]);

  const close = () => {
    if (view && !view.terminal) void cancelAction(view.id);
    onClose(Boolean(view?.terminal));
  };

  const title = mode === 'login' ? `Connect your ${name} subscription` : `Sign out of ${name}`;
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) close();
      }}
    >
      <DialogContent aria-busy={busy}>
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>
            {mode === 'login'
              ? `Sign in with your organization's own ${name} account. ${SPOKE_FALLBACK_NOTE} You only enter a one-time code here; your password stays with ${name}.`
              : `Your assistant stops using your ${name} subscription and uses Brightwire's pay-as-you-go models until someone signs in again.`}
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-3">
          {view ? (
            <SpokeActionProgress view={view} kind={kind} />
          ) : busy ? (
            <p role="status" className="text-sm">
              Starting…
            </p>
          ) : null}
          {error ? (
            <p
              role="alert"
              className="rounded border border-brand-border bg-brand-surface-soft p-2 text-sm"
            >
              {error.message}
            </p>
          ) : null}
        </div>
        <DialogFooter>
          <Button type="button" variant="secondary" className="touch-target" onClick={close}>
            {view?.terminal ? 'Close' : 'Cancel'}
          </Button>
          {mode === 'logout' && !view ? (
            <Button
              type="button"
              variant="destructive"
              className="touch-target"
              disabled={busy}
              onClick={() => void start()}
            >
              Sign out
            </Button>
          ) : null}
          {mode === 'login' && !view && error && !busy ? (
            <Button type="button" className="touch-target" onClick={() => void start()}>
              Try again
            </Button>
          ) : null}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function RefreshButton({ onChanged }: { onChanged?: () => void }) {
  const { view, setView, error, setError } = useDirectivePoll(readAction, true);
  const [busy, setBusy] = useState(false);
  const done = Boolean(view?.terminal && view.status === 'done');
  useEffect(() => {
    if (done) onChanged?.();
  }, [done, onChanged]);
  const run = async () => {
    setBusy(true);
    setError(null);
    const r = await startAction({ type: 'model-auth-refresh' });
    setBusy(false);
    if (r.ok) setView(r.data);
    else setError({ message: r.message });
  };
  const running = Boolean(view && !view.terminal);
  return (
    <span className="inline-flex flex-col">
      <Button
        type="button"
        variant="secondary"
        className="touch-target"
        disabled={busy || running}
        onClick={run}
      >
        Refresh
      </Button>
      <span aria-live="polite" className="text-xs text-brand-ink-soft">
        {running
          ? 'Checking…'
          : view?.terminal
            ? view.status === 'done'
              ? 'Up to date.'
              : view.cancelled
                ? 'Cancelled.'
                : `Could not check: ${view.message ?? 'try again'}`
            : ''}
      </span>
      {error ? (
        <span role="alert" className="text-xs">
          {error.message}
        </span>
      ) : null}
    </span>
  );
}

/** Per-provider actions for the spoke's pulse-admins (exported for the markup tests). */
export function SpokeLineActions({
  line,
  onChanged,
}: {
  line: SpokeSubscriptionLine;
  onChanged?: () => void;
}) {
  const [mode, setMode] = useState<Mode | null>(null);
  if (!line.kind) return null;
  const kind = line.kind;
  return (
    <span className="flex flex-wrap items-start gap-2">
      <Button type="button" className="touch-target" onClick={() => setMode('login')}>
        {line.connected ? 'Sign in again' : 'Sign in'}
      </Button>
      {line.connected ? (
        <Button
          type="button"
          variant="secondary"
          className="touch-target"
          onClick={() => setMode('logout')}
        >
          Sign out
        </Button>
      ) : null}
      <RefreshButton onChanged={onChanged} />
      {mode ? (
        <SpokeActionDialog
          line={line}
          kind={kind}
          mode={mode}
          onClose={(changed) => {
            setMode(null);
            if (changed) onChanged?.();
          }}
        />
      ) : null}
    </span>
  );
}

/**
 * `pickers`: render the default-model picker under each signed-in subscription (C90.1). The Admin page sets it only
 * on the Integrations tab; the Status tab (where this tile lives while Integrations is off) never shows a picker.
 */
export function ModelSubscriptionsTile({
  tile,
  onChanged,
  loadError,
  isAdmin = false,
  pickers = false,
}: {
  tile: SpokeSubscriptionTile | null;
  onChanged?: () => void;
  loadError?: string | null;
  isAdmin?: boolean;
  pickers?: boolean;
}) {
  const shell =
    'rounded-[var(--radius-card)] border border-brand-border bg-brand-surface-low p-5 shadow-[var(--shadow-brand-sm)]';
  const heading = (
    <h2 className="mb-3 text-xs font-bold uppercase tracking-wide text-brand-muted">
      AI model subscriptions
    </h2>
  );
  // Admins always see the section, so a failed load is visible instead of a silently missing tile (2026-10-08).
  if (loadError && isAdmin) {
    return (
      <section aria-label="AI model subscriptions" className={shell}>
        {heading}
        <Notice
          role="alert"
          tone="error"
          what="Your subscriptions could not be loaded just now"
          notice={loadError}
        />
      </section>
    );
  }
  // biome-ignore lint/complexity/useOptionalChain: rewrite can change short-circuit behavior
  if (!tile || !tile.lines.length) return null;
  return (
    <section aria-label="AI model subscriptions" className={shell}>
      {heading}
      {tile.canManage ? (
        <p className="mb-3 text-sm text-brand-ink-soft">
          Connect your ChatGPT or SuperGrok subscription. {SPOKE_FALLBACK_NOTE}
        </p>
      ) : null}
      {tile.managedByHub ? (
        <p className="mb-3 text-sm text-brand-ink-soft" data-managed-by-hub>
          {SPOKE_MANAGED_BY_HUB_NOTE}
        </p>
      ) : null}
      <ul className="space-y-3 text-sm">
        {tile.lines.map((l) => (
          <li key={l.provider} className="flex flex-col gap-1">
            <span className="flex items-center justify-between gap-3">
              <span className="font-semibold">{l.label}</span>
              <StatusBadge
                status={l.connected ? stateTone(l.state) : 'unknown'}
                label={badgeLabel(l)}
                className="normal-case"
              />
            </span>
            <span className="text-brand-ink-soft">{l.message}</span>
            {(tile.canManage || tile.managedByHub) && l.accountEmail ? (
              <span className="text-brand-ink-soft">Account: {l.accountEmail}</span>
            ) : null}
            {tile.managedByHub && l.defaultModel ? (
              <span className="text-brand-ink-soft">Default model: {l.defaultModel}</span>
            ) : null}
            {tile.canManage ? <SpokeLineActions line={l} onChanged={onChanged} /> : null}
            {pickers && tile.canManage && l.picker ? (
              <SubscriptionModelPicker picker={l.picker} />
            ) : null}
          </li>
        ))}
      </ul>
      {tile.stale ? (
        <p role="status" className="mt-3 text-xs text-brand-muted">
          {SPOKE_STALE_NOTICE} Last report: {formatUtc(tile.reportedAt)}.
        </p>
      ) : null}
    </section>
  );
}
