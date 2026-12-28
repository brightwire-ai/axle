import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  captureHumanToken,
  ensureFreshHumanToken,
  type HubHumanToken,
  humanState,
  type RefreshDeps,
  resetRefreshCache,
  TRANSIENT_RETRY_MS,
  usableAccessToken,
} from '../human-session';

const NOW = Date.parse('2026-10-07T12:00:00Z');
const TOKEN_URL = 'https://auth.example.test/realms/hub/protocol/openid-connect/token';

function endpoint(respond: () => Response | Promise<Response>) {
  const calls: URLSearchParams[] = [];
  const fetchImpl = vi.fn(async (url: string, init?: RequestInit) => {
    expect(url).toBe(TOKEN_URL);
    calls.push(new URLSearchParams(String(init?.body)));
    return respond();
  }) as unknown as typeof fetch;
  const deps: RefreshDeps = {
    tokenUrl: TOKEN_URL,
    clientId: 'pulse',
    clientSecret: 'client-secret',
    fetchImpl,
    now: () => NOW,
  };
  return { calls, deps, fetchImpl };
}

const ok = (body: Record<string, unknown>) =>
  new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
const token = (msLeft: number, extra: Partial<HubHumanToken> = {}): HubHumanToken => ({
  accessToken: 'at-old',
  expiresAt: NOW + msLeft,
  refreshToken: 'rt-old',
  ...extra,
});

beforeEach(() => resetRefreshCache());

describe('captureHumanToken', () => {
  it('keeps the access token, its expiry (ms) and the refresh token from the sign-in', () => {
    expect(
      captureHumanToken({ access_token: 'at', refresh_token: 'rt', expires_at: 1_800_000_000 }),
    ).toEqual({ accessToken: 'at', expiresAt: 1_800_000_000_000, refreshToken: 'rt' });
    expect(captureHumanToken({ refresh_token: 'rt' })).toBeNull();
    const jwt = `x.${Buffer.from(JSON.stringify({ exp: 1_800_000_100 })).toString('base64url')}.y`;
    expect(captureHumanToken({ access_token: jwt })).toEqual({
      accessToken: jwt,
      expiresAt: 1_800_000_100_000,
    });
  });
});

describe('ensureFreshHumanToken', () => {
  it('leaves a token with more than 60 s left alone', async () => {
    const { deps, fetchImpl } = endpoint(() => ok({}));
    const t = token(61_000);
    expect(await ensureFreshHumanToken(t, deps)).toBe(t);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('refreshes within 60 s of expiry with the confidential client, and keeps a rotated refresh token', async () => {
    const { deps, calls } = endpoint(() =>
      ok({ access_token: 'at-new', expires_in: 300, refresh_token: 'rt-new' }),
    );
    expect(await ensureFreshHumanToken(token(59_000), deps)).toEqual({
      accessToken: 'at-new',
      expiresAt: NOW + 300_000,
      refreshToken: 'rt-new',
    });
    expect(Object.fromEntries(calls[0])).toEqual({
      grant_type: 'refresh_token',
      refresh_token: 'rt-old',
      client_id: 'pulse',
      client_secret: 'client-secret',
    });
  });

  it('keeps the old refresh token when Keycloak does not rotate it', async () => {
    const { deps } = endpoint(() => ok({ access_token: 'at-new', expires_in: 300 }));
    expect(await ensureFreshHumanToken(token(-1_000), deps)).toMatchObject({
      accessToken: 'at-new',
      refreshToken: 'rt-old',
    });
  });

  it('spends a refresh token once for concurrent callers (jwt callback + page render)', async () => {
    const { deps, fetchImpl } = endpoint(() =>
      ok({ access_token: 'at-new', expires_in: 300, refresh_token: 'rt-new' }),
    );
    const [a, b] = await Promise.all([
      ensureFreshHumanToken(token(10_000), deps),
      ensureFreshHumanToken(token(10_000), deps),
    ]);
    expect(a).toEqual(b);
    expect(await ensureFreshHumanToken(token(10_000), deps)).toEqual(a);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('fails closed when the refresh token is refused: no tokens left, state reauth', async () => {
    const { deps } = endpoint(
      () => new Response(JSON.stringify({ error: 'invalid_grant' }), { status: 400 }),
    );
    const out = await ensureFreshHumanToken(token(30_000), deps);
    expect(out).toEqual({ error: 'refresh-failed' });
    expect(usableAccessToken(out, NOW)).toBeNull();
    expect(humanState(out, NOW)).toBe('reauth');
    expect(JSON.stringify(out)).not.toMatch(/at-old|rt-old/);
  });

  it('keeps the refresh token through a network error once the access token is unusable: not usable now, state retry', async () => {
    const { deps } = endpoint(() => {
      throw new Error('ECONNREFUSED');
    });
    const t = token(2_000);
    const out = await ensureFreshHumanToken(t, deps);
    expect(out).toEqual(t);
    expect(usableAccessToken(out, NOW)).toBeNull();
    expect(humanState(out, NOW)).toBe('retry');
  });

  it('does not persist a failure on a Keycloak 5xx; the next attempt after the backoff recovers', async () => {
    let n = 0;
    let clock = NOW;
    const { deps, fetchImpl } = endpoint(() =>
      ++n === 1
        ? new Response('bad gateway', { status: 502 })
        : ok({ access_token: 'at-new', expires_in: 300 }),
    );
    deps.now = () => clock;
    const t = token(-10_000);
    expect(await ensureFreshHumanToken(t, deps)).toEqual(t);
    expect(await ensureFreshHumanToken(t, deps)).toEqual(t);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    clock += TRANSIENT_RETRY_MS + 1;
    expect(await ensureFreshHumanToken(t, deps)).toMatchObject({
      accessToken: 'at-new',
      refreshToken: 'rt-old',
    });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('persists the failure on 401 (client refused) as well as on 400 invalid_grant', async () => {
    const { deps } = endpoint(
      () => new Response(JSON.stringify({ error: 'unauthorized_client' }), { status: 401 }),
    );
    expect(await ensureFreshHumanToken(token(-1_000), deps)).toEqual({ error: 'refresh-failed' });
  });

  it('keeps a still-usable token through a transient failure and retries next time', async () => {
    let n = 0;
    const { deps, fetchImpl } = endpoint(() =>
      ++n === 1
        ? new Response('down', { status: 503 })
        : ok({ access_token: 'at-new', expires_in: 300 }),
    );
    const t = token(30_000);
    expect(await ensureFreshHumanToken(t, deps)).toBe(t);
    expect(await ensureFreshHumanToken(t, deps)).toMatchObject({ accessToken: 'at-new' });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('fails closed without a refresh token once the access token runs out', async () => {
    const { deps, fetchImpl } = endpoint(() => ok({}));
    expect(await ensureFreshHumanToken({ accessToken: 'a', expiresAt: NOW + 2_000 }, deps)).toEqual(
      { error: 'refresh-failed' },
    );
    expect(await ensureFreshHumanToken({ error: 'refresh-failed' }, deps)).toEqual({
      error: 'refresh-failed',
    });
    expect(await ensureFreshHumanToken(null, deps)).toBeNull();
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('refuses a 200 answer without an access token', async () => {
    const { deps } = endpoint(() => ok({ token_type: 'Bearer' }));
    expect(await ensureFreshHumanToken(token(1_000), deps)).toEqual({ error: 'refresh-failed' });
  });
});

describe('usableAccessToken / humanState', () => {
  it('hands out a token only while it has more than 5 s left', () => {
    expect(usableAccessToken(token(6_000), NOW)).toBe('at-old');
    expect(usableAccessToken(token(4_000), NOW)).toBeNull();
    expect(humanState(undefined, NOW)).toBe('none');
    expect(humanState(token(300_000), NOW)).toBe('active');
    expect(humanState({ accessToken: 'a', expiresAt: NOW - 1 }, NOW)).toBe('reauth');
    expect(humanState({ accessToken: 'a', expiresAt: NOW - 1, refreshToken: 'r' }, NOW)).toBe(
      'retry',
    );
    expect(humanState({ error: 'refresh-failed' }, NOW)).toBe('reauth');
  });
});
