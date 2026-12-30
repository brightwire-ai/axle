'use client';

import { useState } from 'react';
import {
  AUTO_MODE_OFF_EXPLANATION,
  AUTO_MODE_ON_EXPLANATION,
  AUTO_MODE_PERMISSIONS_NOTE,
  type HubAssistantSettings,
} from '@/lib/hub/assistant-settings';
import type { HubResult } from '@/lib/hub/control-api';

export interface AssistantSettingsViewProps {
  initialResult: HubResult<HubAssistantSettings> | null;
  reauth?: boolean;
}

function effectiveModeLabel(settings: HubAssistantSettings): string {
  if (settings.needsAdminAutoMode) {
    return settings.source === 'legacy-config' ? 'Auto mode: On (fleet config)' : 'Auto mode: On';
  }
  return settings.source === 'default' || !settings.configured
    ? 'Auto mode: Off (default)'
    : 'Auto mode: Off';
}

export function AssistantSettingsView({
  initialResult,
  reauth = false,
}: AssistantSettingsViewProps) {
  const [settings, setSettings] = useState<HubAssistantSettings | null>(
    initialResult?.ok ? initialResult.data : null,
  );
  const [selectedAutoMode, setSelectedAutoMode] = useState<boolean>(
    initialResult?.ok ? initialResult.data.needsAdminAutoMode : false,
  );
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(
    initialResult && !initialResult.ok ? initialResult.notice : null,
  );
  const [savedNotice, setSavedNotice] = useState<string | null>(null);

  const offText = settings?.behavior.off || AUTO_MODE_OFF_EXPLANATION;
  const onText = settings?.behavior.on || AUTO_MODE_ON_EXPLANATION;
  const permissionsNote = settings?.behavior.permissionsNote || AUTO_MODE_PERMISSIONS_NOTE;

  const isDirty = settings !== null && selectedAutoMode !== settings.needsAdminAutoMode;
  const canSave = Boolean(settings) && isDirty && !saving && !reauth;

  async function handleSave() {
    if (!canSave) return;
    setSaving(true);
    setError(null);
    setSavedNotice(null);
    try {
      const res = await fetch('/api/hub/admin/assistant-settings', {
        method: 'PUT',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        cache: 'no-store',
        body: JSON.stringify({ needsAdminAutoMode: selectedAutoMode, surface: 'pulse-admin' }),
      });
      const body = (await res.json().catch(() => null)) as
        | HubAssistantSettings
        | { error?: string }
        | null;
      if (!res.ok) {
        const msg =
          body && typeof body === 'object' && 'error' in body && typeof body.error === 'string'
            ? body.error
            : `Failed to save setting (${res.status}).`;
        setError(msg);
        return;
      }
      if (!body || !('needsAdminAutoMode' in body)) {
        setError('Control API returned an unexpected response.');
        return;
      }
      setSettings(body);
      setSelectedAutoMode(body.needsAdminAutoMode);
      setSavedNotice(
        body.needsAdminAutoMode
          ? 'Saved: Auto mode is now On for this deployment.'
          : 'Saved: Auto mode is now Off for this deployment. Any queued Needs Admin work will be held before acting.',
      );
    } catch {
      setError('Could not reach Hub Pulse to save the setting. Try again.');
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="space-y-6">
      {reauth ? (
        <div
          role="alert"
          className="rounded-lg border border-amber-300 bg-amber-50 p-4 text-sm text-amber-900"
        >
          Your hub sign-in has expired.{' '}
          <a
            href="/auth/signin?callbackUrl=%2Fadmin%2Fhub-admin-assistant"
            className="font-semibold underline"
          >
            Sign in again
          </a>{' '}
          to view or change Hub Admin Assistant settings for this deployment.
        </div>
      ) : null}

      {error ? (
        <div
          role="alert"
          className="rounded-lg border border-red-300 bg-red-50 p-4 text-sm text-red-900"
        >
          {error}
        </div>
      ) : null}

      {savedNotice ? (
        <div
          role="status"
          className="rounded-lg border border-emerald-300 bg-emerald-50 p-4 text-sm text-emerald-900"
        >
          {savedNotice}
        </div>
      ) : null}

      <section
        aria-label="Effective Needs Admin Auto mode"
        className="rounded-xl border border-gray-200 bg-white p-6 shadow-sm"
      >
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div>
            <h2 className="text-lg font-semibold text-gray-900">
              Needs Admin handling for this deployment
            </h2>
            <p className="mt-1 text-sm text-gray-600">
              Controls what happens when a Hub ticket (<code>needs-human</code> / Needs Admin) or
              standalone Planka card enters <strong>Needs Admin</strong>.
            </p>
          </div>
          {settings ? (
            <span
              data-testid="effective-mode-badge"
              className={
                settings.needsAdminAutoMode
                  ? 'inline-flex items-center rounded-full border border-emerald-300 bg-emerald-50 px-3 py-1 text-sm font-semibold text-emerald-800'
                  : 'inline-flex items-center rounded-full border border-gray-300 bg-gray-100 px-3 py-1 text-sm font-semibold text-gray-800'
              }
            >
              {effectiveModeLabel(settings)}
            </span>
          ) : null}
        </div>

        {settings ? (
          <dl className="mt-4 grid grid-cols-1 gap-3 border-t border-gray-100 pt-4 text-sm sm:grid-cols-3">
            <div>
              <dt className="text-xs font-medium uppercase tracking-wide text-gray-500">
                Deployment
              </dt>
              <dd className="mt-1 font-mono text-gray-900">{settings.deploymentId}</dd>
            </div>
            <div>
              <dt className="text-xs font-medium uppercase tracking-wide text-gray-500">
                Last updated by
              </dt>
              <dd className="mt-1 text-gray-900">
                {settings.updatedBy ||
                  (settings.source === 'legacy-config'
                    ? 'Legacy fleet config (TICKET_ESCALATION=assistant)'
                    : 'Default (not yet customized)')}
              </dd>
            </div>
            <div>
              <dt className="text-xs font-medium uppercase tracking-wide text-gray-500">
                Last updated at
              </dt>
              <dd className="mt-1 font-mono text-gray-900">{settings.updatedAt || '—'}</dd>
            </div>
          </dl>
        ) : null}
      </section>

      <section
        aria-label="Choose Needs Admin mode"
        className="rounded-xl border border-gray-200 bg-white p-6 shadow-sm"
      >
        <h2 className="text-base font-semibold text-gray-900">
          Review both behaviors before saving
        </h2>
        <p className="mt-1 text-sm text-gray-600">
          Only an authorized hub admin can change this setting for this deployment. Changes are
          enforced server-side for event delivery, scheduled sweeps, and queued work before acting.
        </p>

        <fieldset className="mt-4 space-y-3" disabled={!settings || saving || reauth}>
          <legend className="sr-only">Needs Admin Auto mode</legend>

          <label
            className={`block cursor-pointer rounded-lg border p-4 transition ${
              !selectedAutoMode
                ? 'border-brand-purple bg-purple-50/40'
                : 'border-gray-200 hover:border-gray-300'
            }`}
          >
            <div className="flex items-start gap-3">
              <input
                type="radio"
                name="needsAdminAutoMode"
                value="off"
                checked={!selectedAutoMode}
                onChange={() => {
                  setSelectedAutoMode(false);
                  setSavedNotice(null);
                }}
                className="mt-1"
              />
              <div>
                <div className="font-semibold text-gray-900">Auto mode off (default)</div>
                <p className="mt-1 text-sm text-gray-700">{offText}</p>
              </div>
            </div>
          </label>

          <label
            className={`block cursor-pointer rounded-lg border p-4 transition ${
              selectedAutoMode
                ? 'border-brand-purple bg-purple-50/40'
                : 'border-gray-200 hover:border-gray-300'
            }`}
          >
            <div className="flex items-start gap-3">
              <input
                type="radio"
                name="needsAdminAutoMode"
                value="on"
                checked={selectedAutoMode}
                onChange={() => {
                  setSelectedAutoMode(true);
                  setSavedNotice(null);
                }}
                className="mt-1"
              />
              <div>
                <div className="font-semibold text-gray-900">Auto mode on</div>
                <p className="mt-1 text-sm text-gray-700">{onText}</p>
              </div>
            </div>
          </label>
        </fieldset>

        <div className="mt-4 rounded-lg border border-blue-200 bg-blue-50 p-4 text-sm text-blue-950">
          <strong>Permissions &amp; guardrails:</strong> {permissionsNote}
        </div>

        <div className="mt-5 flex flex-wrap items-center gap-3">
          <button
            type="button"
            onClick={handleSave}
            disabled={!canSave}
            className="rounded-lg bg-brand-purple px-4 py-2 text-sm font-semibold text-white transition hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50"
          >
            {saving ? 'Saving…' : 'Save setting'}
          </button>
          {settings && !isDirty ? (
            <span className="text-xs text-gray-500">Current saved setting matches selection.</span>
          ) : null}
        </div>
      </section>
    </div>
  );
}
