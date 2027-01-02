import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  user: null as null | { id: string; roles: string[]; operator?: boolean },
  humanState: 'active' as 'active' | 'retry' | 'reauth' | 'none',
  humanToken: 'eyJ.secret-human-token.sig' as string | null,
}));

vi.mock('@/lib/auth', () => ({
  auth: async () => (state.user ? { user: state.user } : null),
}));
vi.mock('@/lib/hub/human-token', () => ({
  hubCaller: async () => ({
    viewer: Boolean(state.user),
    admin: Boolean(state.user?.roles.includes('pulse-admin') && !state.user.operator),
    humanState: state.humanState,
    humanToken: state.humanToken,
  }),
}));

import { GET } from '../route';

beforeEach(() => {
  process.env.PULSE_MODE = 'hub';
  process.env.PULSE_PUBLIC_URL = 'https://hub-pulse.example.test';
  process.env.ASSISTANT_CHAT_URL = 'https://hub-chat.example.test';
  state.user = { id: 'admin-1', roles: ['pulse-admin'] };
  state.humanState = 'active';
  state.humanToken = 'eyJ.secret-human-token.sig';
});

afterEach(() => {
  delete process.env.PULSE_MODE;
  delete process.env.PULSE_PUBLIC_URL;
  delete process.env.ASSISTANT_CHAT_URL;
  delete process.env.CHAT_URL;
});

describe('GET /api/hub/assistant/launch', () => {
  it('redirects an active hub admin straight to Open WebUI /oauth/oidc/login with no tokens in the URL', async () => {
    const res = await GET(new Request('https://hub-pulse.example.test/api/hub/assistant/launch'));
    expect(res.status).toBe(302);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(res.headers.get('location')).toBe('https://hub-chat.example.test/oauth/oidc/login');
    expect(res.headers.get('location')).not.toContain('secret-human-token');
  });

  it('resolves a relative chat URL against the incoming request before redirecting', async () => {
    process.env.ASSISTANT_CHAT_URL = '/open-webui';
    const res = await GET(new Request('https://hub-pulse.example.test/api/hub/assistant/launch'));
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe(
      'https://hub-pulse.example.test/open-webui/oauth/oidc/login',
    );
  });

  it('keeps a configured chat base path on the OIDC login redirect', async () => {
    process.env.ASSISTANT_CHAT_URL = 'https://hub-chat.example.test/open-webui';
    const res = await GET(new Request('https://hub-pulse.example.test/api/hub/assistant/launch'));
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe(
      'https://hub-chat.example.test/open-webui/oauth/oidc/login',
    );
  });

  it('clears cookies and redirects to sign-in when unauthenticated or when hub session needs reauth', async () => {
    state.user = null;
    const unauth = await GET(
      new Request('https://hub-pulse.example.test/api/hub/assistant/launch'),
    );
    expect(unauth.status).toBe(302);
    expect(unauth.headers.get('location')).toBe(
      'https://hub-pulse.example.test/auth/signin?callbackUrl=%2Fapi%2Fhub%2Fassistant%2Flaunch',
    );
    expect(unauth.cookies.get('__Secure-authjs.session-token')?.maxAge).toBe(0);

    state.user = { id: 'admin-1', roles: ['pulse-admin'] };
    state.humanState = 'reauth';
    state.humanToken = null;
    const expired = await GET(
      new Request('https://hub-pulse.example.test/api/hub/assistant/launch'),
    );
    expect(expired.status).toBe(302);
    expect(expired.headers.get('location')).toBe(
      'https://hub-pulse.example.test/auth/signin?callbackUrl=%2Fapi%2Fhub%2Fassistant%2Flaunch',
    );
    expect(expired.cookies.get('__Secure-authjs.session-token')?.maxAge).toBe(0);

    state.humanState = 'none';
    state.humanToken = null;
    const missing = await GET(
      new Request('https://hub-pulse.example.test/api/hub/assistant/launch'),
    );
    expect(missing.status).toBe(302);
    expect(missing.headers.get('location')).toBe(
      'https://hub-pulse.example.test/auth/signin?callbackUrl=%2Fapi%2Fhub%2Fassistant%2Flaunch',
    );
    expect(missing.cookies.get('__Secure-authjs.session-token')?.maxAge).toBe(0);
  });

  it('refuses launch while the hub sign-in refresh is retrying', async () => {
    state.humanState = 'retry';
    state.humanToken = null;
    const res = await GET(new Request('https://hub-pulse.example.test/api/hub/assistant/launch'));
    expect(res.status).toBe(503);
    expect(res.headers.get('location')).toBeNull();
  });

  it('returns 403 for viewers and operator sessions', async () => {
    for (const user of [
      { id: 'v1', roles: ['pulse-viewer'] },
      { id: 'op1', roles: ['pulse-admin'], operator: true },
    ]) {
      state.user = user;
      const res = await GET(new Request('https://hub-pulse.example.test/api/hub/assistant/launch'));
      expect(res.status).toBe(403);
      expect(res.headers.get('location')).toBeNull();
    }
  });

  it('returns 404 outside hub mode and when chat URL is missing or unsafe', async () => {
    process.env.PULSE_MODE = 'spoke';
    expect(
      (await GET(new Request('https://hub-pulse.example.test/api/hub/assistant/launch'))).status,
    ).toBe(404);

    process.env.PULSE_MODE = 'hub';
    delete process.env.ASSISTANT_CHAT_URL;
    expect(
      (await GET(new Request('https://hub-pulse.example.test/api/hub/assistant/launch'))).status,
    ).toBe(404);

    process.env.ASSISTANT_CHAT_URL = 'javascript:alert(1)';
    expect(
      (await GET(new Request('https://hub-pulse.example.test/api/hub/assistant/launch'))).status,
    ).toBe(404);
  });
});
