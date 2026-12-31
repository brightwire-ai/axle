'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { cell, Notice, rowCls, StackTable } from '@/components/shared/pulse-ui';
import { type PodStatus, StatusBadge } from '@/components/status-badge';
import {
  actorLabel,
  allEvidencePassed,
  checkStatusBadge,
  DEFAULT_CREDENTIALS_POLICY,
  DEFAULT_MAILBOX_CAPABILITIES_NOTE,
  DEFAULT_READY_REQUIREMENT_NOTICE,
  EMPTY_ROUND_TRIP_EVIDENCE,
  formatMailboxTimestamp,
  OUTLOOK_AGENT_MAILBOX_ACTIVATE_URL,
  OUTLOOK_AGENT_MAILBOX_DISABLE_URL,
  OUTLOOK_AGENT_MAILBOX_ROUND_TRIP_URL,
  OUTLOOK_AGENT_MAILBOX_URL,
  OUTLOOK_AGENT_MAILBOX_VERIFY_URL,
  OUTLOOK_ROUND_TRIP_CHECKLIST,
  type OutlookAgentMailboxAnswer,
  type OutlookAgentMailboxEvidence,
  type OutlookAgentMailboxEvidenceKey,
  type OutlookAgentMailboxFormInput,
  type OutlookAgentMailboxMode,
  overallStatusBadge,
  prereqStatusBadge,
  readOutlookAgentMailboxAnswer,
  scrubOutlookAgentMailboxError,
} from '@/lib/integrations/outlook-agent-mailbox';

/**
 * Spoke Pulse Integrations > Outlook agent email card (brightwire-ai/axle#345).
 * Guides a spoke admin through dedicated per-spoke mailbox binding, Microsoft admin handoff,
 * read-only verification, sanitized live round-trip acceptance, production activation, and
 * per-spoke disable. Never accepts or stores Microsoft admin credentials or tokens.
 */

const primaryBtn =
  'inline-flex items-center gap-2 self-start rounded-full bg-brand-purple px-4 py-2 text-sm font-semibold text-brand-surface disabled:opacity-50';
const secondaryBtn =
  'inline-flex items-center gap-1.5 rounded-lg border border-brand-border px-3 py-1.5 text-xs font-semibold text-brand-ink hover:bg-brand-surface disabled:opacity-50';
const dangerBtn =
  'inline-flex items-center gap-1.5 rounded-lg border border-red-300 px-3 py-1.5 text-xs font-semibold text-red-700 hover:bg-red-50 disabled:opacity-50';

const EMPTY_FORM: OutlookAgentMailboxFormInput = {
  mode: 'existing',
  mailboxAddress: '',
  mailboxDisplayName: '',
  mailboxObjectId: '',
  tenantId: '',
  appId: '',
  servicePrincipalObjectId: '',
  canaryDeniedMailbox: '',
};

function formFromAnswer(data: OutlookAgentMailboxAnswer): OutlookAgentMailboxFormInput {
  return {
    mode: data.mode,
    mailboxAddress: data.mailbox.address,
    mailboxDisplayName: data.mailbox.displayName,
    mailboxObjectId: data.mailbox.objectId ?? '',
    tenantId: data.identity.tenantId,
    appId: data.identity.appId,
    servicePrincipalObjectId: data.identity.servicePrincipalObjectId,
    canaryDeniedMailbox: data.identity.canaryDeniedMailbox ?? '',
  };
}

function roundTripBadge(status: OutlookAgentMailboxAnswer['liveRoundTrip']['status']): {
  status: PodStatus;
  label: string;
} {
  switch (status) {
    case 'passed':
      return { status: 'healthy', label: 'Passed' };
    case 'failed':
      return { status: 'down', label: 'Failed' };
    case 'not_run':
      return { status: 'unknown', label: 'Not run' };
  }
}

export interface OutlookAgentMailboxTileViewProps {
  data: OutlookAgentMailboxAnswer | null;
  enabled?: boolean;
  loading: boolean;
  error: string | null;
  notice?: string | null;
  isAdmin: boolean;
  busy?: 'save' | 'verify' | 'round-trip' | 'activate' | 'disable' | null;
  copied?: boolean;
  copyError?: string | null;
  form?: OutlookAgentMailboxFormInput;
  evidence?: OutlookAgentMailboxEvidence;
  onChangeForm?: (patch: Partial<OutlookAgentMailboxFormInput>) => void;
  onSave?: () => void;
  onVerify?: () => void;
  onCopyScript?: (script: string) => void;
  onToggleEvidence?: (key: OutlookAgentMailboxEvidenceKey) => void;
  onRecordRoundTrip?: () => void;
  onActivate?: () => void;
  onDisable?: () => void;
  spoke?: boolean;
}

/** Pure presentational view, tested directly via renderToStaticMarkup. */
export function OutlookAgentMailboxTileView({
  data,
  enabled = true,
  loading,
  error,
  notice = null,
  isAdmin,
  busy = null,
  copied = false,
  copyError = null,
  form,
  evidence,
  onChangeForm,
  onSave,
  onVerify,
  onCopyScript,
  onToggleEvidence,
  onRecordRoundTrip,
  onActivate,
  onDisable,
  spoke = false,
}: OutlookAgentMailboxTileViewProps) {
  const primaryCls = spoke ? `touch-target ${primaryBtn}` : primaryBtn;
  const secondaryCls = spoke ? `touch-target ${secondaryBtn}` : secondaryBtn;
  const dangerCls = spoke ? `touch-target ${dangerBtn}` : dangerBtn;
  const inputCls = spoke
    ? 'touch-target mt-1 block w-full rounded border border-brand-border bg-brand-surface-low px-2.5 py-1.5 font-mono text-sm md:min-h-10'
    : 'mt-1 block w-full rounded border border-brand-border bg-brand-surface-low px-2.5 py-1.5 font-mono text-sm';

  const badge = data ? overallStatusBadge(data.overallStatus, data.ready) : null;
  const availBadge = data
    ? overallStatusBadge(data.channelAvailability.status, data.channelAvailability.ready)
    : null;
  const rtBadge = data ? roundTripBadge(data.liveRoundTrip.status) : null;
  const verifiedAt = formatMailboxTimestamp(data?.lastVerifiedAt);
  const rtCheckedAt = formatMailboxTimestamp(data?.liveRoundTrip.checkedAt);
  const draft = form ?? (data ? formFromAnswer(data) : EMPTY_FORM);
  const checklistState = evidence ?? data?.liveRoundTrip.evidence ?? EMPTY_ROUND_TRIP_EVIDENCE;
  const canActivate =
    data !== null &&
    data.activationState !== 'enabled' &&
    !data.collision.hasCollision &&
    data.checks.length === 5 &&
    data.checks.every((c) => c.status === 'passed');

  return (
    <section
      aria-label="Outlook agent email"
      data-integration="outlook-agent-mailbox"
      className="rounded-[var(--radius-card)] border border-brand-border bg-brand-surface-low p-5 shadow-[var(--shadow-brand-sm)] lg:col-span-2"
    >
      <div className="mb-3 flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="flex items-center gap-2 text-base font-bold text-brand-purple">
            <span className="material-symbol text-lg" aria-hidden>
              mail
            </span>
            Outlook agent email
          </h2>
          {data?.mailbox.address ? (
            <p className="mt-0.5 text-xs text-brand-ink-soft">
              Mailbox:{' '}
              <code className="break-all font-mono text-brand-ink">{data.mailbox.address}</code>{' '}
              <span className="text-brand-muted">
                ({data.mailbox.verified ? 'verified' : 'proposed'})
              </span>
            </p>
          ) : null}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {badge ? <StatusBadge status={badge.status} label={badge.label} /> : null}
          {isAdmin && data && enabled ? (
            <button
              type="button"
              onClick={onVerify}
              disabled={busy !== null}
              className={secondaryCls}
            >
              <span className="material-symbol text-sm" aria-hidden>
                verified_user
              </span>
              {busy === 'verify' ? 'Verifying…' : 'Verify setup'}
            </button>
          ) : null}
        </div>
      </div>

      {error ? <Notice role="alert" tone="error" notice={error} className="mb-3" /> : null}
      {notice ? <Notice className="mb-3">{notice}</Notice> : null}

      {loading ? (
        <p className="text-sm text-brand-muted">Loading Outlook agent email setup…</p>
      ) : !enabled ? (
        <Notice detail="Enable the Outlook agent email integration on the Control API to configure this spoke.">
          Outlook agent email setup is turned off for this workspace.
        </Notice>
      ) : !data ? (
        <Notice>Outlook agent email setup status is unavailable right now.</Notice>
      ) : (
        <div className="space-y-5 text-sm">
          {/* Summary header: next action, actor, last verification */}
          <div className="grid gap-3 rounded-lg border border-brand-border bg-brand-surface p-3 text-xs sm:grid-cols-3">
            <div>
              <p className="font-semibold uppercase tracking-wide text-brand-muted">Next action</p>
              <p className="mt-1 text-brand-ink">
                {data.nextAction ||
                  (data.ready
                    ? 'Outlook agent email channel is active and ready.'
                    : 'Configure mailbox details and run read-only verification.')}
              </p>
            </div>
            <div>
              <p className="font-semibold uppercase tracking-wide text-brand-muted">Who can act</p>
              <p className="mt-1 font-semibold text-brand-ink">{actorLabel(data.nextActor)}</p>
            </div>
            <div>
              <p className="font-semibold uppercase tracking-wide text-brand-muted">
                Last verification
              </p>
              <p className="mt-1 font-mono text-brand-ink">{verifiedAt ?? 'Not verified yet'}</p>
            </div>
          </div>

          {/* Separate availability strip */}
          <div
            data-section="channel-availability"
            className="grid gap-3 rounded-xl border border-brand-border bg-brand-surface p-4 sm:grid-cols-2"
          >
            <div className="space-y-1">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h3 className="text-xs font-bold uppercase tracking-wide text-brand-purple">
                  Outlook agent email channel
                </h3>
                {availBadge ? (
                  <StatusBadge status={availBadge.status} label={availBadge.label} />
                ) : null}
              </div>
              <p className="text-xs text-brand-ink-soft">{data.channelAvailability.summary}</p>
              <p className="text-[11px] text-brand-muted">
                Activation:{' '}
                <span className="font-mono font-semibold text-brand-ink">
                  {data.channelAvailability.activationState}
                </span>
              </p>
            </div>
            <div className="space-y-1 border-t border-brand-border pt-3 sm:border-l sm:border-t-0 sm:pl-3 sm:pt-0">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h3 className="text-xs font-bold uppercase tracking-wide text-brand-muted">
                  Calendar, Inbox read &amp; draft access
                </h3>
                <StatusBadge status="unknown" label="Separate" />
              </div>
              <p className="text-xs text-brand-ink-soft">
                {data.mailboxCapabilities.note || DEFAULT_MAILBOX_CAPABILITIES_NOTE}
              </p>
              <p className="text-[11px] text-brand-muted">
                Calendar:{' '}
                <span className="font-mono">{data.mailboxCapabilities.calendarAccess}</span> · Inbox
                read: <span className="font-mono">{data.mailboxCapabilities.inboxReadAccess}</span>{' '}
                · Drafts: <span className="font-mono">{data.mailboxCapabilities.draftAccess}</span>
              </p>
            </div>
          </div>

          {/* Collision alert */}
          {data.collision.hasCollision ? (
            <Notice role="alert" tone="error" className="text-xs">
              <strong>Mailbox collision detected</strong> ({data.collision.kind.replace(/_/g, ' ')}
              ):{' '}
              {data.collision.detail ||
                'This mailbox or app identity collides with another spoke or directory object. Choose a unique dedicated mailbox and app registration before verifying or activating.'}
            </Notice>
          ) : null}

          {/* Explicit no-credentials policy */}
          <Notice className="text-xs" tone="warn">
            <strong>No Microsoft admin credentials in Pulse.</strong>{' '}
            {data.handoff.credentialsPolicy || DEFAULT_CREDENTIALS_POLICY}
          </Notice>

          {/* Mailbox binding setup (admin editable, viewer read-only) */}
          <div className="rounded-xl border border-brand-border bg-brand-surface p-4">
            <h3 className="mb-3 text-xs font-bold uppercase tracking-wide text-brand-purple">
              Mailbox &amp; app identity binding
            </h3>
            {isAdmin ? (
              <form
                aria-label="Outlook agent mailbox setup"
                autoComplete="off"
                className="space-y-4 text-xs"
                onSubmit={(e) => {
                  e.preventDefault();
                  onSave?.();
                }}
              >
                <fieldset className="space-y-2">
                  <legend className="font-semibold text-brand-ink">Mailbox mode</legend>
                  <div className="flex flex-wrap gap-4">
                    {(
                      [
                        ['existing', 'Existing shared mailbox'],
                        ['new', 'New proposed mailbox address'],
                      ] as [OutlookAgentMailboxMode, string][]
                    ).map(([modeVal, label]) => (
                      <label key={modeVal} className="touch-target inline-flex items-center gap-2">
                        <input
                          type="radio"
                          name="outlook-mailbox-mode"
                          value={modeVal}
                          checked={draft.mode === modeVal}
                          disabled={busy !== null}
                          onChange={() => onChangeForm?.({ mode: modeVal })}
                        />
                        <span>{label}</span>
                      </label>
                    ))}
                  </div>
                </fieldset>

                <div className="grid gap-3 sm:grid-cols-2">
                  <label className="block">
                    <span className="font-semibold text-brand-ink">
                      {draft.mode === 'existing'
                        ? 'Existing shared mailbox address'
                        : 'Proposed mailbox address'}
                    </span>
                    <input
                      type="email"
                      name="mailboxAddress"
                      value={draft.mailboxAddress}
                      onChange={(e) => onChangeForm?.({ mailboxAddress: e.target.value })}
                      placeholder="agent@example.com"
                      disabled={busy !== null}
                      className={inputCls}
                    />
                  </label>
                  <label className="block">
                    <span className="font-semibold text-brand-ink">Mailbox display name</span>
                    <input
                      type="text"
                      name="mailboxDisplayName"
                      value={draft.mailboxDisplayName}
                      onChange={(e) => onChangeForm?.({ mailboxDisplayName: e.target.value })}
                      placeholder="Assistant"
                      disabled={busy !== null}
                      className={inputCls}
                    />
                  </label>
                  <label className="block">
                    <span className="font-semibold text-brand-ink">
                      Mailbox object ID (optional)
                    </span>
                    <input
                      type="text"
                      name="mailboxObjectId"
                      value={draft.mailboxObjectId ?? ''}
                      onChange={(e) => onChangeForm?.({ mailboxObjectId: e.target.value })}
                      placeholder="11111111-1111-1111-1111-111111111111"
                      disabled={busy !== null}
                      className={inputCls}
                    />
                  </label>
                  <label className="block">
                    <span className="font-semibold text-brand-ink">Entra tenant ID</span>
                    <input
                      type="text"
                      name="tenantId"
                      value={draft.tenantId}
                      onChange={(e) => onChangeForm?.({ tenantId: e.target.value })}
                      placeholder="22222222-2222-2222-2222-222222222222"
                      disabled={busy !== null}
                      className={inputCls}
                    />
                  </label>
                  <label className="block">
                    <span className="font-semibold text-brand-ink">Dedicated spoke app ID</span>
                    <input
                      type="text"
                      name="appId"
                      value={draft.appId}
                      onChange={(e) => onChangeForm?.({ appId: e.target.value })}
                      placeholder="33333333-3333-3333-3333-333333333333"
                      disabled={busy !== null}
                      className={inputCls}
                    />
                  </label>
                  <label className="block">
                    <span className="font-semibold text-brand-ink">
                      Service principal object ID
                    </span>
                    <input
                      type="text"
                      name="servicePrincipalObjectId"
                      value={draft.servicePrincipalObjectId}
                      onChange={(e) => onChangeForm?.({ servicePrincipalObjectId: e.target.value })}
                      placeholder="44444444-4444-4444-4444-444444444444"
                      disabled={busy !== null}
                      className={inputCls}
                    />
                  </label>
                  <label className="block sm:col-span-2">
                    <span className="font-semibold text-brand-ink">
                      Denied-mailbox canary address (optional)
                    </span>
                    <input
                      type="email"
                      name="canaryDeniedMailbox"
                      value={draft.canaryDeniedMailbox ?? ''}
                      onChange={(e) => onChangeForm?.({ canaryDeniedMailbox: e.target.value })}
                      placeholder="other-mailbox@example.com"
                      disabled={busy !== null}
                      className={inputCls}
                    />
                  </label>
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  <button type="submit" disabled={busy !== null} className={primaryCls}>
                    {busy === 'save' ? 'Saving…' : 'Save setup'}
                  </button>
                  <span className="text-brand-muted">
                    Saves non-secret identifiers only. App:{' '}
                    <code className="font-mono text-brand-ink">
                      {data.identity.appDisplayName || `Axle Outlook agent email (${data.slug})`}
                    </code>
                  </span>
                </div>
              </form>
            ) : (
              <dl className="grid gap-2 text-xs sm:grid-cols-2">
                <div>
                  <dt className="text-brand-muted">Mode</dt>
                  <dd className="font-semibold text-brand-ink">
                    {data.mode === 'existing' ? 'Existing shared mailbox' : 'New proposed address'}
                  </dd>
                </div>
                <div>
                  <dt className="text-brand-muted">Mailbox address</dt>
                  <dd className="break-all font-mono text-brand-ink">
                    {data.mailbox.address || '—'}
                  </dd>
                </div>
                <div>
                  <dt className="text-brand-muted">Entra tenant ID</dt>
                  <dd className="break-all font-mono text-brand-ink">
                    {data.identity.tenantId || '—'}
                  </dd>
                </div>
                <div>
                  <dt className="text-brand-muted">Dedicated spoke app ID</dt>
                  <dd className="break-all font-mono text-brand-ink">
                    {data.identity.appId || '—'}
                  </dd>
                </div>
              </dl>
            )}
          </div>

          {/* Separate Tenant-wide prerequisites vs Per-spoke setup */}
          <div className="grid gap-4 lg:grid-cols-2">
            <div
              data-section="tenant-prerequisites"
              className="rounded-xl border border-brand-border bg-brand-surface p-4"
            >
              <h3 className="mb-2 text-xs font-bold uppercase tracking-wide text-brand-purple">
                Tenant-wide prerequisites
              </h3>
              {data.tenantPrerequisites.length === 0 ? (
                <p className="text-xs text-brand-muted">No tenant-wide prerequisites reported.</p>
              ) : (
                <ul className="space-y-2 text-xs">
                  {data.tenantPrerequisites.map((p) => {
                    const pBadge = prereqStatusBadge(p.status);
                    return (
                      <li
                        key={p.id}
                        className="rounded-lg border border-brand-border/70 bg-brand-surface-low p-2.5"
                      >
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <span className="font-semibold text-brand-ink">{p.label}</span>
                          <StatusBadge status={pBadge.status} label={pBadge.label} />
                        </div>
                        {p.detail ? <p className="mt-1 text-brand-ink-soft">{p.detail}</p> : null}
                        <p className="mt-1 text-[11px] text-brand-muted">
                          Actor: {actorLabel(p.actor)}
                        </p>
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>

            <div
              data-section="per-spoke-setup"
              className="rounded-xl border border-brand-border bg-brand-surface p-4"
            >
              <h3 className="mb-2 text-xs font-bold uppercase tracking-wide text-brand-purple">
                Per-spoke setup
              </h3>
              <dl className="space-y-1.5 text-xs">
                <div>
                  <dt className="text-brand-muted">Management scope</dt>
                  <dd className="break-all font-mono text-brand-ink">
                    {data.spokeScope.managementScopeName || `axle-email-${data.slug}`}
                  </dd>
                </div>
                <div>
                  <dt className="text-brand-muted">Read/write RBAC assignment</dt>
                  <dd className="break-all font-mono text-brand-ink">
                    {data.spokeScope.readWriteAssignmentName || `axle-email-${data.slug}-readwrite`}
                  </dd>
                </div>
                <div>
                  <dt className="text-brand-muted">Send RBAC assignment</dt>
                  <dd className="break-all font-mono text-brand-ink">
                    {data.spokeScope.sendAssignmentName || `axle-email-${data.slug}-send`}
                  </dd>
                </div>
                <div>
                  <dt className="text-brand-muted">Inbound mail-flow rule</dt>
                  <dd className="break-all font-mono text-brand-ink">
                    {data.spokeScope.inboundRuleName || `axle-agent-no-external-in-${data.slug}`}
                  </dd>
                </div>
                <div>
                  <dt className="text-brand-muted">Outbound mail-flow rule</dt>
                  <dd className="break-all font-mono text-brand-ink">
                    {data.spokeScope.outboundRuleName || `axle-agent-no-external-out-${data.slug}`}
                  </dd>
                </div>
              </dl>
              <p className="mt-3 rounded-lg border border-brand-border bg-brand-surface-low px-2.5 py-2 text-[11px] text-brand-ink-soft">
                {data.spokeScope.multiSpokeNote}
              </p>
            </div>
          </div>

          {/* Admin handoff section */}
          <div
            data-section="admin-handoff"
            className="space-y-3 rounded-xl border border-brand-border bg-brand-surface p-4"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-2">
                <h3 className="text-xs font-bold uppercase tracking-wide text-brand-purple">
                  Admin handoff
                </h3>
                <StatusBadge status="unknown" label={`v${data.handoff.scriptVersion}`} />
              </div>
              {isAdmin && data.handoff.powerShellScript ? (
                <button
                  type="button"
                  onClick={() => onCopyScript?.(data.handoff.powerShellScript)}
                  className={primaryCls}
                >
                  <span className="material-symbol text-base" aria-hidden>
                    content_copy
                  </span>
                  {copied ? 'Copied PowerShell script' : 'Copy PowerShell script'}
                </button>
              ) : null}
            </div>
            <p className="text-xs text-brand-ink-soft">
              Required Microsoft role:{' '}
              <span className="font-semibold text-brand-ink">{data.handoff.requiredRole}</span>. Run
              outside Pulse in an Exchange Online PowerShell session signed in by your
              organization&apos;s administrator.
            </p>
            {copyError ? <Notice role="alert" tone="error" notice={copyError} /> : null}

            {isAdmin && data.handoff.powerShellScript ? (
              <details className="text-xs">
                <summary
                  className={
                    spoke
                      ? 'touch-target cursor-pointer font-semibold text-brand-purple'
                      : 'cursor-pointer font-semibold text-brand-purple'
                  }
                >
                  Preview PowerShell script (v{data.handoff.scriptVersion})
                </summary>
                <pre className="mt-2 max-h-64 overflow-auto rounded-lg border border-brand-border bg-brand-surface-low p-3 font-mono text-[11px] text-brand-ink">
                  {data.handoff.powerShellScript}
                </pre>
              </details>
            ) : null}

            {data.handoff.manualSteps.length > 0 ? (
              <details className="text-xs">
                <summary
                  className={
                    spoke
                      ? 'touch-target cursor-pointer font-semibold text-brand-purple'
                      : 'cursor-pointer font-semibold text-brand-purple'
                  }
                >
                  Equivalent manual instructions ({data.handoff.manualSteps.length} steps)
                </summary>
                <ol className="mt-2 list-decimal space-y-2 pl-5 text-brand-ink-soft">
                  {data.handoff.manualSteps.map((s) => (
                    <li key={`${s.scope}:${s.step}`}>
                      <span className="font-semibold text-brand-ink">{s.title}</span>{' '}
                      <span className="rounded bg-brand-surface-low px-1.5 py-0.5 text-[10px] font-semibold uppercase text-brand-muted">
                        {s.scope === 'tenant_prerequisite' ? 'tenant prerequisite' : 'per spoke'}
                      </span>{' '}
                      <span className="text-[11px] text-brand-muted">({actorLabel(s.actor)})</span>
                      {s.detail ? <span className="block">{s.detail}</span> : null}
                    </li>
                  ))}
                </ol>
              </details>
            ) : null}
          </div>

          {/* 5-check verification table */}
          <div className="space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="text-xs font-bold uppercase tracking-wide text-brand-purple">
                Verification checks (read-only)
              </h3>
              {isAdmin ? (
                <button
                  type="button"
                  onClick={onVerify}
                  disabled={busy !== null}
                  className={secondaryCls}
                >
                  {busy === 'verify' ? 'Verifying…' : 'Read-only Verify setup'}
                </button>
              ) : null}
            </div>

            {spoke ? (
              <StackTable
                caption="Outlook agent email verification checks"
                captionSrOnly
                columns={['Check', 'Status', 'Details & subchecks', 'Next action', 'Actor']}
                count={data.checks.length}
                empty="No verification checks have run yet."
              >
                {data.checks.map((c) => {
                  const cBadge = checkStatusBadge(c.status);
                  return (
                    <tr key={c.id} className={rowCls} data-check-id={c.id}>
                      <th scope="row" className={`${cell} font-semibold text-brand-ink`}>
                        {c.label}
                      </th>
                      <td className={cell}>
                        <StatusBadge status={cBadge.status} label={cBadge.label} />
                      </td>
                      <td className={`${cell} text-xs text-brand-ink-soft`}>
                        <p>{c.summary}</p>
                        {c.detail ? <p className="mt-1 text-brand-muted">{c.detail}</p> : null}
                        {c.subchecks.length > 0 ? (
                          <ul className="mt-1.5 space-y-1">
                            {c.subchecks.map((sub) => {
                              const sBadge = checkStatusBadge(sub.status);
                              return (
                                <li key={sub.name} className="flex flex-wrap items-center gap-1.5">
                                  <code className="font-mono text-[11px] text-brand-ink">
                                    {sub.name}
                                  </code>
                                  <StatusBadge status={sBadge.status} label={sBadge.label} />
                                  {sub.detail ? (
                                    <span className="text-[11px] text-brand-muted">
                                      {sub.detail}
                                    </span>
                                  ) : null}
                                </li>
                              );
                            })}
                          </ul>
                        ) : null}
                      </td>
                      <td className={`${cell} text-xs text-brand-ink-soft`}>
                        {c.nextAction || '—'}
                      </td>
                      <td className={`${cell} text-xs font-medium text-brand-ink`}>
                        {actorLabel(c.actor)}
                      </td>
                    </tr>
                  );
                })}
              </StackTable>
            ) : (
              <div className="overflow-x-auto rounded-xl border border-brand-border bg-brand-surface">
                <table className="w-full text-left text-xs">
                  <thead>
                    <tr className="border-b border-brand-border text-brand-muted">
                      <th className="p-3 font-semibold">Check</th>
                      <th className="p-3 font-semibold">Status</th>
                      <th className="p-3 font-semibold">Details &amp; subchecks</th>
                      <th className="p-3 font-semibold">Next action</th>
                      <th className="p-3 font-semibold">Actor</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-brand-border/60">
                    {data.checks.length === 0 ? (
                      <tr>
                        <td colSpan={5} className="p-3 text-brand-muted">
                          No verification checks have run yet.
                        </td>
                      </tr>
                    ) : null}
                    {data.checks.map((c) => {
                      const cBadge = checkStatusBadge(c.status);
                      return (
                        <tr key={c.id} data-check-id={c.id}>
                          <td className="p-3 align-top font-semibold text-brand-ink">{c.label}</td>
                          <td className="p-3 align-top">
                            <StatusBadge status={cBadge.status} label={cBadge.label} />
                          </td>
                          <td className="p-3 align-top text-brand-ink-soft">
                            <p>{c.summary}</p>
                            {c.detail ? <p className="mt-1 text-brand-muted">{c.detail}</p> : null}
                            {c.subchecks.length > 0 ? (
                              <ul className="mt-1.5 space-y-1">
                                {c.subchecks.map((sub) => {
                                  const sBadge = checkStatusBadge(sub.status);
                                  return (
                                    <li
                                      key={sub.name}
                                      className="flex flex-wrap items-center gap-1.5"
                                    >
                                      <code className="font-mono text-[11px] text-brand-ink">
                                        {sub.name}
                                      </code>
                                      <StatusBadge status={sBadge.status} label={sBadge.label} />
                                      {sub.detail ? (
                                        <span className="text-[11px] text-brand-muted">
                                          {sub.detail}
                                        </span>
                                      ) : null}
                                    </li>
                                  );
                                })}
                              </ul>
                            ) : null}
                          </td>
                          <td className="p-3 align-top text-brand-ink-soft">
                            {c.nextAction || '—'}
                          </td>
                          <td className="p-3 align-top font-medium text-brand-ink">
                            {actorLabel(c.actor)}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </div>

          {/* Live round-trip & Production activation */}
          <div
            data-section="live-round-trip"
            className="space-y-4 rounded-xl border border-brand-border bg-brand-surface p-4"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="text-xs font-bold uppercase tracking-wide text-brand-purple">
                Live round-trip &amp; Production activation
              </h3>
              {rtBadge ? <StatusBadge status={rtBadge.status} label={rtBadge.label} /> : null}
            </div>

            <Notice tone="warn" className="text-xs">
              {data.liveRoundTrip.readyRequirementNotice || DEFAULT_READY_REQUIREMENT_NOTICE}
            </Notice>

            {rtCheckedAt ? (
              <p className="text-[11px] text-brand-muted">
                Last round-trip recorded: <span className="font-mono">{rtCheckedAt}</span>
              </p>
            ) : null}

            <ul className="space-y-1.5 text-xs">
              {OUTLOOK_ROUND_TRIP_CHECKLIST.map((item) => {
                const checked = checklistState[item.key] === true;
                return (
                  <li key={item.key} className="flex items-start gap-2">
                    {isAdmin ? (
                      <label className="touch-target flex flex-1 items-start gap-2 py-0.5">
                        <input
                          type="checkbox"
                          checked={checked}
                          disabled={busy !== null}
                          onChange={() => onToggleEvidence?.(item.key)}
                          className="mt-0.5 shrink-0"
                        />
                        <span className="text-brand-ink">{item.label}</span>
                      </label>
                    ) : (
                      <span className="flex items-center gap-2 text-brand-ink-soft">
                        <span
                          aria-hidden
                          className={checked ? 'text-emerald-700' : 'text-brand-muted'}
                        >
                          {checked ? '✓' : '○'}
                        </span>
                        <span>
                          {item.label}:{' '}
                          <strong className="text-brand-ink">
                            {checked ? 'Verified' : 'Pending'}
                          </strong>
                        </span>
                      </span>
                    )}
                  </li>
                );
              })}
            </ul>

            {isAdmin ? (
              <div className="space-y-3 border-t border-brand-border pt-3">
                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    onClick={onRecordRoundTrip}
                    disabled={busy !== null}
                    className={secondaryCls}
                  >
                    {busy === 'round-trip'
                      ? 'Recording…'
                      : allEvidencePassed(checklistState)
                        ? 'Record round trip (passed)'
                        : 'Record round trip'}
                  </button>
                  <button
                    type="button"
                    onClick={onActivate}
                    disabled={busy !== null || !canActivate}
                    className={primaryCls}
                  >
                    {busy === 'activate' ? 'Activating…' : 'Activate for production'}
                  </button>
                  <button
                    type="button"
                    onClick={onDisable}
                    disabled={busy !== null || data.activationState === 'disabled'}
                    className={dangerCls}
                  >
                    {busy === 'disable' ? 'Disabling…' : 'Disable for this spoke'}
                  </button>
                </div>
                <p className="text-[11px] text-brand-muted">
                  Disabling removes Outlook agent email only for{' '}
                  <code className="font-mono text-brand-ink">{data.slug}</code>. Other spokes in the
                  same Microsoft organization stay unaffected.
                </p>
              </div>
            ) : null}
          </div>
        </div>
      )}
    </section>
  );
}

export function OutlookAgentMailboxTile({
  isAdmin,
  controlApiConfigured,
  spoke = false,
}: {
  isAdmin: boolean;
  controlApiConfigured: boolean;
  spoke?: boolean;
}) {
  const [enabled, setEnabled] = useState(true);
  const [loading, setLoading] = useState(controlApiConfigured);
  const [data, setData] = useState<OutlookAgentMailboxAnswer | null>(null);
  const [error, setError] = useState<string | null>(
    controlApiConfigured ? null : 'Unavailable: this Pulse is not connected to the hub.',
  );
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState<
    'save' | 'verify' | 'round-trip' | 'activate' | 'disable' | null
  >(null);
  const [copied, setCopied] = useState(false);
  const [copyError, setCopyError] = useState<string | null>(null);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    };
  }, []);
  const [form, setForm] = useState<OutlookAgentMailboxFormInput>(EMPTY_FORM);
  const [evidence, setEvidence] = useState<OutlookAgentMailboxEvidence>({
    ...EMPTY_ROUND_TRIP_EVIDENCE,
  });

  const applyAnswer = useCallback((next: OutlookAgentMailboxAnswer) => {
    setData(next);
    setForm(formFromAnswer(next));
    setEvidence({ ...next.liveRoundTrip.evidence });
  }, []);

  const load = useCallback(async () => {
    if (!controlApiConfigured) {
      setLoading(false);
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const res = await fetch(OUTLOOK_AGENT_MAILBOX_URL, {
        cache: 'no-store',
        credentials: 'same-origin',
      });
      const body = (await res.json().catch(() => null)) as {
        enabled?: boolean;
        mailbox?: unknown;
        error?: string;
      } | null;
      if (res.status === 404) {
        setEnabled(false);
        return;
      }
      if (!res.ok) {
        if (res.status === 401) throw new Error('Session expired: sign in again.');
        throw new Error(body?.error ?? `HTTP ${res.status}`);
      }
      if (body?.enabled === false) {
        setEnabled(false);
        return;
      }
      const parsed = readOutlookAgentMailboxAnswer(body?.mailbox);
      if (!parsed) throw new Error('Invalid Outlook agent email response from hub.');
      setEnabled(true);
      applyAnswer(parsed);
    } catch (e) {
      setError(
        e instanceof Error
          ? scrubOutlookAgentMailboxError(e.message)
          : 'Could not load Outlook agent email setup.',
      );
    } finally {
      setLoading(false);
    }
  }, [controlApiConfigured, applyAnswer]);

  useEffect(() => {
    void load();
  }, [load]);

  async function mutate(
    action: 'save' | 'verify' | 'round-trip' | 'activate' | 'disable',
    url: string,
    method: 'PUT' | 'POST',
    payload: Record<string, unknown>,
    successMsg: string,
  ) {
    setBusy(action);
    setError(null);
    setNotice(null);
    try {
      const res = await fetch(url, {
        method,
        headers: { 'content-type': 'application/json' },
        credentials: 'same-origin',
        cache: 'no-store',
        body: JSON.stringify(payload),
      });
      const body = (await res.json().catch(() => null)) as {
        mailbox?: unknown;
        error?: string;
      } | null;
      if (!res.ok) {
        if (res.status === 401) throw new Error('Session expired: sign in again.');
        throw new Error(body?.error ?? `HTTP ${res.status}`);
      }
      const parsed = readOutlookAgentMailboxAnswer(body?.mailbox);
      if (!parsed) throw new Error('Invalid Outlook agent email response from hub.');
      applyAnswer(parsed);
      setNotice(successMsg);
    } catch (e) {
      setError(e instanceof Error ? scrubOutlookAgentMailboxError(e.message) : 'Request failed.');
    } finally {
      setBusy(null);
    }
  }

  async function handleCopyScript(script: string) {
    setCopyError(null);
    try {
      await navigator.clipboard.writeText(script);
      setCopied(true);
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
      copyTimerRef.current = setTimeout(() => setCopied(false), 2_500);
    } catch {
      setCopyError('Clipboard access was denied. Expand the script preview to copy manually.');
    }
  }

  return (
    <OutlookAgentMailboxTileView
      data={data}
      enabled={enabled}
      loading={loading}
      error={error}
      notice={notice}
      isAdmin={isAdmin}
      busy={busy}
      copied={copied}
      copyError={copyError}
      form={form}
      evidence={evidence}
      onChangeForm={(patch) => setForm((prev) => ({ ...prev, ...patch }))}
      onSave={() =>
        void mutate(
          'save',
          OUTLOOK_AGENT_MAILBOX_URL,
          'PUT',
          {
            mode: form.mode,
            mailboxAddress: form.mailboxAddress,
            mailboxDisplayName: form.mailboxDisplayName,
            mailboxObjectId: form.mailboxObjectId || null,
            tenantId: form.tenantId,
            appId: form.appId,
            servicePrincipalObjectId: form.servicePrincipalObjectId,
            canaryDeniedMailbox: form.canaryDeniedMailbox || null,
          },
          'Saved mailbox setup draft.',
        )
      }
      onVerify={() =>
        void mutate(
          'verify',
          OUTLOOK_AGENT_MAILBOX_VERIFY_URL,
          'POST',
          {},
          'Verification checks updated.',
        )
      }
      onCopyScript={(s) => void handleCopyScript(s)}
      onToggleEvidence={(key) => setEvidence((prev) => ({ ...prev, [key]: !prev[key] }))}
      onRecordRoundTrip={() =>
        void mutate(
          'round-trip',
          OUTLOOK_AGENT_MAILBOX_ROUND_TRIP_URL,
          'POST',
          { passed: allEvidencePassed(evidence), evidence },
          allEvidencePassed(evidence)
            ? 'Live round trip passed. You can now activate for production.'
            : 'Recorded incomplete live round trip.',
        )
      }
      onActivate={() =>
        void mutate(
          'activate',
          OUTLOOK_AGENT_MAILBOX_ACTIVATE_URL,
          'POST',
          {},
          'Activated Outlook agent email for this spoke.',
        )
      }
      onDisable={() =>
        void mutate(
          'disable',
          OUTLOOK_AGENT_MAILBOX_DISABLE_URL,
          'POST',
          {},
          'Disabled Outlook agent email for this spoke. Other spokes stay unaffected.',
        )
      }
      spoke={spoke}
    />
  );
}
