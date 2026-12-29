import {
  type HubClientOptions,
  type HubResult,
  type HubWriteOptions,
  type HubWriteResult,
  hubClient,
  hubWrite,
} from './control-api';

/**
 * Hub Pulse client for per-deployment Hub Admin Assistant setup & Needs Admin Auto mode (#2405).
 * Server-side only; human hub-admin token only (`human-only`).
 */

export const AUTO_MODE_OFF_EXPLANATION =
  'Surface the decision to the admin and wait for explicit approval. Entering Needs Admin alone never triggers an assistant response or disposition.';

export const AUTO_MODE_ON_EXPLANATION =
  'The assistant reviews evidence, responds to routine items within its existing authority, records the outcome on the relevant ticket or card, and tells the admin what it did. If evidence or authority is missing, leave the item pending and identify the decision needed.';

export const AUTO_MODE_PERMISSIONS_NOTE =
  'Toggling Auto mode grants no additional permissions. Protected actions, tenant exclusions, and human-only approval rules remain enforced server-side.';

export type AssistantSettingsSurface = 'pulse-support' | 'pulse-admin';

export const ASSISTANT_SETTINGS_SURFACES: readonly AssistantSettingsSurface[] = [
  'pulse-support',
  'pulse-admin',
] as const;

export const DEFAULT_AUTO_MODE_GUARDRAILS: readonly string[] = [
  'Merges and production rollouts',
  'Secret writes and credential changes',
  'Policy and access expansions',
  'Destructive or human-only actions',
];

export interface AssistantSettingsBehavior {
  off: string;
  on: string;
  permissionsNote: string;
  guardrails?: string[];
  protectedCategories?: string[];
}

export type AssistantSettingsSource = 'default' | 'stored' | 'legacy-config';

export interface HubAssistantSettings {
  deploymentId: string;
  needsAdminAutoMode: boolean;
  effectiveMode: 'on' | 'off';
  configured: boolean;
  source: AssistantSettingsSource;
  defaultMode: 'off' | 'on';
  updatedBy: string | null;
  updatedAt: string | null;
  behavior: AssistantSettingsBehavior;
}

function normalizeSource(raw: unknown, configured: boolean): AssistantSettingsSource {
  if (raw === 'stored' || raw === 'persisted') return 'stored';
  if (raw === 'legacy-config') return 'legacy-config';
  if (raw === 'default') return 'default';
  return configured ? 'stored' : 'default';
}

function normalizeStringList(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const cleaned = raw
    .map((v) => {
      if (typeof v === 'string') return v;
      if (v && typeof v === 'object' && !Array.isArray(v)) {
        const obj = v as Record<string, unknown>;
        if (typeof obj.summary === 'string') return obj.summary;
        if (typeof obj.label === 'string') return obj.label;
      }
      return '';
    })
    .map((v) => v.replace(/\s+/g, ' ').trim().slice(0, 140))
    .filter(Boolean);
  return cleaned.length > 0 ? cleaned.slice(0, 20) : undefined;
}

function normalizeSettings(raw: unknown): HubAssistantSettings | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (typeof obj.needsAdminAutoMode !== 'boolean') return null;
  const behaviorRaw =
    obj.behavior && typeof obj.behavior === 'object' && !Array.isArray(obj.behavior)
      ? (obj.behavior as Record<string, unknown>)
      : {};
  const needsAdminAutoMode = obj.needsAdminAutoMode;
  const configured = Boolean(obj.configured);
  const source = normalizeSource(obj.source, configured);
  const guardrails = normalizeStringList(behaviorRaw.guardrails);
  const protectedCategories = normalizeStringList(behaviorRaw.protectedCategories);
  return {
    deploymentId: String(obj.deploymentId || 'hub'),
    needsAdminAutoMode,
    effectiveMode: needsAdminAutoMode ? 'on' : 'off',
    configured: configured || source !== 'default',
    source,
    defaultMode: obj.defaultMode === 'on' ? 'on' : 'off',
    updatedBy: typeof obj.updatedBy === 'string' && obj.updatedBy ? obj.updatedBy : null,
    updatedAt: typeof obj.updatedAt === 'string' && obj.updatedAt ? obj.updatedAt : null,
    behavior: {
      off:
        typeof behaviorRaw.off === 'string' && behaviorRaw.off
          ? behaviorRaw.off
          : AUTO_MODE_OFF_EXPLANATION,
      on:
        typeof behaviorRaw.on === 'string' && behaviorRaw.on
          ? behaviorRaw.on
          : AUTO_MODE_ON_EXPLANATION,
      permissionsNote:
        typeof behaviorRaw.permissionsNote === 'string' && behaviorRaw.permissionsNote
          ? behaviorRaw.permissionsNote
          : AUTO_MODE_PERMISSIONS_NOTE,
      ...(guardrails ? { guardrails } : {}),
      ...(protectedCategories ? { protectedCategories } : {}),
    },
  };
}

export async function loadAssistantSettings(
  opts: HubClientOptions = {},
): Promise<HubResult<HubAssistantSettings>> {
  const client = hubClient(opts);
  const res = await client.read<unknown>('/api/hub/admin/assistant/settings');
  if (!res.ok) return res;
  const parsed = normalizeSettings(res.data);
  if (!parsed) {
    return {
      ok: false,
      status: 502,
      notice: 'Hub Admin Assistant settings response was malformed.',
    };
  }
  return { ok: true, data: parsed };
}

export async function updateAssistantSettings(
  opts: HubWriteOptions,
  input: { needsAdminAutoMode: boolean; surface?: AssistantSettingsSurface },
): Promise<HubWriteResult<HubAssistantSettings>> {
  const payload: Record<string, unknown> = {
    needsAdminAutoMode: Boolean(input.needsAdminAutoMode),
  };
  if (input.surface && ASSISTANT_SETTINGS_SURFACES.includes(input.surface)) {
    payload.surface = input.surface;
  }
  const res = await hubWrite<unknown>(
    { ...opts, method: 'PUT' },
    '/api/hub/admin/assistant/settings',
    payload,
  );
  if (!res.ok) return res;
  const parsed = normalizeSettings(res.data);
  if (!parsed) {
    return {
      ok: false,
      status: 502,
      notice: 'Hub Admin Assistant settings response was malformed.',
    };
  }
  return { ok: true, data: parsed };
}
