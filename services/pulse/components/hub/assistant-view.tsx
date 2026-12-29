'use client';

import { useCallback, useEffect, useState } from 'react';
import { Button } from '@/components/ui/button';
import type { HubAssistantModel } from '@/lib/hub/assistant';
import {
  ASSISTANT_AVAILABILITY_LABELS,
  type AssistantAvailability,
  availabilityTone,
  formatCooldownRemaining,
  safeChatUrl,
  subscriptionTone,
  summarizeHaaSubscriptions,
  TOKEN_SAFETY_NOTE,
} from '@/lib/hub/assistant-model';
import { type ModelAuthGate, safeSignInPath } from '@/lib/hub/model-auth-gate';
import { formatUtc, SPOKE_STALE_NOTICE } from '@/lib/model-auth';
import { ApprovalActionCard } from './approval-action-card';
import { cell, HubNotice, HubTable, rowCls, StateBadge, toneOf } from './hub-ui';

export const RESPONDER_COLUMNS = [
  'Responder',
  'Status',
  'Active claims',
  'Cooldown until',
  'Last heartbeat',
];

export const TURN_COLUMNS = [
  'Turn',
  'Door',
  'Status',
  'Responder',
  'Details',
  'Updated',
  'Actions',
];

const JSON_POST = { method: 'POST', headers: { 'content-type': 'application/json' } } as const;

function CooldownCountdown({ until }: { until: string | null }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!until) return;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [until]);
  if (!until) return null;
  const remaining = formatCooldownRemaining(until, now);
  return (
    <span className="font-mono text-xs text-brand-ink-soft" data-testid="cooldown-countdown">
      {remaining ? `${remaining} left (${formatUtc(until)})` : `Expired (${formatUtc(until)})`}
    </span>
  );
}

const shortId = (id: string) => (id.length > 10 ? `${id.slice(0, 8)}…` : id);

export interface HubAssistantViewProps {
  initialModel: HubAssistantModel;
  chatUrl: string | null;
  pulsePublicUrl?: string | null;
  gate: ModelAuthGate;
  approverLabel?: string | null;
}

export function HubAssistantView({
  initialModel,
  chatUrl: rawChatUrl,
  gate,
  approverLabel = null,
}: HubAssistantViewProps) {
  const [model, setModel] = useState<HubAssistantModel>(initialModel);
  const [refreshing, setRefreshing] = useState(false);
  const [refreshErr, setRefreshErr] = useState<string | null>(null);
  const [releaseBusyId, setReleaseBusyId] = useState<string | null>(null);
  const [releaseNotice, setReleaseNotice] = useState<{
    tone: 'ok' | 'err';
    text: string;
    signIn?: string;
  } | null>(null);

  const chatUrl = safeChatUrl(rawChatUrl);

  const availability: AssistantAvailability = model.status.ok
    ? model.status.data.availability
    : 'offline';
  const responders = model.status.ok ? model.status.data.responders : [];
  const turns = model.status.ok ? model.status.data.turns : [];

  const reloadStatus = useCallback(async () => {
    setRefreshing(true);
    setRefreshErr(null);
    try {
      const res = await fetch('/api/hub/assistant/status', { cache: 'no-store' });
      const data = (await res.json().catch(() => null)) as
        | (HubAssistantModel & { error?: string })
        | null;
      if (!res.ok || !data || !('status' in data)) {
        setRefreshErr(data?.error ?? `Could not refresh assistant status (HTTP ${res.status}).`);
        return;
      }
      setModel(data);
    } catch {
      setRefreshErr('Could not reach Hub Pulse to refresh assistant status.');
    } finally {
      setRefreshing(false);
    }
  }, []);

  const releaseTurn = async (turnId: string) => {
    setReleaseBusyId(turnId);
    setReleaseNotice(null);
    try {
      const res = await fetch(`/api/hub/assistant/turns/${encodeURIComponent(turnId)}/release`, {
        ...JSON_POST,
        body: '{}',
      });
      const data = (await res.json().catch(() => null)) as {
        released?: boolean;
        error?: string;
        signInPath?: string;
      } | null;
      if (!res.ok) {
        setReleaseNotice({
          tone: 'err',
          text: data?.error ?? `Could not release turn (HTTP ${res.status}).`,
          signIn: safeSignInPath(data?.signInPath) ?? undefined,
        });
        return;
      }
      setReleaseNotice({
        tone: 'ok',
        text: data?.released
          ? `Turn ${shortId(turnId)} released back to pending.`
          : `Turn ${shortId(turnId)} was already pending.`,
      });
      await reloadStatus();
    } catch {
      setReleaseNotice({ tone: 'err', text: 'Could not reach Hub Pulse to release this turn.' });
    } finally {
      setReleaseBusyId(null);
    }
  };

  const summary = summarizeHaaSubscriptions(model.subscriptions);
  const actionsEnabled = gate.actions === 'enabled';
  const gateSignIn = safeSignInPath(gate.signIn);
  const releaseSignIn = safeSignInPath(releaseNotice?.signIn);
  const pendingApprovals = model.pendingApprovals;
  const approvalList = pendingApprovals?.ok ? pendingApprovals.data : [];

  return (
    <div className="space-y-8">
      {gate.actions === 'disabled' && gate.reason ? (
        <HubNotice>
          {gate.reason}
          {gateSignIn ? (
            <>
              {' '}
              <a href={gateSignIn} className="font-semibold text-brand-purple underline">
                Sign in again
              </a>
            </>
          ) : null}
        </HubNotice>
      ) : null}

      {/* Panel 0: Pending Approvals (Verified Session) (#70) */}
      <section
        id="assistant-approvals"
        aria-label="Pending Approvals (Verified Session)"
        data-testid="assistant-pending-approvals"
        className="space-y-4 rounded-[var(--radius-card)] border border-brand-border bg-brand-surface-low p-5 shadow-[var(--shadow-brand-sm)]"
      >
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h2 className="text-xl font-semibold text-brand-purple">
              Pending Approvals (Verified Session)
            </h2>
            <p className="text-sm text-brand-ink-soft">
              Chat messages never approve actions. Approving here uses your verified hub-admin
              session, records an audit event, and automatically resumes the waiting turn.
            </p>
          </div>
          <Button
            type="button"
            variant="secondary"
            size="sm"
            disabled={refreshing}
            onClick={() => void reloadStatus()}
          >
            {refreshing ? 'Refreshing…' : 'Refresh approvals'}
          </Button>
        </div>

        {pendingApprovals && !pendingApprovals.ok ? (
          <HubNotice what="Pending approvals" notice={pendingApprovals.notice} />
        ) : approvalList.length === 0 ? (
          <p className="text-sm text-brand-ink-soft">No pending assistant approvals.</p>
        ) : (
          <div className="grid gap-3 md:grid-cols-2">
            {approvalList.map((item) => (
              <ApprovalActionCard
                key={item.approvalId}
                approval={item}
                surface="pulse-assistant"
                disabled={!actionsEnabled}
                disabledReason={gate.reason}
                signInHref={gateSignIn ?? undefined}
                approverLabel={approverLabel}
                onResolved={() => void reloadStatus()}
              />
            ))}
          </div>
        )}
      </section>

      {/* Panel 1: Chat (Open WebUI Front Door) */}
      <section
        id="assistant-chat"
        aria-label="Chat (Open WebUI Front Door)"
        className="space-y-4 rounded-[var(--radius-card)] border border-brand-border bg-brand-surface-low p-5 shadow-[var(--shadow-brand-sm)]"
      >
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-3">
            <h2 className="text-xl font-semibold text-brand-purple">Chat (Open WebUI)</h2>
            <span data-testid="responder-availability">
              <StateBadge
                label={ASSISTANT_AVAILABILITY_LABELS[availability]}
                tone={availabilityTone(availability)}
              />
            </span>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="button"
              variant="secondary"
              size="sm"
              disabled={refreshing}
              onClick={() => void reloadStatus()}
            >
              {refreshing ? 'Refreshing…' : 'Refresh status'}
            </Button>
            {chatUrl ? (
              <a
                href={chatUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-1.5 rounded-full bg-brand-purple px-4 py-2 text-sm font-semibold text-brand-surface hover:opacity-95"
              >
                <span className="material-symbol text-base" aria-hidden>
                  open_in_new
                </span>
                Open full screen
              </a>
            ) : null}
          </div>
        </div>

        {refreshErr ? (
          <p role="alert" className="text-sm text-[var(--color-status-down-fg)]">
            {refreshErr}
          </p>
        ) : null}

        {!model.status.ok ? (
          <HubNotice what="Responder availability" notice={model.status.notice} />
        ) : null}

        {chatUrl ? (
          <p className="text-sm text-brand-ink-soft">
            Opens Hub Open WebUI directly in a full-screen browser tab. Responder status, turn
            queue, and model subscription configuration live below and under{' '}
            <a href="/admin" className="font-semibold text-brand-purple underline">
              Admin
            </a>
            .
          </p>
        ) : (
          <div className="rounded-xl border border-dashed border-brand-border bg-brand-surface p-6 text-sm text-brand-ink-soft">
            Hub Open WebUI is not configured yet (set{' '}
            <code className="font-mono">ASSISTANT_CHAT_URL</code> or{' '}
            <code className="font-mono">CHAT_URL</code>). Responder status and AI model
            subscriptions remain available below.
          </div>
        )}
      </section>

      {/* Panel 2: Responders & Queue */}
      <section
        id="assistant-responders"
        aria-label="Responders & Queue"
        className="space-y-4 rounded-[var(--radius-card)] border border-brand-border bg-brand-surface-low p-5 shadow-[var(--shadow-brand-sm)]"
      >
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <div>
            <h2 className="text-xl font-semibold text-brand-purple">Responders &amp; Queue</h2>
            <p className="text-sm text-brand-ink-soft">
              Connected outbound pull responders, active claimed turns, and recent turn statuses.
              Turn text and replies stay off this page.
            </p>
          </div>
          {model.status.ok && model.status.data.reportedAt ? (
            <span className="text-xs text-brand-muted">
              Updated {formatUtc(model.status.data.reportedAt)}
            </span>
          ) : null}
        </div>

        {releaseNotice ? (
          <p
            role={releaseNotice.tone === 'err' ? 'alert' : 'status'}
            className={
              releaseNotice.tone === 'err'
                ? 'rounded-lg border border-[var(--color-status-down-fg)] bg-[var(--color-status-down-bg)] p-3 text-sm text-[var(--color-status-down-fg)]'
                : 'rounded-lg border border-brand-border bg-brand-surface-soft p-3 text-sm text-brand-ink'
            }
          >
            {releaseNotice.text}
            {releaseSignIn ? (
              <>
                {' '}
                <a href={releaseSignIn} className="font-semibold underline">
                  Sign in again
                </a>
              </>
            ) : null}
          </p>
        ) : null}

        <HubTable
          caption="Connected outbound responders"
          columns={RESPONDER_COLUMNS}
          count={responders.length}
          empty="No outbound responders have reported yet."
        >
          {responders.map((r) => (
            <tr key={r.name} className={rowCls}>
              <th scope="row" className={`${cell} font-mono font-semibold`}>
                {r.name}{' '}
                <span className="ml-1 rounded bg-brand-surface-soft px-1.5 py-0.5 text-[10px] font-normal uppercase text-brand-muted">
                  {r.routeType}
                </span>
              </th>
              <td className={cell}>
                <StateBadge label={r.status} tone={availabilityTone(r.status)} />
              </td>
              <td className={`${cell} font-mono`}>{r.activeClaims}</td>
              <td className={cell}>
                {r.cooldownUntil ? <CooldownCountdown until={r.cooldownUntil} /> : '—'}
              </td>
              <td className={`${cell} text-xs text-brand-ink-soft`}>{formatUtc(r.reportedAt)}</td>
            </tr>
          ))}
        </HubTable>

        <HubTable
          caption="Active claimed and recent turns"
          columns={TURN_COLUMNS}
          count={turns.length}
          empty="No recent assistant turns."
        >
          {turns.map((t) => {
            const releasable = t.status === 'acked' || t.status === 'waking';
            const detail =
              t.progress ??
              (t.closedReason ? `Closed: ${t.closedReason}` : null) ??
              (t.replyState ? `Reply: ${t.replyState}` : null) ??
              '—';
            return (
              <tr key={t.id} className={rowCls}>
                <th scope="row" className={`${cell} font-mono text-xs`} title={t.id}>
                  {shortId(t.id)}
                  {t.stuck ? (
                    <span className="ml-1.5 rounded bg-[var(--color-status-down-bg)] px-1.5 py-0.5 text-[10px] font-semibold uppercase text-[var(--color-status-down-fg)]">
                      stuck
                    </span>
                  ) : null}
                </th>
                <td className={`${cell} font-mono text-xs`}>{t.door ?? t.kind}</td>
                <td className={cell}>
                  <StateBadge
                    label={t.status}
                    tone={t.status === 'handled' ? 'healthy' : toneOf(t.status)}
                  />
                </td>
                <td className={`${cell} font-mono text-xs`}>{t.responder ?? '—'}</td>
                <td className={`${cell} text-xs text-brand-ink-soft`}>{detail}</td>
                <td className={`${cell} text-xs text-brand-ink-soft`}>
                  {formatUtc(t.ackedAt ?? t.createdAt ?? t.receivedAt)}
                </td>
                <td className={cell}>
                  {releasable ? (
                    <Button
                      type="button"
                      variant="secondary"
                      size="sm"
                      disabled={!actionsEnabled || releaseBusyId === t.id}
                      onClick={() => void releaseTurn(t.id)}
                    >
                      {releaseBusyId === t.id ? 'Releasing…' : 'Release'}
                    </Button>
                  ) : (
                    <span className="text-xs text-brand-muted">—</span>
                  )}
                </td>
              </tr>
            );
          })}
        </HubTable>
      </section>

      {/* Panel 3: Compact Read-Only AI Model Subscriptions Summary */}
      <section
        id="assistant-subscriptions"
        aria-label="AI Model Subscriptions"
        data-testid="assistant-subscriptions-summary"
        className="space-y-4 rounded-[var(--radius-card)] border border-brand-border bg-brand-surface-low p-5 shadow-[var(--shadow-brand-sm)]"
      >
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h2 className="text-xl font-semibold text-brand-purple">AI Model Subscriptions</h2>
            <p className="text-sm text-brand-ink-soft">{TOKEN_SAFETY_NOTE}</p>
          </div>
          <a
            href="/models#hub-assistant"
            data-testid="manage-subscriptions-link"
            className="touch-target inline-flex items-center rounded-full bg-brand-purple px-4 py-2 text-sm font-semibold text-brand-surface hover:opacity-95"
          >
            Manage subscriptions, models &amp; failover →
          </a>
        </div>

        {model.modelAuthNotice ? (
          <HubNotice what="Model subscription status" notice={model.modelAuthNotice} />
        ) : null}

        <dl className="grid gap-4 sm:grid-cols-2">
          <div className="rounded-xl border border-brand-border bg-brand-surface p-3.5">
            <dt className="text-xs font-semibold uppercase tracking-wide text-brand-muted">
              Active primary provider
            </dt>
            <dd
              data-testid="active-primary-provider"
              className="mt-1 flex flex-wrap items-center gap-2 text-sm font-semibold text-brand-ink"
            >
              {summary.primary ? (
                <>
                  <span>{summary.primary.label}</span>
                  <StateBadge
                    label={summary.primary.status}
                    tone={subscriptionTone(summary.primary.status)}
                  />
                </>
              ) : (
                <span className="text-brand-ink-soft">None connected</span>
              )}
            </dd>
          </div>

          <div className="rounded-xl border border-brand-border bg-brand-surface p-3.5">
            <dt className="text-xs font-semibold uppercase tracking-wide text-brand-muted">
              Active model
            </dt>
            <dd
              data-testid="active-primary-model"
              className="mt-1 font-mono text-sm font-semibold text-brand-ink"
            >
              {summary.activeModel ?? 'CLI default'}
            </dd>
          </div>
        </dl>

        <div className="space-y-2">
          <h3 className="text-xs font-semibold uppercase tracking-wide text-brand-muted">
            Failover order
          </h3>
          <ol className="flex flex-wrap gap-2" aria-label="Failover priority order">
            {summary.failoverOrder.map((item, idx) => (
              <li
                key={item.id}
                data-testid={`subscription-${item.id}`}
                className="flex flex-wrap items-center gap-2 rounded-lg border border-brand-border bg-brand-surface px-3 py-1.5 text-sm"
              >
                <span className="rounded-full bg-brand-purple/10 px-2 py-0.5 font-mono text-xs font-bold text-brand-purple">
                  #{idx + 1}
                </span>
                <span className="font-medium text-brand-ink">{item.label}</span>
                <StateBadge label={item.status} tone={subscriptionTone(item.status)} />
                {item.defaultModel ? (
                  <code className="rounded bg-brand-surface-soft px-1.5 py-0.5 text-xs text-brand-ink-soft">
                    {item.defaultModel}
                  </code>
                ) : null}
              </li>
            ))}
          </ol>
        </div>

        {summary.cooldowns.length > 0 ? (
          <div
            data-testid="active-cooldowns"
            className="space-y-1.5 rounded-xl border border-brand-border bg-brand-surface p-3.5"
          >
            <h3 className="text-xs font-semibold uppercase tracking-wide text-brand-muted">
              Active cooldowns
            </h3>
            <ul className="space-y-1 text-sm">
              {summary.cooldowns.map((item) => (
                <li key={item.id} className="flex flex-wrap items-center gap-2">
                  <span className="font-medium text-brand-ink">{item.label}</span>
                  {item.cooldownUntil ? (
                    <CooldownCountdown until={item.cooldownUntil} />
                  ) : (
                    <span className="text-xs text-brand-ink-soft">Cooldown active</span>
                  )}
                </li>
              ))}
            </ul>
          </div>
        ) : null}

        {model.modelAuthStale ? (
          <p role="status" className="text-xs text-brand-muted">
            {SPOKE_STALE_NOTICE} Last report: {formatUtc(model.modelAuthReportedAt)}.
          </p>
        ) : null}
      </section>
    </div>
  );
}
