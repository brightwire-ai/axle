'use client';

import { useEffect, useState } from 'react';
import { ROLE_MODEL_IDS } from '@/lib/model-auth';

export interface RoleModelOption {
  id: string;
  family: string;
}

const LABELS: Record<(typeof ROLE_MODEL_IDS)[number], string> = {
  main: 'Main',
  reviewer: 'Reviewer',
  engineering: 'Engineering',
  coding: 'Coding',
};

/**
 * Per-role Inherit or a subscription model this gateway can serve.
 * Options come from the caller. This control does not invent model names.
 */
export function RoleModelChoices({
  slug,
  canSave,
  roleModels,
  options,
  unavailableRoleModels,
  onSave,
}: {
  slug: string;
  canSave: boolean;
  roleModels: Record<string, string>;
  /** When omitted, an admin loads the gateway's own list. Tests pass the list. */
  options?: RoleModelOption[];
  /** Roles whose saved pin is not currently offered. Viewers receive this from the page. */
  unavailableRoleModels?: string[];
  onSave?: (role: string, model: string) => Promise<{ error?: string } | undefined>;
}) {
  const [current, setCurrent] = useState(roleModels);
  const [draft, setDraft] = useState<Record<string, string>>(() =>
    Object.fromEntries(ROLE_MODEL_IDS.map((role) => [role, roleModels[role] ?? 'inherit'])),
  );
  const [loaded, setLoaded] = useState<RoleModelOption[] | null>(options ?? null);
  const [ready, setReady] = useState(Boolean(options) || !canSave);
  const [notice, setNotice] = useState('');

  useEffect(() => {
    if (options || !canSave) return;
    let stop = false;
    void fetch(`/api/hub/model-auth/role-models?${new URLSearchParams({ slug })}`, {
      cache: 'no-store',
    })
      .then(async (res) => {
        const json = (await res.json().catch(() => null)) as {
          error?: string;
          options?: RoleModelOption[];
          roleModels?: Record<string, string>;
        } | null;
        if (stop) return;
        if (!res.ok) {
          setNotice(json?.error || 'Could not load role models.');
          return;
        }
        if (Array.isArray(json?.options)) setLoaded(json.options);
        else setLoaded([]);
        if (json?.roleModels && typeof json.roleModels === 'object') {
          setCurrent(json.roleModels);
          setDraft(
            Object.fromEntries(
              ROLE_MODEL_IDS.map((role) => [role, json.roleModels?.[role] ?? 'inherit']),
            ),
          );
        }
        setReady(true);
      })
      .catch(() => {
        if (stop) return;
        setNotice('Could not load role models.');
      });
    return () => {
      stop = true;
    };
  }, [slug, canSave, options]);

  const offered = (loaded ?? []).filter((opt) => /^(?:xai|openai)\//.test(opt.id));
  const canEdit = canSave && ready;

  async function save(role: string) {
    if (!canEdit) return;
    const model = draft[role] ?? 'inherit';
    if (model !== 'inherit' && !offered.some((opt) => opt.id === model)) return;
    setNotice('');
    if (!onSave) {
      try {
        const res = await fetch('/api/hub/model-auth/role-models', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ slug, role, model }),
        });
        const json = (await res.json().catch(() => null)) as { error?: string } | null;
        if (!res.ok) {
          setNotice(json?.error ?? 'Could not save the role model.');
          return;
        }
      } catch {
        setNotice('Could not save the role model.');
        return;
      }
    } else {
      const result = await onSave(role, model);
      if (result?.error) {
        setNotice(result.error);
        return;
      }
    }
    setCurrent((prev) => {
      const next = { ...prev };
      if (model === 'inherit') delete next[role];
      else next[role] = model;
      return next;
    });
  }

  return (
    <div data-role-models={slug} className="space-y-2 text-xs text-brand-ink-soft">
      <p>
        Role models. Inherit uses the subscription default. Only models this gateway can serve are
        listed.
      </p>
      {canSave && !ready ? (
        notice ? (
          <p role="alert" className="text-xs">
            {notice}
          </p>
        ) : (
          <p>Loading role models.</p>
        )
      ) : (
        <>
          {ROLE_MODEL_IDS.map((role) => {
            const selected = draft[role] ?? 'inherit';
            const saved = current[role] ? current[role] : 'inherit';
            const savedUnavailable =
              saved !== 'inherit' &&
              (unavailableRoleModels?.includes(role) ||
                (loaded != null && !offered.some((opt) => opt.id === saved)));
            const unavailable =
              selected !== 'inherit' &&
              /^(?:xai|openai)\//.test(selected) &&
              !offered.some((opt) => opt.id === selected);
            const selectId = `${slug}-${role}-model`;
            return (
              <div key={role} className="flex flex-wrap items-center gap-2" data-role-model={role}>
                {canSave ? (
                  <label htmlFor={selectId} className="w-28">
                    {LABELS[role]}
                  </label>
                ) : (
                  <span className="w-28">{LABELS[role]}</span>
                )}
                {canSave ? (
                  <>
                    <select
                      id={selectId}
                      aria-label={`${LABELS[role]} model`}
                      disabled={!canEdit}
                      value={
                        selected === 'inherit' ||
                        unavailable ||
                        offered.some((opt) => opt.id === selected)
                          ? selected
                          : 'inherit'
                      }
                      onChange={(event) =>
                        setDraft((prev) => ({ ...prev, [role]: event.target.value }))
                      }
                    >
                      <option value="inherit">Inherit</option>
                      {unavailable ? (
                        <option value={selected}>{selected} (unavailable)</option>
                      ) : null}
                      {offered.map((opt) => (
                        <option key={opt.id} value={opt.id}>
                          {opt.id}
                        </option>
                      ))}
                    </select>
                    <button
                      type="button"
                      disabled={!canEdit || unavailable}
                      onClick={() => void save(role)}
                    >
                      Save
                    </button>
                  </>
                ) : (
                  <span>
                    {saved === 'inherit'
                      ? 'Inherit'
                      : savedUnavailable
                        ? `${saved} (unavailable)`
                        : saved}
                  </span>
                )}
              </div>
            );
          })}
          {notice ? (
            <p role="alert" className="text-xs">
              {notice}
            </p>
          ) : null}
        </>
      )}
    </div>
  );
}
