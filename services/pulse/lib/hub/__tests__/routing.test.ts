/**
 * HP02 read routing table and the write path. The human entries are checked against the Control API's own
 * HUMAN_ROUTES (src/app.js) and the hub-admin role (src/scopes.js), read from the checkout, so a server change
 * that narrows the human principal fails here instead of in production.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  HUB_ROUTES,
  HUMAN_REQUIRED,
  hubClient,
  hubWrite,
  matchHubRoute,
  NOT_ROUTED,
  principalFor,
} from '../control-api';
import { loadFleet } from '../fleet';
import { loadProjects } from '../projects';
import { loadQueue } from '../queue';
import { loadSpend } from '../spend';
import { FLEET_PROJECTS, FLEET_SPEND, FLEET_STATUS, json, LLM_KEYS, REQUESTS } from './fixtures';

const src = (rel: string) =>
  readFileSync(
    fileURLToPath(new URL(`../../../../control-api/src/${rel}`, import.meta.url)),
    'utf8',
  );

function serverHumanRoutes(): Set<string> {
  const block = src('app.js').match(
    /export const HUMAN_ROUTES = Object\.freeze\(\{([\s\S]*?)\n\}\);/,
  );
  if (!block) throw new Error('HUMAN_ROUTES not found in control-api app.js');
  return new Set([...block[1].matchAll(/'((?:GET|POST) [^']+)':/g)].map((m) => m[1]));
}

/**
 * Routes the Control API admits a hub-realm hub-admin human on by role rather than HUMAN_ROUTES: the
 * `HUB_ADMIN_DIRECTIVE_ROUTES` set (MS01) and the `key === '...'` special cases in requireHumanRoute.
 */
function serverRoleRoutes(): Set<string> {
  const text = src('app.js');
  const out = new Set<string>();
  for (const name of ['HUB_ADMIN_DIRECTIVE_ROUTES', 'HUB_ADMIN_REPO_WRITE_ROUTES']) {
    const set = text.match(new RegExp(`const ${name} = new Set\\(\\[([\\s\\S]*?)\\]\\);`));
    if (set)
      for (const m of set[1].matchAll(/'((?:GET|POST|PUT|PATCH|DELETE) [^']+)'/g)) out.add(m[1]);
  }
  for (const m of text.matchAll(/key === '((?:GET|POST|PUT|PATCH|DELETE) [^']+)'/g)) out.add(m[1]);
  return out;
}

/** Model-auth routes that need MS01 (the Control API model sign-in routes); pending until that lands in the checkout. */
const MODEL_AUTH_SERVER_PENDING = (key: string) =>
  /model-auth|\/directives/.test(key) && !src('app.js').includes('model-auth');

function hubAdminScopes(): Set<string> {
  const block = src('scopes.js').match(
    /const HUB_ADMIN_SCOPES = Object\.freeze\(\[([\s\S]*?)\]\);/,
  );
  if (!block) throw new Error('HUB_ADMIN_SCOPES not found in control-api scopes.js');
  return new Set([...block[1].matchAll(/'([a-z:-]+)'/g)].map((m) => m[1]));
}

const HUMAN = 'eyJhbGciOiJSUzI1NiJ9.human-admin.sig';
const SERVICE = 'axh_pulse_service';

/** fetch stub that records which bearer each path was called with. */
function recorder(routes: [string, () => Response][] = []) {
  const calls: { method: string; path: string; bearer: string }[] = [];
  const fetchImpl = (async (url: string, init?: RequestInit) => {
    const u = new URL(url);
    const path = u.pathname + u.search;
    const auth = (init?.headers as Record<string, string> | undefined)?.authorization ?? '';
    calls.push({ method: init?.method ?? 'GET', path, bearer: auth.replace(/^Bearer /, '') });
    const hit = routes.find(([p]) => path === p || path.startsWith(p));
    return hit ? hit[1]() : json([], 200);
  }) as unknown as typeof fetch;
  return { calls, fetchImpl };
}

describe('HUB_ROUTES (the one routing table)', () => {
  it('is the documented table', () => {
    expect(
      HUB_ROUTES.map((r) => `${r.auth.padEnd(15)} ${r.method} ${r.pattern} (${r.scope})`),
    ).toEqual([
      'human-preferred GET /api/tenants (tenants:read)',
      'human-preferred GET /api/tenants/:slug/breakglass (audit:read)',
      'human-preferred GET /api/tenants/:slug/audit (audit:read)',
      'human-preferred GET /api/tenants/:slug/requests (requests:read)',
      'human-preferred GET /api/tenants/:slug/teams/package (requests:read)',
      'human-preferred GET /api/tenants/:slug (tenants:read)',
      'human-preferred GET /api/tenants/:slug/specialists (tenants:read)',
      'human-preferred GET /api/tenants/:slug/pods (diagnostics:read)',
      'human-preferred GET /api/tenants/:slug/events (diagnostics:read)',
      'human-preferred GET /api/requests (requests:read)',
      'human-preferred GET /api/requests/:id (requests:read)',
      'human-preferred GET /api/fleet/status (fleet:read)',
      'human-preferred GET /api/fleet/spend (fleet:read)',
      'human-preferred GET /api/fleet/cloud-cost (fleet:read)',
      'human-preferred GET /api/fleet/projects (fleet:read)',
      'human-preferred GET /api/llm/keys (fleet:read)',
      'human-preferred GET /api/releases (releases:read)',
      'human-preferred GET /api/diagnostics/namespaces/:ns/pods (diagnostics:read)',
      'human-preferred GET /api/diagnostics/argocd/applications (diagnostics:read)',
      'human-preferred GET /api/secrets (secrets:read-meta)',
      'service         GET /api/tenants/:slug/telemetry (telemetry:read)',
      'human-preferred GET /api/fleet/model-auth/overview (fleet:read)',
      'service         GET /api/reviews (runners:read)',
      'service         GET /api/runners (runners:read)',
      'human-only      POST /api/confirmations (requests:approve)',
      'human-only      POST /api/confirmations/:id/accept (requests:approve)',
      'human-only      POST /api/requests/:id/approve (requests:approve)',
      'human-only      POST /api/requests/:id/reject (requests:approve)',
      'human-only      POST /api/secrets/:name/value (secrets:write-value)',
      'human-only      POST /api/secrets/create (secrets:write-value)',
      'human-only      POST /api/secrets/:name/reveal (secrets:read-meta)',
      'human-only      GET /api/fleet/model-auth (model-auth)',
      'human-only      GET /api/tenants/:slug/model-auth (model-auth)',
      'human-only      GET /api/tenants/:slug/directives/:id (model-auth)',
      'human-only      POST /api/tenants/:slug/directives (model-auth)',
      'human-only      POST /api/tenants/:slug/directives/:id/cancel (model-auth)',
      'human-only      POST /api/tenants/:slug/directives/:id/code (model-auth)',
      'human-only      PUT /api/tenants/:slug/model-auth/failover (model-auth)',
      'human-only      POST /api/tenants/:slug/directives (run-diagnostic)',
      'human-only      GET /api/tenants/:slug/model-auth/connect (model-auth)',
      'human-only      POST /api/tenants/:slug/model-auth/egress (model-auth)',
      'human-only      POST /api/tenants/:slug/model-auth/plugin (model-auth)',
      'human-only      POST /api/tenants/:slug/specialists/:id/decision (specialists)',
      'human-only      GET /api/hub/assistant/status (assistant)',
      'human-only      GET /api/hub/admin/assistant/settings (assistant)',
      'human-only      PUT /api/hub/admin/assistant/settings (assistant)',
      'human-only      GET /api/hub/support/overview (requests:read)',
      'human-only      POST /api/hub/support/requests/:id/approve (requests:approve)',
      'human-only      POST /api/hub/mentions (mentions:ack)',
      'human-only      GET /api/hub/merge-permissions (merge-permissions)',
      'human-only      POST /api/hub/merge-permissions/propose-pr (merge-permissions)',
      'human-only      GET /api/hub/github/governance (github-governance)',
      'human-only      POST /api/hub/github/governance/propose-pr (github-governance)',
      'human-only      GET /api/hub/github/capabilities (github-capabilities)',
      'human-only      POST /api/hub/github/capabilities/propose-pr (github-capabilities)',
      'human-only      GET /api/hub/github/publish-runner/status (publish-runner)',
      'human-only      POST /api/hub/github/publish-runner/convert (publish-runner)',
      'human-only      POST /api/hub/github/publish-runner/discover-installation (publish-runner)',
      'human-only      GET /api/hub/github/deployment-app/status (deployment-github-app)',
      'human-only      POST /api/hub/github/deployment-app/convert (deployment-github-app)',
      'human-only      POST /api/hub/github/deployment-app/discover-installation (deployment-github-app)',
      'human-only      POST /api/hub/github/deployment-app/import (deployment-github-app)',
      'human-only      GET /api/observer-tokens (observer-tokens)',
      'human-only      POST /api/observer-tokens (observer-tokens)',
      'human-only      POST /api/observer-tokens/consent-approve (observer-tokens)',
      'human-only      POST /api/observer-tokens/:id/revoke (observer-tokens)',
      'human-preferred GET /api/releases/manifests (releases:read)',
      'human-preferred GET /api/repos (repos:read)',
      'human-preferred GET /api/repos/pulls-overview (repos:read)',
      'human-preferred GET /api/repos/:repo/pulls (repos:read)',
      'human-preferred GET /api/repos/:repo/issues (repos:read)',
      'human-preferred GET /api/repos/:repo/issues/:number (repos:read)',
      'human-only      GET /api/repos/:repo/workflows/:workflow/runs (workflows)',
      'human-only      GET /api/hub/releases/auto-update (releases:adopt)',
      'human-only      POST /api/hub/releases/auto-update (releases:adopt)',
      'human-only      POST /api/hub/releases/adopt (releases:adopt)',
      'human-only      POST /api/hub/releases/merge (releases:adopt)',
      'human-only      GET /api/testbed/leases (testbed-leases)',
      'human-only      DELETE /api/testbed/leases/:id (testbed-leases)',
      'human-only      GET /api/tenants/:slug/telemetry-opt-in (telemetry-opt-in)',
      'human-only      PATCH /api/tenants/:slug/telemetry-opt-in (telemetry-opt-in)',
      'human-preferred GET /api/llm-proxy/models (llmproxy:read)',
      'human-only      GET /api/llm-proxy/budgets (budgets)',
      'human-only      POST /api/llm-proxy/budgets/policy (budgets)',
      'human-only      POST /api/llm-proxy/budgets/reconcile (budgets)',
    ]);
  });

  it("human entries are on the Control API's HUMAN_ROUTES (within the hub-admin scopes) or its hub-admin role routes; service entries are not", () => {
    const human = serverHumanRoutes();
    const role = serverRoleRoutes();
    const scopes = hubAdminScopes();
    expect(human.size).toBeGreaterThan(20);
    for (const r of HUB_ROUTES) {
      const key = `${r.method} ${r.pattern}`;
      if (r.auth === 'service') {
        expect(
          human.has(key) || role.has(key),
          `${key} is now a human route: make it human-preferred`,
        ).toBe(false);
      } else if (human.has(key)) {
        expect(scopes.has(r.scope), `${r.scope} is not a hub-admin scope`).toBe(true);
      } else if (!MODEL_AUTH_SERVER_PENDING(key)) {
        expect(role.has(key), `${key} is neither on HUMAN_ROUTES nor a hub-admin role route`).toBe(
          true,
        );
      }
    }
    // Every POST/PUT/PATCH/DELETE is human-only; the only human-only GETs are the model sign-in and hub admin reads (hub-admin only on the server).
    for (const r of HUB_ROUTES)
      if (
        r.method === 'POST' ||
        r.method === 'PUT' ||
        r.method === 'PATCH' ||
        r.method === 'DELETE'
      )
        expect(r.auth).toBe('human-only');
    expect(
      HUB_ROUTES.filter((r) => r.method === 'GET' && r.auth === 'human-only').map((r) => r.pattern),
    ).toEqual([
      '/api/fleet/model-auth',
      '/api/tenants/:slug/model-auth',
      '/api/tenants/:slug/directives/:id',
      '/api/tenants/:slug/model-auth/connect',
      '/api/hub/assistant/status',
      '/api/hub/admin/assistant/settings',
      '/api/hub/support/overview',
      '/api/hub/merge-permissions',
      '/api/hub/github/governance',
      '/api/hub/github/capabilities',
      '/api/hub/github/publish-runner/status',
      '/api/hub/github/deployment-app/status',
      '/api/observer-tokens',
      '/api/repos/:repo/workflows/:workflow/runs',
      '/api/hub/releases/auto-update',
      '/api/testbed/leases',
      '/api/tenants/:slug/telemetry-opt-in',
      '/api/llm-proxy/budgets',
    ]);
  });

  it('routes POST /api/hub/mentions only for mention_queue_admin; polling and reply tools stay unrouted', () => {
    expect(matchHubRoute('POST', '/api/hub/mentions')).toBeNull();
    expect(matchHubRoute('POST', '/api/hub/mentions', {})).toBeNull();
    for (const name of [
      'mention_queue_list',
      'mention_queue_ack',
      'mention_responder_heartbeat',
      'assistant_turn_get',
      'assistant_reply',
    ]) {
      expect(matchHubRoute('POST', '/api/hub/mentions', { name }), name).toBeNull();
    }
    expect(
      matchHubRoute('POST', '/api/hub/mentions', { name: 'mention_queue_admin' }),
    ).toMatchObject({ auth: 'human-only', scope: 'mentions:ack' });
    expect(
      principalFor(
        // biome-ignore lint/style/noNonNullAssertion: test assertion
        matchHubRoute('POST', '/api/hub/mentions', { name: 'mention_queue_admin' })!,
        false,
      ),
    ).toBeNull();
  });

  it('routes a directive POST only for the model-auth types and run-diagnostic; other directives stay unrouted', () => {
    expect(matchHubRoute('POST', '/api/tenants/x/directives')).toBeNull();
    expect(matchHubRoute('POST', '/api/tenants/x/directives', {})).toBeNull();
    for (const type of [
      'restart',
      'reload-config',
      'pause',
      'resume',
      'rotate-tokens',
      'apply-overlay-patch',
      'run-turn',
      'archive-personas',
      'model-auth-other',
      'run-diagnostic ',
      'RUN-DIAGNOSTIC',
      '',
    ]) {
      expect(matchHubRoute('POST', '/api/tenants/x/directives', { type }), type).toBeNull();
    }
    for (const type of [
      'model-auth-login',
      'model-auth-logout',
      'model-auth-refresh',
      'model-auth-clear-cooldown',
    ]) {
      expect(matchHubRoute('POST', '/api/tenants/x/directives', { type })).toMatchObject({
        auth: 'human-only',
        scope: 'model-auth',
      });
    }
    expect(matchHubRoute('POST', '/api/tenants/hub-assistant/directives/abc/code')?.auth).toBe(
      'human-only',
    );
    expect(matchHubRoute('PUT', '/api/tenants/hub-assistant/model-auth/failover')?.auth).toBe(
      'human-only',
    );
    // HP18: run-diagnostic matches its own entry (the Control API's hub-admin role route).
    expect(
      matchHubRoute('POST', '/api/tenants/x/directives', { type: 'run-diagnostic' }),
    ).toMatchObject({ auth: 'human-only', scope: 'run-diagnostic' });
    expect(
      principalFor(
        // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
        matchHubRoute('POST', '/api/tenants/x/directives', { type: 'run-diagnostic' })!,
        false,
      ),
    ).toBeNull();
    expect(matchHubRoute('GET', '/api/tenants/x/directives')).toBeNull();
    expect(matchHubRoute('GET', '/api/tenants/x/directives/abc')?.auth).toBe('human-only');
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    expect(principalFor(matchHubRoute('GET', '/api/tenants/x/directives/abc')!, false)).toBeNull();
    expect(matchHubRoute('POST', '/api/tenants/x/directives/abc/result')).toBeNull();
    expect(matchHubRoute('POST', '/api/tenants/x/directives/abc/progress')).toBeNull();
    expect(matchHubRoute('GET', '/api/tenants/x/model-auth')?.auth).toBe('human-only');
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    expect(principalFor(matchHubRoute('GET', '/api/fleet/model-auth')!, false)).toBeNull();
    expect(matchHubRoute('POST', '/api/tenants/x/model-auth/status')).toBeNull();
  });

  it('does not route the Control API writes a hub admin has no business making from Pulse', () => {
    for (const path of [
      '/api/requests/abc/needs-human',
      '/api/requests/abc/applied',
      '/api/requests/abc/cancel',
      '/api/tokens',
      '/api/tenants/x/directives',
      '/api/tenants/x/breakglass',
    ]) {
      expect(matchHubRoute('POST', path)).toBeNull();
    }
    expect(matchHubRoute('GET', '/api/requests/abc/approve')).toBeNull();
    expect(matchHubRoute('GET', '/api/tenants/example/breakglass?status=active')?.pattern).toBe(
      '/api/tenants/:slug/breakglass',
    );
    expect(matchHubRoute('GET', '/api/tenants/a/b/telemetry')).toBeNull();
  });

  it('routes the hub secrets metadata read as the human (PULSE-SECRETS), and no secrets write or tenant secrets route', () => {
    expect(matchHubRoute('GET', '/api/secrets?view=metadata&prefix=platform--')).toMatchObject({
      pattern: '/api/secrets',
      auth: 'human-preferred',
      scope: 'secrets:read-meta',
    });
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    expect(principalFor(matchHubRoute('GET', '/api/secrets')!, true)).toBe('human');
    expect(serverHumanRoutes().has('GET /api/secrets')).toBe(true);
    expect(hubAdminScopes().has('secrets:read-meta')).toBe(true);
    expect(hubAdminScopes().has('secrets:provision')).toBe(false);
    // Secret entry: the value write is human-only, on HUMAN_ROUTES, within the hub-admin scopes.
    expect(matchHubRoute('POST', '/api/secrets/tenant--acme--KEY/value')).toMatchObject({
      auth: 'human-only',
      scope: 'secrets:write-value',
    });
    expect(
      // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
      principalFor(matchHubRoute('POST', '/api/secrets/tenant--acme--KEY/value')!, false),
    ).toBeNull();
    expect(serverHumanRoutes().has('POST /api/secrets/:name/value')).toBe(true);
    expect(hubAdminScopes().has('secrets:write-value')).toBe(true);
    expect(matchHubRoute('GET', '/api/secrets/tenant--acme--KEY/value')).toBeNull();
    expect(matchHubRoute('POST', '/api/secrets')).toBeNull();
    expect(matchHubRoute('POST', '/api/tenants/acme/secrets')).toBeNull();
    expect(matchHubRoute('GET', '/api/tenants/acme/secrets')).toBeNull();
  });

  it('keeps the secrets request links write-free (PULSE-SECRETS.1): the Control API takes no request filing from a person', () => {
    // If the server ever admits a human on request filing, the page's "hand this to a hub agent" panel is out of date:
    // this fails so the link can become a real filing form.
    expect(serverHumanRoutes().has('POST /api/tenants/:slug/requests')).toBe(false);
    expect(serverRoleRoutes().has('POST /api/tenants/:slug/requests')).toBe(false);
    expect(matchHubRoute('POST', '/api/tenants/acme/requests')).toBeNull();
    // Secret entry (2026-10-09) is the one secrets write: a person's value, never a request or a provision.
    expect(
      HUB_ROUTES.filter(
        (r) => r.pattern.startsWith('/api/secrets') || r.pattern.includes('/secrets'),
      ).map((r) => `${r.method} ${r.pattern}`),
    ).toEqual([
      'GET /api/secrets',
      'POST /api/secrets/:name/value',
      'POST /api/secrets/create',
      'POST /api/secrets/:name/reveal',
    ]);
  });

  it('routes the tenant detail reads as the human, and never pod logs or the tenant Argo alias', () => {
    expect(matchHubRoute('GET', '/api/tenants/example')?.pattern).toBe('/api/tenants/:slug');
    expect(matchHubRoute('GET', '/api/tenants/example/pods')?.pattern).toBe(
      '/api/tenants/:slug/pods',
    );
    expect(matchHubRoute('GET', '/api/tenants/example/events?limit=200')?.pattern).toBe(
      '/api/tenants/:slug/events',
    );
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    expect(principalFor(matchHubRoute('GET', '/api/tenants/example/pods')!, true)).toBe('human');
    expect(matchHubRoute('GET', '/api/tenants/example/pods/gateway-0/logs')).toBeNull();
    expect(matchHubRoute('GET', '/api/tenants/example/applications')).toBeNull();
    expect(matchHubRoute('GET', '/api/tenants/example/projects')).toBeNull();
  });

  it('chooses the principal: human when present, service fallback, writes human or nothing', () => {
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    const r = (method: string, path: string) => matchHubRoute(method, path)!;
    expect(principalFor(r('GET', '/api/fleet/status'), true)).toBe('human');
    expect(principalFor(r('GET', '/api/fleet/status'), false)).toBe('service');
    expect(principalFor(r('GET', '/api/runners'), true)).toBe('service');
    expect(principalFor(r('POST', '/api/requests/x/approve'), true)).toBe('human');
    expect(principalFor(r('POST', '/api/requests/x/approve'), false)).toBeNull();
  });
});

describe('reads', () => {
  it('send the human token on human routes and the service token elsewhere', async () => {
    const { calls, fetchImpl } = recorder([
      ['/api/fleet/status', () => json(FLEET_STATUS)],
      ['/api/fleet/spend', () => json(FLEET_SPEND)],
      ['/api/llm/keys', () => json(LLM_KEYS)],
      ['/api/fleet/projects', () => json(FLEET_PROJECTS)],
      ['/api/requests', () => json(REQUESTS)],
      ['/api/tenants/example/breakglass', () => json([])],
      ['/api/tenants', () => json([{ slug: 'example' }])],
    ]);
    const opts = {
      baseUrl: 'http://control-api:8080',
      token: SERVICE,
      humanToken: HUMAN,
      fetchImpl,
    };
    await loadFleet(opts);
    await loadSpend('24h', opts);
    await loadProjects(opts);
    await loadQueue(opts);
    const by = Object.fromEntries(calls.map((c) => [c.path.split('?')[0], c.bearer]));
    expect(by).toEqual({
      '/api/fleet/status': HUMAN,
      '/api/fleet/spend': HUMAN,
      '/api/llm/keys': HUMAN,
      '/api/fleet/projects': HUMAN,
      '/api/requests': HUMAN,
      '/api/reviews': SERVICE,
      '/api/runners': SERVICE,
      '/api/tenants': HUMAN,
      '/api/tenants/example/breakglass': HUMAN,
    });
  });

  it('fall back to the service token for every read when there is no human token', async () => {
    const { calls, fetchImpl } = recorder([
      ['/api/requests', () => json(REQUESTS)],
      ['/api/tenants', () => json([{ slug: 'example' }])],
    ]);
    await loadQueue({
      baseUrl: 'http://control-api:8080',
      token: SERVICE,
      humanToken: null,
      fetchImpl,
    });
    expect(calls.length).toBeGreaterThan(3);
    expect(new Set(calls.map((c) => c.bearer))).toEqual(new Set([SERVICE]));
  });

  it('explain a refused human read as a sign-in or group problem, not a token re-mint', async () => {
    const { fetchImpl } = recorder([
      ['/api/fleet/status', () => json({ error: 'human principal is in no hub-admin group' }, 403)],
      ['/api/fleet/projects', () => json({ error: 'invalid token: audience not accepted' }, 401)],
    ]);
    const c = hubClient({
      baseUrl: 'http://control-api:8080',
      token: SERVICE,
      humanToken: HUMAN,
      fetchImpl,
    });
    const forbidden = await c.read('/api/fleet/status', { scope: 'fleet:read' });
    expect(forbidden).toMatchObject({ ok: false, status: 403 });
    expect(!forbidden.ok && forbidden.notice).toMatch(
      /refused this for your account \(403: human principal is in no hub-admin group\).*hub-admins/,
    );
    const unauth = await c.read('/api/fleet/projects');
    expect(!unauth.ok && unauth.notice).toMatch(
      /sign-in was not accepted.*audience not accepted.*control-api/,
    );
  });

  it('refuse a path that is not in the table without calling the Control API', async () => {
    const { calls, fetchImpl } = recorder();
    expect(
      await hubClient({ baseUrl: 'http://x', token: SERVICE, humanToken: HUMAN, fetchImpl }).read(
        '/api/tokens',
      ),
    ).toEqual({ ok: false, status: 0, notice: NOT_ROUTED });
    expect(calls).toEqual([]);
  });
});

describe('hubWrite (the only write path)', () => {
  it('sends the human token as the bearer, never the service token', async () => {
    process.env.CONTROL_API_TOKEN = SERVICE;
    try {
      const { calls, fetchImpl } = recorder([
        ['/api/requests/r1/approve', () => json({ id: 'r1', status: 'approved' })],
      ]);
      const out = await hubWrite(
        { baseUrl: 'http://control-api:8080', humanToken: HUMAN, fetchImpl },
        '/api/requests/r1/approve',
        { confirmationId: 'cnf_x' },
      );
      expect(out).toEqual({ ok: true, data: { id: 'r1', status: 'approved' } });
      expect(calls).toEqual([{ method: 'POST', path: '/api/requests/r1/approve', bearer: HUMAN }]);
    } finally {
      delete process.env.CONTROL_API_TOKEN;
    }
  });

  it('fails closed without a human token, even with a service token in the environment', async () => {
    process.env.CONTROL_API_TOKEN = SERVICE;
    try {
      const { calls, fetchImpl } = recorder();
      for (const humanToken of [null, undefined, '', '  ']) {
        expect(
          await hubWrite(
            { baseUrl: 'http://control-api:8080', humanToken, fetchImpl },
            '/api/requests/r1/approve',
            {},
          ),
        ).toEqual({ ok: false, status: 401, notice: HUMAN_REQUIRED });
      }
      expect(calls).toEqual([]);
    } finally {
      delete process.env.CONTROL_API_TOKEN;
    }
  });

  it('refuses a route that is not a human-only write', async () => {
    const { calls, fetchImpl } = recorder();
    for (const path of [
      '/api/requests/r1/needs-human',
      '/api/tenants/x/requests',
      '/api/fleet/status',
      '/api/tokens',
      '/api/tenants/x/directives',
    ]) {
      expect(
        await hubWrite({ baseUrl: 'http://x', humanToken: HUMAN, fetchImpl }, path, {}),
      ).toEqual({ ok: false, status: 0, notice: NOT_ROUTED });
    }
    for (const type of ['restart', 'reload-config', 'pause']) {
      expect(
        await hubWrite(
          { baseUrl: 'http://x', humanToken: HUMAN, fetchImpl },
          '/api/tenants/x/directives',
          { type, reason: 'test' },
        ),
      ).toEqual({ ok: false, status: 0, notice: NOT_ROUTED });
    }
    expect(calls).toEqual([]);
  });

  it('sends run-diagnostic as the human (HP18) and nothing else of the directive family', async () => {
    const { calls, fetchImpl } = recorder([
      [
        '/api/tenants/acme/directives',
        () => json({ id: 'd1', type: 'run-diagnostic', status: 'queued' }, 201),
      ],
    ]);
    const out = await hubWrite(
      { baseUrl: 'http://x', humanToken: HUMAN, fetchImpl },
      '/api/tenants/acme/directives',
      { type: 'run-diagnostic', reason: 'agent silent' },
    );
    expect(out).toEqual({ ok: true, data: { id: 'd1', type: 'run-diagnostic', status: 'queued' } });
    expect(calls).toEqual([
      { method: 'POST', path: '/api/tenants/acme/directives', bearer: HUMAN },
    ]);
  });

  it("surfaces a 403 as a clear notice and keeps the Control API's detail fields", async () => {
    const { fetchImpl } = recorder([
      [
        '/api/requests/r1/approve',
        () =>
          json(
            {
              error: 'confirmation required',
              confirmationId: 'cnf_abc',
              confirmationUrl: '/confirm?id=cnf_abc',
            },
            403,
          ),
      ],
      ['/api/requests/r2/reject', () => json({ error: 'scope requests:approve required' }, 403)],
    ]);
    const a = await hubWrite(
      { baseUrl: 'http://x', humanToken: HUMAN, fetchImpl },
      '/api/requests/r1/approve',
      {},
    );
    expect(a).toMatchObject({
      ok: false,
      status: 403,
      error: 'confirmation required',
      details: { confirmationId: 'cnf_abc' },
    });
    const b = await hubWrite(
      { baseUrl: 'http://x', humanToken: HUMAN, fetchImpl },
      '/api/requests/r2/reject',
      {},
    );
    expect(!b.ok && b.notice).toBe(
      'The Control API refused this for your account (403: scope requests:approve required). Hub admin actions need the hub realm group `hub-admins`.',
    );
  });

  it('refuses service-token fallback when allowServiceFallback is false (#98)', async () => {
    const { calls, fetchImpl } = recorder();
    const res = await hubClient({
      baseUrl: 'http://control-api:8080',
      token: SERVICE,
      humanToken: null,
      allowServiceFallback: false,
      fetchImpl,
    }).read('/api/tenants');
    expect(res).toEqual({ ok: false, status: 401, notice: HUMAN_REQUIRED });
    expect(calls).toEqual([]);
  });
});
