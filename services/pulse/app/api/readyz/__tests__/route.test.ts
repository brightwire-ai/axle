import { afterEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  throwConfig: false,
}));

vi.mock('@/lib/config', () => ({
  getConfig: () => {
    if (state.throwConfig)
      throw new Error('pulse config: CONTROL_API_TOKEN missing at /secret/path');
    return { controlApi: { tokenPresent: true } };
  },
}));

vi.mock('@/lib/objects', () => ({
  hasTenantIdentity: () => true,
  identityMode: () => 'metadata',
}));

import { GET } from '../route';

const saved = { ...process.env };

afterEach(() => {
  process.env = { ...saved };
  state.throwConfig = false;
});

describe('GET /api/readyz', () => {
  it('returns a generic failure without config error text', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    state.throwConfig = true;
    const res = GET();
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ ready: false });
    expect(spy.mock.calls.map((c) => c.join(' ')).join('\n')).toContain('/secret/path');
    spy.mockRestore();
  });

  it('returns a generic failure when the session secret is absent', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    delete process.env.PULSE_AUTH_SECRET;
    delete process.env.AUTH_SECRET;
    process.env.PULSE_OIDC_CLIENT_SECRET = 'set';
    const res = GET();
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ ready: false });
    spy.mockRestore();
  });
});
