import 'server-only';
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import {
  type DeploymentAppConvertResult,
  type DeploymentAppDiscoverResult,
  type DeploymentAppStatus,
  GITHUB_ORG_RE,
} from '@/lib/deployment-github-app';
import {
  type HubClientOptions,
  type HubResult,
  type HubWriteOptions,
  type HubWriteResult,
  hubClient,
  hubWrite,
} from './control-api';
import { ConsumedNonceStore } from './publish-runner-manifest';

export const DEPLOYMENT_APP_STATE_COOKIE = 'axle-deployment-github-app-state';
export const DEPLOYMENT_APP_STATE_TTL_MS = 10 * 60 * 1000;
export const DEPLOYMENT_APP_STATE_MAX_AGE_SECONDS = 600;

/**
 * Canonical `control-api` required permissions from `schemas/github-deployment-apps.v1.json`.
 * Verified against the root contract by unit tests.
 */
export const DEPLOYMENT_APP_REQUIRED_PERMISSIONS = Object.freeze({
  contents: 'write',
  pull_requests: 'write',
  metadata: 'read',
  checks: 'read',
  statuses: 'read',
  issues: 'read',
  actions: 'write',
});

const defaultReplayStore = new ConsumedNonceStore();

export function resetDeploymentAppReplayStoreForTests(): void {
  defaultReplayStore.clear();
}

function sha256Hex(input: string): string {
  return createHash('sha256').update(input).digest('hex');
}

function sign(secret: string, body: string): string {
  return createHmac('sha256', secret).update(body).digest('base64url');
}

function safeEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

export function buildDeploymentAppRedirectUrl(origin: string): string {
  return `${origin}/api/hub/github/deployment-app/callback`;
}

export function buildDeploymentAppManifest({
  org,
  appName,
  origin,
}: {
  org: string;
  appName?: string;
  origin: string;
}): Record<string, unknown> {
  const cleanOrg = org.trim();
  if (!GITHUB_ORG_RE.test(cleanOrg)) {
    throw new Error('Invalid GitHub organization name.');
  }
  const safeName =
    (appName ?? '').trim().slice(0, 34) || `${cleanOrg} Axle Control API`.slice(0, 34);
  return {
    name: safeName,
    url: origin,
    redirect_url: buildDeploymentAppRedirectUrl(origin),
    public: false,
    description: 'Customer-owned deployment Control API GitHub App managed by Axle Hub Pulse.',
    hook_attributes: {
      url: `${origin}/api/hub/github/deployment-app/noop-webhook`,
      active: false,
    },
    default_permissions: { ...DEPLOYMENT_APP_REQUIRED_PERMISSIONS },
    default_events: [],
  };
}

export interface DeploymentAppStatePayload {
  v: 1;
  n: string;
  sub: string;
  org: string;
  iat: number;
  exp: number;
}

function actorDigestFor(actorKey: string): string {
  return sha256Hex(`axle-deployment-github-app-actor:${actorKey}`);
}

export function createDeploymentAppManifestState({
  secret,
  actorKey,
  org,
  now = Date.now(),
  ttlMs = DEPLOYMENT_APP_STATE_TTL_MS,
}: {
  secret: string | undefined;
  actorKey: string;
  org: string;
  now?: number;
  ttlMs?: number;
}): { state: string; cookieDigest: string; expiresAt: number } {
  if (!secret || secret.length < 16) {
    throw new Error('Session signing secret is missing or too short.');
  }
  if (!actorKey) {
    throw new Error('Authenticated hub-admin identity is required.');
  }
  if (!GITHUB_ORG_RE.test(org)) {
    throw new Error('Invalid GitHub organization name.');
  }
  const payload: DeploymentAppStatePayload = {
    v: 1,
    n: randomBytes(24).toString('base64url'),
    sub: actorDigestFor(actorKey),
    org,
    iat: now,
    exp: now + ttlMs,
  };
  const body = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const sig = sign(secret, body);
  const state = `${body}.${sig}`;
  return { state, cookieDigest: sha256Hex(state), expiresAt: payload.exp };
}

export function serializeDeploymentAppStateCookie(
  value: string,
  maxAgeSeconds = DEPLOYMENT_APP_STATE_MAX_AGE_SECONDS,
): string {
  return `${DEPLOYMENT_APP_STATE_COOKIE}=${value}; Path=/api/hub/github/deployment-app/callback; HttpOnly; SameSite=Lax; Secure; Max-Age=${maxAgeSeconds}`;
}

export function verifyAndConsumeDeploymentAppState({
  state,
  cookieDigest,
  secret,
  actorKey,
  now = Date.now(),
  replayStore = defaultReplayStore,
}: {
  state: string | null | undefined;
  cookieDigest: string | null | undefined;
  secret: string | undefined;
  actorKey: string;
  now?: number;
  replayStore?: ConsumedNonceStore;
}): { ok: true; payload: DeploymentAppStatePayload } | { ok: false; reason: string } {
  if (!secret || secret.length < 16) return { ok: false, reason: 'signing secret unavailable' };
  if (!actorKey) return { ok: false, reason: 'missing authenticated actor' };
  if (!state || typeof state !== 'string') return { ok: false, reason: 'missing state parameter' };
  if (!cookieDigest || typeof cookieDigest !== 'string') {
    return { ok: false, reason: 'missing state binding cookie' };
  }
  if (!safeEqual(sha256Hex(state), cookieDigest)) {
    return { ok: false, reason: 'state cookie mismatch' };
  }
  const dot = state.indexOf('.');
  if (dot <= 0 || state.indexOf('.', dot + 1) !== -1) {
    return { ok: false, reason: 'malformed state token' };
  }
  const body = state.slice(0, dot);
  const sig = state.slice(dot + 1);
  if (!safeEqual(sig, sign(secret, body))) {
    return { ok: false, reason: 'invalid state signature' };
  }
  let payload: DeploymentAppStatePayload;
  try {
    payload = JSON.parse(
      Buffer.from(body, 'base64url').toString('utf8'),
    ) as DeploymentAppStatePayload;
  } catch {
    return { ok: false, reason: 'unparseable state payload' };
  }
  if (
    payload?.v !== 1 ||
    typeof payload.n !== 'string' ||
    !payload.n ||
    typeof payload.sub !== 'string' ||
    typeof payload.org !== 'string' ||
    !GITHUB_ORG_RE.test(payload.org) ||
    typeof payload.exp !== 'number'
  ) {
    return { ok: false, reason: 'invalid state claims' };
  }
  if (payload.exp <= now) return { ok: false, reason: 'state token expired' };
  if (!safeEqual(payload.sub, actorDigestFor(actorKey))) {
    return { ok: false, reason: 'state actor mismatch' };
  }
  if (!replayStore.consume(payload.n, payload.exp, now)) {
    return { ok: false, reason: 'state token already consumed' };
  }
  return { ok: true, payload };
}

export async function loadHubDeploymentGithubAppStatus(
  opts: HubClientOptions = {},
): Promise<HubResult<DeploymentAppStatus>> {
  const client = hubClient(opts);
  const res = await client.read<DeploymentAppStatus>('/api/hub/github/deployment-app/status');
  if (!res.ok) return res;
  const raw = res.data;
  if (!raw || typeof raw.step !== 'string' || !raw.secrets || typeof raw.secrets !== 'object') {
    return {
      ok: false,
      status: 502,
      notice: 'Deployment GitHub App status response was malformed.',
    };
  }
  return { ok: true, data: raw };
}

export async function convertHubDeploymentGithubAppManifest(
  opts: HubWriteOptions,
  input: { code: string; org?: string },
): Promise<HubWriteResult<DeploymentAppConvertResult>> {
  const payload: Record<string, unknown> = { code: input.code };
  if (input.org) payload.org = input.org;
  return hubWrite<DeploymentAppConvertResult>(
    opts,
    '/api/hub/github/deployment-app/convert',
    payload,
  );
}

export async function discoverHubDeploymentGithubAppInstallation(
  opts: HubWriteOptions,
  input: { org?: string; expectedRepos?: string[] } = {},
): Promise<HubWriteResult<DeploymentAppDiscoverResult>> {
  const payload: Record<string, unknown> = {};
  if (input.org) payload.org = input.org;
  if (input.expectedRepos) payload.expectedRepos = input.expectedRepos;
  return hubWrite<DeploymentAppDiscoverResult>(
    opts,
    '/api/hub/github/deployment-app/discover-installation',
    payload,
  );
}

export async function importHubDeploymentGithubAppCredentials(
  opts: HubWriteOptions,
  input: {
    org?: string;
    appId: string;
    installationId: string;
    privateKeyPem: string;
    expectedRepos?: string[];
  },
): Promise<HubWriteResult<DeploymentAppDiscoverResult>> {
  const payload: Record<string, unknown> = {
    appId: input.appId,
    installationId: input.installationId,
    privateKeyPem: input.privateKeyPem,
  };
  if (input.org) payload.org = input.org;
  if (input.expectedRepos) payload.expectedRepos = input.expectedRepos;
  return hubWrite<DeploymentAppDiscoverResult>(
    opts,
    '/api/hub/github/deployment-app/import',
    payload,
  );
}
