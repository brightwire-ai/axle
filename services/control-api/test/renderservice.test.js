// renderservice.js (fleet-rendering PRD phase 1): the render token contract with services/render, forwarding,
// content-free audit, error mapping, and who may call the routes.

import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { RenderAuth } from '../../render/src/auth.js';
import { buildRouter, createHandler, requireHumanRoute } from '../src/app.js';
import { HttpError } from '../src/http.js';
import { RENDER_JWT_AUDIENCE, TenantJwtSigner, verifyTenantJwt } from '../src/jwt.js';
import { RenderService } from '../src/renderservice.js';
import { ROLE_NAMES, ROLES } from '../src/scopes.js';
import { FakeAudit } from './fakes.js';

const { privateKey } = generateKeyPairSync('ed25519');
const signer = new TenantJwtSigner({
  privateKeyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }),
});

test('a Control API render token verifies in render-api and nowhere else', () => {
  const { token } = signer.mintRender('acme', { caller: 'agent', actor: 'hub-agent:main' });
  const id = new RenderAuth({ keys: [signer.publicKeyPem] }).verify(token);
  assert.deepEqual(
    { slug: id.slug, caller: id.caller, actor: id.actor },
    { slug: 'acme', caller: 'agent', actor: 'hub-agent:main' },
  );
  assert.equal(RENDER_JWT_AUDIENCE, 'axle-render');
  assert.equal(
    verifyTenantJwt(token, signer.publicKeyPem).ok,
    false,
    'the governed gateway refuses a render token',
  );
  const gateway = signer.mint('acme').token;
  assert.throws(
    () => new RenderAuth({ keys: [signer.publicKeyPem] }).verify(gateway),
    (e) => e.status === 401,
    'render-api refuses a gateway token',
  );
  const payload = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString());
  assert.ok(payload.exp - payload.iat <= 300, 'agent render tokens are minutes, not hours');
  assert.throws(() => signer.mintRender('acme', { caller: 'hub' }), /agent or module/);
});

const ARTIFACT = {
  mimeType: 'image/png',
  base64: Buffer.from('png').toString('base64'),
  bytes: 3,
  width: 10,
  height: 5,
};

function service({
  reply = {
    status: 200,
    body: {
      kind: 'mermaid',
      format: 'png',
      sourceSha256: 'a'.repeat(64),
      inputBytes: 40,
      outputBytes: 3,
      queueMs: 0,
      renderMs: 400,
      engine: { mermaid: '12.2.0' },
      artifact: ARTIFACT,
      preview: ARTIFACT,
      checks: [],
      summary: { errors: 0, warnings: 1, nodes: 2, edges: 1 },
    },
  },
  fail = null,
} = {}) {
  const audit = new FakeAudit();
  const calls = [];
  const fetch = async (url, init) => {
    calls.push({ url, init, body: JSON.parse(init.body) });
    if (fail) throw fail;
    return new Response(JSON.stringify(reply.body), {
      status: reply.status,
      headers: { 'content-type': 'application/json' },
    });
  };
  return {
    rs: new RenderService({ url: 'http://render.render.svc:8080/', signer, audit, fetch }),
    audit,
    calls,
  };
}

test('forwards with the path tenant and a fresh token; audits sizes and hashes, never content', async () => {
  const { rs, audit, calls } = service();
  const out = await rs.diagram(
    'acme',
    { source: 'flowchart LR\n  secretPayroll --> bank', format: 'png' },
    { actor: 'hub-agent:main' },
  );
  assert.equal(out.artifact.base64, ARTIFACT.base64);
  assert.equal(calls[0].url, 'http://render.render.svc:8080/v1/mermaid');
  assert.equal(calls[0].body.tenant, 'acme');
  assert.match(calls[0].init.headers.authorization, /^Bearer ey/);
  const ev = audit.events.at(-1);
  assert.equal(ev.event, 'render.performed');
  assert.equal(ev.slug, 'acme');
  assert.equal(ev.actor, 'hub-agent:main');
  assert.deepEqual(ev.data.checks, { errors: 0, warnings: 1 });
  assert.doesNotMatch(JSON.stringify(audit.events), /secretPayroll|cG5n/);
  await rs.html('acme', { html: '<p>x</p>' }, { actor: 'hub' });
  assert.equal(calls[1].url, 'http://render.render.svc:8080/v1/html');
});

test('a body naming another tenant is refused before any call', async () => {
  const { rs, calls } = service();
  await assert.rejects(
    rs.diagram('acme', { tenant: 'globex', source: 'graph TD;a-->b' }, { actor: 'hub' }),
    (e) => e.status === 400,
  );
  assert.equal(calls.length, 0);
});

test('render-api errors map to typed Control API errors', async () => {
  const parse = service({
    reply: { status: 422, body: { error: 'Parse error on line 2', code: 'parse_error' } },
  });
  await assert.rejects(
    parse.rs.diagram('acme', { source: 'x' }, { actor: 'hub' }),
    (e) => e.status === 422 && e.details.code === 'parse_error' && /line 2/.test(e.message),
  );
  const ext = service({
    reply: {
      status: 422,
      body: {
        error: 'external',
        code: 'external_reference',
        details: { references: ['<img src="https://x">'] },
      },
    },
  });
  await assert.rejects(
    ext.rs.html('acme', { html: 'x' }, { actor: 'hub' }),
    (e) => e.details.renderDetails.references.length === 1,
  );
  const key = service({
    reply: { status: 401, body: { error: 'bad signature', code: 'unauthorized' } },
  });
  await assert.rejects(
    key.rs.diagram('acme', { source: 'x' }, { actor: 'hub' }),
    (e) => e.status === 502 && /render.jwtPublicKey/.test(e.message),
  );
  const busy = service({ reply: { status: 503, body: { error: 'queue full', code: 'busy' } } });
  await assert.rejects(
    busy.rs.diagram('acme', { source: 'x' }, { actor: 'hub' }),
    (e) => e.status === 503 && e.details.code === 'busy',
  );
  const down = service({ fail: new TypeError('fetch failed') });
  await assert.rejects(
    down.rs.diagram('acme', { source: 'x' }, { actor: 'hub' }),
    (e) => e.status === 502 && e.details.code === 'engine_unavailable',
  );
  const noKey = new RenderService({ url: 'http://r', signer: null });
  assert.equal(noKey.enabled, false);
  assert.match(noKey.disabledReason, /TENANT_JWT_SIGNING_KEY/);
  assert.match(new RenderService({ signer }).disabledReason, /RENDER_URL/);
});

function idToken(exp = Math.floor(Date.now() / 1000) + 3600) {
  return `h.${Buffer.from(JSON.stringify({ exp, aud: 'https://fleet-render-abc.a.run.app' })).toString('base64url')}.sig`;
}

test('Cloud Run auth sends the Google ID token beside the render JWT and retries a cold start once', async () => {
  const audit = new FakeAudit();
  let n = 0;
  const calls = [];
  const fetch = async (url, init) => {
    n += 1;
    calls.push({ url, headers: init.headers });
    if (n === 1) return new Response('<html>starting</html>', { status: 503 });
    return new Response(
      JSON.stringify({
        kind: 'mermaid',
        format: 'png',
        sourceSha256: 'a'.repeat(64),
        inputBytes: 1,
        outputBytes: 3,
        queueMs: 0,
        renderMs: 10,
        engine: {},
        artifact: ARTIFACT,
        preview: ARTIFACT,
        checks: [],
        summary: { errors: 0, warnings: 0 },
      }),
      { status: 200 },
    );
  };
  let minted = 0;
  const rs = new RenderService({
    url: 'https://fleet-render-abc.a.run.app',
    signer,
    audit,
    fetch,
    auth: 'gcp-identity',
    coldStartRetries: 1,
    retryDelayMs: 0,
    idToken: async (aud) => {
      minted += 1;
      assert.equal(aud, 'https://fleet-render-abc.a.run.app');
      return idToken();
    },
  });
  const out = await rs.diagram('acme', { source: 'graph TD;a-->b' }, { actor: 'hub' });
  assert.equal(out.artifact.base64, ARTIFACT.base64);
  assert.equal(calls.length, 2);
  assert.match(calls[0].headers.authorization, /^Bearer ey/);
  assert.match(calls[0].headers['x-serverless-authorization'], /^Bearer h\./);
  assert.equal(minted, 1, 'the ID token is cached across the retry');
  assert.equal(audit.events.length, 1, 'a retried success is audited once');
  await rs.diagram('acme', { source: 'graph TD;a-->b' }, { actor: 'hub' });
  assert.equal(minted, 1, 'a later call reuses the ID token');
});

test('a render-api busy is not retried, and a dropped connection is retried only on Cloud Run', async () => {
  const busy = [];
  const rs = new RenderService({
    url: 'https://fleet-render-abc.a.run.app',
    signer,
    auth: 'gcp-identity',
    coldStartRetries: 1,
    retryDelayMs: 0,
    idToken: async () => idToken(),
    // biome-ignore lint/correctness/noUnusedFunctionParameters: parameter is part of the existing signature
    fetch: async (url, init) => {
      busy.push(init.headers.authorization);
      return new Response(JSON.stringify({ error: 'queue full', code: 'busy' }), { status: 503 });
    },
  });
  await assert.rejects(
    rs.diagram('acme', { source: 'x' }, { actor: 'hub' }),
    (e) => e.status === 503 && e.details.code === 'busy' && !e.retryable,
  );
  assert.equal(busy.length, 1);
  const down = [];
  const cold = new RenderService({
    url: 'https://fleet-render-abc.a.run.app',
    signer,
    auth: 'gcp-identity',
    coldStartRetries: 1,
    retryDelayMs: 0,
    idToken: async () => idToken(),
    fetch: async () => {
      down.push(1);
      throw Object.assign(new Error('socket hang up'), { name: 'TypeError' });
    },
  });
  await assert.rejects(
    cold.diagram('acme', { source: 'x' }, { actor: 'hub' }),
    (e) => e.status === 502 && e.retryable,
  );
  assert.equal(down.length, 2);
  const cluster = [];
  const local = new RenderService({
    url: 'http://render.render.svc:8080',
    signer,
    auth: 'none',
    coldStartRetries: 1,
    fetch: async () => {
      cluster.push(1);
      throw new TypeError('fetch failed');
    },
  });
  await assert.rejects(
    local.diagram('acme', { source: 'x' }, { actor: 'hub' }),
    (e) => e.status === 502,
  );
  assert.equal(cluster.length, 1, 'the in-cluster path does not retry');
  assert.throws(() => new RenderService({ auth: 'basic' }), /RENDER_AUTH/);
});

test('every hub-agent role carries renders:create', () => {
  for (const role of ROLE_NAMES) assert.ok(ROLES[role].includes('renders:create'), role);
});

const PRINCIPALS = {
  hub: { kind: 'hub', slug: null },
  casey: {
    kind: 'human',
    role: 'hub-admin',
    binding: 'hub',
    email: 'casey@example.test',
    client: 'claude-code',
    scopes: [],
  },
  caseyElsewhere: {
    kind: 'human',
    role: 'hub-admin',
    binding: 'tenant:acme',
    email: 'casey@example.test',
    client: 'claude-code',
    scopes: [],
  },
  spokeAdmin: {
    kind: 'human',
    role: 'spoke-admin',
    binding: 'tenant:acme',
    email: 'pat@acme.example',
    client: 'pulse',
    scopes: [],
  },
  hubNew: { kind: 'hub-agent', slug: null, persona: 'main', scopes: ['renders:create'] },
  hubOld: { kind: 'hub-agent', slug: null, persona: 'reviewer', scopes: ['repos:read'] },
  hubNarrow: { kind: 'hub-agent', slug: null, persona: 'pulse', scopes: ['tenants:read'] },
  acme: { kind: 'tenant', slug: 'acme', persona: '' },
  acmePersona: { kind: 'tenant', slug: 'acme', persona: 'main' },
  globex: { kind: 'tenant', slug: 'globex', persona: '' },
  globexPersona: { kind: 'tenant', slug: 'globex', persona: 'main' },
};

async function serve(renders, fn, { tenants: allow = [], dailyCap = 0 } = {}) {
  const tenants = {
    mustExist: async (slug) => {
      if (slug === 'nope') throw new HttpError(404, 'unknown tenant');
      return { slug };
    },
    list: async () => [],
    get: async (slug) => ({ slug }),
  };
  const router = buildRouter({
    tenants,
    directives: {},
    telemetry: {},
    requests: {},
    tokens: {},
    audit: new FakeAudit(),
    breakglass: {},
    renders,
    renderTenants: allow,
    renderDailyCap: dailyCap,
    hubSlug: 'hub',
  });
  const authenticator = {
    authenticate: async (req) =>
      PRINCIPALS[String(req.headers.authorization || '').replace(/^Bearer /, '')] ||
      Promise.reject(Object.assign(new Error('x'), { status: 401 })),
  };
  const server = createServer(
    createHandler({ router, authenticator, readiness: async () => true }),
  );
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try {
    await fn(`http://127.0.0.1:${server.address().port}`);
  } finally {
    server.close();
  }
}

test('route matrix: hub token, hub personas and the hub-realm hub-admin render; an empty allowlist keeps tenant tokens off', async () => {
  const { rs, audit } = service();
  await serve(rs, async (base) => {
    const post = (who, slug, kind = 'diagram', body = { source: 'graph TD;a-->b' }) =>
      fetch(`${base}/api/tenants/${slug}/render/${kind}`, {
        method: 'POST',
        headers: { authorization: `Bearer ${who}`, 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
    for (const who of ['hub', 'casey', 'hubNew', 'hubOld']) {
      for (const slug of ['acme', 'hub'])
        assert.equal((await post(who, slug)).status, 200, `${who} ${slug}`);
    }
    assert.equal((await post('casey', 'acme', 'html', { html: '<p/>' })).status, 200);
    assert.ok(audit.events.some((e) => e.actor === 'human:casey@example.test via claude-code'));
    for (const who of ['hubNarrow', 'acme', 'acmePersona', 'spokeAdmin', 'caseyElsewhere']) {
      assert.equal((await post(who, 'acme')).status, 403, who);
    }
    assert.equal((await post('hub', 'nope')).status, 404);
  });
  await serve(new RenderService({}), async (base) => {
    const res = await fetch(`${base}/api/tenants/acme/render/diagram`, {
      method: 'POST',
      headers: { authorization: 'Bearer hub', 'content-type': 'application/json' },
      body: '{}',
    });
    assert.equal(res.status, 503);
  });
});

test('requireHumanRoute admits only a hub-realm hub-admin on the render routes', () => {
  for (const pat of ['/api/tenants/:slug/render/diagram', '/api/tenants/:slug/render/html']) {
    assert.doesNotThrow(() => requireHumanRoute(PRINCIPALS.casey, 'POST', pat, { slug: 'acme' }));
    assert.throws(
      () => requireHumanRoute(PRINCIPALS.spokeAdmin, 'POST', pat, { slug: 'acme' }),
      (e) => e.status === 403,
    );
    assert.throws(
      () => requireHumanRoute(PRINCIPALS.caseyElsewhere, 'POST', pat, { slug: 'acme' }),
      (e) => e.status === 403,
    );
  }
});

// ---- phase 2 (plan unit P2-1): tenant admission on render/diagram, allowlist, daily cap ----
// A tenancy boundary on a shared service: the cross-tenant cases are exhaustive on purpose.

const post = (base, who, slug, kind = 'diagram', body = { source: 'graph TD;a-->b' }) =>
  fetch(`${base}/api/tenants/${slug}/render/${kind}`, {
    method: 'POST',
    headers: { authorization: `Bearer ${who}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });

test('an allowlisted tenant token renders its own slug only, diagram only, and the audit actor carries the persona', async () => {
  const { rs, audit } = service();
  await serve(
    rs,
    async (base) => {
      assert.equal(
        (await post(base, 'acmePersona', 'acme')).status,
        200,
        'own slug with a persona',
      );
      assert.equal(
        (await post(base, 'acme', 'acme')).status,
        200,
        'own slug with the bare tenant token',
      );
      // render/html stays hub-only for tenant tokens (decision D-B, 2026-11-02), own slug or not.
      assert.equal(
        (await post(base, 'acmePersona', 'acme', 'html', { html: '<p/>' })).status,
        403,
        'html for a tenant token',
      );
      // A tenant token never renders another tenant, allowlisted or not, nor the hub slug.
      assert.equal((await post(base, 'acmePersona', 'globex')).status, 403, 'acme on globex');
      assert.equal((await post(base, 'globexPersona', 'acme')).status, 403, 'globex on acme');
      assert.equal((await post(base, 'acmePersona', 'hub')).status, 403, 'acme on the hub slug');
      // Hub paths unchanged beside the newly admitted tenant.
      for (const who of ['hub', 'casey', 'hubNew', 'hubOld']) {
        assert.equal((await post(base, who, 'acme')).status, 200, who);
        assert.equal((await post(base, who, 'globex')).status, 200, `${who} globex`);
      }
      const tenantEvents = audit.events.filter(
        (e) => e.event === 'render.performed' && e.actor.startsWith('tenant:'),
      );
      assert.equal(tenantEvents.length, 2);
      assert.equal(
        tenantEvents[0].actor,
        'tenant:acme/main',
        'the audit actor carries the persona',
      );
      assert.equal(tenantEvents[1].actor, 'tenant:acme');
      assert.equal(tenantEvents[0].data.dayCount, 1, 'dayCount rides the tenant audit row');
      assert.equal(tenantEvents[1].data.dayCount, 2);
      const hubEvents = audit.events.filter(
        (e) => e.event === 'render.performed' && !e.actor.startsWith('tenant:'),
      );
      assert.equal(hubEvents.length, 8);
      assert.ok(
        hubEvents.every((e) => e.data.dayCount === undefined),
        'hub renders carry no day count',
      );
    },
    { tenants: ['acme', 'globex'] },
  );
});

test('a tenant slug off the allowlist stays 403, including when other slugs are listed', async () => {
  const { rs, calls } = service();
  await serve(
    rs,
    async (base) => {
      assert.equal(
        (await post(base, 'acmePersona', 'acme')).status,
        200,
        'the listed slug renders',
      );
      assert.equal(
        (await post(base, 'globexPersona', 'globex')).status,
        403,
        'the unlisted slug does not',
      );
      assert.equal((await post(base, 'globex', 'globex')).status, 403, 'with or without a persona');
      assert.equal(
        (await post(base, 'globexPersona', 'acme')).status,
        403,
        'and never another tenant',
      );
    },
    { tenants: ['acme'] },
  );
  assert.equal(calls.length, 1, 'only the admitted render reached render-api');
});

test('the per-tenant daily cap: 429 quota over the cap; other tenants and hub callers unaffected; failures do not count', async () => {
  const flakyAudit = new FakeAudit();
  let calls = 0;
  const flaky = new RenderService({
    url: 'http://render.render.svc:8080',
    signer,
    audit: flakyAudit,
    fetch: async () => {
      calls += 1;
      const ok = calls >= 3;
      const body = ok
        ? {
            kind: 'mermaid',
            format: 'png',
            sourceSha256: 'a'.repeat(64),
            inputBytes: 1,
            outputBytes: 3,
            queueMs: 0,
            renderMs: 1,
            engine: {},
            artifact: ARTIFACT,
            preview: ARTIFACT,
            checks: [],
            summary: { errors: 0, warnings: 0 },
          }
        : { error: 'Parse error', code: 'parse_error' };
      return new Response(JSON.stringify(body), { status: ok ? 200 : 422 });
    },
  });
  await serve(
    flaky,
    async (base) => {
      assert.equal((await post(base, 'acmePersona', 'acme')).status, 422, 'a failed render');
      assert.equal((await post(base, 'acmePersona', 'acme')).status, 422, 'another failed render');
      assert.equal(
        (await post(base, 'acmePersona', 'acme')).status,
        200,
        'the two failures did not spend the cap of 1',
      );
      assert.equal((await post(base, 'acmePersona', 'acme')).status, 429, 'the one success did');
    },
    { tenants: ['acme'], dailyCap: 1 },
  );
  const { rs, audit } = service();
  await serve(
    rs,
    async (base) => {
      assert.equal((await post(base, 'acmePersona', 'acme')).status, 200, 'first of the day');
      assert.equal(
        (await post(base, 'acme', 'acme')).status,
        200,
        'second, counted per tenant not per persona',
      );
      const res = await post(base, 'acmePersona', 'acme');
      assert.equal(res.status, 429, 'over the cap');
      assert.deepEqual(await res.json(), {
        error: `daily render cap reached for acme (2 renders per day)`,
        code: 'quota',
        cap: 2,
      });
      assert.equal(
        (await post(base, 'acme', 'acme')).status,
        429,
        'still over the cap on the next request',
      );
      assert.equal(
        (await post(base, 'acmePersona', 'acme', 'html', { html: '<p/>' })).status,
        403,
        'the cap does not open html',
      );
      assert.equal(
        (await post(base, 'globexPersona', 'globex')).status,
        200,
        'another tenant is not capped by acme',
      );
      for (let i = 0; i < 3; i++)
        assert.equal((await post(base, 'hub', 'acme')).status, 200, `hub render ${i} is uncapped`);
      const acmeEvents = audit.events.filter(
        (e) => e.event === 'render.performed' && e.slug === 'acme' && e.actor.startsWith('tenant:'),
      );
      assert.equal(acmeEvents.length, 2, 'only the successful tenant renders were counted');
    },
    { tenants: ['acme', 'globex'], dailyCap: 2 },
  );
});

test('dayCount is audited only when the caller passes one (renderservice contract)', async () => {
  const { rs, audit } = service();
  await rs.diagram(
    'acme',
    { source: 'graph TD;a-->b' },
    { actor: 'tenant:acme/main', dayCount: 41 },
  );
  assert.equal(audit.events.at(-1).data.dayCount, 41);
  await rs.diagram('acme', { source: 'graph TD;a-->b' }, { actor: 'hub' });
  assert.equal(audit.events.at(-1).data.dayCount, undefined);
});

test('render/drawio admits hub callers and allowlisted tenant tokens, refuses others, and audits content-free', async () => {
  const { rs, calls, audit } = service();
  await serve(
    rs,
    async (base) => {
      const xml =
        '<mxfile><diagram><mxGraphModel><root><mxCell id="0"/><mxCell id="1" parent="0"/></root></mxGraphModel></diagram></mxfile>';
      assert.equal((await post(base, 'acmePersona', 'acme', 'drawio', { xml })).status, 200);
      assert.equal((await post(base, 'hub', 'acme', 'drawio', { xml })).status, 200);
      assert.equal((await post(base, 'globexPersona', 'globex', 'drawio', { xml })).status, 403);
      assert.equal((await post(base, 'acmePersona', 'globex', 'drawio', { xml })).status, 403);
      assert.equal(calls.length, 2);
      assert.ok(calls.every((c) => c.url.endsWith('/v1/drawio')));
      const ev = audit.events.filter((e) => e.data?.kind === 'drawio');
      assert.equal(ev.length, 2);
      assert.doesNotMatch(JSON.stringify(ev), /mxGraphModel/i);
    },
    { tenants: ['acme'] },
  );
});

test('render/drawio and render/diagram put summary/checks before artifact/preview and support includeArtifact/includePreview', async () => {
  const bigArtifact = {
    mimeType: 'image/png',
    base64: Buffer.alloc(90 * 1024, 0x42).toString('base64'),
    bytes: 90 * 1024,
    width: 400,
    height: 200,
  };
  const { rs, calls } = service({
    reply: {
      status: 200,
      body: {
        kind: 'drawio',
        format: 'png',
        sourceSha256: 'b'.repeat(64),
        inputBytes: 120,
        outputBytes: bigArtifact.bytes,
        queueMs: 0,
        renderMs: 250,
        engine: { drawio: 'axle-native-1' },
        artifact: bigArtifact,
        preview: { ...bigArtifact },
        checks: [{ id: 'c1', severity: 'warn', message: 'check' }],
        summary: { status: 'pass', errors: 0, warnings: 1, nodes: 2, edges: 1 },
      },
    },
  });
  await serve(
    rs,
    async (base) => {
      const xml =
        '<mxfile><diagram><mxGraphModel><root><mxCell id="0"/><mxCell id="1" parent="0"/></root></mxGraphModel></diagram></mxfile>';

      // 1. Default request: summary & checks precede artifact & preview; both base64 blobs preserved.
      const resDefault = await post(base, 'acmePersona', 'acme', 'drawio', { xml });
      assert.equal(resDefault.status, 200);
      const rawDefault = await resDefault.text();
      assert.ok(rawDefault.indexOf('"summary"') !== -1);
      assert.ok(rawDefault.indexOf('"summary"') < rawDefault.indexOf('"artifact"'));
      assert.ok(rawDefault.indexOf('"checks"') < rawDefault.indexOf('"artifact"'));
      assert.ok(rawDefault.indexOf('"artifact"') < rawDefault.indexOf('"preview"'));
      const parsedDefault = JSON.parse(rawDefault);
      assert.equal(parsedDefault.artifact.base64, bigArtifact.base64);
      assert.equal(parsedDefault.preview.base64, bigArtifact.base64);
      assert.equal(parsedDefault.summary.status, 'pass');
      assert.equal(calls[0].body.includeArtifact, undefined);
      assert.equal(calls[0].body.includePreview, undefined);

      // Also verify render/diagram reorders summary/checks first.
      const resDiag = await post(base, 'acmePersona', 'acme', 'diagram', {
        source: 'graph TD;a-->b',
      });
      assert.equal(resDiag.status, 200);
      const rawDiag = await resDiag.text();
      assert.ok(rawDiag.indexOf('"summary"') < rawDiag.indexOf('"artifact"'));
      assert.ok(rawDiag.indexOf('"checks"') < rawDiag.indexOf('"preview"'));

      // 2. includeArtifact: false omits artifact.base64, preserves metadata & preview.base64.
      const resNoArt = await post(base, 'acmePersona', 'acme', 'drawio', {
        xml,
        includeArtifact: false,
      });
      assert.equal(resNoArt.status, 200);
      const parsedNoArt = await resNoArt.json();
      assert.equal(parsedNoArt.artifact.base64, undefined);
      assert.equal(parsedNoArt.artifact.mimeType, 'image/png');
      assert.equal(parsedNoArt.artifact.bytes, bigArtifact.bytes);
      assert.equal(parsedNoArt.artifact.width, 400);
      assert.equal(parsedNoArt.artifact.height, 200);
      assert.equal(parsedNoArt.preview.base64, bigArtifact.base64);
      assert.equal(parsedNoArt.summary.status, 'pass');
      assert.equal(calls[2].body.includeArtifact, undefined);

      // 3. includeArtifact: false, includePreview: false omits both base64 fields.
      const resCompact = await post(base, 'acmePersona', 'acme', 'drawio', {
        xml,
        includeArtifact: false,
        includePreview: false,
      });
      assert.equal(resCompact.status, 200);
      const parsedCompact = await resCompact.json();
      assert.equal(parsedCompact.artifact.base64, undefined);
      assert.equal(parsedCompact.preview.base64, undefined);
      assert.equal(parsedCompact.artifact.bytes, bigArtifact.bytes);
      assert.equal(parsedCompact.preview.width, 400);
      assert.equal(parsedCompact.summary.status, 'pass');
      assert.equal(parsedCompact.checks.length, 1);
      assert.equal(calls[3].body.includeArtifact, undefined);
      assert.equal(calls[3].body.includePreview, undefined);

      // 4. Non-boolean flags rejected with 400 without calling upstream.
      const callsBefore = calls.length;
      const badArt = await post(base, 'acmePersona', 'acme', 'drawio', {
        xml,
        includeArtifact: 'false',
      });
      assert.equal(badArt.status, 400);
      const badPrev = await post(base, 'acmePersona', 'acme', 'drawio', {
        xml,
        includePreview: 0,
      });
      assert.equal(badPrev.status, 400);
      assert.equal(calls.length, callsBefore);
    },
    { tenants: ['acme'] },
  );
});
