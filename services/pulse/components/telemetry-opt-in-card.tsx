'use client';

import { useEffect, useState } from 'react';
import { Notice } from '@/components/shared/pulse-ui';

export type TelemetryOptInLevel = 'off' | 'config' | 'logs' | 'handoff';

const OPTIONS: readonly {
  level: TelemetryOptInLevel;
  label: string;
  description: string;
}[] = [
  {
    level: 'off',
    label: 'Off (default)',
    description:
      'Brightwire platform maintainers cannot read this spoke’s diagnostics, config, or logs.',
  },
  {
    level: 'config',
    label: 'Config & health',
    description:
      'Share deployment configuration, pod health, and release versions to help diagnose platform issues. Never shares user chats, documents, or secret values.',
  },
  {
    level: 'logs',
    label: 'Config + redacted logs',
    description:
      'Also allow redacted container logs when an observer token carries the opt-in logs scope.',
  },
  {
    level: 'handoff',
    label: 'Config + logs + async handoffs',
    description: 'Also allow structured maintainer handoffs referencing this spoke.',
  },
];

interface OptInState {
  telemetryOptIn: TelemetryOptInLevel;
  updatedAt: string | null;
  updatedBy: string;
}

/**
 * Spoke-level "Help improve Axle" platform improvement opt-in card (PRD remote-mcp-integrations F8, U2).
 * Rendered in both Spoke Pulse Admin and Hub Pulse Tenant Detail.
 */
export function TelemetryOptInCard({
  apiUrl,
  canEdit = true,
  spoke = false,
}: {
  apiUrl: string;
  canEdit?: boolean;
  /** Spoke Admin opts into 44 px touch targets and shared plain notices without altering Hub Tenant Detail markup. */
  spoke?: boolean;
}) {
  const [state, setState] = useState<OptInState | null>(null);
  const [selected, setSelected] = useState<TelemetryOptInLevel>('off');
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    setLoading(true);
    setError(null);
    fetch(apiUrl, { cache: 'no-store', credentials: 'same-origin' })
      .then(async (res) => {
        const json = (await res.json().catch(() => null)) as Partial<OptInState> & {
          error?: string;
        };
        if (!active) return;
        if (!res.ok) {
          setError(json?.error ?? `Could not load opt-in setting (${res.status}).`);
          setLoading(false);
          return;
        }
        const level = (json?.telemetryOptIn ?? 'off') as TelemetryOptInLevel;
        setState({
          telemetryOptIn: level,
          updatedAt: typeof json?.updatedAt === 'string' ? json.updatedAt : null,
          updatedBy: typeof json?.updatedBy === 'string' ? json.updatedBy : '',
        });
        setSelected(level);
        setLoading(false);
      })
      .catch(() => {
        if (!active) return;
        setError('Could not reach Pulse to load platform improvement opt-in.');
        setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [apiUrl]);

  const save = async () => {
    setSaving(true);
    setNotice(null);
    setError(null);
    try {
      const res = await fetch(apiUrl, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ level: selected }),
        cache: 'no-store',
        credentials: 'same-origin',
      });
      const json = (await res.json().catch(() => null)) as Partial<OptInState> & { error?: string };
      if (!res.ok) {
        setError(json?.error ?? `Could not save setting (${res.status}).`);
        setSaving(false);
        return;
      }
      const level = (json?.telemetryOptIn ?? selected) as TelemetryOptInLevel;
      setState({
        telemetryOptIn: level,
        updatedAt: typeof json?.updatedAt === 'string' ? json.updatedAt : null,
        updatedBy: typeof json?.updatedBy === 'string' ? json.updatedBy : '',
      });
      setSelected(level);
      setNotice(`Saved: platform improvement opt-in is now "${level}".`);
    } catch {
      setError('Could not reach Pulse to save platform improvement opt-in.');
    } finally {
      setSaving(false);
    }
  };

  return (
    <section
      aria-label="Help improve Axle"
      className="rounded-xl border border-brand-border bg-brand-surface p-4 text-sm space-y-3"
    >
      <div>
        <h3 className="text-sm font-semibold text-brand-ink">Help improve Axle</h3>
        <p className="mt-1 text-xs text-brand-ink-soft">
          Control whether certified platform maintainers with a read-only observer token can view
          this spoke’s diagnostic telemetry. User chats, documents, email, and secret values are
          never shared.
        </p>
      </div>
      {loading ? (
        <p className="text-xs text-brand-ink-soft">Loading opt-in status…</p>
      ) : (
        <fieldset className="space-y-2" disabled={!canEdit || saving}>
          <legend className="sr-only">Platform improvement opt-in level</legend>
          {OPTIONS.map((opt) => (
            <label
              key={opt.level}
              className={
                spoke
                  ? 'touch-target flex items-start gap-2 rounded-lg border border-brand-border p-2.5 cursor-pointer'
                  : 'flex items-start gap-2 rounded-lg border border-brand-border p-2.5 cursor-pointer'
              }
            >
              <input
                type="radio"
                name={`telemetry-opt-in-${apiUrl}`}
                value={opt.level}
                checked={selected === opt.level}
                onChange={() => setSelected(opt.level)}
                className="mt-0.5"
              />
              <span>
                <span className="block font-medium text-brand-ink">{opt.label}</span>
                <span className="block text-xs text-brand-ink-soft">{opt.description}</span>
              </span>
            </label>
          ))}
        </fieldset>
      )}
      {state?.updatedAt ? (
        <p className="text-xs text-brand-ink-soft">
          Last updated {state.updatedAt.slice(0, 16).replace('T', ' ')} UTC
          {state.updatedBy ? ` by ${state.updatedBy}` : ''}.
        </p>
      ) : null}
      {notice ? (
        <p role="status" className="text-xs font-medium text-brand-ink">
          {notice}
        </p>
      ) : null}
      {error ? (
        spoke ? (
          <Notice role="alert" tone="error" notice={error} />
        ) : (
          <p role="alert" className="text-xs text-red-700">
            {error}
          </p>
        )
      ) : null}
      {canEdit && !loading ? (
        <button
          type="button"
          disabled={saving || selected === state?.telemetryOptIn}
          onClick={() => void save()}
          className={
            spoke
              ? 'touch-target md:min-h-9 rounded-lg bg-brand-purple px-3 py-1.5 text-xs font-semibold text-brand-surface disabled:opacity-50'
              : 'min-h-9 rounded-lg bg-brand-purple px-3 py-1.5 text-xs font-semibold text-brand-surface disabled:opacity-50'
          }
        >
          {saving ? 'Saving…' : 'Save preference'}
        </button>
      ) : null}
    </section>
  );
}
