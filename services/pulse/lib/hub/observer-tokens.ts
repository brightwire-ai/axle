import {
  HUMAN_REQUIRED,
  type HubClientOptions,
  type HubWriteOptions,
  hubClient,
  hubWrite,
} from './control-api';

/**
 * Hub Pulse server client for read-only observer MCP tokens (`axo_...`).
 * Hub-realm hub-admin human token only — never uses the Pulse service token.
 */

export const OBSERVER_CONFIG_REPOS_SCOPES = [
  'fleet:read',
  'diagnostics:read',
  'releases:read',
  'repos:read',
] as const;

export const OBSERVER_DEFAULT_SCOPES = [
  'fleet:read',
  'tenants:read',
  'diagnostics:read',
  'audit:read',
  'releases:read',
  'requests:read',
  'repos:read',
  'llmproxy:read',
  'foundry:read',
] as const;

export const OBSERVER_OPT_IN_SCOPES = [
  'observer:logs',
  'secrets:read-meta',
  'observer:handoff',
  'testbed:verify',
] as const;

export const OBSERVER_TESTBED_WRITE_SCOPES = ['repos:workflow-dispatch', 'repos:write'] as const;

export const OBSERVER_ALLOWED_SCOPES: readonly string[] = [
  ...OBSERVER_DEFAULT_SCOPES,
  ...OBSERVER_OPT_IN_SCOPES,
  ...OBSERVER_TESTBED_WRITE_SCOPES,
];

export const OBSERVER_TTL_OPTIONS = [7, 30, 90] as const;
export const OBSERVER_TOKEN_ID_RE = /^[0-9a-f-]{8,64}$/i;

export interface ObserverTokenRow {
  id: string;
  label: string;
  role: string;
  scopes: string[];
  createdBy: string;
  createdAt: string;
  expiresAt: string | null;
  revokedAt: string | null;
  lastUsedAt: string | null;
}

export interface MintedObserverToken extends ObserverTokenRow {
  token: string;
}

export type ObserverTokensListResult =
  | {
      ok: true;
      enabled: true;
      handoffEnabled: boolean;
      deploymentTier: 'production' | 'testbed';
      testbedVerifyEnabled: boolean;
      allowWorkflowDispatch: boolean;
      allowRepoWrites: boolean;
      tokens: ObserverTokenRow[];
    }
  | {
      ok: true;
      enabled: false;
      handoffEnabled: false;
      deploymentTier: 'production';
      testbedVerifyEnabled: false;
      allowWorkflowDispatch: false;
      allowRepoWrites: false;
      tokens: [];
    }
  | { ok: false; status: number; notice: string };

export type ObserverTokenMintResult =
  | { ok: true; data: MintedObserverToken }
  | { ok: false; status: number; notice: string };

export type ObserverTokenRevokeResult =
  | { ok: true; data: { id: string; revoked: true; revokedAt: string | null } }
  | { ok: false; status: number; notice: string };

function normalizeRow(raw: unknown): ObserverTokenRow | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.id !== 'string' || !r.id) return null;
  return {
    id: r.id,
    label: typeof r.label === 'string' ? r.label : '',
    role: typeof r.role === 'string' ? r.role : 'hub-observer',
    scopes: Array.isArray(r.scopes)
      ? r.scopes.filter((s): s is string => typeof s === 'string')
      : [],
    createdBy: typeof r.createdBy === 'string' ? r.createdBy : '',
    createdAt: typeof r.createdAt === 'string' ? r.createdAt : '',
    expiresAt: typeof r.expiresAt === 'string' ? r.expiresAt : null,
    revokedAt: typeof r.revokedAt === 'string' ? r.revokedAt : null,
    lastUsedAt: typeof r.lastUsedAt === 'string' ? r.lastUsedAt : null,
  };
}

export async function listObserverTokens(
  opts: HubClientOptions,
): Promise<ObserverTokensListResult> {
  if (!opts.humanToken) return { ok: false, status: 401, notice: HUMAN_REQUIRED };
  const r = await hubClient({ ...opts, token: '' }).read<{
    tokens?: unknown;
    handoffEnabled?: unknown;
    deploymentTier?: unknown;
    testbedVerifyEnabled?: unknown;
    allowWorkflowDispatch?: unknown;
    allowRepoWrites?: unknown;
  }>('/api/observer-tokens');
  if (!r.ok) {
    if (r.status === 404) {
      return {
        ok: true,
        enabled: false,
        handoffEnabled: false,
        deploymentTier: 'production',
        testbedVerifyEnabled: false,
        allowWorkflowDispatch: false,
        allowRepoWrites: false,
        tokens: [],
      };
    }
    return r;
  }
  const list = Array.isArray(r.data?.tokens) ? r.data.tokens : [];
  const tokens = list.map(normalizeRow).filter((x): x is ObserverTokenRow => x !== null);
  return {
    ok: true,
    enabled: true,
    handoffEnabled: r.data?.handoffEnabled === true,
    deploymentTier: r.data?.deploymentTier === 'testbed' ? 'testbed' : 'production',
    testbedVerifyEnabled: r.data?.testbedVerifyEnabled === true,
    allowWorkflowDispatch: r.data?.allowWorkflowDispatch === true,
    allowRepoWrites: r.data?.allowRepoWrites === true,
    tokens,
  };
}

export async function mintObserverToken(
  opts: HubWriteOptions,
  raw: { label?: unknown; expiresInDays?: unknown; scopes?: unknown },
): Promise<ObserverTokenMintResult> {
  if (!opts.humanToken) return { ok: false, status: 401, notice: HUMAN_REQUIRED };
  const label = typeof raw.label === 'string' ? raw.label.trim() : '';
  if (!label || label.length > 80) {
    return { ok: false, status: 400, notice: 'Label is required (1–80 characters).' };
  }
  const expiresInDays =
    raw.expiresInDays === undefined || raw.expiresInDays === null ? 30 : Number(raw.expiresInDays);
  if (!Number.isInteger(expiresInDays) || expiresInDays < 1 || expiresInDays > 90) {
    return { ok: false, status: 400, notice: 'Expiry must be an integer from 1 to 90 days.' };
  }
  let scopes: string[] | undefined;
  if (raw.scopes !== undefined) {
    if (!Array.isArray(raw.scopes)) {
      return { ok: false, status: 400, notice: 'Scopes must be a list.' };
    }
    const clean: string[] = [];
    for (const s of raw.scopes) {
      if (typeof s !== 'string' || !OBSERVER_ALLOWED_SCOPES.includes(s)) {
        return {
          ok: false,
          status: 400,
          notice: `Scope "${String(s)}" is not permitted on an observer token.`,
        };
      }
      if (!clean.includes(s)) clean.push(s);
    }
    if (!clean.length) {
      return { ok: false, status: 400, notice: 'Select at least one scope.' };
    }
    scopes = clean;
  }
  const r = await hubWrite<Record<string, unknown>>(opts, '/api/observer-tokens', {
    label,
    expiresInDays,
    ...(scopes ? { scopes } : {}),
  });
  if (!r.ok) {
    if (r.status === 404) {
      return {
        ok: false,
        status: 404,
        notice: 'Read-only observer MCP tokens are disabled on this hub.',
      };
    }
    return { ok: false, status: r.status, notice: r.error || r.notice };
  }
  const row = normalizeRow(r.data);
  const token = typeof r.data?.token === 'string' ? r.data.token : '';
  if (!row || !token) {
    return {
      ok: false,
      status: 502,
      notice: 'The Control API returned a malformed observer token response.',
    };
  }
  return { ok: true, data: { ...row, token } };
}

export async function revokeObserverToken(
  opts: HubWriteOptions,
  id: string,
): Promise<ObserverTokenRevokeResult> {
  if (!opts.humanToken) return { ok: false, status: 401, notice: HUMAN_REQUIRED };
  if (!OBSERVER_TOKEN_ID_RE.test(id)) {
    return { ok: false, status: 404, notice: 'Unknown observer token.' };
  }
  const r = await hubWrite<Record<string, unknown>>(
    opts,
    `/api/observer-tokens/${encodeURIComponent(id)}/revoke`,
    {},
  );
  if (!r.ok) {
    if (r.status === 404) {
      return { ok: false, status: 404, notice: 'Token not found or already revoked.' };
    }
    return { ok: false, status: r.status, notice: r.error || r.notice };
  }
  return {
    ok: true,
    data: {
      id,
      revoked: true,
      revokedAt: typeof r.data?.revokedAt === 'string' ? r.data.revokedAt : null,
    },
  };
}
