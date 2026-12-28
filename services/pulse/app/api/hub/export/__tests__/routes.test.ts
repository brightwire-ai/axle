import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FLEET_PROJECTS, FLEET_SPEND, LLM_KEYS, REQUESTS } from '@/lib/hub/__tests__/fixtures';

const state = vi.hoisted(() => ({ user: null as null | { id: string; roles: string[] } }));
vi.mock('@/lib/auth', () => ({ auth: async () => (state.user ? { user: state.user } : null) }));
vi.mock('@/lib/hub/human-token', () => ({ hubReadOptions: async () => ({}) }));

import { GET as projects } from '../projects/route';
import { GET as spend } from '../spend/route';
import { GET as tickets } from '../tickets/route';

const reads: string[] = [];
function controlApi(fail = false) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => {
      const u = new URL(url);
      reads.push(u.pathname + u.search);
      const j = (b: unknown, status = 200) =>
        new Response(JSON.stringify(b), {
          status,
          headers: { 'content-type': 'application/json' },
        });
      if (fail) return j({ error: 'scope fleet:read required' }, 403);
      if (u.pathname === '/api/fleet/spend') return j(FLEET_SPEND);
      if (u.pathname === '/api/llm/keys') return j(LLM_KEYS);
      if (u.pathname === '/api/fleet/projects') return j(FLEET_PROJECTS);
      if (u.pathname === '/api/requests') return j(REQUESTS);
      return j({ error: 'not found' }, 404);
    }),
  );
}

beforeEach(() => {
  process.env.PULSE_MODE = 'hub';
  process.env.CONTROL_API_URL = 'http://control-api:8080';
  process.env.CONTROL_API_TOKEN = 'axh_pulse_service';
  state.user = { id: 'v', roles: ['pulse-viewer'] };
  reads.length = 0;
  controlApi();
});
afterEach(() => {
  delete process.env.PULSE_MODE;
  delete process.env.CONTROL_API_URL;
  delete process.env.CONTROL_API_TOKEN;
  vi.unstubAllGlobals();
});

const calls = [
  ['spend', () => spend(new Request('http://pulse/api/hub/export/spend?window=7d&table=models'))],
  ['projects', () => projects()],
  ['tickets', () => tickets()],
] as const;

describe('CSV export routes', () => {
  it.each(calls)('%s: 404 on a spoke, viewer role required', async (_n, call) => {
    process.env.PULSE_MODE = 'spoke';
    expect((await call()).status).toBe(404);
    process.env.PULSE_MODE = 'hub';
    state.user = null;
    expect((await call()).status).toBe(401);
    state.user = { id: 'u', roles: [] };
    expect((await call()).status).toBe(403);
    expect(reads).toEqual([]);
  });

  it.each(calls)('%s: a CSV attachment, no-store', async (_n, call) => {
    const res = await call();
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('text/csv; charset=utf-8');
    expect(res.headers.get('content-disposition')).toMatch(
      /^attachment; filename="[a-z0-9-]+-\d{4}-\d{2}-\d{2}\.csv"$/,
    );
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(await res.text()).toMatch(/\r\n$/);
  });

  it("spend: the page's read for the window and table", async () => {
    const res = await spend(
      new Request('http://pulse/api/hub/export/spend?window=7d&table=models'),
    );
    expect(await res.text()).toBe(
      'tenant,window,model,spend_usd,requests\r\nbrightwire,7d,kimi-k3,30,600\r\nbrightwire,7d,claude-opus,11.5,300\r\n',
    );
    expect(reads).toContain('/api/fleet/spend?since=7d');
    expect(
      (await spend(new Request('http://pulse/api/hub/export/spend?table=tokens'))).status,
    ).toBe(400);
  });

  it('tickets: the Tickets tab read, never the ticket text', async () => {
    const text = await (await tickets()).text();
    expect(reads).toEqual(['/api/requests?kind=support&limit=500']);
    expect(text).not.toContain('SECRET TICKET BODY');
    expect(text.split('\r\n')[0]).toBe(
      'ticket,tenant,category,severity,status,created_at,age_hours',
    );
  });

  it('a refused read is a 502 with a plain error, not a CSV', async () => {
    controlApi(true);
    const res = await projects();
    expect(res.status).toBe(502);
    expect((await res.json()).error).toBe(
      'Projects: Not available yet: Pulse needs access to fleet data (ask the hub admin).',
    );
  });
});
