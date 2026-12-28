'use client';

import { useId, useState } from 'react';
import { Button } from '@/components/ui/button';
import {
  type SubscriptionModelPicker as PickerModel,
  SPOKE_PROVIDER_NAMES,
} from '@/lib/model-auth';

/**
 * Spoke Admin -> Integrations: the default-model picker for one signed-in subscription (C90.1). Options are the
 * model ids read from that subscription (lib/model-auth.ts subscriptionModelPicker); the current default is marked;
 * an id this workspace's gateway does not know yet is listed but cannot be submitted (the reason is shown); when
 * the list could not be read the control is disabled and says so. Submitting asks Pulse (POST
 * /api/admin/model-auth/default-model, tenant token on the server) to open a DRAFT fleet pull request for this one
 * workspace key; nothing is merged or restarted from here. Copy is for tenant users: plain language.
 */

export const PICKER_URL = '/api/admin/model-auth/default-model';

export function optionLabel(o: PickerModel['options'][number]): string {
  const name = o.id.slice(o.id.indexOf('/') + 1);
  if (o.current) return `${name} (current default)`;
  if (!o.submittable && o.reason) return `${name} (${o.reason})`;
  return name;
}

type Outcome =
  | { kind: 'ok'; url: string; number: number; reused: boolean; model: string }
  | { kind: 'error'; message: string };

async function propose(family: PickerModel['kind'], model: string): Promise<Outcome> {
  try {
    const res = await fetch(PICKER_URL, {
      method: 'POST',
      cache: 'no-store',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ family, model }),
    });
    const json = (await res.json().catch(() => null)) as {
      error?: string;
      model?: string;
      pr?: { url?: string; number?: number; reused?: boolean };
    } | null;
    if (!res.ok || !json?.pr?.url)
      return { kind: 'error', message: json?.error ?? `Pulse returned ${res.status}.` };
    return {
      kind: 'ok',
      url: json.pr.url,
      number: json.pr.number ?? 0,
      reused: json.pr.reused === true,
      model: json.model ?? model,
    };
  } catch {
    return { kind: 'error', message: 'Pulse did not answer. Reload the page before trying again.' };
  }
}

export function SubscriptionModelPicker({
  picker,
  onProposed,
}: {
  picker: PickerModel;
  onProposed?: (model: string) => void;
}) {
  const id = useId();
  const name = SPOKE_PROVIDER_NAMES[picker.kind];
  const [selected, setSelected] = useState<string>(picker.current ?? picker.options[0]?.id ?? '');
  const [busy, setBusy] = useState(false);
  const [outcome, setOutcome] = useState<Outcome | null>(null);
  const option = picker.options.find((o) => o.id === selected) ?? null;
  const canSubmit =
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    picker.enabled && Boolean(option) && option!.submittable && !option!.current && !busy;

  const submit = async () => {
    if (!option) return;
    setBusy(true);
    setOutcome(null);
    const r = await propose(picker.kind, option.id);
    setBusy(false);
    setOutcome(r);
    if (r.kind === 'ok') onProposed?.(r.model);
  };

  return (
    <div className="flex flex-col gap-1 text-sm" data-picker={picker.kind}>
      <label htmlFor={id} className="font-semibold">
        Default {name} model
      </label>
      {picker.enabled ? (
        <>
          <div className="flex flex-wrap items-center gap-2">
            <select
              id={id}
              className="touch-target rounded border border-brand-border bg-brand-surface px-2 py-1"
              value={selected}
              disabled={busy}
              onChange={(e) => {
                setSelected(e.target.value);
                setOutcome(null);
              }}
            >
              {picker.options.map((o) => (
                <option key={o.id} value={o.id} disabled={!o.submittable && !o.current}>
                  {optionLabel(o)}
                </option>
              ))}
            </select>
            <Button
              type="button"
              className="touch-target"
              disabled={!canSubmit}
              onClick={() => void submit()}
            >
              {busy ? 'Proposing…' : 'Propose change'}
            </Button>
          </div>
          {option && !option.submittable && !option.current ? (
            <p role="status" className="text-xs text-brand-ink-soft">
              {option.id.slice(option.id.indexOf('/') + 1)} is {option.reason}, so it cannot be
              chosen.
            </p>
          ) : null}
          <p className="text-xs text-brand-muted">
            Models come from your {name} subscription. A change is proposed for this workspace only,
            not for the hub. It takes effect once Brightwire approves it.
          </p>
        </>
      ) : (
        <>
          <select
            id={id}
            className="touch-target rounded border border-brand-border bg-brand-surface px-2 py-1"
            disabled
            aria-disabled="true"
            value=""
            onChange={() => {}}
          >
            <option value="">
              {picker.current
                ? `${picker.current.slice(picker.current.indexOf('/') + 1)} (current default)`
                : 'Unavailable'}
            </option>
          </select>
          <p role="status" className="text-xs text-brand-ink-soft">
            {picker.reason}
          </p>
        </>
      )}
      {outcome?.kind === 'ok' ? (
        <p role="status" className="text-xs">
          Change proposed{outcome.reused ? ' (updated the open proposal)' : ''}:{' '}
          <a href={outcome.url} target="_blank" rel="noopener noreferrer" className="underline">
            review request #{outcome.number}
          </a>
          . The default stays{' '}
          {picker.current ? picker.current.slice(picker.current.indexOf('/') + 1) : 'as it is'}{' '}
          until it is approved.
        </p>
      ) : null}
      {outcome?.kind === 'error' ? (
        <p role="alert" className="text-xs">
          {outcome.message}
        </p>
      ) : null}
    </div>
  );
}
