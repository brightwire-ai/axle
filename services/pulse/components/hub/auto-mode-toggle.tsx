'use client';

import { useState } from 'react';
import type {
  AssistantSettingsSurface,
  HubAssistantSettings,
} from '@/lib/hub/assistant-settings';
import type { HubResult } from '@/lib/hub/control-api';
import { safeSignInPath } from '@/lib/hub/model-auth-gate';

/**
 * Shared opt-in Auto mode toggle card (#95 / #2405), usable on both `/support` and
 * `/admin/hub-admin-assistant`.
 *
 * Defaults to OFF, requires explicit inline confirmation when enabling, sends `surface` to
 * `PUT /api/hub/admin/assistant-settings` for audit attribution, displays `updatedBy`/`updatedAt`,
 * and clearly states that high-risk and human-only guardrails remain enforced server-side.
 */

const DEFAULT_PERMISSIONS_NOTE =
  'Auto mode is opt-in (off by default) and unlocks routine low-risk ticket handling only. High-risk and human-only approvals remain enforced server-side.';

const DEFAULT_GUARDRAILS = [
  'Merges and production rollouts',
  'Secret writes and credential changes',
  'Policy and access expansions',
  'Destructive or human-only actions',
];

export interface AutoModeToggleProps {
  initialResult: HubResult<HubAssistantSettings> | null;
  surface: AssistantSettingsSurface;
  reauth?: boolean;
  retry?: boolean;
  signInHref?: string;
  compact?: boolean;
}

function modeBadgeLabel(settings: HubAssistantSettings): string {
  if (settings.needsAdminAutoMode) {
    return settings.source === 'legacy-config' ? 'Auto mode: On (fleet config)' : 'Auto mode: On';
  }
  return settings.source === 'default' || !settings.configured
    ? 'Auto mode: Off (default)'
    : 'Auto mode: Off';
}

export function AutoModeToggle({
  initialResult,
  surface,
  reauth = false,
  retry = false,
  signInHref = '/auth/signin?callbackUrl=%2Fsupport',
  compact = false,
}: AutoModeToggleProps) {
  const [settings, setSettings] = useState<HubAssistantSettings | null>(
    initialResult?.ok ? initialResult.data : null,
  );
  const [confirmingEnable, setConfirmingEnable] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<{ text: string; reauth?: boolean } | null>(
    initialResult && !initialResult.ok
      ? { text: initialResult.notice, reauth: initialResult.status === 401 }
      : null,
  );
  const [statusNotice, setStatusNotice] = useState<string | null>(null);

  const safeSignIn = safeSignInPath(signInHref);
  const isOn = Boolean(settings?.needsAdminAutoMode);
  const controlsDisabled = !settings || saving || reauth || retry;
  const permissionsNote = settings?.behavior.permissionsNote || DEFAULT_PERMISSIONS_NOTE;
  const guardrails =
    settings?.behavior.guardrails && settings.behavior.guardrails.length > 0
      ? settings.behavior.guardrails
      : settings?.behavior.protectedCategories && settings.behavior.protectedCategories.length > 0
        ? settings.behavior.protectedCategories
        : DEFAULT_GUARDRAILS;

  async function saveMode(nextValue: boolean) {
    if (controlsDisabled) return;
    setSaving(true);
    setError(null);
    setStatusNotice(null);
    try {
      const res = await fetch('/api/hub/admin/assistant-settings', {
        method: 'PUT',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        cache: 'no-store',
        body: JSON.stringify({ needsAdminAutoMode: nextValue, surface }),
      });
      const body = (await res.json().catch(() => null)) as
        | HubAssistantSettings
        | { error?: string }
        | null;
      if (!res.ok) {
        const msg =
          body && typeof body === 'object' && 'error' in body && typeof body.error === 'string'
            ? body.error
            : `Failed to update Auto mode (${res.status}).`;
        setError({ text: msg, reauth: res.status === 401 });
        return;
      }
      if (!body || !('needsAdminAutoMode' in body)) {
        setError({ text: 'Control API returned an unexpected Auto mode response.' });
        return;
      }
      setSettings(body);
      setConfirmingEnable(false);
      setStatusNotice(
        body.needsAdminAutoMode
          ? 'Auto mode enabled for routine low-risk tickets (audited). High-risk and human-only gates remain enforced.'
          : 'Auto mode disabled (audited). New Needs Admin tickets wait for explicit admin approval.',
      );
    } catch {
      setError({ text: 'Could not reach Hub Pulse to update Auto mode. Try again.' });
    } finally {
      setSaving(false);
    }
  }

  return (
    <section
      aria-label="Opt-in Auto mode"
      data-testid="auto-mode-toggle"
      className={
        compact
          ? 'space-y-3 rounded-xl border border-brand-border bg-brand-surface-low p-4 shadow-[var(--shadow-brand-sm)]'
          : 'space-y-4 rounded-xl border border-brand-border bg-brand-surface-low p-5 shadow-[var(--shadow-brand-sm)]'
      }
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="text-base font-semibold text-brand-purple">
              Auto mode (routine support tickets)
            </h2>
            {settings ? (
              <span
                data-testid="auto-mode-badge"
                className={
                  isOn
                    ? 'inline-flex items-center rounded-full border border-emerald-300 bg-emerald-50 px-2.5 py-0.5 text-xs font-semibold text-emerald-800'
                    : 'inline-flex items-center rounded-full border border-brand-border bg-brand-surface-soft px-2.5 py-0.5 text-xs font-semibold text-brand-ink'
                }
              >
                {modeBadgeLabel(settings)}
              </span>
            ) : (
              <span
                data-testid="auto-mode-badge"
                className="inline-flex items-center rounded-full border border-brand-border bg-brand-surface-soft px-2.5 py-0.5 text-xs font-semibold text-brand-ink-soft"
              >
                Auto mode: Unavailable
              </span>
            )}
          </div>
          <p className="text-xs text-brand-ink-soft">
            {isOn
              ? 'Opt-in active: the hub assistant may resolve routine, low-risk (T1) hub tickets using its own judgment and record outcomes.'
              : 'Off by default: Needs Admin tickets wait for explicit hub-admin approval before the assistant resolves them.'}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {!confirmingEnable ? (
            <button
              type="button"
              data-testid="auto-mode-action"
              disabled={controlsDisabled}
              aria-pressed={isOn}
              onClick={() => {
                setStatusNotice(null);
                setError(null);
                if (isOn) {
                  void saveMode(false);
                } else {
                  setConfirmingEnable(true);
                }
              }}
              className={
                isOn
                  ? 'touch-target min-h-10 rounded-lg border border-brand-border bg-brand-surface px-3 py-1.5 text-sm font-semibold text-brand-purple hover:bg-brand-surface-soft disabled:cursor-not-allowed disabled:opacity-50'
                  : 'touch-target min-h-10 rounded-lg bg-brand-purple px-3 py-1.5 text-sm font-semibold text-brand-surface hover:opacity-95 disabled:cursor-not-allowed disabled:opacity-50'
              }
            >
              {saving ? 'Saving…' : isOn ? 'Turn Auto mode off' : 'Enable Auto mode'}
            </button>
          ) : null}
        </div>
      </div>

      {confirmingEnable ? (
        <div
          role="group"
          aria-label="Confirm enabling Auto mode"
          data-testid="auto-mode-confirm"
          className="space-y-2 rounded-lg border border-amber-300 bg-amber-50 p-3 text-xs text-amber-950"
        >
          <p className="font-semibold">
            Enable opt-in Auto mode for routine low-risk support tickets?
          </p>
          <p>
            This change is audited under your verified hub-admin account. High-risk and human-only
            gates are never weakened.
          </p>
          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              data-testid="auto-mode-confirm-enable"
              disabled={controlsDisabled}
              onClick={() => void saveMode(true)}
              className="touch-target min-h-9 rounded-lg bg-brand-purple px-3 py-1 text-xs font-semibold text-brand-surface hover:opacity-95 disabled:opacity-50"
            >
              {saving ? 'Enabling…' : 'Confirm enable Auto mode'}
            </button>
            <button
              type="button"
              data-testid="auto-mode-cancel"
              disabled={saving}
              onClick={() => setConfirmingEnable(false)}
              className="touch-target min-h-9 rounded-lg border border-brand-border bg-brand-surface px-3 py-1 text-xs font-semibold text-brand-ink"
            >
              Cancel
            </button>
          </div>
        </div>
      ) : null}

      <div
        data-testid="auto-mode-guardrails"
        className="rounded-lg border border-blue-200 bg-blue-50/80 px-3 py-2 text-xs text-blue-950"
      >
        <p className="font-semibold">High-risk &amp; human-only approvals remain enforced</p>
        <p className="mt-0.5">{permissionsNote}</p>
        <ul className="mt-1 flex flex-wrap gap-x-4 gap-y-0.5 list-disc pl-4">
          {guardrails.map((item) => (
            <li key={item}>{item}</li>
          ))}
        </ul>
      </div>

      {settings ? (
        <dl className="flex flex-wrap gap-x-6 gap-y-1 text-xs text-brand-ink-soft">
          <div>
            <dt className="inline font-semibold text-brand-ink">Last updated by: </dt>
            <dd className="inline" data-testid="auto-mode-updated-by">
              {settings.updatedBy ||
                (settings.source === 'legacy-config'
                  ? 'Legacy fleet config'
                  : 'Default (not yet customized)')}
            </dd>
          </div>
          <div>
            <dt className="inline font-semibold text-brand-ink">Updated at: </dt>
            <dd className="inline font-mono" data-testid="auto-mode-updated-at">
              {settings.updatedAt || '—'}
            </dd>
          </div>
        </dl>
      ) : null}

      {reauth || error?.reauth ? (
        <p
          role="alert"
          className="rounded-lg border border-amber-300 bg-amber-50 p-2.5 text-xs text-amber-950"
        >
          Your hub sign-in has expired.{' '}
          {safeSignIn ? (
            <a href={safeSignIn} className="font-semibold text-brand-purple underline">
              Sign in again
            </a>
          ) : (
            'Sign in again'
          )}{' '}
          to view or change Auto mode.
        </p>
      ) : null}

      {retry ? (
        <p
          role="status"
          className="rounded-lg border border-amber-300 bg-amber-50 p-2.5 text-xs text-amber-950"
        >
          Your hub sign-in could not be refreshed just now. Reload the page to change Auto mode.
        </p>
      ) : null}

      {error && !error.reauth ? (
        <p
          role="alert"
          className="rounded-lg border border-red-200 bg-red-50 p-2.5 text-xs text-red-800"
        >
          {error.text}
        </p>
      ) : null}

      {statusNotice ? (
        <p
          role="status"
          className="rounded-lg border border-emerald-300 bg-emerald-50 p-2.5 text-xs text-emerald-900"
        >
          {statusNotice}
        </p>
      ) : null}
    </section>
  );
}
