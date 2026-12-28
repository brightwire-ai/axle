// pulserender.js (MS11): one-time operator tickets (single use, expiry, slug binding, hash-only storage), the render
// call to the tenant sidecar (POST body, public Pulse origin, ticket scrubbed and revoked), the audit record, and the
// HTTP principal matrix for the render and consume routes.

import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { buildRouter, createHandler, requireHumanRoute } from '../src/app.js';
import {
  OperatorTickets,
  PulseRender,
  pulsePath,
  pulseRenderRequest,
  TICKET_TTL_MS,
} from '../src/pulserender.js';
import { FakeAudit } from './fakes.js';

const T0 = 1_700_000_000_000;

test('pulsePath admits same-origin paths only', () => {
  for (const ok of [
    '/',
    '/website',
    '/admin?tab=models',
    '/dashboards/ops/fleet-health',
    '/models?x=1&y=2',
  ])
    assert.equal(pulsePath(ok), ok);
  for (const bad of [
    'https://evil.example/',
    '//evil.example/x',
    'website',
    '/a/../b',
    '/a b',
    '/\\evil',
    '/x#frag',
    'javascript:alert(1)',
    `/${'a'.repeat(600)}`,
  ]) {
    assert.throws(
      () => pulsePath(bad),
      (e) => e.status === 400,
      bad,
    );
  }
  assert.deepEqual(pulseRenderRequest({}), {
    path: '/',
    width: 1280,
    height: 1600,
    fullPage: false,
  });
  assert.throws(
    () => pulseRenderRequest({ width: '10' }),
    (e) => e.status === 400,
  );
});

test('tickets: single use, slug-bound, expire after 120 s, stored only as a hash', () => {
  let now = T0;
  const t = new OperatorTickets({ now: () => now });
  const a = t.mint({ slug: 'acme', email: 'casey@example.test', path: '/website' });
  assert.match(a.id, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(a.expiresAt, T0 + TICKET_TTL_MS);
  assert.ok(![...t.rows.keys()].includes(a.id), 'the raw ticket is never a map key');
  assert.ok(!JSON.stringify([...t.rows.values()]).includes(a.id), 'nor stored in a row');
  assert.throws(
    () => t.consume('other', a.id),
    (e) => e.status === 404,
    'another tenant cannot consume it',
  );
  assert.deepEqual(t.consume('acme', a.id), {
    email: 'casey@example.test',
    role: 'viewer',
    path: '/website',
  });
  assert.ok(t.consumed(a.id));
  assert.throws(
    () => t.consume('acme', a.id),
    (e) => e.status === 410 && /already used/.test(e.message),
    'replay refused',
  );
  const b = t.mint({ slug: 'acme', email: 'casey@example.test', path: '/' });
  now = T0 + TICKET_TTL_MS;
  assert.throws(
    () => t.consume('acme', b.id),
    (e) => e.status === 410 && /expired/.test(e.message),
  );
  assert.throws(
    () => t.consume('acme', 'not-a-ticket'),
    (e) => e.status === 404,
  );
  assert.throws(
    () => t.consume('acme', undefined),
    (e) => e.status === 404,
  );
  const c = t.mint({ slug: 'acme', email: 'casey@example.test', path: '/' });
  t.revoke(c.id);
  assert.throws(
    () => t.consume('acme', c.id),
    (e) => e.status === 404,
    'revoked after its render',
  );
});

function make({ reply, onFetch } = {}) {
  const audit = new FakeAudit();
  const tickets = new OperatorTickets({ now: () => T0 });
  const pr = new PulseRender({
    audit,
    tickets,
    now: () => T0,
    sidecarUrlTemplate: 'http://gateway.{namespace}.svc.cluster.local:9090',
    pulseUrlTemplate: 'https://{slug}-pulse.example.test',
    namespaceOf: async (slug) => (slug === 'hub' ? 'hub' : `spoke-${slug}`),
    fetch: async (url, init) => {
      const body = JSON.parse(init.body);
      const ticket = new URL(body.url).searchParams.get('ticket');
      onFetch?.({ url, init, body, ticket, tickets });
      return reply
        ? reply({ body, ticket })
        : {
            ok: true,
            status: 200,
            json: async () => ({
              image: { mimeType: 'image/png', base64: 'UE5H' },
              width: 1280,
              height: 1600,
              fullPage: false,
              url: body.url,
              finalUrl: 'https://acme-pulse.example.test/website',
              status: 200,
              title: 'Pulse',
              text: 'Website',
              consoleErrors: [`GET ${body.url} 404`],
              kind: 'public',
            }),
          };
    },
  });
  return { pr, audit, tickets };
}

test('render: POSTs the sign-in URL to the tenant sidecar, scrubs and revokes the ticket, audits without it', async () => {
  const seen = [];
  const { pr, audit, tickets } = make({
    onFetch: (x) => {
      seen.push(x);
      x.tickets.consume('acme', x.ticket);
    },
  });
  const out = await pr.render(
    'acme',
    { path: '/website', width: '390' },
    { actor: 'human:casey@example.test via claude-code', operator: 'casey@example.test' },
  );
  const call = seen[0];
  assert.equal(call.url, 'http://gateway.spoke-acme.svc.cluster.local:9090/render');
  assert.equal(call.init.method, 'POST', 'the ticket travels in a body, not a logged query string');
  const u = new URL(call.body.url);
  assert.equal(u.origin, 'https://acme-pulse.example.test');
  assert.equal(u.pathname, '/auth/operator');
  assert.equal(u.searchParams.get('next'), '/website');
  assert.equal(call.body.width, 390);
  const dump = JSON.stringify(out);
  assert.ok(!dump.includes(call.ticket), 'ticket scrubbed from the reply');
  assert.equal(out.url, 'https://acme-pulse.example.test/website');
  assert.equal(out.signedIn, true);
  assert.equal(out.warning, undefined);
  assert.equal(out.text, 'Website');
  assert.equal(out.image.base64, 'UE5H');
  assert.equal(tickets.size, 0, 'no ticket outlives its render');
  assert.equal(audit.events.length, 1);
  const ev = audit.events[0];
  assert.equal(ev.event, 'pulse.rendered');
  assert.equal(ev.data.operator, 'casey@example.test');
  assert.equal(ev.data.path, '/website');
  assert.ok(!JSON.stringify(ev).includes(call.ticket), 'audit never holds the ticket');
});

test('render: hub Pulse uses the hub namespace sidecar; an unconsumed ticket is reported and revoked', async () => {
  const seen = [];
  const { pr, tickets } = make({ onFetch: (x) => seen.push(x) });
  const out = await pr.render('hub', {}, { operator: 'casey@example.test' });
  assert.equal(seen[0].url, 'http://gateway.hub.svc.cluster.local:9090/render');
  assert.equal(new URL(seen[0].body.url).origin, 'https://hub-pulse.example.test');
  assert.equal(out.signedIn, false);
  assert.match(out.warning, /did not consume/);
  assert.equal(tickets.size, 0);
  assert.throws(
    () => tickets.consume('hub', seen[0].ticket),
    (e) => e.status === 404,
  );
});

test('render errors: unconfigured 503, sidecar refusals pass through, unreachable 502 without the ticket', async () => {
  assert.equal(
    new PulseRender({ sidecarUrlTemplate: 'http://x', pulseUrlTemplate: '' }).enabled,
    false,
  );
  assert.equal(
    new PulseRender({ sidecarUrlTemplate: 'http://x', pulseUrlTemplate: 'http://plain' }).enabled,
    false,
    'https origins only',
  );
  await assert.rejects(
    () => new PulseRender({}).render('acme', {}, { operator: 'x' }),
    (e) => e.status === 503,
  );
  const { pr: noBrowser, tickets } = make({
    reply: () => ({
      ok: false,
      status: 503,
      json: async () => ({ error: 'browser not enabled on this gateway' }),
    }),
  });
  await assert.rejects(
    () => noBrowser.render('acme', {}, { operator: 'x@example.test' }),
    (e) => e.status === 503 && /browser not enabled/.test(e.message),
  );
  assert.equal(tickets.size, 0);
  let leaked = '';
  const down = new PulseRender({
    sidecarUrlTemplate: 'http://gw',
    pulseUrlTemplate: 'https://p',
    namespaceOf: async () => 'ns',
    fetch: async (_u, init) => {
      leaked = new URL(JSON.parse(init.body).url).searchParams.get('ticket');
      throw new Error(`connect failed for ${leaked}`);
    },
  });
  await assert.rejects(
    () => down.render('acme', {}, { operator: 'x@example.test' }),
    (e) => e.status === 502 && !e.message.includes(leaked),
  );
  await assert.rejects(
    () =>
      noBrowser.render('acme', { path: 'https://evil.example/' }, { operator: 'x@example.test' }),
    (e) => e.status === 400,
  );
});

// ---- HTTP principal matrix ----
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
  spokeAdmin: {
    kind: 'human',
    role: 'spoke-admin',
    binding: 'tenant:acme',
    email: 'pat@acme.example',
    client: 'pulse',
    scopes: [],
  },
  hubOperator: {
    kind: 'human',
    role: 'operator',
    binding: 'hub',
    email: 'op@example.test',
    client: 'claude-code',
    scopes: ['requests:read'],
  },
  acme: { kind: 'tenant', slug: 'acme', persona: '' },
  acmePersona: { kind: 'tenant', slug: 'acme', persona: 'main' },
  other: { kind: 'tenant', slug: 'other', persona: '' },
  hubPulse: { kind: 'hub-agent', slug: null, persona: 'pulse', scopes: ['tenants:read'] },
  hubMain: {
    kind: 'hub-agent',
    slug: null,
    persona: 'main',
    scopes: ['requests:read', 'directives:diagnostic'],
  },
};

async function serve(pulserender, fn) {
  const tenants = {
    mustExist: async (slug) => ({ slug }),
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
    pulserender,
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

test('route matrix: render is hub-admin (hub realm) or hub token only, any slug incl hub; consume is the own Pulse only', async () => {
  let lastTicket = '';
  const { pr, tickets, audit } = make({
    onFetch: (x) => {
      lastTicket = x.ticket;
    },
  });
  await serve(pr, async (base) => {
    const get = (who, slug, qs = '') =>
      fetch(`${base}/api/tenants/${slug}/pulse-render${qs}`, {
        headers: { authorization: `Bearer ${who}` },
      });
    for (const slug of ['acme', 'hub']) {
      const res = await get('casey', slug, '?path=/website');
      assert.equal(res.status, 200, slug);
      assert.equal((await res.json()).operator, 'casey@example.test');
    }
    assert.equal((await get('hub', 'acme')).status, 200);
    assert.equal(audit.events.at(-1).data.operator, 'hub');
    for (const who of [
      'acme',
      'acmePersona',
      'other',
      'hubPulse',
      'hubMain',
      'spokeAdmin',
      'hubOperator',
    ]) {
      assert.equal((await get(who, 'acme')).status, 403, who);
    }
    assert.equal((await get('casey', 'acme', '?path=//evil.example')).status, 400);

    const consume = (who, slug, ticket) =>
      fetch(`${base}/api/tenants/${slug}/pulse/operator-tickets/consume`, {
        method: 'POST',
        headers: { authorization: `Bearer ${who}`, 'content-type': 'application/json' },
        body: JSON.stringify({ ticket }),
      });
    const a = tickets.mint({ slug: 'acme', email: 'casey@example.test', path: '/website' });
    for (const who of [
      'other',
      'acmePersona',
      'hubPulse',
      'hubMain',
      'casey',
      'hub',
      'spokeAdmin',
    ]) {
      assert.equal((await consume(who, 'acme', a.id)).status, 403, who);
    }
    assert.equal(
      (await consume('other', 'other', a.id)).status,
      404,
      "another tenant's own route does not find it",
    );
    let res = await consume('acme', 'acme', a.id);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.deepEqual(body, { email: 'casey@example.test', role: 'viewer', path: '/website' });
    assert.ok(!JSON.stringify(body).includes(a.id), 'consume never returns the ticket');
    res = await consume('acme', 'acme', a.id);
    assert.equal(res.status, 410, 'single use');
    const h = tickets.mint({ slug: 'hub', email: 'casey@example.test', path: '/' });
    assert.equal(
      (await consume('acme', 'hub', h.id)).status,
      403,
      'a spoke Pulse cannot consume hub tickets',
    );
    assert.equal((await consume('hubMain', 'hub', h.id)).status, 403, 'only the hub Pulse persona');
    assert.equal((await consume('hubPulse', 'hub', h.id)).status, 200);
  });
  assert.ok(lastTicket);
});

test('requireHumanRoute admits only a hub-realm hub-admin on the render route', () => {
  const p = 'GET';
  const pat = '/api/tenants/:slug/pulse-render';
  assert.doesNotThrow(() => requireHumanRoute(PRINCIPALS.casey, p, pat, { slug: 'acme' }));
  assert.throws(
    () => requireHumanRoute(PRINCIPALS.spokeAdmin, p, pat, { slug: 'acme' }),
    (e) => e.status === 403,
  );
  assert.throws(
    () =>
      requireHumanRoute({ ...PRINCIPALS.casey, binding: 'tenant:acme' }, p, pat, { slug: 'acme' }),
    (e) => e.status === 403,
  );
  assert.throws(
    () =>
      requireHumanRoute(
        PRINCIPALS.casey,
        'POST',
        '/api/tenants/:slug/pulse/operator-tickets/consume',
        { slug: 'acme' },
      ),
    (e) => e.status === 403,
    'humans never consume',
  );
});
