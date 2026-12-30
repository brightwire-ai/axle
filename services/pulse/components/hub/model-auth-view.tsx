'use client';

import { useRouter } from 'next/navigation';
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  type CodeSubmitResult,
  callPulse,
  DeviceCodeStep,
  useDirectivePoll,
} from '@/components/model-auth-device-code';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import type { HubResult } from '@/lib/hub/control-api';
import { type ModelAuthGate, safeSignInPath } from '@/lib/hub/model-auth-gate';
import {
  type AssistantProviderId,
  type ConnectPreflightView,
  type DefaultModelScope,
  defaultModelScope,
  defaultModelTargetLine,
  formatUtc,
  type GatewayProviderId,
  HUB_ASSISTANT_SLUG,
  hubDefaultSavedText,
  isHubAssistantSlug,
  type ModelAuthDirectiveType,
  type ModelAuthDirectiveView,
  type ModelAuthProviderKind,
  type ModelAuthRow,
  normalizeAssistantFailoverOrder,
  normalizeAssistantProvider,
  normalizeGatewayFailoverOrder,
  normalizeGatewayProvider,
  type PendingDefaultModelSave,
  type PendingDefaultModelSaveState,
  providerLabel,
  type SeatSummary,
  SPOKE_PROVIDER_NAMES,
  STATE_LABELS,
  type SubscriptionModelPicker,
  safePendingPrUrl,
  stateTone,
} from '@/lib/model-auth';
import { cell, HubNotice, HubTable, rowCls, StateBadge } from './hub-ui';

/**
 * Model sign-ins table (MS03 + hub-assistant unification): `/models` (Hub Admin Assistant, Hub Agents, Spokes) and
 * the tenant detail section (one tenant). Viewers get the table only. A subscription family a gateway can serve and
 * nobody has signed in to is a `Not connected` row with one `Connect <provider>` action: its dialog
 * checks the spoke's network access first and offers the scoped fleet change. Hub admins get Sign in / Sign out / Refresh /
 * Clear cooldown per row; each starts one model-auth directive through /api/hub/model-auth/<slug>/directives, which
 * reads the admin's token from the encrypted session on the server. This component never receives a token.
 *
 * Sign-in dialog supports all three directive flow modes:
 *   - `device-code` (copyable code + clickable verification URL for OpenAI / xAI)
 *   - `browser-link` (clickable sign-in button + waiting spinner for Cursor Agent)
 *   - `awaiting-code` (`code-paste`: clickable sign-in button + one-time code input + Submit for Claude Code)
 *
 * The subscription default-model Save (Casey 2026-11-19 + hub-assistant): hub admins also get one selector per
 * signed-in row in the Actions cell. For hub/spokes, Save merges the one-key fleet PR once checks are green; for
 * `hub-assistant`, Save persists directly in Control API (`assistant_model_prefs`) with no fleet PR.
 */

export {
  MODEL_AUTH_REAUTH_HINT,
  MODEL_AUTH_RETRY_HINT,
  type ModelAuthGate,
  modelAuthGate,
  safeSignInPath,
} from '@/lib/hub/model-auth-gate';

function SignInAgainLink({ href }: { href?: string | null }) {
  const safe = safeSignInPath(href);
  if (!safe) return null;
  return (
    <>
      {' '}
      <a className="touch-target underline" href={safe}>
        Sign in again
      </a>
    </>
  );
}

export {
  BrowserLinkStep,
  CodePasteStep,
  DeviceCodeStep,
  LINK_SECURITY_WARNING,
  PHISHING_WARNING,
  POLL_MS,
} from '@/components/model-auth-device-code';

export function modelAuthColumns(opts: {
  showTenant: boolean;
  showEmail: boolean;
  actions: boolean;
}): string[] {
  return [
    ...(opts.showTenant ? ['Tenant'] : []),
    'Agents',
    'Provider',
    'State',
    'Expires',
    'Cooldown until',
    'Quota',
    ...(opts.showEmail ? ['Account'] : []),
    'Reported',
    ...(opts.actions ? ['Actions'] : []),
  ];
}

const startDirective = (
  slug: string,
  body: {
    type: ModelAuthDirectiveType;
    agentId?: string;
    provider?: string;
    profileId?: string;
  },
) =>
  callPulse(`/api/hub/model-auth/${encodeURIComponent(slug)}/directives`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });

/** Best effort: the Control API also ends the session when the code expires or the lane times out. */
const cancelDirective = (slug: string, id: string) =>
  callPulse(
    `/api/hub/model-auth/${encodeURIComponent(slug)}/directives/${encodeURIComponent(id)}/cancel`,
    { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' },
  );

const readDirective = (slug: string, id: string) =>
  callPulse(`/api/hub/model-auth/${encodeURIComponent(slug)}/directives/${encodeURIComponent(id)}`);

async function submitDirectiveCode(
  slug: string,
  id: string,
  code: string,
): Promise<CodeSubmitResult> {
  try {
    const res = await fetch(
      `/api/hub/model-auth/${encodeURIComponent(slug)}/directives/${encodeURIComponent(id)}/code`,
      {
        method: 'POST',
        cache: 'no-store',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ code }),
      },
    );
    const json = (await res.json().catch(() => null)) as {
      accepted?: boolean;
      error?: string;
      signInPath?: string;
    } | null;
    if (!res.ok) {
      return {
        ok: false,
        message: json?.error ?? `Pulse returned ${res.status}.`,
        signIn: safeSignInPath(json?.signInPath) ?? undefined,
      };
    }
    return { ok: true };
  } catch {
    return { ok: false, message: 'Pulse did not answer. Reload the page before trying again.' };
  }
}

/** Polls one directive every 2 s until it is terminal or `active` turns false (dialog closed). */
function useDirective(slug: string, active: boolean) {
  const read = useCallback((id: string) => readDirective(slug, id), [slug]);
  return useDirectivePoll(read, active);
}

const STAGE_TEXT: Record<string, string> = {
  starting: 'Starting the sign-in…',
  'device-code': 'Waiting for you to enter the code…',
  'browser-link': 'Waiting for you to complete sign-in in your browser…',
  'awaiting-code': 'Waiting for you to paste the one-time confirmation code…',
  waiting: 'Waiting for the provider to confirm…',
  saving: 'Saving the sign-in on the runtime…',
};

const INTERACTIVE_STAGES = new Set(['device-code', 'browser-link', 'awaiting-code']);

/** Dialog body for a directive in flight or finished (exported for the markup tests). */
export function DirectiveProgress({
  view,
  onSubmitCode,
}: {
  view: ModelAuthDirectiveView;
  onSubmitCode?: (code: string) => Promise<CodeSubmitResult>;
}) {
  if (view.terminal) {
    if (view.status === 'done') {
      const r = view.result;
      return (
        <p role="status" className="text-sm font-semibold">
          Done{r?.status ? `: ${r.status}` : ''}
          {r?.accountEmail ? ` as ${r.accountEmail}` : ''}
          {r?.expiresAt ? `, expires ${formatUtc(r.expiresAt)}` : ''}.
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
        Failed: {view.message ?? 'the action did not complete.'}
      </p>
    );
  }
  if (view.type === 'model-auth-login' && view.stage && INTERACTIVE_STAGES.has(view.stage))
    return <DeviceCodeStep view={view} onSubmitCode={onSubmitCode} />;
  return (
    <p role="status" className="text-sm">
      {(view.stage && STAGE_TEXT[view.stage]) ??
        (view.status === 'queued' ? 'Queued for the runtime…' : 'Working…')}
      {view.message ? ` ${view.message}` : ''}
    </p>
  );
}

function AgentPicker({
  agents,
  value,
  onChange,
  id,
}: {
  agents: string[];
  value: string;
  onChange: (v: string) => void;
  id: string;
}) {
  if (agents.length < 2)
    return (
      <p className="text-sm">
        Agent: <code>{agents[0]}</code>
      </p>
    );
  return (
    <label htmlFor={id} className="block text-sm">
      Agent
      <select
        id={id}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        className="mt-1 block w-full rounded border border-brand-border px-2 py-1"
      >
        {agents.map((a) => (
          <option key={a} value={a}>
            {a}
          </option>
        ))}
      </select>
    </label>
  );
}

type Mode = 'login' | 'logout';

function ActionDialog({
  row,
  mode,
  onClose,
}: {
  row: ModelAuthRow;
  mode: Mode;
  onClose: (changed: boolean) => void;
}) {
  const [agentId, setAgentId] = useState(row.agents[0] ?? '');
  const [busy, setBusy] = useState(false);
  const { view, setView, error, setError } = useDirective(row.slug, true);
  const started = useRef(false);

  const start = useCallback(async () => {
    setBusy(true);
    setError(null);
    const r = await startDirective(row.slug, {
      type: mode === 'login' ? 'model-auth-login' : 'model-auth-logout',
      agentId,
      provider: row.provider,
    });
    setBusy(false);
    if (r.ok) setView(r.data);
    else setError({ message: r.message, signIn: r.signIn });
  }, [agentId, mode, row.provider, row.slug, setError, setView]);

  const handleSubmitCode = useCallback(
    async (code: string): Promise<CodeSubmitResult> => {
      if (!view) return { ok: false, message: 'No sign-in is active.' };
      return submitDirectiveCode(row.slug, view.id, code);
    },
    [row.slug, view],
  );

  // One agent: a sign-in starts as the dialog opens. Sign-out always waits for the confirm click.
  useEffect(() => {
    if (mode === 'login' && row.agents.length === 1 && !started.current) {
      started.current = true;
      void start();
    }
  }, [mode, row.agents.length, start]);

  // Cancel or close: stop polling (the dialog unmounts) and cancel a sign-in that is still running.
  const close = () => {
    if (view && !view.terminal) void cancelDirective(row.slug, view.id);
    onClose(Boolean(view?.terminal));
  };

  const isAssistant = isHubAssistantSlug(row.slug);
  const title =
    mode === 'login'
      ? `Sign in: ${row.providerLabel} for ${row.slug}`
      : `Sign out: ${row.providerLabel} for ${row.slug}`;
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
              ? isAssistant
                ? 'The Hub Admin Assistant runtime starts a token-safe sign-in with the provider. OAuth tokens stay strictly on the Hub Admin VM and never enter Pulse.'
                : 'The tenant gateway starts a device-code sign-in with the provider. The token stays on the gateway; Pulse only shows the code.'
              : isAssistant
                ? "The Hub Admin Assistant runtime removes this provider's saved sign-in. New turns fail over to the next connected subscription."
                : "The tenant gateway removes this provider's saved sign-in. Agents fall back to the API until someone signs in again."}
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-3">
          {!view ? (
            <AgentPicker
              id={`agent-${row.key}`}
              agents={row.agents}
              value={agentId}
              onChange={setAgentId}
            />
          ) : null}
          {view ? (
            <DirectiveProgress view={view} onSubmitCode={handleSubmitCode} />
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
              <SignInAgainLink href={error.signIn} />
            </p>
          ) : null}
        </div>
        <DialogFooter>
          <Button type="button" variant="secondary" className="touch-target" onClick={close}>
            {view?.terminal ? 'Close' : 'Cancel'}
          </Button>
          {!view && !(mode === 'login' && row.agents.length === 1 && !error) ? (
            <Button
              type="button"
              variant={mode === 'logout' ? 'destructive' : 'default'}
              className="touch-target"
              disabled={busy || !agentId}
              onClick={() => void start()}
            >
              {mode === 'login' ? 'Start sign-in' : 'Sign out'}
            </Button>
          ) : null}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function RefreshButton({ row }: { row: ModelAuthRow }) {
  const router = useRouter();
  const { view, setView, error, setError } = useDirective(row.slug, true);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (view?.terminal && view.status === 'done') router.refresh();
  }, [view?.terminal, view?.status, router]);
  const run = async () => {
    setBusy(true);
    setError(null);
    const r = await startDirective(row.slug, { type: 'model-auth-refresh' });
    setBusy(false);
    if (r.ok) setView(r.data);
    else setError({ message: r.message, signIn: r.signIn });
  };
  const running = Boolean(view && !view.terminal);
  return (
    <span className="block">
      <button
        type="button"
        className="touch-target rounded-lg border border-brand-border px-3 py-1"
        disabled={busy || running}
        onClick={run}
      >
        Refresh
      </button>
      <span aria-live="polite" className="block text-xs text-brand-ink-soft">
        {running
          ? 'Refreshing…'
          : view?.terminal
            ? view.status === 'done'
              ? 'Refreshed.'
              : view.cancelled
                ? 'Cancelled.'
                : `Refresh failed: ${view.message ?? view.status}`
            : ''}
      </span>
      {error ? (
        <span role="alert" className="block text-xs">
          {error.message}
          <SignInAgainLink href={error.signIn} />
        </span>
      ) : null}
    </span>
  );
}

const PROFILE_SUFFIX_RE = /^[A-Za-z0-9._%+@-]{1,200}$/;

function clearCooldownProfileId(row: ModelAuthRow): string | null {
  if (!row.kind) return null;
  const suffix =
    row.accountEmail && PROFILE_SUFFIX_RE.test(row.accountEmail) ? row.accountEmail : 'default';
  return `${row.kind}:${suffix}`;
}

function ClearCooldownButton({ row }: { row: ModelAuthRow }) {
  const router = useRouter();
  const { view, setView, error, setError } = useDirective(row.slug, true);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (view?.terminal && view.status === 'done') router.refresh();
  }, [view?.terminal, view?.status, router]);
  const profileId = clearCooldownProfileId(row);
  const agentId = row.agents[0];
  if (!profileId || !agentId) return null;

  const run = async () => {
    setBusy(true);
    setError(null);
    const r = await startDirective(row.slug, {
      type: 'model-auth-clear-cooldown',
      agentId,
      profileId,
    });
    setBusy(false);
    if (r.ok) setView(r.data);
    else setError({ message: r.message, signIn: r.signIn });
  };
  const running = Boolean(view && !view.terminal);
  return (
    <span className="block">
      <button
        type="button"
        className="touch-target rounded-lg border border-brand-border px-3 py-1"
        disabled={busy || running}
        onClick={run}
      >
        Clear cooldown
      </button>
      <span aria-live="polite" className="block text-xs text-brand-ink-soft">
        {running
          ? 'Clearing…'
          : view?.terminal
            ? view.status === 'done'
              ? 'Cooldown cleared.'
              : view.cancelled
                ? 'Cancelled.'
                : `Clear failed: ${view.message ?? view.status}`
            : ''}
      </span>
      {error ? (
        <span role="alert" className="block text-xs">
          {error.message}
          <SignInAgainLink href={error.signIn} />
        </span>
      ) : null}
    </span>
  );
}

// ---- Connect a never-connected subscription ----

const CONNECT_NAMES: Partial<Record<ModelAuthProviderKind, string>> = {
  openai: 'OpenAI',
  xai: 'xAI',
};

/** `OpenAI` / `xAI` for the Connect action; the provider label for anything else. */
export const connectName = (row: Pick<ModelAuthRow, 'kind' | 'providerLabel'>): string =>
  (row.kind && CONNECT_NAMES[row.kind]) || row.providerLabel;

/** Which seats take the subscription default and which keep a model policy of their own. */
export function CodingRouteNote({
  route,
  target,
}: {
  route: {
    route: 'subscription' | 'litellm';
    model: string | null;
    notices: string[];
  } | null;
  target: string;
}) {
  if (!route) return null;
  if (route.route === 'subscription' && route.notices.length === 0) {
    return (
      <p data-coding-route={target} className="text-xs text-brand-ink-soft">
        Coding jobs use the subscription sign-in{route.model ? ` (${route.model})` : ''}.
      </p>
    );
  }
  if (!route.notices.length) return null;
  return (
    <div
      data-coding-route={target}
      data-coding-route-reason="fallback"
      className="space-y-0.5 text-xs"
    >
      {route.notices.map((line) => (
        <p key={line}>{line}</p>
      ))}
    </div>
  );
}

export function SeatPolicyNote({
  seats,
  target,
}: {
  seats: SeatSummary | null | undefined;
  target: string;
}) {
  if (!seats) return null;
  return (
    <div data-seat-policy={target} className="space-y-0.5 text-xs text-brand-ink-soft">
      <p>
        Agents that use the subscription default model:{' '}
        {seats.inherits.length ? seats.inherits.join(', ') : 'none'}.
      </p>
      {seats.separate.length ? (
        <p>
          Agents with a separate model policy (a default-model change does not move them):{' '}
          {seats.separate
            .map((s) => `${s.agentId} (${s.note}${s.model ? `; ${s.model}` : ''})`)
            .join(', ')}
          .
        </p>
      ) : null}
    </div>
  );
}

type PreflightState =
  | { kind: 'loading' }
  | { kind: 'ok'; data: ConnectPreflightView }
  | { kind: 'error'; message: string; signIn?: string };

async function readPreflight(slug: string, family: string): Promise<PreflightState> {
  try {
    const res = await fetch(
      `/api/hub/model-auth/${encodeURIComponent(slug)}/connect?${new URLSearchParams({ family })}`,
      { cache: 'no-store' },
    );
    const json = (await res.json().catch(() => null)) as
      | (ConnectPreflightView & { error?: string; signInPath?: string })
      | null;
    if (!res.ok || !json?.egress)
      return {
        kind: 'error',
        message: json?.error ?? `Pulse returned ${res.status}.`,
        signIn: safeSignInPath(json?.signInPath) ?? undefined,
      };
    return { kind: 'ok', data: json };
  } catch {
    return { kind: 'error', message: 'Pulse did not answer. Reload the page before trying again.' };
  }
}

type EgressOutcome =
  | { kind: 'ok'; merged: boolean; reason: string | null; number: number; url: string | null }
  | { kind: 'error'; message: string; signIn?: string };

async function approveEgress(slug: string, family: string): Promise<EgressOutcome> {
  try {
    const res = await fetch(`/api/hub/model-auth/${encodeURIComponent(slug)}/egress`, {
      method: 'POST',
      cache: 'no-store',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ family }),
    });
    const json = (await res.json().catch(() => null)) as {
      error?: string;
      signInPath?: string;
      merged?: boolean;
      reason?: string | null;
      pr?: { number?: number; url?: string } | null;
    } | null;
    if (!res.ok)
      return {
        kind: 'error',
        message: json?.error ?? `Pulse returned ${res.status}.`,
        signIn: safeSignInPath(json?.signInPath) ?? undefined,
      };
    return {
      kind: 'ok',
      merged: json?.merged === true,
      reason: json?.reason ?? null,
      number: json?.pr?.number ?? 0,
      url: json?.pr?.url ?? null,
    };
  } catch {
    return { kind: 'error', message: 'Pulse did not answer. Reload the page before trying again.' };
  }
}

const hosts = (list: string[]) => list.join(', ');

/** The network part of the preflight, in words (exported for the markup tests). */
export function ConnectNetwork({ view, name }: { view: ConnectPreflightView; name: string }) {
  const e = view.egress;
  const checked = e.checkedAt ? ` Checked ${formatUtc(e.checkedAt)}.` : '';
  if (e.state === 'ok')
    return (
      <p role="status" data-egress-state="ok" className="text-sm">
        Network access: this gateway reaches the {name} sign-in hosts ({hosts(e.required)}).
        {checked}
      </p>
    );
  if (e.state === 'blocked')
    return (
      <div role="alert" data-egress-state="blocked" className="space-y-1 text-sm">
        <p className="font-semibold">
          Network access is missing: this spoke cannot reach{' '}
          {hosts(e.refused.length ? e.refused : e.required)}.
        </p>
        <p>
          The owner&apos;s authorization would fail until the spoke may reach the {name} hosts.
          {checked}
        </p>
        {e.changeAvailable && e.fleetMissing?.length ? (
          <p data-egress-change={e.fleetPath ?? ''}>
            Scoped fleet change: add {hosts(e.fleetMissing)} to <code>{e.fleetPath}</code>. It
            changes only that file, for this spoke, and merges once the fleet checks pass.
          </p>
        ) : (
          <p>
            This change cannot be made from here
            {e.fleetPath ? (
              <>
                ; add the {name} subscription hosts to <code>{e.fleetPath}</code> in the fleet
                repository
              </>
            ) : null}
            .
          </p>
        )}
      </div>
    );
  if (e.state === 'rollout-pending')
    return (
      <p role="status" data-egress-state="rollout-pending" className="text-sm">
        The fleet allowlist
        {e.fleetPath ? (
          <>
            {' '}
            (<code>{e.fleetPath}</code>)
          </>
        ) : null}{' '}
        now lists the {name} hosts, and the spoke still refuses {hosts(e.refused)}. The change has
        not rolled out to the spoke yet. Recheck after its next sync.{checked}
      </p>
    );
  if (e.state === 'unreachable')
    return (
      <p role="status" data-egress-state="unreachable" className="text-sm">
        The spoke is allowed to reach the {name} hosts, and {hosts(e.failing)} did not answer just
        now. You can continue; if the sign-in fails, recheck first.{checked}
      </p>
    );
  if (e.probeUnavailable)
    return (
      <p role="status" data-egress-state="unknown" className="text-sm">
        Network access is unverified: this spoke chart predates the live egress probe (
        <code>AXLE_EGRESS_PROXY_URL</code>), though the fleet allowlist covers the required {name}{' '}
        hosts ({hosts(e.required)}). You can continue, or{' '}
        <a href="/admin/releases" className="underline">
          upgrade the spoke chart
        </a>{' '}
        to enable live probes.
      </p>
    );
  return (
    <p role="status" data-egress-state="unknown" className="text-sm">
      Network access has not been checked: this gateway does not report it. You can continue; if the
      sign-in fails, check that the gateway may reach {hosts(e.required)}.
    </p>
  );
}

type PluginOutcome =
  | {
      kind: 'ok';
      merged: boolean;
      reason: string | null;
      path: string | null;
      number: number;
      url: string | null;
    }
  | { kind: 'error'; message: string; signIn?: string };

async function enableProviderPlugin(slug: string, family: string): Promise<PluginOutcome> {
  try {
    const res = await fetch(`/api/hub/model-auth/${encodeURIComponent(slug)}/plugin`, {
      method: 'POST',
      cache: 'no-store',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ family }),
    });
    const json = (await res.json().catch(() => null)) as {
      error?: string;
      signInPath?: string;
      merged?: boolean;
      reason?: string | null;
      path?: string | null;
      pr?: { number?: number; url?: string } | null;
    } | null;
    if (!res.ok)
      return {
        kind: 'error',
        message: json?.error ?? `Pulse returned ${res.status}.`,
        signIn: safeSignInPath(json?.signInPath) ?? undefined,
      };
    return {
      kind: 'ok',
      merged: json?.merged === true,
      reason: json?.reason ?? null,
      path: json?.path ?? null,
      number: json?.pr?.number ?? 0,
      url: json?.pr?.url ?? null,
    };
  } catch {
    return { kind: 'error', message: 'Pulse did not answer. Reload the page before trying again.' };
  }
}

/** Scoped fleet PR dialog that adds a gateway-supported provider family to `gateway.bundledProviderPlugins`. */
function EnablePluginDialog({
  row,
  family,
  onClose,
}: {
  row: ModelAuthRow;
  family: GatewayProviderId;
  onClose: (changed: boolean) => void;
}) {
  const name = connectName(row);
  const [busy, setBusy] = useState(false);
  const [outcome, setOutcome] = useState<PluginOutcome | null>(null);

  const approve = async () => {
    setBusy(true);
    setOutcome(null);
    const r = await enableProviderPlugin(row.slug, family);
    setBusy(false);
    setOutcome(r);
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose(Boolean(outcome?.kind === 'ok' && outcome.merged));
      }}
    >
      <DialogContent aria-busy={busy}>
        <DialogHeader>
          <DialogTitle>
            Enable {name} plugin for {row.slug}
          </DialogTitle>
          <DialogDescription>
            Opens one scoped fleet pull request adding <code>{family}</code> to{' '}
            <code>gateway.bundledProviderPlugins</code>. The Control API merges it once fleet checks
            pass. No credential is copied.
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-3">
          {outcome?.kind === 'ok' ? (
            <p role="status" className="text-sm">
              {outcome.merged ? 'Provider plugin change merged' : 'Provider plugin change opened'}
              {outcome.url ? (
                <>
                  {' '}
                  (
                  <a
                    href={outcome.url}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="underline"
                  >
                    fleet pull request #{outcome.number}
                  </a>
                  )
                </>
              ) : null}
              {outcome.merged
                ? '. The gateway loads the plugin on its next sync; refresh status once rolled out.'
                : `: ${outcome.reason ?? 'its checks have not finished'}. Press Enable plugin again once checks pass.`}
            </p>
          ) : null}
          {outcome?.kind === 'error' ? (
            <p role="alert" className="text-sm">
              {outcome.message}
              <SignInAgainLink href={outcome.signIn} />
            </p>
          ) : null}
          {busy ? (
            <p aria-live="polite" className="text-xs text-brand-ink-soft">
              Opening the fleet change and waiting for its checks. This can take a few minutes…
            </p>
          ) : null}
        </div>
        <DialogFooter>
          <Button
            type="button"
            variant="secondary"
            className="touch-target"
            onClick={() => onClose(Boolean(outcome?.kind === 'ok' && outcome.merged))}
          >
            {outcome?.kind === 'ok' && outcome.merged ? 'Close' : 'Cancel'}
          </Button>
          {!(outcome?.kind === 'ok' && outcome.merged) ? (
            <Button
              type="button"
              className="touch-target"
              disabled={busy}
              onClick={() => void approve()}
            >
              {busy ? 'Enabling…' : `Enable ${name} plugin`}
            </Button>
          ) : null}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/**
 * Connect dialog for a subscription nobody has signed in to yet. It reads the preflight, shows the missing network
 * access with the scoped fleet change to approve, rechecks through a status refresh, and hands over to the sign-in
 * once the spoke can reach the provider. Nothing here asks the owner to authorize before that.
 */
function ConnectDialog({
  row,
  onClose,
  onContinue,
}: {
  row: ModelAuthRow;
  onClose: () => void;
  onContinue: (agentId: string) => void;
}) {
  const name = connectName(row);
  const family = row.kind ?? row.provider;
  const [pre, setPre] = useState<PreflightState>({ kind: 'loading' });
  const [busy, setBusy] = useState(false);
  const [pluginBusy, setPluginBusy] = useState(false);
  const [outcome, setOutcome] = useState<EgressOutcome | null>(null);
  const [pluginOutcome, setPluginOutcome] = useState<PluginOutcome | null>(null);
  const { view: refresh, setView: setRefresh, error, setError } = useDirective(row.slug, true);
  const refreshed = useRef<string | null>(null);

  const load = useCallback(async () => {
    setPre(await readPreflight(row.slug, family));
  }, [row.slug, family]);

  useEffect(() => {
    void load();
  }, [load]);

  // A finished status refresh carries the new probe: read the preflight again, once per refresh.
  useEffect(() => {
    if (refresh?.terminal && refreshed.current !== refresh.id) {
      refreshed.current = refresh.id;
      void load();
    }
  }, [refresh?.terminal, refresh?.id, load]);

  const recheck = async () => {
    setError(null);
    const r = await startDirective(row.slug, { type: 'model-auth-refresh' });
    if (r.ok) setRefresh(r.data);
    else setError({ message: r.message, signIn: r.signIn });
  };

  const approve = async () => {
    setBusy(true);
    setOutcome(null);
    const r = await approveEgress(row.slug, family);
    setBusy(false);
    setOutcome(r);
    if (r.kind === 'ok') void load();
  };

  const enablePlugin = async () => {
    setPluginBusy(true);
    setPluginOutcome(null);
    const r = await enableProviderPlugin(row.slug, family);
    setPluginBusy(false);
    setPluginOutcome(r);
    if (r.kind === 'ok') void load();
  };

  const view = pre.kind === 'ok' ? pre.data : null;
  const rechecking = Boolean(refresh && !refresh.terminal);
  const pluginMerged = Boolean(pluginOutcome?.kind === 'ok' && pluginOutcome.merged);
  const canApprove = Boolean(
    view && view.egress.state === 'blocked' && view.egress.changeAvailable && !busy && !pluginBusy,
  );
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogContent aria-busy={busy || pluginBusy || rechecking || pre.kind === 'loading'}>
        <DialogHeader>
          <DialogTitle>
            Connect {name} for {row.slug}
          </DialogTitle>
          <DialogDescription>
            The subscription owner signs in with a one-time code. The credential stays on this
            gateway; the hub&apos;s own sign-in is never copied.
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-3">
          {pre.kind === 'loading' ? (
            <p role="status" className="text-sm">
              Checking what this gateway needs…
            </p>
          ) : null}
          {pre.kind === 'error' ? (
            <p role="alert" className="text-sm">
              {pre.message}
              <SignInAgainLink href={pre.signIn} />
            </p>
          ) : null}
          {view ? (
            <>
              {view.supported === false ? (
                <p role="alert" className="text-sm font-semibold">
                  This gateway does not serve {name} subscription models, so there is nothing to
                  connect.
                </p>
              ) : null}
              {view.supported === null ? (
                <p role="status" className="text-xs text-brand-ink-soft">
                  Loaded provider plugins could not be verified for {row.slug} (no capabilities
                  report). You can enable the {name} plugin in fleet values if sign-in reports it
                  missing.
                </p>
              ) : null}
              {view.stale ? (
                <p role="status" className="text-xs text-brand-ink-soft">
                  This gateway has not reported recently, so what is shown may be out of date and
                  the sign-in cannot start. Press Recheck.
                </p>
              ) : null}
              <ConnectNetwork view={view} name={name} />
              <SeatPolicyNote seats={view.seats} target={row.slug} />
            </>
          ) : null}
          {pluginOutcome?.kind === 'ok' ? (
            <p role="status" className="text-sm">
              {pluginOutcome.merged
                ? 'Provider plugin change merged'
                : 'Provider plugin change opened'}
              {pluginOutcome.url ? (
                <>
                  {' '}
                  (
                  <a
                    href={pluginOutcome.url}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="underline"
                  >
                    fleet pull request #{pluginOutcome.number}
                  </a>
                  )
                </>
              ) : null}
              {pluginOutcome.merged
                ? '. The gateway loads the plugin on its next sync; recheck once rolled out.'
                : `: ${pluginOutcome.reason ?? 'its checks have not finished'}. Press Enable ${name} plugin again once checks pass.`}
            </p>
          ) : null}
          {pluginOutcome?.kind === 'error' ? (
            <p role="alert" className="text-sm">
              {pluginOutcome.message}
              <SignInAgainLink href={pluginOutcome.signIn} />
            </p>
          ) : null}
          {outcome?.kind === 'ok' ? (
            <p role="status" className="text-sm">
              {outcome.merged ? 'Network change merged' : 'Network change opened'}
              {outcome.url ? (
                <>
                  {' '}
                  (
                  <a
                    href={outcome.url}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="underline"
                  >
                    fleet pull request #{outcome.number}
                  </a>
                  )
                </>
              ) : null}
              {outcome.merged
                ? '. The spoke picks it up on its normal sync; recheck once it has rolled out.'
                : `: ${outcome.reason ?? 'its checks have not finished'}. Approve again once the checks are done.`}
            </p>
          ) : null}
          {outcome?.kind === 'error' ? (
            <p role="alert" className="text-sm">
              {outcome.message}
              <SignInAgainLink href={outcome.signIn} />
            </p>
          ) : null}
          <p aria-live="polite" className="text-xs text-brand-ink-soft">
            {busy || pluginBusy
              ? 'Opening the fleet change and waiting for its checks. This can take a few minutes…'
              : rechecking
                ? 'Rechecking from the gateway…'
                : refresh?.terminal && refresh.status !== 'done'
                  ? `Recheck failed: ${refresh.message ?? refresh.status}`
                  : ''}
          </p>
          {error ? (
            <p role="alert" className="text-sm">
              {error.message}
              <SignInAgainLink href={error.signIn} />
            </p>
          ) : null}
        </div>
        <DialogFooter>
          <Button type="button" variant="secondary" className="touch-target" onClick={onClose}>
            Cancel
          </Button>
          <Button
            type="button"
            variant="secondary"
            className="touch-target"
            disabled={busy || pluginBusy || rechecking || pre.kind === 'loading'}
            onClick={() => void recheck()}
          >
            Recheck
          </Button>
          {view?.supported === null ? (
            <Button
              type="button"
              variant="secondary"
              className="touch-target"
              disabled={busy || pluginBusy || rechecking || pluginMerged}
              onClick={() => void enablePlugin()}
            >
              {pluginBusy ? 'Enabling…' : `Enable ${name} plugin`}
            </Button>
          ) : null}
          {view?.egress.state === 'blocked' && view.egress.changeAvailable ? (
            <Button
              type="button"
              className="touch-target"
              disabled={!canApprove}
              onClick={() => void approve()}
            >
              {busy ? 'Approving…' : 'Approve network change'}
            </Button>
          ) : null}
          <Button
            type="button"
            className="touch-target"
            disabled={!view?.ready || busy || pluginBusy || rechecking}
            onClick={() => view && onContinue(view.agentId)}
          >
            Start sign-in
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** Actions for a family the gateway serves and nobody has signed in to (or whose egress is blocked). */
function ConnectActions({
  row,
  gate,
  buttonLabel,
  dataAttr = 'connect',
}: {
  row: ModelAuthRow;
  gate: ModelAuthGate;
  buttonLabel?: string;
  dataAttr?: 'connect' | 'fix-egress';
}) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [loginAgent, setLoginAgent] = useState<string | null>(null);
  const btn =
    'touch-target rounded-lg border border-brand-border px-3 py-1 disabled:text-brand-ink-soft';
  const label = buttonLabel ?? `Connect ${connectName(row)}`;
  if (gate.actions === 'disabled') {
    const hint = `ma-hint-${row.key}`;
    return (
      <>
        <button type="button" disabled aria-describedby={hint} className={btn}>
          {label}
        </button>
        <span id={hint} className="block text-xs text-brand-ink-soft">
          {gate.reason}
          <SignInAgainLink href={gate.signIn} />
        </span>
      </>
    );
  }
  return (
    <span className="flex flex-wrap items-start gap-2">
      <button
        type="button"
        className={btn}
        {...(dataAttr === 'fix-egress'
          ? { 'data-fix-egress': row.key }
          : { 'data-connect': row.key })}
        onClick={() => setOpen(true)}
      >
        {label}
      </button>
      <RefreshButton row={row} />
      {open ? (
        <ConnectDialog
          row={row}
          onClose={() => setOpen(false)}
          onContinue={(agentId) => {
            setOpen(false);
            setLoginAgent(agentId);
          }}
        />
      ) : null}
      {loginAgent ? (
        <ActionDialog
          row={{ ...row, agents: [loginAgent] }}
          mode="login"
          onClose={(changed) => {
            setLoginAgent(null);
            if (changed) router.refresh();
          }}
        />
      ) : null}
    </span>
  );
}

/** Actions for a gateway-supported provider whose bundled plugin is not loaded yet. */
function EnablePluginActions({
  row,
  family,
  gate,
}: {
  row: ModelAuthRow;
  family: GatewayProviderId;
  gate: ModelAuthGate;
}) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const btn =
    'touch-target rounded-lg border border-brand-border px-3 py-1 disabled:text-brand-ink-soft';
  const label = `Enable ${connectName(row)} plugin`;
  if (gate.actions === 'disabled') {
    const hint = `ma-hint-${row.key}`;
    return (
      <>
        <button type="button" disabled aria-describedby={hint} className={btn}>
          {label}
        </button>
        <span id={hint} className="block text-xs text-brand-ink-soft">
          {gate.reason}
          <SignInAgainLink href={gate.signIn} />
        </span>
      </>
    );
  }
  return (
    <span className="flex flex-wrap items-start gap-2">
      <button
        type="button"
        className={btn}
        data-enable-plugin={row.key}
        onClick={() => setOpen(true)}
      >
        {label}
      </button>
      <RefreshButton row={row} />
      {open ? (
        <EnablePluginDialog
          row={row}
          family={family}
          onClose={(changed) => {
            setOpen(false);
            if (changed) router.refresh();
          }}
        />
      ) : null}
    </span>
  );
}

function RowActions({ row, gate }: { row: ModelAuthRow; gate: ModelAuthGate }) {
  const router = useRouter();
  const [mode, setMode] = useState<Mode | null>(null);
  const btn =
    'touch-target rounded-lg border border-brand-border px-3 py-1 disabled:text-brand-ink-soft';
  const avail = row.availability;
  if (avail?.kind === 'unavailable-on-target') {
    return (
      <span className="block text-xs text-brand-ink-soft" data-unavailable={row.key}>
        Not connectable here.
        {avail.alternateHref && avail.alternateLabel ? (
          <>
            {' '}
            <a className="underline text-brand-purple" href={avail.alternateHref}>
              {avail.alternateLabel}
            </a>
          </>
        ) : null}
      </span>
    );
  }
  if (avail?.kind === 'plugin-not-loaded') {
    return <EnablePluginActions row={row} family={avail.family} gate={gate} />;
  }
  if (avail?.kind === 'egress-blocked') {
    return (
      <ConnectActions
        row={row}
        gate={gate}
        buttonLabel="Fix network access"
        dataAttr="fix-egress"
      />
    );
  }
  if (avail?.kind === 'sidecar-too-old') {
    return (
      <span className="flex flex-wrap items-start gap-2" data-upgrade-sidecar={row.key}>
        {row.kind ? <ConnectActions row={row} gate={gate} /> : null}
        <a
          href="/admin/releases"
          className="touch-target inline-flex items-center rounded-lg border border-brand-border px-3 py-1 text-brand-purple underline"
        >
          Upgrade sidecar / chart
        </a>
        {!row.kind && gate.actions === 'enabled' ? <RefreshButton row={row} /> : null}
      </span>
    );
  }
  if (avail?.kind === 'stale-report') {
    return (
      <span className="flex flex-wrap items-start gap-2" data-stale-fix={row.key}>
        {gate.actions === 'enabled' ? (
          <RefreshButton row={row} />
        ) : (
          <button type="button" disabled className={btn}>
            Refresh
          </button>
        )}
        <a
          href={`/fleet/${encodeURIComponent(row.slug)}`}
          className="touch-target inline-flex items-center rounded-lg border border-brand-border px-3 py-1 text-brand-purple underline"
        >
          Run diagnostic
        </a>
      </span>
    );
  }
  if (row.notConnected) return <ConnectActions row={row} gate={gate} />;
  if (gate.actions === 'disabled') {
    const hint = `ma-hint-${row.key}`;
    return (
      <>
        <span className="flex flex-wrap gap-2">
          <button type="button" disabled aria-describedby={hint} className={btn}>
            Sign in
          </button>
          <button type="button" disabled aria-describedby={hint} className={btn}>
            Sign out
          </button>
          <button type="button" disabled aria-describedby={hint} className={btn}>
            Refresh
          </button>
        </span>
        <span id={hint} className="block text-xs text-brand-ink-soft">
          {gate.reason}
          <SignInAgainLink href={gate.signIn} />
        </span>
      </>
    );
  }
  const signable = row.kind !== null && row.agents.length > 0;
  return (
    <span className="flex flex-wrap items-start gap-2">
      {signable ? (
        <button type="button" className={btn} onClick={() => setMode('login')}>
          Sign in
        </button>
      ) : null}
      {signable ? (
        <button type="button" className={btn} onClick={() => setMode('logout')}>
          Sign out
        </button>
      ) : null}
      {signable && row.state === 'cooldown' ? <ClearCooldownButton row={row} /> : null}
      <RefreshButton row={row} />
      {mode ? (
        <ActionDialog
          row={row}
          mode={mode}
          onClose={(changed) => {
            setMode(null);
            if (changed) router.refresh();
          }}
        />
      ) : null}
    </span>
  );
}

// ---- subscription default-model Save (Casey 2026-11-19 + hub-assistant) ----

/** The hub Save's route (hub mode only; under /api/hub so hub middleware admits it while spoke mode 404s it). */
export const HUB_DEFAULT_MODEL_URL = '/api/hub/model-auth/default-model';
export const HUB_ASSISTANT_FAILOVER_URL = '/api/hub/model-auth/hub-assistant/failover';

const nameOf = (id: string) => (id.includes('/') ? id.slice(id.indexOf('/') + 1) : id);

function displayFamilyName(slug: string, family: ModelAuthProviderKind): string {
  if (isHubAssistantSlug(slug) && family === 'openai') return 'OpenAI Codex';
  return SPOKE_PROVIDER_NAMES[family];
}

type SaveOutcome =
  | {
      kind: 'ok';
      merged: boolean;
      persisted: boolean;
      model: string;
      reason: string | null;
      number: number;
      url: string | null;
      target: string | null;
      path: string | null;
      seats: string[];
      unchanged: string[];
      state?: string;
      applied?: boolean;
      reconciled?: boolean;
      outstanding?: string[];
      currentModel?: string | null;
      requestedModel?: string | null;
      continueOutsideRequest?: boolean;
    }
  | { kind: 'error'; message: string; signIn?: string };

const PENDING_STATE_LABELS: Record<PendingDefaultModelSaveState, string> = {
  'pending-review': 'Pending independent review',
  'pending-checks': 'Pending checks',
  'checks-not-started': 'Waiting for checks to start',
  'checks-unavailable': 'Checks unavailable',
  queued: 'Queued to merge',
  merged: 'Pull request merged (awaiting reconcile)',
  'failed-checks': 'Checks failed',
  'behind-base': 'Branch behind base',
  'head-moved': 'Pull request head moved',
  draft: 'Pull request is a draft',
  'not-merged': 'Not merged',
  expired: 'Pending save expired',
  closed: 'Pull request closed',
};

const CONTINUING_PENDING_STATES = new Set<PendingDefaultModelSaveState>([
  'pending-review',
  'pending-checks',
  'checks-not-started',
  'checks-unavailable',
  'queued',
]);

function pendingSaveFingerprint(pending: PendingDefaultModelSave | null | undefined): string {
  if (!pending) return '';
  return JSON.stringify([
    pending.state,
    pending.pr.number,
    pending.requestedModel,
    pending.currentModel,
    pending.merged,
    pending.outstanding,
    pending.reason,
    pending.updatedAt ?? null,
  ]);
}

function PendingSaveStatus({
  slug,
  family,
  pending,
}: {
  slug: string;
  family: ModelAuthProviderKind;
  pending: PendingDefaultModelSave;
}) {
  const label = PENDING_STATE_LABELS[pending.state] ?? 'Pending';
  const safeUrl = safePendingPrUrl(pending.pr.url);
  const continuing = CONTINUING_PENDING_STATES.has(pending.state);
  return (
    <span role="status" data-default-model-pending={`${slug}/${family}`} className="block text-xs">
      <span className="font-medium">{label}:</span>{' '}
      {pending.currentModel && pending.requestedModel ? (
        <>
          Current: {nameOf(pending.currentModel)} → Requested: {nameOf(pending.requestedModel)}.{' '}
        </>
      ) : pending.requestedModel ? (
        <>Requested: {nameOf(pending.requestedModel)}. </>
      ) : null}
      {safeUrl ? (
        <>
          <a href={safeUrl} target="_blank" rel="noopener noreferrer" className="underline">
            fleet pull request #{pending.pr.number}
          </a>
          .
        </>
      ) : (
        <>fleet pull request #{pending.pr.number}.</>
      )}
      {pending.outstanding.length > 0 ? (
        <> Outstanding: {pending.outstanding.join(', ')}.</>
      ) : pending.reason ? (
        <> {pending.reason}.</>
      ) : null}
      {pending.merged ? (
        <> The gateway will apply it on its next reconcile; it is not yet applied.</>
      ) : continuing ? (
        <> Merge continues automatically once required checks and approval pass.</>
      ) : null}
    </span>
  );
}

async function postDefaultModel(
  slug: string,
  family: ModelAuthProviderKind,
  model: string,
  scope: DefaultModelScope,
): Promise<SaveOutcome> {
  try {
    const res = await fetch(HUB_DEFAULT_MODEL_URL, {
      method: 'POST',
      cache: 'no-store',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        slug,
        family,
        model,
        ...(scope === 'hub' || scope === 'spoke' ? { target: scope } : {}),
      }),
    });
    const json = (await res.json().catch(() => null)) as {
      error?: string;
      signInPath?: string;
      model?: string;
      from?: string | null;
      merged?: boolean;
      persisted?: boolean;
      reason?: string | null;
      path?: string | null;
      target?: string | null;
      seats?: string[];
      unchanged?: string[];
      state?: string;
      applied?: boolean;
      reconciled?: boolean;
      outstanding?: string[];
      currentModel?: string | null;
      requestedModel?: string | null;
      continueOutsideRequest?: boolean;
      pr?: { number?: number; url?: string } | null;
    } | null;
    const isPersisted =
      json?.persisted === true || json?.target === HUB_ASSISTANT_SLUG || isHubAssistantSlug(slug);
    if (!res.ok || (!isPersisted && !json?.pr?.url))
      return {
        kind: 'error',
        message: json?.error ?? `Pulse returned ${res.status}.`,
        signIn: safeSignInPath(json?.signInPath) ?? undefined,
      };
    return {
      kind: 'ok',
      merged: json?.merged === true || isPersisted,
      persisted: isPersisted,
      model: json?.model ?? model,
      reason: json?.reason ?? null,
      number: json?.pr?.number ?? 0,
      url: json?.pr?.url ?? null,
      target: json?.target ?? null,
      path: json?.path ?? null,
      seats: Array.isArray(json?.seats) ? json.seats : [],
      unchanged: Array.isArray(json?.unchanged) ? json.unchanged : [],
      ...(typeof json?.state === 'string' ? { state: json.state } : {}),
      ...(typeof json?.applied === 'boolean' ? { applied: json.applied } : {}),
      ...(typeof json?.reconciled === 'boolean' ? { reconciled: json.reconciled } : {}),
      ...(Array.isArray(json?.outstanding) ? { outstanding: json.outstanding } : {}),
      ...(json?.currentModel !== undefined
        ? { currentModel: json.currentModel }
        : json?.from !== undefined
          ? { currentModel: json.from }
          : {}),
      ...(json?.requestedModel !== undefined ? { requestedModel: json.requestedModel } : {}),
      ...(typeof json?.continueOutsideRequest === 'boolean'
        ? { continueOutsideRequest: json.continueOutsideRequest }
        : {}),
    };
  } catch {
    return { kind: 'error', message: 'Pulse did not answer. Reload the page before trying again.' };
  }
}

async function readDefaultModelPicker(
  slug: string,
  family: ModelAuthProviderKind,
): Promise<{ picker: SubscriptionModelPicker | null } | { error: string; signIn?: string }> {
  try {
    const res = await fetch(`${HUB_DEFAULT_MODEL_URL}?${new URLSearchParams({ slug, family })}`, {
      cache: 'no-store',
    });
    const json = (await res.json().catch(() => null)) as {
      error?: string;
      signInPath?: string;
      picker?: SubscriptionModelPicker | null;
    } | null;
    if (!res.ok)
      return {
        error: json?.error ?? `Pulse returned ${res.status}.`,
        signIn: safeSignInPath(json?.signInPath) ?? undefined,
      };
    return { picker: json?.picker ?? null };
  } catch {
    return { error: 'Pulse did not answer. Reload the page before trying again.' };
  }
}

type PickerState =
  | { kind: 'loading' }
  | { kind: 'picker'; picker: SubscriptionModelPicker | null }
  | { kind: 'error'; message: string; signIn?: string };

/**
 * The hub Save for one signed-in subscription row: options come from that target's reported subscription list,
 * fetched from the server route when no `picker` is given (the markup tests pass one). For hub/spokes, an id the
 * gateway image does not know yet is listed but cannot be saved, and Save merges the one-key fleet PR once checks
 * pass. For `hub-assistant`, Save persists directly in Control API (`assistant_model_prefs`) and takes effect on
 * the next turn.
 */
function DefaultModelTarget({ slug, scope }: { slug: string; scope: DefaultModelScope }) {
  const line = defaultModelTargetLine(slug, scope);
  if (!line) return null;
  return (
    <span className="block text-xs text-brand-ink-soft" data-default-model-target={scope}>
      {line}
    </span>
  );
}

export function DefaultModelControl({
  slug,
  family,
  picker: given,
  scope: scopeProp,
  pendingSave: pendingSaveProp,
}: {
  slug: string;
  family: ModelAuthProviderKind;
  picker?: SubscriptionModelPicker | null;
  /** Hub gateway, a spoke gateway, or the hub admin assistant. Omitted follows the slug. */
  scope?: DefaultModelScope;
  /** Active default-model save PR awaiting checks/review or gateway reconciliation. */
  pendingSave?: PendingDefaultModelSave | null;
}) {
  const router = useRouter();
  const scope = defaultModelScope(slug, scopeProp);
  const name = displayFamilyName(slug, family);
  const [state, setState] = useState<PickerState>(
    given === undefined ? { kind: 'loading' } : { kind: 'picker', picker: given },
  );
  const [selected, setSelected] = useState(given?.current ?? given?.options[0]?.id ?? '');
  const [busy, setBusy] = useState(false);
  const [outcome, setOutcome] = useState<SaveOutcome | null>(null);
  const [livePending, setLivePending] = useState<{
    pending: PendingDefaultModelSave;
    basePropKey: string;
  } | null>(null);
  const serverPropKey = pendingSaveFingerprint(pendingSaveProp);
  const prevPropKeyRef = useRef(serverPropKey);
  const picker = state.kind === 'picker' ? state.picker : null;
  const liveIsCurrent = Boolean(
    livePending &&
      livePending.basePropKey === serverPropKey &&
      (!livePending.pending.merged || picker?.current !== livePending.pending.requestedModel),
  );
  const effectiveLivePending = liveIsCurrent && livePending ? livePending.pending : null;
  const activePending = effectiveLivePending ?? pendingSaveProp ?? picker?.pendingSave ?? null;
  const option = picker?.options.find((o) => o.id === selected) ?? null;
  const canSave = Boolean(
    // biome-ignore lint/complexity/useOptionalChain: rewrite can change short-circuit behavior
    picker?.enabled && option && option.submittable && !option.current && !busy,
  );

  useEffect(() => {
    if (given === undefined) return;
    setState({ kind: 'picker', picker: given });
    setSelected(given?.current ?? given?.options[0]?.id ?? '');
  }, [given]);

  useEffect(() => {
    if (given !== undefined) return;
    let stopped = false;
    void readDefaultModelPicker(slug, family).then((r) => {
      if (stopped) return;
      if ('error' in r) setState({ kind: 'error', message: r.error, signIn: r.signIn });
      else {
        setState({ kind: 'picker', picker: r.picker });
        setSelected(r.picker?.current ?? r.picker?.options[0]?.id ?? '');
      }
    });
    return () => {
      stopped = true;
    };
  }, [given, slug, family]);

  useEffect(() => {
    if (prevPropKeyRef.current === serverPropKey) return;
    prevPropKeyRef.current = serverPropKey;
    setLivePending(null);
    setOutcome(null);
    if (given !== undefined) return;
    setState((prev) =>
      prev.kind === 'picker' && prev.picker
        ? { kind: 'picker', picker: { ...prev.picker, pendingSave: null } }
        : prev,
    );
    let stopped = false;
    void readDefaultModelPicker(slug, family).then((r) => {
      if (stopped) return;
      if ('error' in r) setState({ kind: 'error', message: r.error, signIn: r.signIn });
      else {
        setState({ kind: 'picker', picker: r.picker });
        setSelected(r.picker?.current ?? r.picker?.options[0]?.id ?? '');
      }
    });
    return () => {
      stopped = true;
    };
  }, [serverPropKey, given, slug, family]);

  const save = async () => {
    if (!option) return;
    setBusy(true);
    setOutcome(null);
    const r = await postDefaultModel(slug, family, option.id, scope);
    setBusy(false);
    setOutcome(r);
    if (r.kind === 'ok' && r.persisted && picker) {
      setLivePending(null);
      setState({
        kind: 'picker',
        picker: {
          ...picker,
          current: r.model,
          options: picker.options.map((o) => ({ ...o, current: o.id === r.model })),
        },
      });
      router.refresh();
    } else if (r.kind === 'ok' && !r.persisted && r.url && (!r.merged || r.reconciled === false)) {
      const pendingState = (
        r.state && r.state in PENDING_STATE_LABELS
          ? r.state
          : r.merged
            ? 'merged'
            : 'pending-checks'
      ) as PendingDefaultModelSaveState;
      setLivePending({
        basePropKey: serverPropKey,
        pending: {
          family,
          state: pendingState,
          applied: false,
          reconciled: false,
          merged: r.merged,
          currentModel: r.currentModel ?? picker?.current ?? null,
          requestedModel: r.requestedModel ?? r.model,
          outstanding: Array.isArray(r.outstanding) ? r.outstanding : [],
          reason: r.reason,
          pr: {
            number: r.number,
            url: r.url,
          },
        },
      });
    }
  };

  if (state.kind === 'loading')
    return (
      <span className="block space-y-1">
        <span role="status" className="block text-xs text-brand-ink-soft">
          Loading the {name} model list…
        </span>
        {activePending ? (
          <PendingSaveStatus slug={slug} family={family} pending={activePending} />
        ) : null}
      </span>
    );
  if (state.kind === 'error')
    return (
      <span role="alert" className="block text-xs">
        {state.message}
        <SignInAgainLink href={state.signIn} />
      </span>
    );
  if (!picker)
    return (
      <span className="block text-xs text-brand-ink-soft">No {name} model list reported.</span>
    );
  if (!picker.enabled) {
    const reasonId = `ma-default-reason-${slug}-${family}`;
    return (
      <span className="block">
        <DefaultModelTarget slug={slug} scope={scope} />
        <select
          disabled
          aria-disabled="true"
          value=""
          onChange={() => {}}
          aria-label={`Default ${name} model for ${slug}`}
          aria-describedby={reasonId}
          className="touch-target rounded border border-brand-border bg-brand-surface px-2 py-1 disabled:text-brand-ink-soft"
        >
          <option value="">
            {picker.current ? `${nameOf(picker.current)} (current default)` : 'Unavailable'}
          </option>
        </select>
        <span id={reasonId} role="status" className="block text-xs text-brand-ink-soft">
          {picker.reason}
        </span>
        {activePending ? (
          <PendingSaveStatus slug={slug} family={family} pending={activePending} />
        ) : null}
      </span>
    );
  }
  return (
    <span className="block" data-default-model={`${slug}/${family}`}>
      <DefaultModelTarget slug={slug} scope={scope} />
      <span className="flex flex-wrap items-center gap-2">
        <select
          value={selected}
          disabled={busy}
          onChange={(e) => {
            setSelected(e.target.value);
            setOutcome(null);
          }}
          aria-label={`Default ${name} model for ${slug}`}
          className="touch-target rounded border border-brand-border bg-brand-surface px-2 py-1"
        >
          {picker.options.map((o) => (
            <option key={o.id} value={o.id} disabled={!o.submittable && !o.current}>
              {o.current
                ? `${nameOf(o.id)} (current default)`
                : !o.submittable
                  ? `${nameOf(o.id)} (${o.reason ?? 'unavailable'})`
                  : nameOf(o.id)}
            </option>
          ))}
        </select>
        <button
          type="button"
          className="touch-target rounded-lg border border-brand-border px-3 py-1 disabled:text-brand-ink-soft"
          disabled={!canSave}
          onClick={() => void save()}
        >
          {busy ? 'Saving…' : 'Save'}
        </button>
      </span>
      {option && !option.submittable && !option.current ? (
        <span role="status" className="block text-xs text-brand-ink-soft">
          {nameOf(option.id)} is {option.reason}, so it cannot be saved.
        </span>
      ) : null}
      {outcome?.kind === 'ok' ? (
        outcome.persisted ? (
          <span role="status" className="block text-xs">
            Saved: {nameOf(outcome.model)} is now the Hub Admin Assistant default for {name}.
            Applied on the next turn.
          </span>
        ) : outcome.url && (!outcome.merged || outcome.reconciled === false) ? (
          liveIsCurrent ? (
            <PendingSaveStatus
              slug={slug}
              family={family}
              pending={
                activePending ?? {
                  family,
                  state: (outcome.state && outcome.state in PENDING_STATE_LABELS
                    ? outcome.state
                    : outcome.merged
                      ? 'merged'
                      : 'pending-checks') as PendingDefaultModelSaveState,
                  applied: false,
                  reconciled: false,
                  merged: outcome.merged,
                  currentModel: outcome.currentModel ?? picker.current,
                  requestedModel: outcome.requestedModel ?? outcome.model,
                  outstanding: Array.isArray(outcome.outstanding) ? outcome.outstanding : [],
                  reason: outcome.reason,
                  pr: { number: outcome.number, url: outcome.url },
                }
              }
            />
          ) : activePending ? (
            <PendingSaveStatus slug={slug} family={family} pending={activePending} />
          ) : null
        ) : outcome.merged && outcome.url ? (
          <span role="status" className="block text-xs">
            {outcome.target === 'hub' ? (
              <>
                Saved: {hubDefaultSavedText(outcome)} (
                {safePendingPrUrl(outcome.url) ? (
                  <a
                    href={safePendingPrUrl(outcome.url) ?? undefined}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="underline"
                  >
                    fleet pull request #{outcome.number}
                  </a>
                ) : (
                  <>fleet pull request #{outcome.number}</>
                )}{' '}
                merged). The hub gateway picks it up on its normal sync.
              </>
            ) : (
              <>
                Saved: {nameOf(outcome.model)} is now this spoke’s {name} default (
                {safePendingPrUrl(outcome.url) ? (
                  <a
                    href={safePendingPrUrl(outcome.url) ?? undefined}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="underline"
                  >
                    fleet pull request #{outcome.number}
                  </a>
                ) : (
                  <>fleet pull request #{outcome.number}</>
                )}{' '}
                merged). The spoke gateway picks it up on its normal sync.
              </>
            )}
          </span>
        ) : null
      ) : activePending ? (
        <PendingSaveStatus slug={slug} family={family} pending={activePending} />
      ) : null}
      {outcome?.kind === 'error' ? (
        <span role="alert" className="block text-xs">
          {outcome.message}
          <SignInAgainLink href={outcome.signIn} />
        </span>
      ) : null}
    </span>
  );
}

// ---- Persisted failover priority order (Hub Admin Assistant + Hub Agents + Spokes) ----

type FailoverProviderId = AssistantProviderId | GatewayProviderId;
type FailoverKind = 'assistant' | 'gateway';

type FailoverSaveOutcome =
  | { kind: 'ok'; order: FailoverProviderId[]; refreshed?: boolean }
  | { kind: 'error'; message: string; signIn?: string };

function normalizeOrderForKind(kind: FailoverKind, input: unknown): FailoverProviderId[] {
  return kind === 'gateway'
    ? normalizeGatewayFailoverOrder(input)
    : normalizeAssistantFailoverOrder(input);
}

function normalizeProviderForKind(
  kind: FailoverKind,
  raw: string | null | undefined,
): FailoverProviderId | null {
  return kind === 'gateway' ? normalizeGatewayProvider(raw) : normalizeAssistantProvider(raw);
}

async function putFailoverOrder(
  url: string,
  failoverOrder: FailoverProviderId[],
  kind: FailoverKind,
): Promise<FailoverSaveOutcome> {
  try {
    const res = await fetch(url, {
      method: 'PUT',
      cache: 'no-store',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ failoverOrder }),
    });
    const json = (await res.json().catch(() => null)) as {
      failoverOrder?: unknown;
      refreshed?: boolean;
      error?: string;
      signInPath?: string;
    } | null;
    if (!res.ok) {
      return {
        kind: 'error',
        message: json?.error ?? `Pulse returned ${res.status}.`,
        signIn: safeSignInPath(json?.signInPath) ?? undefined,
      };
    }
    return {
      kind: 'ok',
      order: normalizeOrderForKind(kind, json?.failoverOrder ?? failoverOrder),
      refreshed: json?.refreshed === true,
    };
  } catch {
    return { kind: 'error', message: 'Pulse did not answer. Reload the page before trying again.' };
  }
}

/**
 * Persisted failover priority order controls for `hub-assistant` (`cursor`, `claude`, `codex`) and
 * gateway targets (`hub` / spokes: `xai`, `openai`, with LiteLLM always as the final fallback).
 * Viewers see the read-only priority order with zero interactive buttons; hub admins can reorder with
 * Up / Down and persist via `PUT /api/hub/model-auth/<slug>/failover`.
 */
export function FailoverOrderControl({
  order: initialOrder,
  gate,
  kind = 'assistant',
  saveUrl = HUB_ASSISTANT_FAILOVER_URL,
  effectiveChain,
  onOrderChange,
}: {
  order: readonly FailoverProviderId[];
  gate: ModelAuthGate;
  kind?: FailoverKind;
  saveUrl?: string;
  /** Live effective fallback chain reported by a gateway target (e.g. `['xai/grok-4.7', 'openai/gpt-5.6-sol', 'litellm/default']`). */
  effectiveChain?: readonly string[];
  onOrderChange?: (next: FailoverProviderId[]) => void;
}) {
  const router = useRouter();
  const normalizedInitial = normalizeOrderForKind(kind, initialOrder);
  const [savedOrder, setSavedOrder] = useState<FailoverProviderId[]>(normalizedInitial);
  const [order, setOrder] = useState<FailoverProviderId[]>(normalizedInitial);
  const [busy, setBusy] = useState(false);
  const [outcome, setOutcome] = useState<FailoverSaveOutcome | null>(null);

  const dirty = order.join(',') !== savedOrder.join(',');
  const editable = gate.actions === 'enabled';
  const showButtons = gate.actions !== 'none';
  const chain = Array.isArray(effectiveChain)
    ? effectiveChain.filter((r) => typeof r === 'string' && r.trim() !== '')
    : [];

  const move = (index: number, delta: -1 | 1) => {
    const target = index + delta;
    if (target < 0 || target >= order.length) return;
    const next = [...order];
    const [picked] = next.splice(index, 1);
    next.splice(target, 0, picked);
    setOrder(next);
    setOutcome(null);
    onOrderChange?.(next);
  };

  const save = async () => {
    setBusy(true);
    setOutcome(null);
    const r = await putFailoverOrder(saveUrl, order, kind);
    setBusy(false);
    setOutcome(r);
    if (r.kind === 'ok') {
      setSavedOrder(r.order);
      setOrder(r.order);
      onOrderChange?.(r.order);
      router.refresh();
    }
  };

  return (
    <div
      data-testid="failover-order-control"
      className="space-y-3 rounded-[var(--radius-card)] border border-brand-border bg-brand-surface-low p-4"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h3 className="text-sm font-semibold text-brand-purple">Failover priority order</h3>
          <p className="text-xs text-brand-ink-soft">
            {kind === 'gateway'
              ? 'Planning seats try connected subscriptions in this order and always fall back to LiteLLM (litellm/default). Changes hot-reload without restarting the gateway.'
              : 'Hub Admin Assistant tries connected subscriptions in this order and automatically fails over during quota cooldowns.'}
          </p>
        </div>
        {showButtons ? (
          <Button
            type="button"
            size="sm"
            className="touch-target"
            disabled={!editable || !dirty || busy}
            onClick={() => void save()}
          >
            {busy ? 'Saving…' : 'Save failover order'}
          </Button>
        ) : null}
      </div>

      <ol className="flex flex-wrap gap-2" aria-label="Failover priority order">
        {order.map((id, idx) => (
          <li
            key={id}
            data-testid={`failover-item-${id}`}
            className="flex items-center gap-2 rounded-lg border border-brand-border bg-brand-surface px-3 py-1.5 text-sm"
          >
            <span className="rounded-full bg-brand-purple/10 px-2 py-0.5 font-mono text-xs font-bold text-brand-purple">
              #{idx + 1}
            </span>
            <span className="font-medium text-brand-ink">{providerLabel(id)}</span>
            {showButtons ? (
              <span className="inline-flex items-center gap-1">
                <button
                  type="button"
                  disabled={!editable || busy || idx === 0}
                  aria-label={`Move ${providerLabel(id)} up`}
                  onClick={() => move(idx, -1)}
                  className="touch-target rounded border border-brand-border px-2 py-0.5 text-xs disabled:text-brand-ink-soft"
                >
                  Up
                </button>
                <button
                  type="button"
                  disabled={!editable || busy || idx === order.length - 1}
                  aria-label={`Move ${providerLabel(id)} down`}
                  onClick={() => move(idx, 1)}
                  className="touch-target rounded border border-brand-border px-2 py-0.5 text-xs disabled:text-brand-ink-soft"
                >
                  Down
                </button>
              </span>
            ) : null}
          </li>
        ))}
        {kind === 'gateway' ? (
          <li
            key="litellm"
            data-testid="failover-item-litellm"
            className="flex items-center gap-2 rounded-lg border border-dashed border-brand-border bg-brand-surface px-3 py-1.5 text-sm text-brand-ink-soft"
          >
            <span className="rounded-full bg-brand-surface-mid px-2 py-0.5 font-mono text-xs font-bold text-brand-ink-soft">
              #{order.length + 1}
            </span>
            <span className="font-medium">LiteLLM (final fallback)</span>
          </li>
        ) : null}
      </ol>

      {kind === 'gateway' && chain.length > 0 ? (
        <p className="text-xs text-brand-ink-soft" data-testid="effective-fallback-chain">
          <span className="font-semibold text-brand-ink">Live fallback sequence:</span>{' '}
          {chain.map((ref, idx) => (
            <span key={ref}>
              {idx > 0 ? ' → ' : ''}
              <code className="rounded bg-brand-surface-mid px-1.5 py-0.5 font-mono text-[11px] text-brand-ink">
                {ref}
              </code>
            </span>
          ))}
        </p>
      ) : null}

      {gate.actions === 'disabled' && gate.reason ? (
        <p className="text-xs text-brand-ink-soft">
          {gate.reason}
          <SignInAgainLink href={gate.signIn} />
        </p>
      ) : null}

      {outcome?.kind === 'ok' ? (
        <p role="status" className="text-xs text-brand-ink">
          Failover order saved:{' '}
          {[
            ...outcome.order.map((id) => providerLabel(id)),
            ...(kind === 'gateway' ? ['LiteLLM'] : []),
          ].join(' → ')}
          .{' '}
          {kind === 'gateway'
            ? outcome.refreshed
              ? 'Gateway hot-reload triggered.'
              : 'Applied on the next sidecar reconcile.'
            : 'Applied on the next turn.'}
        </p>
      ) : null}
      {outcome?.kind === 'error' ? (
        <p role="alert" className="text-xs text-[var(--color-status-down-fg)]">
          {outcome.message}
          <SignInAgainLink href={outcome.signIn} />
        </p>
      ) : null}
    </div>
  );
}

export function ModelAuthView({
  rows,
  gate,
  showTenant,
  showEmail,
  pickers,
  gatewayScope,
  failover,
  caption = 'Subscription model sign-ins per tenant and provider',
  empty = 'No tenant has reported a subscription model sign-in.',
}: {
  rows: HubResult<ModelAuthRow[]>;
  gate: ModelAuthGate;
  showTenant: boolean;
  /** Hub admins: rows carry the account email (stripped on the server for viewers). */
  showEmail: boolean;
  /**
   * Optional default-model pickers per `<slug>/<kind>` (Casey 2026-11-19), for the markup tests; without them
   * each signed-in row's control fetches its own options from the server route. Hub admins get the selector and
   * Save in the Actions cell; viewers get neither.
   */
  pickers?: Record<string, SubscriptionModelPicker | null>;
  /** Names the gateway this table's default-model controls write. A spoke is not labeled as the hub. */
  gatewayScope?: DefaultModelScope;
  /** Optional persisted failover priority controls (`hub-assistant`, `hub`, or per-spoke gateway). */
  failover?: {
    kind?: FailoverKind;
    order: readonly FailoverProviderId[];
    saveUrl?: string;
    effectiveChain?: readonly string[];
  };
  caption?: string;
  empty?: string;
}) {
  const failoverKind: FailoverKind = failover?.kind ?? 'assistant';
  const [liveOrder, setLiveOrder] = useState<FailoverProviderId[] | null>(() =>
    failover ? normalizeOrderForKind(failoverKind, failover.order) : null,
  );

  if (!rows.ok)
    return (
      <HubNotice what={rows.status === 403 ? undefined : 'Model sign-ins'} notice={rows.notice} />
    );
  const actions = gate.actions !== 'none';
  const columns = modelAuthColumns({ showTenant, showEmail, actions });
  const stale = rows.data.filter((r) => r.stale);
  const displayRows = liveOrder
    ? [...rows.data].sort((a, b) => {
        const ai = normalizeProviderForKind(failoverKind, a.provider);
        const bi = normalizeProviderForKind(failoverKind, b.provider);
        const aIdx = ai ? liveOrder.indexOf(ai) : Number.MAX_SAFE_INTEGER;
        const bIdx = bi ? liveOrder.indexOf(bi) : Number.MAX_SAFE_INTEGER;
        return (
          (aIdx < 0 ? Number.MAX_SAFE_INTEGER : aIdx) - (bIdx < 0 ? Number.MAX_SAFE_INTEGER : bIdx)
        );
      })
    : rows.data;

  return (
    <div className="space-y-3">
      {stale.length ? (
        <HubNotice>
          Stale status (no report in the last 15 minutes):{' '}
          {[...new Set(stale.map((r) => r.slug))].join(', ')}. The gateway sidecar may be down; the
          state shown is the last one reported.
        </HubNotice>
      ) : null}
      <HubTable caption={caption} columns={columns} count={displayRows.length} empty={empty}>
        {displayRows.map((r) => {
          const orderedId = liveOrder ? normalizeProviderForKind(failoverKind, r.provider) : null;
          const rank = orderedId && liveOrder ? liveOrder.indexOf(orderedId) : -1;
          const avail = r.availability;
          const isUnavailable = avail?.kind === 'unavailable-on-target';
          const isBlocked =
            avail?.kind === 'plugin-not-loaded' ||
            avail?.kind === 'egress-blocked' ||
            avail?.kind === 'stale-report' ||
            avail?.kind === 'sidecar-too-old';
          const hasWorkingAuth =
            !isUnavailable &&
            !isBlocked &&
            (isHubAssistantSlug(r.slug)
              ? r.state === 'ok' || r.state === 'expiring' || r.state === 'cooldown'
              : r.state === 'ok' || r.state === 'expiring');
          return (
            <tr
              key={r.key}
              className={isUnavailable ? `${rowCls} opacity-75` : rowCls}
              data-row={r.key}
              {...(avail ? { 'data-availability': avail.kind } : {})}
            >
              {showTenant ? (
                <th scope="row" className={cell}>
                  <a className="touch-target text-brand-purple underline" href={`/fleet/${r.slug}`}>
                    {r.slug}
                  </a>
                </th>
              ) : null}
              {showTenant ? (
                <td className={cell}>{r.agents.join(', ') || '—'}</td>
              ) : (
                <th scope="row" className={`${cell} font-normal`}>
                  {r.agents.join(', ') || '—'}
                </th>
              )}
              <td className={cell}>
                <span className="inline-flex items-center gap-1.5">
                  {rank >= 0 ? (
                    <span className="rounded-full bg-brand-purple/10 px-2 py-0.5 font-mono text-xs font-bold text-brand-purple">
                      #{rank + 1}
                    </span>
                  ) : null}
                  <span>{r.providerLabel}</span>
                </span>
                <span className="block text-xs text-brand-ink-soft">
                  <code>{r.provider}</code>
                </span>
              </td>
              <td className={cell}>
                {avail?.kind === 'unavailable-on-target' ? (
                  <>
                    <StateBadge label="Unavailable" tone="unknown" />
                    <span className="mt-1 block max-w-xs text-xs text-brand-ink-soft">
                      {avail.reason}
                    </span>
                  </>
                ) : avail?.kind === 'plugin-not-loaded' ? (
                  <>
                    <StateBadge label="Plugin not loaded" tone="degraded" />
                    <span className="mt-1 block max-w-xs text-xs text-brand-ink-soft">
                      {avail.reason}
                    </span>
                  </>
                ) : avail?.kind === 'egress-blocked' ? (
                  <>
                    <StateBadge label="Egress blocked" tone="down" />
                    <span className="mt-1 block max-w-xs text-xs text-brand-ink-soft">
                      {avail.reason}
                    </span>
                  </>
                ) : avail?.kind === 'stale-report' ? (
                  <>
                    <StateBadge label="Stale report" tone="degraded" />
                    <span className="mt-1 block max-w-xs text-xs text-brand-ink-soft">
                      {avail.reason}
                    </span>
                  </>
                ) : avail?.kind === 'sidecar-too-old' ? (
                  <>
                    <StateBadge label="Sidecar too old" tone="degraded" />
                    <span className="mt-1 block max-w-xs text-xs text-brand-ink-soft">
                      {avail.reason}
                    </span>
                  </>
                ) : r.notConnected ? (
                  <>
                    <StateBadge label="Not connected" tone="unknown" />
                    {avail?.kind === 'ready-to-connect' && avail.egressUnverified ? (
                      <span className="mt-1 block max-w-xs text-xs text-brand-ink-soft">
                        Egress unverified (chart too old for live probe).{' '}
                        <a href="/admin/releases" className="underline text-brand-purple">
                          Upgrade chart
                        </a>
                      </span>
                    ) : null}
                  </>
                ) : (
                  <StateBadge label={STATE_LABELS[r.state]} tone={stateTone(r.state)} />
                )}
              </td>
              <td className={cell}>{formatUtc(r.expiresAt)}</td>
              <td className={cell}>{r.cooldownUntil ? formatUtc(r.cooldownUntil) : '—'}</td>
              <td className={cell}>{r.quota ?? '—'}</td>
              {showEmail ? <td className={cell}>{r.accountEmail ?? '—'}</td> : null}
              <td className={cell}>
                {formatUtc(r.reportedAt)}
                {r.stale ? (
                  <span className="block text-xs font-semibold text-[var(--color-status-down-fg)]">
                    Stale{r.reportedAgeMin !== null ? ` (${r.reportedAgeMin} min old)` : ''}
                  </span>
                ) : null}
              </td>
              {actions ? (
                <td className={cell}>
                  <RowActions row={r} gate={gate} />
                  {gate.actions !== 'disabled' && r.kind && !isUnavailable && !isBlocked ? (
                    hasWorkingAuth ? (
                      <span className="mt-2 block">
                        <DefaultModelControl
                          slug={r.slug}
                          family={r.kind}
                          scope={gatewayScope}
                          picker={pickers ? pickers[`${r.slug}/${r.kind}`] : undefined}
                          pendingSave={r.pendingSave ?? null}
                        />
                      </span>
                    ) : r.notConnected ? (
                      <span
                        role="status"
                        data-default-model-blocked={`${r.slug}/${r.kind}`}
                        className="mt-2 block text-xs text-brand-ink-soft"
                      >
                        Connect {connectName(r)} on {r.slug} before choosing its default model.
                      </span>
                    ) : (
                      <span
                        role="status"
                        data-default-model-blocked={`${r.slug}/${r.kind}`}
                        className="mt-2 block text-xs text-brand-ink-soft"
                      >
                        No working {displayFamilyName(r.slug, r.kind)} sign-in on {r.slug} (
                        {STATE_LABELS[r.state]}). Sign in on this target before changing its default
                        model.
                      </span>
                    )
                  ) : null}
                </td>
              ) : null}
            </tr>
          );
        })}
      </HubTable>
      {failover ? (
        <FailoverOrderControl
          kind={failoverKind}
          order={failover.order}
          gate={gate}
          saveUrl={failover.saveUrl}
          effectiveChain={failover.effectiveChain}
          onOrderChange={setLiveOrder}
        />
      ) : null}
    </div>
  );
}
