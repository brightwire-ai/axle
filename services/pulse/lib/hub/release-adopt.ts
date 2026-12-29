import { HUMAN_REQUIRED, hubClient, hubWrite } from './control-api';

/**
 * Server-confirmed 1-click release adoption, merge, and Auto-update policy helpers for Hub Pulse Admin (/admin/releases).
 * Mirrors `lib/hub/secret-entry.ts`:
 *   preview  POST /api/confirmations {action: "release.adopt" | "release.merge" | "release.auto-update.set", ...}
 *   confirm  POST /api/confirmations/:id/accept -> POST /api/hub/releases/{adopt|merge|auto-update}
 *
 * Every call uses `hubWrite` / `hubClient` with human hub-admin OIDC token only; MFA enforced on Control API.
 */

export const RELEASE_ADOPT_ACTION = 'release.adopt';
export const RELEASE_MERGE_ACTION = 'release.merge';
export const RELEASE_AUTO_UPDATE_ACTION = 'release.auto-update.set';

export type AutoUpdateMode = 'off' | 'tagged' | 'main';

export interface ReleaseAutoUpdatePolicy {
  mode: AutoUpdateMode;
  autoMerge: boolean;
  deploymentTier: 'production' | 'testbed';
  allowedModes: AutoUpdateMode[];
  configured: boolean;
  updatedBy: string;
  updatedAt: string | null;
  lastCheckedAt: string | null;
  lastCheckOutcome: string;
  lastAdoptedVersion: string | null;
  lastAdoptedAt: string | null;
  lastAdoptRunUrl: string | null;
  lastAdoptPrNumber: number | null;
  lastAdoptPrUrl: string | null;
  lastError: string;
  dispatchPermitVersion: string;
  dispatchPermittedAtSave: boolean;
  needsReconfirm: boolean;
}

export interface AutoUpdatePreview {
  mode: AutoUpdateMode;
  autoMerge: boolean;
  previousMode: AutoUpdateMode;
  previousAutoMerge: boolean;
  deploymentTier: 'production' | 'testbed';
  effect: string;
  auditEvent: string;
  confirmationId: string;
  expiresAt: number;
}

const CONFIRMATION_ID_RE = /^cnf_[0-9a-f]{32}$/;
const VERSION_RE = /^(?:0\.0\.0-dev\.[0-9]{14}|v?[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?)$/;
const DIGEST_RE = /^sha256:[0-9a-f]{64}$/i;
const SHA_RE = /^[0-9a-f]{40}$/i;
const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

export interface ReleaseActionOptions {
  humanToken: string | null | undefined;
  baseUrl?: string;
  fetchImpl?: typeof fetch;
}

export type ReleaseActionResult<T> =
  | { ok: true; data: T }
  | { ok: false; status: number; notice: string; reauth?: boolean };

export interface AdoptPreview {
  repo: string;
  workflow: string;
  ref: string;
  version: string;
  digest: string | null;
  downgrade: boolean;
  effect: string;
  auditEvent: string;
  confirmationId: string;
  expiresAt: number;
}

export interface AdoptOutcome {
  repo: string;
  workflow: string;
  ref: string;
  version: string;
  digest: string | null;
  downgrade: boolean;
  runId: string | null;
  url: string | null;
  dispatchedAt: string | null;
}

export interface MergePreview {
  repo: string;
  number: number;
  sha: string;
  title: string;
  headRef: string;
  baseRef: string;
  draft: boolean;
  url: string | null;
  effect: string;
  auditEvent: string;
  confirmationId: string;
  expiresAt: number;
}

export interface MergeOutcome {
  repo: string;
  number: number;
  sha: string;
  merged: boolean;
  queued: boolean;
  url: string | null;
  mergeClass: string | null;
}

const str = (v: unknown) => (typeof v === 'string' ? v : null);
const reauth = (status: number) => status === 401;

export function validateVersion(raw: unknown): string | null {
  const s = typeof raw === 'string' ? raw.trim() : '';
  if (!s || /^(main|latest|edge|HEAD)$/i.test(s)) return null;
  return VERSION_RE.test(s) ? s : null;
}

export function validateDigest(raw: unknown): string | null | undefined {
  if (raw === undefined || raw === null || raw === '') return null;
  if (typeof raw !== 'string') return undefined;
  const s = raw.trim().toLowerCase();
  return DIGEST_RE.test(s) ? s : undefined;
}

export function validateOptionalRepo(raw: unknown): string | null | undefined {
  if (raw === undefined || raw === null || raw === '') return null;
  if (typeof raw !== 'string') return undefined;
  const s = raw.trim();
  return REPO_RE.test(s) ? s : undefined;
}

export async function previewReleaseAdopt(
  opts: ReleaseActionOptions,
  input: { repo?: string | null; version: string; digest?: string | null; downgrade?: boolean },
): Promise<ReleaseActionResult<AdoptPreview>> {
  const version = validateVersion(input.version);
  if (!version) {
    return {
      ok: false,
      status: 400,
      notice: 'Version must be a concrete release (vX.Y.Z or 0.0.0-dev.<timestamp>).',
    };
  }
  const digest = validateDigest(input.digest);
  if (digest === undefined) {
    return { ok: false, status: 400, notice: 'Digest must be sha256:<64 hex>.' };
  }
  const repo = validateOptionalRepo(input.repo);
  if (repo === undefined) {
    return { ok: false, status: 400, notice: 'Repository must be owner/name.' };
  }
  if (!opts.humanToken) return { ok: false, status: 401, notice: HUMAN_REQUIRED, reauth: true };

  const r = await hubWrite<{
    id?: unknown;
    expiresAt?: unknown;
    preview?: Record<string, unknown>;
  }>(opts, '/api/confirmations', {
    action: RELEASE_ADOPT_ACTION,
    ...(repo ? { repo } : {}),
    version,
    ...(digest ? { digest } : {}),
    downgrade: input.downgrade === true,
  });
  if (!r.ok) {
    return {
      ok: false,
      status: r.status,
      notice: r.notice,
      ...(reauth(r.status) ? { reauth: true } : {}),
    };
  }
  const confirmationId = str(r.data.id) ?? '';
  if (!CONFIRMATION_ID_RE.test(confirmationId)) {
    return {
      ok: false,
      status: 502,
      notice: 'The Control API answered without a confirmation id.',
    };
  }
  const p = r.data.preview ?? {};
  const resolvedRepo = str(p.repo);
  const resolvedWorkflow = str(p.workflow);
  if (!resolvedRepo || !resolvedWorkflow || p.version !== version) {
    return {
      ok: false,
      status: 502,
      notice: 'The Control API answered without a valid adoption preview.',
    };
  }
  return {
    ok: true,
    data: {
      repo: resolvedRepo,
      workflow: resolvedWorkflow,
      ref: str(p.ref) ?? 'main',
      version,
      digest: str(p.digest),
      downgrade: p.downgrade === true,
      effect: (str(p.effect) ?? '').slice(0, 400),
      auditEvent: str(p.auditEvent) ?? 'repo.write',
      confirmationId,
      expiresAt: typeof r.data.expiresAt === 'number' ? r.data.expiresAt : Date.now() + 5 * 60_000,
    },
  };
}

export async function confirmReleaseAdopt(
  opts: ReleaseActionOptions,
  input: {
    confirmationId: string;
    repo?: string | null;
    version: string;
    digest?: string | null;
    downgrade?: boolean;
  },
): Promise<ReleaseActionResult<AdoptOutcome>> {
  if (!CONFIRMATION_ID_RE.test(input.confirmationId)) {
    return { ok: false, status: 400, notice: 'Confirmation is missing or malformed. Start again.' };
  }
  const version = validateVersion(input.version);
  if (!version) {
    return { ok: false, status: 400, notice: 'Version must be a concrete release version.' };
  }
  const digest = validateDigest(input.digest);
  if (digest === undefined) {
    return { ok: false, status: 400, notice: 'Digest must be sha256:<64 hex>.' };
  }
  const repo = validateOptionalRepo(input.repo);
  if (repo === undefined) {
    return { ok: false, status: 400, notice: 'Repository must be owner/name.' };
  }
  if (!opts.humanToken) return { ok: false, status: 401, notice: HUMAN_REQUIRED, reauth: true };

  const accept = await hubWrite<{ confirmed?: unknown }>(
    opts,
    `/api/confirmations/${encodeURIComponent(input.confirmationId)}/accept`,
    {},
  );
  if (!accept.ok) {
    return {
      ok: false,
      status: accept.status,
      notice: accept.notice,
      ...(reauth(accept.status) ? { reauth: true } : {}),
    };
  }

  const r = await hubWrite<Record<string, unknown>>(opts, '/api/hub/releases/adopt', {
    confirmationId: input.confirmationId,
    ...(repo ? { repo } : {}),
    version,
    ...(digest ? { digest } : {}),
    downgrade: input.downgrade === true,
  });
  if (!r.ok) {
    return {
      ok: false,
      status: r.status,
      notice: r.notice,
      ...(reauth(r.status) ? { reauth: true } : {}),
    };
  }
  return {
    ok: true,
    data: {
      repo: str(r.data.repo) ?? repo ?? '',
      workflow: str(r.data.workflow) ?? 'adopt-release.yml',
      ref: str(r.data.ref) ?? 'main',
      version: str(r.data.version) ?? version,
      digest: str(r.data.digest),
      downgrade: r.data.downgrade === true,
      runId: r.data.runId != null ? String(r.data.runId) : null,
      url: str(r.data.url),
      dispatchedAt: str(r.data.dispatchedAt),
    },
  };
}

export async function previewReleaseMerge(
  opts: ReleaseActionOptions,
  input: { repo?: string | null; number: number; sha: string },
): Promise<ReleaseActionResult<MergePreview>> {
  const num = Number(input.number);
  if (!Number.isInteger(num) || num <= 0) {
    return { ok: false, status: 400, notice: 'Pull request number must be a positive integer.' };
  }
  const sha = typeof input.sha === 'string' ? input.sha.trim().toLowerCase() : '';
  if (!SHA_RE.test(sha)) {
    return { ok: false, status: 400, notice: 'Pull request head SHA must be 40 hex characters.' };
  }
  const repo = validateOptionalRepo(input.repo);
  if (repo === undefined) {
    return { ok: false, status: 400, notice: 'Repository must be owner/name.' };
  }
  if (!opts.humanToken) return { ok: false, status: 401, notice: HUMAN_REQUIRED, reauth: true };

  const r = await hubWrite<{
    id?: unknown;
    expiresAt?: unknown;
    preview?: Record<string, unknown>;
  }>(opts, '/api/confirmations', {
    action: RELEASE_MERGE_ACTION,
    ...(repo ? { repo } : {}),
    number: num,
    sha,
  });
  if (!r.ok) {
    return {
      ok: false,
      status: r.status,
      notice: r.notice,
      ...(reauth(r.status) ? { reauth: true } : {}),
    };
  }
  const confirmationId = str(r.data.id) ?? '';
  if (!CONFIRMATION_ID_RE.test(confirmationId)) {
    return {
      ok: false,
      status: 502,
      notice: 'The Control API answered without a confirmation id.',
    };
  }
  const p = r.data.preview ?? {};
  const resolvedRepo = str(p.repo);
  if (!resolvedRepo || p.number !== num || str(p.sha)?.toLowerCase() !== sha) {
    return {
      ok: false,
      status: 502,
      notice: 'The Control API answered without a valid merge preview.',
    };
  }
  return {
    ok: true,
    data: {
      repo: resolvedRepo,
      number: num,
      sha,
      title: str(p.title) ?? '',
      headRef: str(p.headRef) ?? '',
      baseRef: str(p.baseRef) ?? 'main',
      draft: p.draft === true,
      url: str(p.url),
      effect: (str(p.effect) ?? '').slice(0, 400),
      auditEvent: str(p.auditEvent) ?? 'repo.write',
      confirmationId,
      expiresAt: typeof r.data.expiresAt === 'number' ? r.data.expiresAt : Date.now() + 5 * 60_000,
    },
  };
}

export async function confirmReleaseMerge(
  opts: ReleaseActionOptions,
  input: { confirmationId: string; repo?: string | null; number: number; sha: string },
): Promise<ReleaseActionResult<MergeOutcome>> {
  if (!CONFIRMATION_ID_RE.test(input.confirmationId)) {
    return { ok: false, status: 400, notice: 'Confirmation is missing or malformed. Start again.' };
  }
  const num = Number(input.number);
  if (!Number.isInteger(num) || num <= 0) {
    return { ok: false, status: 400, notice: 'Pull request number must be a positive integer.' };
  }
  const sha = typeof input.sha === 'string' ? input.sha.trim().toLowerCase() : '';
  if (!SHA_RE.test(sha)) {
    return { ok: false, status: 400, notice: 'Pull request head SHA must be 40 hex characters.' };
  }
  const repo = validateOptionalRepo(input.repo);
  if (repo === undefined) {
    return { ok: false, status: 400, notice: 'Repository must be owner/name.' };
  }
  if (!opts.humanToken) return { ok: false, status: 401, notice: HUMAN_REQUIRED, reauth: true };

  const accept = await hubWrite<{ confirmed?: unknown }>(
    opts,
    `/api/confirmations/${encodeURIComponent(input.confirmationId)}/accept`,
    {},
  );
  if (!accept.ok) {
    return {
      ok: false,
      status: accept.status,
      notice: accept.notice,
      ...(reauth(accept.status) ? { reauth: true } : {}),
    };
  }

  const r = await hubWrite<Record<string, unknown>>(opts, '/api/hub/releases/merge', {
    confirmationId: input.confirmationId,
    ...(repo ? { repo } : {}),
    number: num,
    sha,
  });
  if (!r.ok) {
    return {
      ok: false,
      status: r.status,
      notice: r.notice,
      ...(reauth(r.status) ? { reauth: true } : {}),
    };
  }
  return {
    ok: true,
    data: {
      repo: str(r.data.repo) ?? repo ?? '',
      number: typeof r.data.number === 'number' ? r.data.number : num,
      sha: str(r.data.sha) ?? sha,
      merged: r.data.merged === true,
      queued: r.data.queued === true,
      url: str(r.data.url),
      mergeClass: str(r.data.mergeClass),
    },
  };
}

const AUTO_UPDATE_MODES: readonly AutoUpdateMode[] = ['off', 'tagged', 'main'];

export function validateAutoUpdateMode(raw: unknown): AutoUpdateMode | null {
  const s = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  return AUTO_UPDATE_MODES.includes(s as AutoUpdateMode) ? (s as AutoUpdateMode) : null;
}

export function normalizeAutoUpdatePolicy(raw: unknown): ReleaseAutoUpdatePolicy | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const mode = validateAutoUpdateMode(r.mode);
  if (!mode) return null;
  const deploymentTier = r.deploymentTier === 'testbed' ? 'testbed' : 'production';
  const allowedModes = Array.isArray(r.allowedModes)
    ? r.allowedModes
        .map((m) => validateAutoUpdateMode(m))
        .filter((m): m is AutoUpdateMode => m !== null)
    : deploymentTier === 'testbed'
      ? (['off', 'tagged', 'main'] as AutoUpdateMode[])
      : (['off', 'tagged'] as AutoUpdateMode[]);
  return {
    mode,
    autoMerge: mode === 'off' ? false : r.autoMerge === true,
    deploymentTier,
    allowedModes,
    configured: r.configured === true,
    updatedBy: str(r.updatedBy) ?? '',
    updatedAt: str(r.updatedAt),
    lastCheckedAt: str(r.lastCheckedAt),
    lastCheckOutcome: str(r.lastCheckOutcome) ?? '',
    lastAdoptedVersion: str(r.lastAdoptedVersion),
    lastAdoptedAt: str(r.lastAdoptedAt),
    lastAdoptRunUrl: str(r.lastAdoptRunUrl),
    lastAdoptPrNumber:
      typeof r.lastAdoptPrNumber === 'number' && Number.isInteger(r.lastAdoptPrNumber)
        ? r.lastAdoptPrNumber
        : null,
    lastAdoptPrUrl: str(r.lastAdoptPrUrl),
    lastError: str(r.lastError) ?? '',
    dispatchPermitVersion: str(r.dispatchPermitVersion) ?? '',
    dispatchPermittedAtSave: r.dispatchPermittedAtSave === true,
    needsReconfirm:
      mode !== 'off' &&
      (r.needsReconfirm === true ||
        (str(r.dispatchPermitVersion) ?? '') !== '1' ||
        r.dispatchPermittedAtSave !== true),
  };
}

export async function readReleaseAutoUpdate(
  opts: ReleaseActionOptions,
): Promise<ReleaseActionResult<ReleaseAutoUpdatePolicy>> {
  if (!opts.humanToken) return { ok: false, status: 401, notice: HUMAN_REQUIRED, reauth: true };
  const client = hubClient({
    baseUrl: opts.baseUrl,
    humanToken: opts.humanToken,
    fetchImpl: opts.fetchImpl,
  });
  const r = await client.read<unknown>('/api/hub/releases/auto-update', {
    scope: 'releases:adopt',
  });
  if (!r.ok) {
    return {
      ok: false,
      status: r.status,
      notice: r.notice,
      ...(reauth(r.status) ? { reauth: true } : {}),
    };
  }
  const policy = normalizeAutoUpdatePolicy(r.data);
  if (!policy) {
    return {
      ok: false,
      status: 502,
      notice: 'The Control API answered with a malformed auto-update policy.',
    };
  }
  return { ok: true, data: policy };
}

export async function previewReleaseAutoUpdate(
  opts: ReleaseActionOptions,
  input: { mode: string; autoMerge?: boolean },
): Promise<ReleaseActionResult<AutoUpdatePreview>> {
  const mode = validateAutoUpdateMode(input.mode);
  if (!mode) {
    return { ok: false, status: 400, notice: 'Mode must be off, tagged, or main.' };
  }
  const autoMerge = input.autoMerge === true;
  if (mode === 'off' && autoMerge) {
    return { ok: false, status: 400, notice: 'Auto-merge requires mode to be tagged or main.' };
  }
  if (!opts.humanToken) return { ok: false, status: 401, notice: HUMAN_REQUIRED, reauth: true };

  const r = await hubWrite<{
    id?: unknown;
    expiresAt?: unknown;
    preview?: Record<string, unknown>;
  }>(opts, '/api/confirmations', {
    action: RELEASE_AUTO_UPDATE_ACTION,
    mode,
    autoMerge,
  });
  if (!r.ok) {
    return {
      ok: false,
      status: r.status,
      notice: r.notice,
      ...(reauth(r.status) ? { reauth: true } : {}),
    };
  }
  const confirmationId = str(r.data.id) ?? '';
  if (!CONFIRMATION_ID_RE.test(confirmationId)) {
    return {
      ok: false,
      status: 502,
      notice: 'The Control API answered without a confirmation id.',
    };
  }
  const p = r.data.preview ?? {};
  const resolvedMode = validateAutoUpdateMode(p.mode);
  if (!resolvedMode || resolvedMode !== mode) {
    return {
      ok: false,
      status: 502,
      notice: 'The Control API answered without a valid auto-update preview.',
    };
  }
  return {
    ok: true,
    data: {
      mode: resolvedMode,
      autoMerge: p.autoMerge === true,
      previousMode: validateAutoUpdateMode(p.previousMode) ?? 'off',
      previousAutoMerge: p.previousAutoMerge === true,
      deploymentTier: p.deploymentTier === 'testbed' ? 'testbed' : 'production',
      effect: (str(p.effect) ?? '').slice(0, 400),
      auditEvent: str(p.auditEvent) ?? 'release.auto-update.updated',
      confirmationId,
      expiresAt: typeof r.data.expiresAt === 'number' ? r.data.expiresAt : Date.now() + 5 * 60_000,
    },
  };
}

export async function confirmReleaseAutoUpdate(
  opts: ReleaseActionOptions,
  input: { confirmationId: string; mode: string; autoMerge?: boolean },
): Promise<ReleaseActionResult<ReleaseAutoUpdatePolicy>> {
  if (!CONFIRMATION_ID_RE.test(input.confirmationId)) {
    return { ok: false, status: 400, notice: 'Confirmation is missing or malformed. Start again.' };
  }
  const mode = validateAutoUpdateMode(input.mode);
  if (!mode) {
    return { ok: false, status: 400, notice: 'Mode must be off, tagged, or main.' };
  }
  const autoMerge = input.autoMerge === true;
  if (mode === 'off' && autoMerge) {
    return { ok: false, status: 400, notice: 'Auto-merge requires mode to be tagged or main.' };
  }
  if (!opts.humanToken) return { ok: false, status: 401, notice: HUMAN_REQUIRED, reauth: true };

  const accept = await hubWrite<{ confirmed?: unknown }>(
    opts,
    `/api/confirmations/${encodeURIComponent(input.confirmationId)}/accept`,
    {},
  );
  if (!accept.ok) {
    return {
      ok: false,
      status: accept.status,
      notice: accept.notice,
      ...(reauth(accept.status) ? { reauth: true } : {}),
    };
  }

  const r = await hubWrite<unknown>(opts, '/api/hub/releases/auto-update', {
    confirmationId: input.confirmationId,
    mode,
    autoMerge,
  });
  if (!r.ok) {
    return {
      ok: false,
      status: r.status,
      notice: r.notice,
      ...(reauth(r.status) ? { reauth: true } : {}),
    };
  }
  const policy = normalizeAutoUpdatePolicy(r.data);
  if (!policy) {
    return {
      ok: false,
      status: 502,
      notice: 'The Control API answered with a malformed auto-update policy.',
    };
  }
  return { ok: true, data: policy };
}
