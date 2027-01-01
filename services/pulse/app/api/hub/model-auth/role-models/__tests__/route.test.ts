/** GET/POST /api/hub/model-auth/role-models: hub mode, pulse-admin, CSRF on POST. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const ORIGIN = 'https://hub-pulse.example.test';

const state = vi.hoisted(() => ({
  user: null as null | { id: string; roles: string[] },
}));

vi.mock('@/lib/auth', () => ({ auth: async () => (state.user ? { user: state.user } : null) }));
vi.mock('@/lib/hub/human-token', () => ({
  getHumanAccess: async () => ({ token: 'human-jwt', state: 'active' }),
}));
vi.mock('@/lib/config', () => ({ getConfig: () => ({ tenant: { publicUrl: ORIGIN } }) }));
vi.mock('@/lib/control-api', async (orig) => {
  const actual = await orig<typeof import('@/lib/control-api')>();
  return {
    ...actual,
    ControlApiClient: class {
      async readRoleModels() {
        return {
          slug: 'example',
          roles: ['main'],
          roleModels: { main: 'openai/gpt-5.5' },
          options: [{ id: 'openai/gpt-5.5', family: 'openai' }],
        };
      }
      async saveRoleModel() {
        return {
          role: 'main',
          model: 'openai/gpt-5.5',
          roleModels: { main: 'openai/gpt-5.5' },
          inherited: false,
        };
      }
    },
  };
});

import { GET, POST } from '../route';

const HEADERS = {
  origin: ORIGIN,
  'content-type': 'application/json',
  'sec-fetch-site': 'same-origin',
};

function getReq() {
  return new Request('http://pulse:3000/api/hub/model-auth/role-models?slug=example');
}
function postReq(headers: Record<string, string> = HEADERS) {
  return new Request('http://pulse:3000/api/hub/model-auth/role-models', {
    method: 'POST',
    headers,
    body: JSON.stringify({ slug: 'example', role: 'main', model: 'openai/gpt-5.5' }),
  });
}

beforeEach(() => {
  process.env.PULSE_MODE = 'hub';
  process.env.CONTROL_API_URL = 'http://control-api:8080';
  state.user = { id: 'admin', roles: ['pulse-admin'] };
});
afterEach(() => {
  delete process.env.PULSE_MODE;
  delete process.env.CONTROL_API_URL;
});

describe('GET/POST /api/hub/model-auth/role-models authorization', () => {
  it('returns 401 with no session and 403 for a viewer', async () => {
    state.user = null;
    expect((await GET(getReq())).status).toBe(401);
    expect((await POST(postReq())).status).toBe(401);

    state.user = { id: 'viewer', roles: ['pulse-viewer'] };
    expect((await GET(getReq())).status).toBe(403);
    expect((await POST(postReq())).status).toBe(403);
  });

  it('returns 403 when the CSRF origin is missing on POST', async () => {
    expect((await POST(postReq({ 'content-type': 'application/json' }))).status).toBe(403);
  });

  it('lets a pulse-admin read and save role models', async () => {
    const read = await GET(getReq());
    expect(read.status).toBe(200);
    expect(await read.json()).toMatchObject({ slug: 'example' });

    const save = await POST(postReq());
    expect(save.status).toBe(200);
    expect(await save.json()).toMatchObject({ role: 'main', model: 'openai/gpt-5.5' });
  });
});
