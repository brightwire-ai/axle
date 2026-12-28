import 'server-only';
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { GITHUB_ORG_RE, type PublishRunnerAppScope } from '@/lib/publish-runner-app';

/**
 * Server-side GitHub App Manifest builder and signed CSRF `state` verifier (#2607).
 *
 * Security invariants:
 * - `redirect_url` and `setup_url` are derived strictly from the configured Hub Pulse origin
 *   (`PULSE_PUBLIC_URL`, falling back to `AUTH_URL`), never from `Host` or `X-Forwarded-*` headers.
 * - CSRF `state` is HMAC-SHA256 signed with the Hub Pulse session secret, bound to the
 *   authenticated `hub-admin` actor digest and an HttpOnly cookie digest, short-lived (10 min),
 *   and single-use via `ConsumedNonceStore`.
 */

export const PUBLISH_RUNNER_STATE_COOKIE = 'axle-publish-runner-state';
export const PUBLISH_RUNNER_STATE_TTL_MS = 10 * 60 * 1000;
export const PUBLISH_RUNNER_STATE_MAX_AGE_SECONDS = 600;

export interface ManifestStatePayload {
  v: 1;
  n: string;
  sub: string;
  org: string;
  scope: PublishRunnerAppScope;
  iat: number;
  exp: number;
}

export class ConsumedNonceStore {
  private readonly consumed = new Map<string, number>();

  private prune(now: number): void {
    for (const [nonce, exp] of this.consumed.entries()) {
      if (exp <= now) this.consumed.delete(nonce);
    }
  }

  /** Returns true and marks consumed if unused; false if already consumed (replay). */
  consume(nonce: string, expiresAtMs: number, now: number): boolean {
    this.prune(now);
    if (this.consumed.has(nonce)) return false;
    this.consumed.set(nonce, expiresAtMs);
    return true;
  }

  clear(): void {
    this.consumed.clear();
  }
}

const defaultReplayStore = new ConsumedNonceStore();

export function resetPublishRunnerReplayStoreForTests(): void {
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

/**
 * Strictly resolve the canonical configured Hub Pulse HTTPS origin.
 * Never reads `Host`, `X-Forwarded-Host`, `X-Forwarded-Proto`, or request URLs.
 */
export function resolveConfiguredHubOrigin(
  configuredPublicUrl?: string | null,
  configuredAuthUrl?: string | null,
): string {
  const raw = String(configuredPublicUrl ?? '').trim() || String(configuredAuthUrl ?? '').trim();
  if (!raw) {
    throw new Error('Hub Pulse public origin (PULSE_PUBLIC_URL) is not configured.');
  }
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error('Hub Pulse public origin (PULSE_PUBLIC_URL) is invalid.');
  }
  if (parsed.protocol !== 'https:') {
    throw new Error('Hub Pulse public origin (PULSE_PUBLIC_URL) must use https://.');
  }
  if (parsed.username || parsed.password) {
    throw new Error('Hub Pulse public origin (PULSE_PUBLIC_URL) must not include credentials.');
  }
  return parsed.origin;
}

export function buildPublishRunnerRedirectUrl(origin: string): string {
  return `${origin}/api/hub/github/publish-runner/callback`;
}

export function buildPublishRunnerSetupUrl(origin: string): string {
  return `${origin}/api/hub/github/publish-runner/install-callback`;
}

export function buildPublishRunnerManifest({
  org,
  scope,
  appName,
  origin,
}: {
  org: string;
  scope: PublishRunnerAppScope;
  appName?: string;
  origin: string;
}): Record<string, unknown> {
  const cleanOrg = org.trim();
  if (!GITHUB_ORG_RE.test(cleanOrg)) {
    throw new Error('Invalid GitHub organization name.');
  }
  const safeName =
    (appName ?? '').trim().slice(0, 34) || `axle-publish-runner-${cleanOrg}`.slice(0, 34);
  const redirectUrl = buildPublishRunnerRedirectUrl(origin);
  const setupUrl = buildPublishRunnerSetupUrl(origin);

  const defaultPermissions =
    scope === 'org'
      ? { organization_self_hosted_runners: 'write', metadata: 'read' }
      : { administration: 'write', metadata: 'read' };

  return {
    name: safeName,
    url: origin,
    redirect_url: redirectUrl,
    setup_url: setupUrl,
    setup_on_update: false,
    public: false,
    description:
      'Least-privilege ephemeral publish-only Actions Runner Controller App managed by Axle Hub Pulse.',
    hook_attributes: {
      url: `${origin}/api/hub/github/publish-runner/noop-webhook`,
      active: false,
    },
    default_permissions: defaultPermissions,
    default_events: [],
  };
}

export function actorDigestFor(actorKey: string): string {
  return sha256Hex(`axle-publish-runner-actor:${actorKey}`);
}

export function createSignedManifestState({
  secret,
  actorKey,
  org,
  scope,
  now = Date.now(),
  ttlMs = PUBLISH_RUNNER_STATE_TTL_MS,
}: {
  secret: string;
  actorKey: string;
  org: string;
  scope: PublishRunnerAppScope;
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
  const iat = now;
  const exp = now + ttlMs;
  const payload: ManifestStatePayload = {
    v: 1,
    n: randomBytes(24).toString('base64url'),
    sub: actorDigestFor(actorKey),
    org,
    scope,
    iat,
    exp,
  };
  const body = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const sig = sign(secret, body);
  const state = `${body}.${sig}`;
  return {
    state,
    cookieDigest: sha256Hex(state),
    expiresAt: exp,
  };
}

export type VerifyManifestStateResult =
  | { ok: true; payload: ManifestStatePayload }
  | { ok: false; reason: string };

export function verifyAndConsumeManifestState({
  state,
  cookieDigest,
  secret,
  actorKey,
  now = Date.now(),
  replayStore = defaultReplayStore,
}: {
  state: string | null | undefined;
  cookieDigest: string | null | undefined;
  secret: string | null | undefined;
  actorKey: string | null | undefined;
  now?: number;
  replayStore?: ConsumedNonceStore;
}): VerifyManifestStateResult {
  if (!secret || secret.length < 16) {
    return { ok: false, reason: 'Session signing secret is not configured.' };
  }
  if (!actorKey) {
    return { ok: false, reason: 'Authenticated hub-admin identity is required.' };
  }
  if (!state || typeof state !== 'string') {
    return { ok: false, reason: 'Missing CSRF state parameter.' };
  }
  if (!cookieDigest || typeof cookieDigest !== 'string') {
    return { ok: false, reason: 'Missing CSRF state cookie.' };
  }
  const dot = state.indexOf('.');
  if (dot <= 0 || dot !== state.lastIndexOf('.') || dot === state.length - 1) {
    return { ok: false, reason: 'Malformed CSRF state parameter.' };
  }
  const body = state.slice(0, dot);
  const sig = state.slice(dot + 1);
  const expectedSig = sign(secret, body);
  if (!safeEqual(sig, expectedSig)) {
    return { ok: false, reason: 'Invalid CSRF state signature.' };
  }
  if (!safeEqual(cookieDigest, sha256Hex(state))) {
    return { ok: false, reason: 'CSRF state does not match session cookie.' };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
  } catch {
    return { ok: false, reason: 'Malformed CSRF state payload.' };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, reason: 'Malformed CSRF state payload.' };
  }
  const p = parsed as Partial<ManifestStatePayload>;
  if (
    p.v !== 1 ||
    typeof p.n !== 'string' ||
    p.n.length < 16 ||
    typeof p.sub !== 'string' ||
    typeof p.org !== 'string' ||
    !GITHUB_ORG_RE.test(p.org) ||
    (p.scope !== 'repo' && p.scope !== 'org') ||
    typeof p.iat !== 'number' ||
    typeof p.exp !== 'number'
  ) {
    return { ok: false, reason: 'Invalid CSRF state payload.' };
  }
  if (now >= p.exp || p.iat > now + 60_000) {
    return { ok: false, reason: 'CSRF state has expired.' };
  }
  if (!safeEqual(p.sub, actorDigestFor(actorKey))) {
    return { ok: false, reason: 'CSRF state belongs to a different admin session.' };
  }
  if (!replayStore.consume(p.n, p.exp, now)) {
    return { ok: false, reason: 'CSRF state has already been used.' };
  }
  return { ok: true, payload: p as ManifestStatePayload };
}

export function extractCookieValue(cookieHeader: string | null, name: string): string | null {
  if (!cookieHeader) return null;
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const k = part.slice(0, idx).trim();
    if (k === name) return part.slice(idx + 1).trim() || null;
  }
  return null;
}

export function serializeStateCookie(value: string, maxAgeSeconds: number): string {
  return `${PUBLISH_RUNNER_STATE_COOKIE}=${value}; HttpOnly; SameSite=Lax; Secure; Path=/api/hub/github/publish-runner; Max-Age=${maxAgeSeconds}`;
}
