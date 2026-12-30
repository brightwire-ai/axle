// The `human` principal end to end over node:http (IT operator plan OP03 acceptance (1), risk R1; ADR-010 (1)):
// the operator route list is the only surface, the realm's binding filters every route, a tenant-realm token
// never reaches a hub route, and human-as-data fields (approver identity, break-glass identity) come from the
// verified token.

import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { buildRouter, createHandler, HUMAN_ROUTES, requireHumanRoute } from '../src/app.js';
import { createAuthenticator, mintHubAgentToken } from '../src/auth.js';
import { MemoryMentionQueue } from '../src/mention-queue.js';
import { OidcVerifier } from '../src/oidc.js';
import { Requests } from '../src/requests.js';
import { scopesForRole } from '../src/scopes.js';
import { parseProvisionPolicy, Secrets } from '../src/secrets.js';
import { FakeAudit, FakeGcp, FakeReqPool } from './fakes.js';
import {
  ACME_ISSUER,
  ACME_JWKS,
  claims,
  HUB_JWKS,
  jwksFetch,
  makeKey,
  mint,
  oidcConfig,
} from './oidc_helpers.js';

const HUB = 'H'.repeat(48);
const hubKey = makeKey('RS256', 'hub-1');
const acmeKey = makeKey('RS256', 'acme-1');
const agent = mintHubAgentToken('support');

const hubOp = () => mint(hubKey, claims());
const acmeOp = () => mint(acmeKey, claims({ iss: ACME_ISSUER, email: 'it@acme.example.test' }));

function services(calls) {
  const reqs = {
    'req-acme': { id: 'req-acme', slug: 'acme', status: 'needs-human' },
    'req-other': { id: 'req-other', slug: 'other', status: 'needs-human' },
  };
  const commentPool = new FakeReqPool({ now: () => Date.parse('2026-10-23T00:00:00.000Z') });
  commentPool.rows.push({
    id: 'req-acme',
    slug: 'acme',
    kind: 'support',
    summary: 'help',
    payload: { category: 'incident' },
    status: 'open',
    requester: 'tenant:acme',
    decidedBy: null,
    decisionNote: null,
    approval: null,
    application: {},
    createdAt: new Date('2026-10-23T00:00:00.000Z'),
    updatedAt: new Date('2026-10-23T00:00:00.000Z'),
    appliedAt: null,
    closeReason: null,
    trackingRef: null,
  });
  const commentApi = new Requests({
    pool: commentPool,
    audit: { append: async (event) => calls.commentAudit.push(event) },
    github: null,
    fleet: {},
  });
  return {
    tenants: {
      mustExist: async (slug) => ({ slug }),
      list: async () => [{ slug: 'acme' }, { slug: 'other' }],
      get: async (slug) => ({ slug }),
    },
    directives: {
      create: async (slug, input, principal) => {
        calls.directives.push({ slug, input, principal });
        return { id: 'd1', slug, type: input.type };
      },
      get: async (slug, id) =>
        id === 'diag-1'
          ? { id, slug, type: 'run-diagnostic', status: 'done' }
          : id === 'restart-1'
            ? { id, slug, type: 'restart', status: 'done' }
            : null,
      list: async (slug, opts) => {
        calls.lists.push({ slug, opts });
        return [];
      },
    },
    telemetry: { latest: async () => ({}) },
    audit: {
      list: async (slug) => [{ slug, event: 'x.y' }],
      append: async (e) => ({ id: 'aud-1', ...e }),
    },
    mentionQueue: new MemoryMentionQueue(),
    requests: {
      list: async ({ slug } = {}) => Object.values(reqs).filter((r) => !slug || r.slug === slug),
      get: async (id) => reqs[id] || null,
      preview: async (id) => {
        calls.preview.push(id);
        return {
          id,
          kind: 'budget',
          payloadHash: 'abc',
          updatedAt: '2026-10-08T00:00:00.000Z',
          delegation: { inside: true, policy: 'policies/delegation.yaml' },
        };
      },
      approve: async (id, principal, body) => {
        calls.approve.push({ id, principal, body });
        return { id, status: 'approved' };
      },
      reject: async (id, principal, body) => {
        calls.reject.push({ id, principal, body });
        return { id, status: 'rejected' };
      },
      close: async (id, principal, body) => {
        calls.close.push({ id, principal, body });
        return {
          id,
          status: 'closed',
          closeReason: body.closeReason,
          outcome:
            'Closed by Hub Admin, not refused. Reason: tracked_elsewhere. Do not re-file; see trackingRef.',
        };
      },
      transition: async (id, to, principal, note) => {
        calls.transition.push({ id, to, principal, note });
        return { id, status: to };
      },
      markAppliedByHubAdmin: async (id, principal, body) => {
        calls.applied.push({ id, principal, body });
        return { id, status: 'applied' };
      },
      listComments: (id, principal) => commentApi.listComments(id, principal),
      addComment: (id, principal, body) => commentApi.addComment(id, principal, body),
    },
    tokens: { mintHubAgent: async () => ({}), listByKind: async () => [] },
    secrets: calls.secrets,
    breakglass: {
      grant: async (slug, input, principal) => {
        calls.grant.push({ slug, input, principal });
        return { id: 'bg-1', slug, ...input, status: 'active' };
      },
      list: async (slug) => [{ id: 'bg-1', slug }],
      get: async (slug, id) => ({ id, slug }),
      revoke: async (slug, id, principal) => {
        calls.revoke.push({ slug, id, principal });
        return { id, status: 'revoked' };
      },
    },
  };
}

async function withServer(fn, { oidc = true, confirmationAuth = null } = {}) {
  const calls = {
    approve: [],
    reject: [],
    close: [],
    grant: [],
    revoke: [],
    directives: [],
    lists: [],
    preview: [],
    applied: [],
    transition: [],
    commentAudit: [],
  };
  // Hub Secrets page (PULSE-SECRETS): a real Secrets over the Secret Manager fake, so the route runs end to end.
  calls.secretsGcp = new FakeGcp();
  calls.secretsGcp.secrets['platform--hub-agents--CONTROL_API_TOKEN_X'] = {
    labels: { 'axle-managed-by': 'control-api' },
    versions: ['fixture-value-platform-1'],
  };
  calls.secretsGcp.secrets['tenant--acme--API_KEY'] = {
    labels: {},
    versions: ['fixture-value-acme-1', 'fixture-value-acme-2'],
  };
  calls.secretsAudit = new FakeAudit();
  calls.secrets = new Secrets({
    gcp: calls.secretsGcp,
    audit: calls.secretsAudit,
    policy: parseProvisionPolicy(JSON.stringify({ platformNames: ['platform--hub-agents--*'] })),
    hubSlug: 'hub',
  });
  const router = buildRouter(services(calls));
  const verifier = oidc
    ? new OidcVerifier({
        config: oidcConfig(),
        fetch: jwksFetch({ [HUB_JWKS]: [hubKey], [ACME_JWKS]: [acmeKey] }),
      })
    : null;
  const authenticator = createAuthenticator({
    hubToken: HUB,
    lookupTenantToken: async (h) =>
      h === agent.hash
        ? {
            id: 'k',
            slug: 'hub',
            kind: 'hub-agent',
            role: 'support',
            persona: 'support',
            scopes: scopesForRole('support'),
          }
        : null,
    oidc: verifier,
  });
  const server = createServer(
    createHandler({ router, authenticator, readiness: async () => true, confirmationAuth }),
  );
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (token, method, path, body) => {
    const res = await fetch(base + path, {
      method,
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null, headers: res.headers };
  };
  try {
    await fn({ call, calls, router, base });
  } finally {
    server.close();
  }
}

test('route inventory: the operator list exists in the router, and every other route refuses a human principal', async () => {
  await withServer(async ({ router }) => {
    const human = { kind: 'human', binding: 'hub', slug: null };
    const known = new Set(router.routes.map((r) => `${r.method} ${r.pattern}`));
    for (const key of Object.keys(HUMAN_ROUTES))
      assert.ok(known.has(key), `${key} is a real route`);
    let refused = 0;
    for (const r of router.routes) {
      const key = `${r.method} ${r.pattern}`;
      if (Object.hasOwn(HUMAN_ROUTES, key))
        assert.doesNotThrow(
          () => requireHumanRoute(human, r.method, r.pattern, { slug: 'acme' }),
          key,
        );
      else {
        assert.throws(
          () => requireHumanRoute(human, r.method, r.pattern, { slug: 'acme' }),
          (e) => e.status === 403 && /human principal not accepted on this route/.test(e.message),
          key,
        );
        refused += 1;
      }
    }
    assert.ok(refused > 40, `most routes refuse humans (${refused})`);
    // ADR-010 (8): every operator write is an approval, a break-glass record, a request close, or (2026-10-09) the confirmed secret entry;
    // no token, provision, runner or directive route.
    const writes = Object.keys(HUMAN_ROUTES)
      .filter((k) => !k.startsWith('GET '))
      .sort();
    assert.deepEqual(writes, [
      'POST /api/confirmations',
      'POST /api/confirmations/:id/accept',
      'POST /api/requests/:id/approve',
      'POST /api/requests/:id/close',
      'POST /api/requests/:id/reject',
      'POST /api/secrets/:name/value',
      'POST /api/tenants/:slug/breakglass',
      'POST /api/tenants/:slug/breakglass/:id/revoke',
    ]);
    // The one secrets route is the metadata read for the hub Secrets page (PULSE-SECRETS); no provision route.
    const secretRoutes = Object.keys(HUMAN_ROUTES).filter((k) => /secrets/.test(k));
    // The metadata read for the hub Secrets page, and the confirmed secret entry (no provision route).
    assert.deepEqual(secretRoutes, ['GET /api/secrets', 'POST /api/secrets/:name/value']);
    for (const k of Object.keys(HUMAN_ROUTES))
      if (!secretRoutes.includes(k))
        assert.ok(
          !/\/api\/(tokens|secrets|runners|scopes)|directives|mcp-token|tenants\/:slug\/(tokens|secrets|runners|spend|telemetry)/.test(
            k,
          ),
          `${k} is not an operator route`,
        );
    for (const v of Object.values(HUMAN_ROUTES)) assert.ok(['hub', 'tenant', 'record'].includes(v));
    assert.doesNotThrow(
      () => requireHumanRoute({ kind: 'hub' }, 'POST', '/api/tokens'),
      'other principals are untouched',
    );
  });
});

test('hub operator reads the fleet and is refused on token, secret, runner, directive and unlisted routes', async () => {
  await withServer(async ({ call }) => {
    const t = hubOp();
    let res = await call(t, 'GET', '/api/tenants');
    assert.equal(res.status, 200);
    assert.deepEqual(
      res.body.map((x) => x.slug),
      ['acme', 'other'],
    );
    assert.equal((await call(t, 'GET', '/api/tenants/other/audit')).status, 200);
    assert.equal((await call(t, 'GET', '/api/requests')).status, 200);
    for (const [method, path, body, errorRe] of [
      ['GET', '/api/tokens'],
      ['POST', '/api/tokens', { kind: 'hub-agent', persona: 'x', role: 'admin' }],
      ['DELETE', '/api/tokens/abc'],
      ['POST', '/api/tenants/acme/tokens', {}],
      ['POST', '/api/secrets', { name: 'platform--x--Y' }],
      ['POST', '/api/tenants/acme/secrets', { name: 'tenant--acme--Y' }],
      ['POST', '/api/runners', { repo: 'org/x' }],
      ['POST', '/api/runners/00000000-0000-4000-8000-000000000000/cancel'],
      [
        'POST',
        '/api/tenants/acme/directives',
        { type: 'restart', reason: 'operator drill', ticket: 'T-100' },
        /a hub admin may only send run-diagnostic or model-auth directives/,
      ],
      [
        'POST',
        '/api/tenants/acme/directives',
        { type: 'reload-config', reason: 'operator drill', ticket: 'T-100' },
        /a hub admin may only send run-diagnostic or model-auth directives/,
      ],
      [
        'POST',
        '/api/tenants/acme/directives',
        { type: 'pause', reason: 'operator drill', ticket: 'T-100' },
        /a hub admin may only send run-diagnostic or model-auth directives/,
      ],
      [
        'POST',
        '/api/tenants/acme/directives',
        {
          type: 'hub-notice',
          reason: 'operator drill',
          ticket: 'T-100',
          params: { channel: 'msteams', target: 'conversation:19:abc@thread.tacv2', message: 'hi' },
        },
        /a hub admin may only send run-diagnostic or model-auth directives/,
      ],
      ['GET', '/api/tenants/acme/telemetry'],
      ['POST', '/api/requests/req-acme/needs-human', { note: 'not now' }],
      // Off channel mcp the hub-admin reaches the handler (requests_applied) but not transition(): hub token only.
      ['POST', '/api/requests/req-acme/applied', { note: 'done by hand' }, /hub token required/],
      ['POST', '/api/tenants', { slug: 'newco' }],
    ]) {
      res = await call(t, method, path, body);
      assert.equal(res.status, 403, `${method} ${path}`);
      assert.match(
        res.body.error,
        errorRe || /human principal not accepted on this route/,
        `${method} ${path}`,
      );
    }
  });
});

test('hub admin runs run-diagnostic on any tenant and reads only run-diagnostic results; tenant-realm and spoke humans refused', async () => {
  await withServer(async ({ call, calls }) => {
    const t = hubOp();
    let res = await call(t, 'POST', '/api/tenants/acme/directives', {
      type: 'run-diagnostic',
      reason: 'agent silent',
      ticket: 'T-101',
    });
    assert.equal(res.status, 201);
    assert.equal(calls.directives.length, 1);
    assert.equal(calls.directives[0].slug, 'acme');
    assert.equal(calls.directives[0].input.type, 'run-diagnostic');
    assert.equal(calls.directives[0].principal.kind, 'human');
    res = await call(t, 'GET', '/api/tenants/acme/directives/diag-1');
    assert.equal(res.status, 200);
    assert.equal(res.body.type, 'run-diagnostic');
    res = await call(t, 'GET', '/api/tenants/acme/directives/restart-1');
    assert.equal(res.status, 404, 'other directive types are not readable by a human');
    // MS01: the hub admin's directive list is narrowed to the model-auth types, whatever ?type= asks.
    assert.equal((await call(t, 'GET', '/api/tenants/acme/directives')).status, 200);
    assert.deepEqual(calls.lists.at(-1).opts.types, [
      'model-auth-login',
      'model-auth-logout',
      'model-auth-refresh',
      'model-auth-clear-cooldown',
      'model-auth-probe',
    ]);
    assert.equal((await call(t, 'GET', '/api/tenants/acme/directives?type=restart')).status, 200);
    assert.deepEqual(
      calls.lists.at(-1).opts.types,
      [],
      'a non-model-auth type filter lists nothing',
    );
    const a = acmeOp();
    assert.equal(
      (
        await call(a, 'POST', '/api/tenants/acme/directives', {
          type: 'run-diagnostic',
          reason: 'own tenant',
          ticket: 'T-1',
        })
      ).status,
      403,
    );
    assert.equal((await call(a, 'GET', '/api/tenants/acme/directives/diag-1')).status, 403);
    assert.equal(calls.directives.length, 1);
  });
});

test('tenant-realm operator: own tenant only; a tenant token on a hub route -> 403', async () => {
  await withServer(async ({ call, calls }) => {
    const t = acmeOp();
    let res = await call(t, 'GET', '/api/tenants');
    assert.equal(res.status, 200);
    assert.deepEqual(res.body, [{ slug: 'acme' }], 'the fleet list is filtered to the binding');
    assert.equal((await call(t, 'GET', '/api/tenants/acme/audit')).status, 200);
    assert.equal((await call(t, 'GET', '/api/tenants/acme/requests')).status, 200);
    assert.equal((await call(t, 'GET', '/api/requests/req-acme')).status, 200);
    res = await call(t, 'GET', '/api/tenants/other/audit');
    assert.equal(res.status, 403);
    assert.match(res.body.error, /not bound to this tenant/);
    assert.equal(
      (await call(t, 'GET', '/api/requests/req-other')).status,
      403,
      'record of another tenant',
    );
    assert.equal((await call(t, 'GET', '/api/tenants/other/breakglass')).status, 403);
    for (const [method, path, body] of [
      ['GET', '/api/requests'],
      ['POST', '/api/requests/req-acme/approve', {}],
      ['POST', '/api/requests/req-acme/reject', { note: 'not this tenant' }],
      ['POST', '/api/tenants/acme/breakglass', { ticket: 'T-100', reason: 'restore access' }],
      ['GET', '/api/releases'],
      ['GET', '/api/repos'],
      ['GET', '/api/docs?repo=x&path=y'],
      ['GET', '/api/diagnostics/namespaces'],
      ['GET', '/api/llm-proxy/health'],
    ]) {
      res = await call(t, method, path, body);
      assert.equal(res.status, 403, `${method} ${path}`);
      assert.match(
        res.body.error,
        /tenant-bound operator token on a hub route/,
        `${method} ${path}`,
      );
    }
    assert.equal(calls.approve.length + calls.grant.length, 0, 'no write reached a service');
  });
});

test('claim failures over HTTP: expired, wrong issuer, wrong audience -> 401 with WWW-Authenticate; missing group, no MFA -> 403', async () => {
  await withServer(async ({ call }) => {
    const t = Math.floor(Date.now() / 1000);
    for (const bad of [
      claims({ exp: t - 120 }),
      claims({ iss: 'https://auth.example.test/realms/other' }),
      claims({ aud: 'account' }),
    ]) {
      const res = await call(mint(hubKey, bad), 'GET', '/api/tenants');
      assert.equal(res.status, 401);
      assert.equal(res.headers.get('www-authenticate'), 'Bearer');
    }
    assert.equal(
      (await call(mint(hubKey, claims({ groups: ['/staff'] })), 'GET', '/api/tenants')).status,
      403,
    );
    assert.equal(
      (await call(mint(hubKey, claims({ amr: ['pwd'] })), 'GET', '/api/tenants')).status,
      403,
    );
  });
});

test('OIDC unset: a valid operator token is 401 on every route; hub token and persona tokens unchanged', async () => {
  await withServer(
    async ({ call }) => {
      for (const path of ['/api/tenants', '/api/requests', '/api/tenants/acme/audit'])
        assert.equal((await call(hubOp(), 'GET', path)).status, 401, path);
      assert.equal((await call(HUB, 'GET', '/api/tenants')).status, 200);
      assert.equal((await call(agent.token, 'GET', '/api/requests')).status, 200);
    },
    { oidc: false },
  );
});

async function withConfirmation(call, token, requestId, action, body) {
  const made = await call(token, 'POST', '/api/confirmations', { requestId, action });
  // biome-ignore lint/complexity/useOptionalChain: rewrite can change short-circuit behavior
  assert.equal(made.status, 200, made.body && made.body.error);
  const accepted = await call(token, 'POST', `/api/confirmations/${made.body.id}/accept`, {});
  // biome-ignore lint/complexity/useOptionalChain: rewrite can change short-circuit behavior
  assert.equal(accepted.status, 200, accepted.body && accepted.body.error);
  const verb = action === 'request.reject' ? 'reject' : 'approve';
  return call(token, 'POST', `/api/requests/${requestId}/${verb}`, {
    ...body,
    confirmationId: made.body.id,
  });
}

test('mcp channel skips the browser confirmation for a hub-admin and is refused for an agent or the hub token', async () => {
  await withServer(async ({ call, calls }) => {
    const res = await call(hubOp(), 'POST', '/api/requests/req-acme/approve', {
      channel: 'mcp',
      note: 'from the assistant',
      payloadHash: 'a'.repeat(64),
      updatedAt: '2026-10-08T00:00:00.000Z',
    });
    // biome-ignore lint/complexity/useOptionalChain: rewrite can change short-circuit behavior
    assert.equal(res.status, 200, res.body && res.body.error);
    assert.equal(calls.approve.length, 1);
    assert.equal(calls.approve[0].body.channel, 'mcp');
    assert.equal(calls.approve[0].principal.role, 'hub-admin');
    assert.equal(calls.approve[0].principal.kind, 'human');
    assert.equal(calls.approve[0].body.confirmationId, undefined);
    const preview = await call(hubOp(), 'GET', '/api/requests/req-acme/preview');
    assert.equal(preview.status, 200);
    assert.equal(preview.body.delegation.policy, 'policies/delegation.yaml');
    assert.equal(calls.preview.length, 1);
    const agentDenied = await call(agent.token, 'POST', '/api/requests/req-acme/approve', {
      channel: 'mcp',
      note: 'no',
      payloadHash: 'a'.repeat(64),
      updatedAt: '2026-10-08T00:00:00.000Z',
    });
    assert.equal(agentDenied.status, 403);
    assert.match(agentDenied.body.error, /hub-admin/);
    assert.equal(calls.approve.length, 1);
    const hubDenied = await call(HUB, 'POST', '/api/requests/req-acme/reject', {
      channel: 'mcp',
      note: 'no',
    });
    assert.equal(hubDenied.status, 403);
    assert.equal(calls.reject.length, 0);
    assert.equal(
      (await call(agent.token, 'GET', '/api/requests/req-acme/preview')).status,
      200,
      'a hub agent previews before it closes a support request',
    );
    assert.equal((await call(acmeOp(), 'GET', '/api/requests/req-acme/preview')).status, 403);
  });
});

test('approve: the operator is the approver (principal passed through); a hub-agent persona path is unchanged', async () => {
  await withServer(async ({ call, calls, base }) => {
    const token = hubOp();
    const denied = await call(token, 'POST', '/api/requests/req-acme/approve', {
      note: 'no confirmation',
    });
    assert.equal(denied.status, 403);
    assert.match(denied.body.confirmationUrl, /^\/confirm\?id=cnf_/);
    const page = await fetch(base + denied.body.confirmationUrl);
    assert.equal(page.status, 200);
    assert.match(await page.text(), /Confirm this action/);
    const res = await withConfirmation(call, token, 'req-acme', 'request.approve', {
      note: 'reviewed the budget change',
    });
    assert.equal(res.status, 200);
    assert.equal(calls.approve.length, 1);
    assert.equal(calls.approve[0].principal.kind, 'human');
    assert.equal(calls.approve[0].principal.email, 'casey@example.test');
    assert.equal(
      (await call(agent.token, 'POST', '/api/requests/req-acme/approve', {})).status,
      200,
      'support persona holds requests:approve',
    );
  });
});

test('the confirmation page starts a public PKCE login when an issuer is configured', async () => {
  await withServer(
    async ({ call, base }) => {
      const denied = await call(hubOp(), 'POST', '/api/requests/req-acme/approve', {});
      const page = await fetch(base + denied.body.confirmationUrl);
      const html = await page.text();
      assert.match(html, /client_id/);
      assert.match(html, /auth\.example\.test/);
      assert.match(html, /operator/);
      assert.match(html, /127\.0\.0\.1/);
      assert.match(html, /location\.origin \+ '\/confirm'/);
      assert.doesNotMatch(html, /client_secret/);
      const id = new URL(denied.body.confirmationUrl, base).searchParams.get('id');
      const callback = await fetch(`${base}/?code=abc&state=${id}`);
      assert.equal(callback.status, 200);
      assert.match(await callback.text(), /Confirm this action/);
      assert.equal((await fetch(`${base}/?state=cnf_missing`)).status, 404);
      // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
      assert.equal((await fetch(base + '/')).status, 401);
    },
    { confirmationAuth: { issuer: 'https://auth.example.test/realms/hub', clientId: 'operator' } },
  );
});

test('reject: an operator and a hub-admin may reject; a hub-agent and every other human route stay refused', async () => {
  await withServer(async ({ call, calls }) => {
    const operator = hubOp();
    let res = await withConfirmation(call, operator, 'req-acme', 'request.reject', {
      note: 'not this change',
    });
    assert.equal(res.status, 200);
    assert.equal(calls.reject.length, 1);
    assert.equal(calls.reject[0].principal.kind, 'human');
    assert.equal(calls.reject[0].principal.role, 'hub-admin');
    assert.equal(calls.reject[0].principal.coreApproval, true);
    assert.equal(calls.reject[0].principal.email, 'casey@example.test');
    assert.equal(calls.reject[0].body.note, 'not this change');
    assert.equal(
      calls.reject[0].body.confirmed,
      undefined,
      'rejection does not require a confirmation boolean',
    );

    const admin = mint(hubKey, claims({ groups: ['/hub-admins'] }));
    res = await withConfirmation(call, admin, 'req-acme', 'request.reject', {
      note: 'core change rejected',
      confirmed: true,
      coreApproval: true,
    });
    assert.equal(res.status, 200);
    assert.equal(calls.reject[1].principal.role, 'hub-admin');
    assert.equal(
      calls.reject[1].principal.coreApproval,
      true,
      'the entitlement comes from the token, not the body',
    );
    assert.equal(
      calls.reject[1].body.confirmed,
      true,
      'the boolean is data on the body and is not how the route authorizes',
    );

    res = await call(agent.token, 'POST', '/api/requests/req-acme/reject', {
      note: 'persona',
      confirmed: true,
    });
    assert.equal(res.status, 403);
    // A hub-agent is refused: without requests:triage by the scope check, with it because req-acme is not a
    // support request (fleet self-improvement P1d lets the support role reject support requests only).
    assert.match(res.body.error, /hub token required|requests:triage|support requests only/);
    assert.equal(calls.reject.length, 2, 'a hub-agent reject does not reach the service');
    assert.equal(
      (await call(HUB, 'POST', '/api/requests/req-acme/reject', { note: 'hub break-glass' }))
        .status,
      200,
    );
    assert.equal(calls.reject[2].principal.kind, 'hub');
  });
});

test('close: a hub-admin may close on channel mcp without a browser confirmation; a hub-agent and a spoke are refused', async () => {
  await withServer(async ({ call, calls }) => {
    const body = {
      channel: 'mcp',
      closeReason: 'tracked_elsewhere',
      note: 'fleet card',
      payloadHash: 'a'.repeat(64),
      updatedAt: '2026-10-09T00:00:00.000Z',
      trackingRef: 'https://boards.example.test/cards/1878',
    };
    const res = await call(hubOp(), 'POST', '/api/requests/req-acme/close', body);
    // biome-ignore lint/complexity/useOptionalChain: rewrite can change short-circuit behavior
    assert.equal(res.status, 200, res.body && res.body.error);
    assert.equal(res.body.status, 'closed');
    assert.match(res.body.outcome, /not refused/);
    assert.equal(calls.close.length, 1);
    assert.equal(calls.close[0].principal.role, 'hub-admin');
    assert.equal(calls.close[0].principal.binding, 'hub');
    assert.equal(calls.close[0].body.closeReason, 'tracked_elsewhere');
    assert.equal(calls.close[0].body.confirmationId, undefined);

    const agentDenied = await call(agent.token, 'POST', '/api/requests/req-acme/close', body);
    assert.equal(agentDenied.status, 403);
    assert.match(agentDenied.body.error, /support requests only/);
    const spoke = await call(acmeOp(), 'POST', '/api/requests/req-acme/close', body);
    assert.equal(spoke.status, 403);
    assert.equal(calls.close.length, 1);

    const hubOk = await call(HUB, 'POST', '/api/requests/req-acme/close', {
      closeReason: 'duplicate',
    });
    assert.equal(hubOk.status, 200);
    assert.equal(calls.close[1].principal.kind, 'hub');
    assert.equal(calls.close[1].body.closeReason, 'duplicate');
  });
});

test('break-glass: identity filled from the principal; another identity -> 403; hub-agent personas still refused', async () => {
  await withServer(async ({ call, calls }) => {
    let res = await call(hubOp(), 'POST', '/api/tenants/acme/breakglass', {
      ticket: 'INC-2041',
      reason: 'gateway pod stuck, annotate Service',
      durationMinutes: 10,
    });
    assert.equal(res.status, 201);
    assert.equal(calls.grant[0].input.identity, 'casey@example.test');
    assert.equal(calls.grant[0].principal.kind, 'human');
    res = await call(hubOp(), 'POST', '/api/tenants/acme/breakglass', {
      identity: 'someone@example.test',
      ticket: 'INC-2041',
      reason: 'gateway pod stuck, annotate Service',
    });
    assert.equal(res.status, 403);
    assert.match(res.body.error, /own identity/);
    res = await call(hubOp(), 'POST', '/api/tenants/acme/breakglass', {
      identity: 'CASEY@example.test',
      ticket: 'INC-2041',
      reason: 'gateway pod stuck, annotate Service',
    });
    assert.equal(res.status, 201, 'the same identity in another case is accepted');
    assert.equal(
      (
        await call(hubOp(), 'POST', '/api/tenants/acme/breakglass/bg-1/revoke', {
          note: 'done with the fix',
        })
      ).status,
      200,
    );
    assert.equal(calls.revoke[0].principal.kind, 'human');
    assert.equal(
      (await call(hubOp(), 'GET', '/api/tenants/acme/breakglass')).status,
      200,
      'operator reads windows (audit:read)',
    );
    assert.equal(
      (
        await call(agent.token, 'POST', '/api/tenants/acme/breakglass', {
          identity: 'a@example.test',
          ticket: 'INC-2041',
          reason: 'persona attempt at elevation',
        })
      ).status,
      403,
    );
    assert.equal(
      (await call(agent.token, 'GET', '/api/tenants/acme/breakglass')).status,
      403,
      'personas do not read windows',
    );
  });
});

test('hub Secrets page (PULSE-SECRETS): a hub-admin human lists names and metadata, audited as the person; provision and tenant secrets routes stay refused', async () => {
  await withServer(async ({ call, calls }) => {
    const res = await call(hubOp(), 'GET', '/api/secrets?view=metadata');
    assert.equal(res.status, 200);
    assert.deepEqual(
      res.body.items.map((r) => r.name),
      ['platform--hub-agents--CONTROL_API_TOKEN_X', 'tenant--acme--API_KEY'],
    );
    assert.equal(res.body.items[1].versionCount, 2);
    const text = JSON.stringify(res.body);
    for (const v of Object.values(calls.secretsGcp.secrets).flatMap((x) => x.versions))
      assert.ok(!text.includes(v), 'no value in the response');
    const ev = calls.secretsAudit.events.at(-1);
    assert.equal(ev.event, 'secrets.list');
    assert.match(ev.actor, /^human:/);
    assert.equal(ev.data.count, 2);
    // The hub-scoped list is a metadata read too.
    assert.equal((await call(hubOp(), 'GET', '/api/secrets')).status, 200);
    assert.equal((await call(hubOp(), 'GET', '/api/secrets?view=values')).status, 400);
    // Provision (secrets:provision) and the tenant secrets routes are not operator routes.
    for (const [method, path, body] of [
      ['POST', '/api/secrets', { name: 'platform--hub-agents--NEW_KEY', kind: 'placeholder' }],
      ['POST', '/api/tenants/acme/secrets', { name: 'tenant--acme--NEW_KEY', kind: 'placeholder' }],
      ['GET', '/api/tenants/acme/secrets'],
    ]) {
      const r = await call(hubOp(), method, path, body);
      assert.equal(r.status, 403, `${method} ${path}`);
      assert.match(r.body.error, /human principal not accepted on this route/);
    }
    assert.ok(
      !calls.secretsGcp.secrets['platform--hub-agents--NEW_KEY'] &&
        !calls.secretsGcp.secrets['tenant--acme--NEW_KEY'],
      'nothing created',
    );
    // A tenant-realm human never reaches the hub-wide list; a non-admin persona is refused as before.
    assert.equal((await call(acmeOp(), 'GET', '/api/secrets?view=metadata')).status, 403);
    assert.equal((await call(agent.token, 'GET', '/api/secrets?view=metadata')).status, 403);
  });
});

test('openapi.yaml lists the operator scheme on exactly the operator routes', async () => {
  const { readFile } = await import('node:fs/promises');
  const lines = (await readFile(new URL('../openapi.yaml', import.meta.url), 'utf8')).split('\n');
  const found = [];
  let path = null;
  let method = null;
  for (const l of lines) {
    const p = /^ {2}(\/api\/\S+):$/.exec(l);
    if (p) {
      path = p[1].replace(/\{([a-zA-Z]+)\}/g, ':$1');
      method = null;
      continue;
    }
    const m = /^ {4}(get|post|put|delete|patch):/.exec(l);
    if (m) method = m[1].toUpperCase();
    if (path && method && l.includes('{ operator: [] }')) found.push(`${method} ${path}`);
  }
  assert.deepEqual(found.sort(), Object.keys(HUMAN_ROUTES).sort());
  assert.ok(
    lines.some((l) => /^ {4}operator:$/.test(l)),
    'securitySchemes.operator',
  );
});

test('POST /api/requests/:id/applied: channel mcp is the hub-realm hub-admin only; the hub token path is unchanged', async () => {
  await withServer(async ({ call, calls }) => {
    const body = {
      channel: 'mcp',
      note: 'closed the stale PR by hand',
      payloadHash: 'a'.repeat(64),
      updatedAt: '2026-10-08T00:00:00.000Z',
    };
    const ok = await call(hubOp(), 'POST', '/api/requests/req-acme/applied', body);
    // biome-ignore lint/complexity/useOptionalChain: rewrite can change short-circuit behavior
    assert.equal(ok.status, 200, ok.body && ok.body.error);
    assert.equal(calls.applied.length, 1);
    assert.equal(calls.applied[0].principal.kind, 'human');
    assert.equal(calls.applied[0].principal.role, 'hub-admin');
    assert.equal(calls.applied[0].principal.binding, 'hub');
    assert.equal(calls.applied[0].body.confirmationId, undefined);

    // A hub-admin without channel mcp does not reach transition(): applied stays hub-token only off the mcp channel.
    const noChannel = await call(hubOp(), 'POST', '/api/requests/req-acme/applied', {
      note: 'no channel',
    });
    assert.equal(noChannel.status, 403);
    // Hub-agent persona (even with requests:approve-like scopes), the hub token on channel mcp, a tenant-realm
    // hub-admin group member and a spoke-admin are refused.
    const agentDenied = await call(agent.token, 'POST', '/api/requests/req-acme/applied', body);
    assert.equal(agentDenied.status, 403);
    const hubOnMcp = await call(HUB, 'POST', '/api/requests/req-acme/applied', body);
    assert.equal(hubOnMcp.status, 403);
    const tenantRealm = await call(acmeOp(), 'POST', '/api/requests/req-acme/applied', body);
    assert.equal(tenantRealm.status, 403);
    const spokeAdmin = await call(
      mint(
        acmeKey,
        claims({ iss: ACME_ISSUER, email: 'it@acme.example.test', groups: ['/spoke-admins'] }),
      ),
      'POST',
      '/api/requests/req-acme/applied',
      body,
    );
    assert.equal(spokeAdmin.status, 403);
    assert.equal(calls.applied.length, 1, 'no refused caller reached markAppliedByHubAdmin');
    assert.equal(calls.transition.length, 0);

    // The hub token keeps its existing transition() path.
    const hubOk = await call(HUB, 'POST', '/api/requests/req-acme/applied', {
      note: 'done by hand',
    });
    assert.equal(hubOk.status, 200);
    assert.equal(calls.transition.length, 1);
    assert.equal(calls.transition[0].to, 'applied');
    assert.equal(calls.applied.length, 1);
  });
});

test('POST /api/requests/:id/comments is hub-admin and hub-agent; the owning spoke-admin can read', async () => {
  await withServer(async ({ call, calls }) => {
    const posted = await call(hubOp(), 'POST', '/api/requests/req-acme/comments', {
      body: 'checked the gateway log',
    });
    // biome-ignore lint/complexity/useOptionalChain: rewrite can change short-circuit behavior
    assert.equal(posted.status, 201, posted.body && posted.body.error);
    assert.equal(posted.body.comment.author, 'hub-admin:casey@example.test');
    assert.equal(posted.body.request.status, 'open');
    assert.match(posted.body.request.payloadHash, /^[a-f0-9]{64}$/);
    assert.equal(posted.body.request.updatedAt, '2026-10-23T00:00:00.000Z');
    const again = await call(hubOp(), 'GET', '/api/requests/req-acme/comments');
    assert.equal(again.status, 200);
    assert.equal(again.body.comments.length, 1);
    assert.equal(again.body.comments[0].body, 'checked the gateway log');

    const agentPosted = await call(agent.token, 'POST', '/api/requests/req-acme/comments', {
      body: 'hub agent note',
    });
    // biome-ignore lint/complexity/useOptionalChain: rewrite can change short-circuit behavior
    assert.equal(agentPosted.status, 201, agentPosted.body && agentPosted.body.error);
    assert.equal(agentPosted.body.comment.author, 'hub-agent:support');
    assert.equal(agentPosted.body.request.updatedAt, '2026-10-23T00:00:00.000Z');
    assert.equal(agentPosted.body.request.payloadHash, posted.body.request.payloadHash);

    const spokeAdmin = mint(
      acmeKey,
      claims({
        iss: ACME_ISSUER,
        email: 'it@acme.example.test',
        groups: ['/spoke-admins'],
        sub: 'spoke-admin-sub',
      }),
    );
    const spokeWrite = await call(spokeAdmin, 'POST', '/api/requests/req-acme/comments', {
      body: 'the spoke added the filename',
    });
    // biome-ignore lint/complexity/useOptionalChain: rewrite can change short-circuit behavior
    assert.equal(spokeWrite.status, 201, spokeWrite.body && spokeWrite.body.error);
    assert.equal(spokeWrite.body.comment.author, 'spoke-admin:it@acme.example.test');
    const spokeRead = await call(spokeAdmin, 'GET', '/api/requests/req-acme/comments');
    assert.equal(spokeRead.status, 200);
    assert.equal(spokeRead.body.comments.length, 3);

    const spokeUser = await call(
      mint(
        acmeKey,
        claims({
          iss: ACME_ISSUER,
          email: 'user@acme.example.test',
          groups: ['/spoke-users'],
          sub: 'spoke-user-sub',
        }),
      ),
      'GET',
      '/api/requests/req-acme/comments',
    );
    assert.equal(spokeUser.status, 403);
    const tenantRealmAdmin = await call(acmeOp(), 'POST', '/api/requests/req-acme/comments', {
      body: 'wrong realm',
    });
    assert.equal(tenantRealmAdmin.status, 403);
    assert.equal(calls.commentAudit.length, 3);
  });
});

test('door-only audience is refused across the real human and protected route lists before routing', async () => {
  const oidc = new OidcVerifier({
    config: oidcConfig(),
    fetch: jwksFetch({ [HUB_JWKS]: [hubKey], [ACME_JWKS]: [acmeKey] }),
  });
  const authenticator = createAuthenticator({
    hubToken: HUB,
    lookupTenantToken: async () => null,
    oidc,
  });
  const router = buildRouter({});
  const routes = new Set([
    ...Object.keys(HUMAN_ROUTES),
    ...router.routes.map((route) => `${route.method} ${route.pattern}`),
  ]);
  const token = mint(hubKey, claims({ aud: 'fixture-audience', azp: 'fixture-client' }));
  const door = { clientId: 'fixture-client', audience: 'fixture-audience' };
  for (const route of routes) {
    const [method, pattern] = route.split(' ');
    if (route === 'POST /api/hub/assistant/turns') continue;
    const req = {
      method,
      url: pattern.replace(/:[A-Za-z]+/g, 'fixture'),
      headers: { authorization: `Bearer ${token}` },
    };
    await assert.rejects(
      authenticator.authenticate(req, { assistantDoor: door }),
      (e) => e.status === 401,
      route,
    );
    await assert.rejects(
      authenticator.authenticate(req),
      (e) => e.status === 401,
      `door removed: ${route}`,
    );
  }
  await assert.rejects(
    authenticator.authenticate({
      method: 'POST',
      url: '/api/hub/assistant/turns',
      headers: { authorization: `Bearer ${token}` },
    }),
    (e) => e.status === 401,
  );
  const normal = mint(hubKey, claims());
  const principal = await authenticator.authenticate({
    method: 'GET',
    url: '/api/tenants',
    headers: { authorization: `Bearer ${normal}` },
  });
  requireHumanRoute(principal, 'GET', '/api/tenants');
});

test('an already accepted audience preserves human routes while create still pins the client', async () => {
  const oidc = new OidcVerifier({
    config: oidcConfig(),
    fetch: jwksFetch({ [HUB_JWKS]: [hubKey] }),
  });
  const authenticator = createAuthenticator({
    hubToken: HUB,
    lookupTenantToken: async () => null,
    oidc,
  });
  const audience = oidc.audiences[0];
  const door = { clientId: 'fixture-client', audience };
  const req = (path, client) => ({
    method: 'POST',
    url: path,
    headers: { authorization: `Bearer ${mint(hubKey, claims({ aud: audience, azp: client }))}` },
  });
  const create = await authenticator.authenticate(req('/api/hub/assistant/turns', door.clientId), {
    assistantDoor: door,
  });
  requireHumanRoute(create, 'POST', '/api/hub/assistant/turns');
  await assert.rejects(
    authenticator.authenticate(req('/api/hub/assistant/turns', 'another-client'), {
      assistantDoor: door,
    }),
    (e) => e.status === 403,
  );
  const normal = await authenticator.authenticate(req('/api/hub/chat', 'another-client'), {
    assistantDoor: door,
  });
  requireHumanRoute(normal, 'POST', '/api/hub/chat');
  assert.throws(
    () =>
      requireHumanRoute(
        { ...create, binding: 'tenant:fixture' },
        'POST',
        '/api/hub/assistant/turns',
      ),
    (e) => e.status === 403,
  );
});
