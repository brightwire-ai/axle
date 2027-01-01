/**
 * HP02: the hub admin's Keycloak tokens live in the encrypted JWT session only. The `session` callback (what
 * /api/auth/session and useSession hand to the browser) carries a state, never a token.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// next-auth's ESM build does not resolve under vitest; the callbacks under test are plain functions.
vi.mock('next-auth', () => ({
  default: () => ({
    handlers: {},
    auth: async () => null,
    signIn: async () => undefined,
    signOut: async () => undefined,
  }),
}));
vi.mock('next-auth/providers/keycloak', () => ({
  default: (o: Record<string, unknown>) => ({ id: 'keycloak', ...o }),
}));

import { buildAuthConfig } from '../auth';
import { resetConfigForTests } from '../config';
import { resetRefreshCache } from '../human/session';

const ENV = {
  PULSE_TENANT_SLUG: 'hub',
  PULSE_MODE: 'hub',
  KEYCLOAK_URL: 'https://auth.example.test',
  KEYCLOAK_REALM: 'hub',
  CONTROL_API_URL: 'http://control-api:8080',
  PULSE_DASHBOARDS_BUCKET: 'hub-dashboards',
  PULSE_DATASETS_BUCKET: 'hub-datasets',
  PULSE_PUBLIC_URL: 'https://hub-pulse.example.test',
  PULSE_ADMIN_GROUP: 'hub-admins',
  PULSE_VIEWER_GROUP: 'hub-viewers',
  PULSE_OIDC_CLIENT_SECRET: 'client-secret',
  PULSE_AUTH_SECRET: 'x'.repeat(32),
};

const ACCESS = `eyJhbGciOiJSUzI1NiJ9.${Buffer.from(JSON.stringify({ groups: ['/hub-admins'], exp: 1 })).toString('base64url')}.SIGNATURE-ACCESS`;
const REFRESH = 'eyJhbGciOiJIUzI1NiJ9.refresh.SIGNATURE-REFRESH';
const ID = 'eyJhbGciOiJSUzI1NiJ9.id.SIGNATURE-ID';

type Cb = Required<ReturnType<typeof buildAuthConfig>>['callbacks'];
const callbacks = () => buildAuthConfig().callbacks as Cb;
const activeTimestamps = () => ({
  lastActivityAt: Date.now(),
  sessionMaxExpiresAt: Date.now() + 86_400_000,
});
const signIn = (expiresAtSec: number) => ({
  token: {} as Record<string, unknown>,
  account: {
    provider: 'keycloak',
    type: 'oidc',
    providerAccountId: 'sub-1',
    access_token: ACCESS,
    refresh_token: REFRESH,
    id_token: ID,
    expires_at: expiresAtSec,
  },
  profile: { sub: 'sub-1', groups: ['/hub-admins'] },
});

beforeEach(() => {
  for (const [k, v] of Object.entries(ENV)) process.env[k] = v;
  resetConfigForTests();
  resetRefreshCache();
});
afterEach(() => {
  for (const k of Object.keys(ENV)) delete process.env[k];
  resetConfigForTests();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

async function jwt(args: { token: Record<string, unknown>; account?: unknown; profile?: unknown }) {
  // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
  return (await callbacks().jwt!(args as never)) as Record<string, unknown>;
}
async function session(token: Record<string, unknown>) {
  const s = {
    user: { name: 'Casey', email: 'casey@example.test' },
    expires: '2026-10-21T00:00:00Z',
  };
  // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
  return (await callbacks().session!({ session: s, token } as never)) as unknown as Record<
    string,
    unknown
  >;
}

describe('hub session tokens', () => {
  it('keeps the access token, expiry and refresh token in the JWT and nothing of them in the session', async () => {
    const exp = Math.floor(Date.now() / 1000) + 300;
    const token = await jwt(signIn(exp));
    expect(token.hub).toEqual({
      accessToken: ACCESS,
      expiresAt: exp * 1000,
      refreshToken: REFRESH,
    });
    expect(token.roles).toContain('pulse-admin');
    const out = await session(token);
    expect(out.humanPrincipal).toBe('active');
    const wire = JSON.stringify(out);
    for (const secret of ['SIGNATURE-ACCESS', 'SIGNATURE-REFRESH', 'SIGNATURE-ID', 'client-secret'])
      expect(wire).not.toContain(secret);
    expect(Object.keys(out).sort()).toEqual(['expires', 'humanPrincipal', 'user']);
  });

  it('refreshes through the realm token endpoint within 60 s of expiry', async () => {
    const fetchImpl = vi.fn(async (url: string, init?: RequestInit) => {
      expect(url).toBe('https://auth.example.test/realms/hub/protocol/openid-connect/token');
      expect(new URLSearchParams(String(init?.body)).get('client_secret')).toBe('client-secret');
      return new Response(
        JSON.stringify({
          access_token: 'fresh.access.token',
          expires_in: 300,
          refresh_token: 'fresh-refresh',
        }),
        { status: 200 },
      );
    });
    vi.stubGlobal('fetch', fetchImpl);
    const token = await jwt({
      token: {
        ...activeTimestamps(),
        hub: { accessToken: ACCESS, expiresAt: Date.now() + 30_000, refreshToken: REFRESH },
      },
    });
    expect(token.hub).toMatchObject({
      accessToken: 'fresh.access.token',
      refreshToken: 'fresh-refresh',
    });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('marks the session reauth when the refresh fails, and drops the tokens', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify({ error: 'invalid_grant' }), { status: 400 })),
    );
    const token = await jwt({
      token: {
        ...activeTimestamps(),
        hub: { accessToken: ACCESS, expiresAt: Date.now() + 1_000, refreshToken: REFRESH },
      },
    });
    // In hub mode, a permanent refresh failure ends the Pulse session immediately (axle #98).
    expect(token).toBeNull();
  });

  it('uses PULSE_SESSION_IDLE_SECONDS (default 12h) for session maxAge and ends expired sessions', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const start = Date.parse('2026-12-31T12:00:00Z');
    vi.setSystemTime(start);
    const authCfg = buildAuthConfig();
    expect(authCfg.session?.maxAge).toBe(43_200);
    expect(authCfg.session?.updateAge).toBe(300);

    const signed = await jwt(signIn(Math.floor(start / 1000) + 300));
    expect(signed.sessionStartedAt).toBe(start);
    expect(signed.lastActivityAt).toBe(start);
    expect(signed.sessionMaxExpiresAt).toBe(start + 86_400_000);

    // Past 12h idle -> session ends (returns null).
    vi.setSystemTime(start + 43_200_000);
    expect(await jwt({ token: signed })).toBeNull();

    // Recently active, but past 24h max lifespan -> session ends (returns null).
    vi.setSystemTime(start + 86_400_000);
    expect(await jwt({ token: { ...signed, lastActivityAt: start + 86_000_000 } })).toBeNull();
  });

  it('fails closed on legacy tokens missing session timestamps instead of stamping a fresh window', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const start = Date.parse('2026-12-31T12:00:00Z');
    vi.setSystemTime(start);
    expect(
      await jwt({
        token: {
          sub: 'u1',
          iat: Math.floor(start / 1000) - 60,
          roles: ['pulse-admin'],
        },
      }),
    ).toBeNull();
  });

  it('recovers from a transient Keycloak failure: keeps the refresh token, says retry, then refreshes', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-10-07T12:00:00Z'));
    let n = 0;
    const fetchImpl = vi.fn(async () => {
      n += 1;
      if (n === 1) throw new TypeError('fetch failed');
      if (n === 2) return new Response('unavailable', { status: 503 });
      return new Response(JSON.stringify({ access_token: 'fresh.access.token', expires_in: 300 }), {
        status: 200,
      });
    });
    vi.stubGlobal('fetch', fetchImpl);
    const expired = { accessToken: ACCESS, expiresAt: Date.now() - 1_000, refreshToken: REFRESH };
    let token = await jwt({ token: { ...activeTimestamps(), hub: expired } });
    expect(token.hub).toEqual(expired);
    expect((await session(token)).humanPrincipal).toBe('retry');
    vi.setSystemTime(new Date(Date.now() + 10_000));
    token = await jwt({ token });
    expect(token.hub).toEqual(expired);
    expect((await session(token)).humanPrincipal).toBe('retry');
    vi.setSystemTime(new Date(Date.now() + 10_000));
    token = await jwt({ token });
    expect(token.hub).toMatchObject({ accessToken: 'fresh.access.token', refreshToken: REFRESH });
    expect((await session(token)).humanPrincipal).toBe('active');
    expect(fetchImpl).toHaveBeenCalledTimes(3);
  });
});

/**
 * Spoke secret entry (2026-10-09): a spoke keeps the same encrypted token set, refresh and fail-closed handling, but
 * only for Pulse admins and spoke admins (tenant realm groups `pulse-admins` / `spoke-admins`). Viewers keep none.
 */
describe('Keycloak sign-in scope', () => {
  it('requests the groups client scope so a fresh sign-in carries the groups claim the publish roles read', () => {
    // The realm bootstrap makes `groups` a default scope of the pulse client; asking for it explicitly (as the
    // step-up on the same client does) keeps the claim on a client whose scopes were set up by hand.
    // (next-auth/providers/keycloak is mocked above to spread its options onto the provider.)
    type P = { id: string; authorization?: { params?: { scope?: string } } };
    const providers = buildAuthConfig().providers as P[];
    expect(providers[0].id).toBe('keycloak');
    expect(providers[0].authorization?.params?.scope).toBe('openid email profile groups');
  });
});

/**
 * Publish roles are recomputed when the access token is refreshed (2026-11-01): the sign-in snapshot alone
 * leaves a 14-day session without a role granted after its sign-in.
 */
describe('publish roles recomputed on token refresh', () => {
  const SPOKE = {
    PULSE_MODE: 'spoke',
    PULSE_TENANT_SLUG: 'acme',
    KEYCLOAK_REALM: 'client-acme',
    PULSE_ADMIN_GROUP: 'pulse-admins',
    PULSE_VIEWER_GROUP: 'pulse-viewers',
  };
  beforeEach(() => {
    for (const [k, v] of Object.entries(SPOKE)) process.env[k] = v;
    resetConfigForTests();
    resetRefreshCache();
  });

  it('a session that predates a spoke-admins grant picks the role up when the access token is refreshed', async () => {
    const fresh = `eyJhbGciOiJSUzI1NiJ9.${Buffer.from(JSON.stringify({ groups: ['/pulse-admins', '/spoke-admins'] })).toString('base64url')}.SIGNATURE-FRESH`;
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              access_token: fresh,
              expires_in: 300,
              refresh_token: 'fresh-refresh',
            }),
            { status: 200 },
          ),
      ),
    );
    const token = await jwt({
      token: {
        ...activeTimestamps(),
        roles: ['pulse-admin', 'pulse-viewer'],
        hub: { accessToken: ACCESS, expiresAt: Date.now() + 1_000, refreshToken: REFRESH },
      },
    });
    expect(token.hub).toMatchObject({ accessToken: fresh });
    expect((token.roles as string[]).sort()).toEqual([
      'pulse-admin',
      'pulse-viewer',
      'spoke-admin',
    ]);
  });

  it('roles are left alone when the refresh fails transiently (the token set is kept unchanged)', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('unavailable', { status: 503 })),
    );
    const token = await jwt({
      token: {
        ...activeTimestamps(),
        roles: ['pulse-admin', 'pulse-viewer'],
        hub: { accessToken: ACCESS, expiresAt: Date.now() + 1_000, refreshToken: REFRESH },
      },
    });
    expect(token.roles).toEqual(['pulse-admin', 'pulse-viewer']);
    expect((await session(token)).humanPrincipal).toBe('retry');
  });

  it('a refreshed token carrying resource_access roles recomputes them too', async () => {
    const fresh = `eyJhbGciOiJSUzI1NiJ9.${Buffer.from(JSON.stringify({ resource_access: { pulse: { roles: ['hub-admin'] } } })).toString('base64url')}.SIGNATURE-FRESH`;
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              access_token: fresh,
              expires_in: 300,
              refresh_token: 'fresh-refresh',
            }),
            { status: 200 },
          ),
      ),
    );
    const token = await jwt({
      token: {
        ...activeTimestamps(),
        roles: ['pulse-admin', 'pulse-viewer'],
        hub: { accessToken: ACCESS, expiresAt: Date.now() + 1_000, refreshToken: REFRESH },
      },
    });
    expect((token.roles as string[]).sort()).toEqual(['hub-admin', 'pulse-admin', 'pulse-viewer']);
  });
});

describe('spoke session tokens', () => {
  const SPOKE = {
    PULSE_MODE: 'spoke',
    PULSE_TENANT_SLUG: 'acme',
    KEYCLOAK_REALM: 'client-acme',
    PULSE_ADMIN_GROUP: 'pulse-admins',
    PULSE_VIEWER_GROUP: 'pulse-viewers',
  };
  const spokeSignIn = (groups: string[]) => {
    const access = `eyJhbGciOiJSUzI1NiJ9.${Buffer.from(JSON.stringify({ groups, exp: 1 })).toString('base64url')}.SIGNATURE-ACCESS`;
    const exp = Math.floor(Date.now() / 1000) + 300;
    return {
      token: {} as Record<string, unknown>,
      account: {
        provider: 'keycloak',
        type: 'oidc',
        providerAccountId: 'sub-2',
        access_token: access,
        refresh_token: REFRESH,
        id_token: ID,
        expires_at: exp,
      },
      profile: { sub: 'sub-2', groups },
    };
  };
  beforeEach(() => {
    for (const [k, v] of Object.entries(SPOKE)) process.env[k] = v;
    resetConfigForTests();
  });

  it('keeps the token set for a Pulse admin and for a spoke admin, never in the session output', async () => {
    for (const groups of [
      ['/pulse-admins'],
      ['/spoke-admins'],
      ['/pulse-admins', '/spoke-admins'],
    ]) {
      const token = await jwt(spokeSignIn(groups));
      expect(token.hub, groups.join(',')).toMatchObject({ refreshToken: REFRESH });
      expect((token.hub as { accessToken: string }).accessToken).toContain('SIGNATURE-ACCESS');
      const out = await session(token);
      expect(out.humanPrincipal).toBe('active');
      const wire = JSON.stringify(out);
      for (const secret of [
        'SIGNATURE-ACCESS',
        'SIGNATURE-REFRESH',
        'SIGNATURE-ID',
        'client-secret',
      ])
        expect(wire).not.toContain(secret);
    }
  });

  it('keeps no token for a viewer, a spoke user or a person in no group', async () => {
    for (const groups of [
      ['/pulse-viewers'],
      ['/spoke-users'],
      ['/pulse-viewers', '/spoke-users'],
      [],
    ]) {
      const token = await jwt(spokeSignIn(groups));
      expect(token.hub, groups.join(',') || 'no groups').toBeUndefined();
      expect((await session(token)).humanPrincipal).toBe('none');
    }
  });

  it('drops a token left in the JWT when a viewer signs in again', async () => {
    const token = await jwt({
      ...spokeSignIn(['/pulse-viewers']),
      token: { hub: { accessToken: 'old', expiresAt: Date.now() + 300_000 } },
    });
    expect(token.hub).toBeUndefined();
  });

  it('refreshes through the tenant realm token endpoint and fails closed on a refused refresh', async () => {
    const fetchImpl = vi.fn(async (url: string) => {
      expect(url).toBe(
        'https://auth.example.test/realms/client-acme/protocol/openid-connect/token',
      );
      return new Response(JSON.stringify({ error: 'invalid_grant' }), { status: 400 });
    });
    vi.stubGlobal('fetch', fetchImpl);
    const token = await jwt({
      token: {
        ...activeTimestamps(),
        roles: ['pulse-admin'],
        hub: { accessToken: ACCESS, expiresAt: Date.now() + 1_000, refreshToken: REFRESH },
      },
    });
    expect(token.hub).toEqual({ error: 'refresh-failed' });
    expect((await session(token)).humanPrincipal).toBe('reauth');
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });
});

describe('session groups claim propagation (PL Q8)', () => {
  const SPOKE = {
    PULSE_MODE: 'spoke',
    PULSE_TENANT_SLUG: 'acme',
    KEYCLOAK_REALM: 'client-acme',
    PULSE_ADMIN_GROUP: 'pulse-admins',
    PULSE_VIEWER_GROUP: 'pulse-viewers',
  };
  const makeSyntheticToken = (payload: Record<string, unknown>) =>
    [
      Buffer.from(JSON.stringify({ alg: 'RS256' })).toString('base64url'),
      Buffer.from(JSON.stringify(payload)).toString('base64url'),
      'TEST-SIG',
    ].join('.');

  beforeEach(() => {
    for (const [k, v] of Object.entries(SPOKE)) process.env[k] = v;
    resetConfigForTests();
    resetRefreshCache();
  });

  it('snapshots bare group names from OIDC claims onto session.user.groups', async () => {
    const access = makeSyntheticToken({ groups: ['/org/Managers', 'finance'], exp: 1 });
    const idTok = makeSyntheticToken({ groups: ['/pulse-viewers'] });
    const exp = Math.floor(Date.now() / 1000) + 300;
    const token = await jwt({
      token: {},
      account: {
        provider: 'keycloak',
        type: 'oidc',
        providerAccountId: 'sub-mgr',
        access_token: access,
        refresh_token: 'refresh-placeholder',
        id_token: idTok,
        expires_at: exp,
      },
      profile: { sub: 'sub-mgr', groups: ['/org/Managers'] },
    });
    expect((token.groups as string[]).sort()).toEqual(['Managers', 'finance', 'pulse-viewers']);
    const out = await session(token);
    expect(((out.user as Record<string, unknown>).groups as string[]).sort()).toEqual([
      'Managers',
      'finance',
      'pulse-viewers',
    ]);
  });

  it('replaces token.groups on access-token refresh when fresh claims carry groups (picks up grants & revocations)', async () => {
    const freshAccess = makeSyntheticToken({ groups: ['/pulse-admins', '/finance-leads'] });
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              access_token: freshAccess,
              expires_in: 300,
              refresh_token: 'fresh-refresh',
            }),
            { status: 200 },
          ),
      ),
    );
    const token = await jwt({
      token: {
        ...activeTimestamps(),
        roles: ['pulse-admin', 'pulse-viewer'],
        groups: ['pulse-admins', 'managers'],
        hub: { accessToken: ACCESS, expiresAt: Date.now() + 1_000, refreshToken: REFRESH },
      },
    });
    expect(token.groups).toEqual(['pulse-admins', 'finance-leads']);
    const out = await session(token);
    expect((out.user as Record<string, unknown>).groups).toEqual(['pulse-admins', 'finance-leads']);
  });

  it('keeps operator session groups empty even if tampered on the token', async () => {
    const token = await jwt({
      token: {
        operator: true,
        operatorExpiresAt: Date.now() + 60_000,
        roles: ['pulse-viewer'],
        groups: ['managers'],
      },
    });
    expect(token.groups).toEqual([]);
    const out = await session(token);
    expect((out.user as Record<string, unknown>).groups).toEqual([]);
  });
});

describe('spoke session defaults', () => {
  const SPOKE_ENV = {
    PULSE_TENANT_SLUG: 'sample',
    PULSE_MODE: 'spoke',
    KEYCLOAK_URL: 'https://auth.example.test',
    KEYCLOAK_REALM: 'client-sample',
    CONTROL_API_URL: 'http://control-api:8080',
    PULSE_DASHBOARDS_BUCKET: 'sample-dashboards',
    PULSE_DATASETS_BUCKET: 'sample-datasets',
    PULSE_PUBLIC_URL: 'https://sample-pulse.example.test',
    PULSE_AUTH_SECRET: 'x'.repeat(32),
  };

  beforeEach(() => {
    for (const [k, v] of Object.entries(SPOKE_ENV)) process.env[k] = v;
    resetConfigForTests();
  });
  afterEach(() => {
    for (const k of Object.keys(SPOKE_ENV)) delete process.env[k];
    resetConfigForTests();
  });

  it('keeps the previous Auth.js 14-day maxAge and 24-hour updateAge', () => {
    const authCfg = buildAuthConfig();
    expect(authCfg.session?.maxAge).toBe(14 * 24 * 60 * 60);
    expect(authCfg.session?.updateAge).toBe(24 * 60 * 60);
  });

  it('accepts a legacy spoke token that lacks idle/max timestamps', async () => {
    const token = await jwt({
      token: {
        sub: 'u1',
        iat: Math.floor(Date.now() / 1000) - 60,
        roles: ['pulse-viewer'],
      },
    });
    expect(token).not.toBeNull();
    expect(token?.sub).toBe('u1');
  });

  it('does not expire a spoke session that has been idle for 12 hours', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const start = Date.parse('2026-12-31T12:00:00Z');
    vi.setSystemTime(start);
    const signed = await jwt({
      token: {
        sub: 'u1',
        roles: ['pulse-viewer'],
        lastActivityAt: start,
        sessionMaxExpiresAt: start + 86_400_000,
      },
    });
    vi.setSystemTime(start + 43_200_000);
    expect(await jwt({ token: signed ?? {} })).not.toBeNull();
  });
});
