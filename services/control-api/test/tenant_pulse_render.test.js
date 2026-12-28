// PL F7 / Q6 (Phase 3 L302): tenant-scoped Pulse dashboard render & dashboard PR preview.
//
// Proves the PL F7 acceptance criteria end-to-end:
//   1. A fixture dashboard renders at 1280 and 390 through a tenant token, returning PNG base64,
//      visible text, HTTP status, title, and console errors, with a read-only single-path viewer
//      ticket (`role: 'viewer'`, `viewerOnly: true`, zero admin claims), audited as
//      `pulse.dashboard-rendered`.
//   2. A pull request preview renders before merge at the PR's head SHA (never merging), reading
//      the candidate `pulse.dashboard.v2` JSON from the tenant content repo, staging it under a
//      single-use SHA-256 preview token consumed once by the tenant's own Pulse, scrubbing and
//      revoking both secrets, audited as `pulse.dashboard-preview-rendered`.
//   3. Another tenant's token (and hub agents, runners, humans) is refused with 403.
//   4. `/admin`, non-dashboard paths, `v=private`, traversal (`..`, `%2e%2e`), and `kiosk/**`
//      preview paths are refused (`400`/`403`).
//   5. `embed` blocks, `html-kiosk` panels, `visibility: "public"`, v1 documents, malformed JSON,
//      oversized files, binary files, and missing files fail closed without minting any ticket.
//   6. Existing hub-admin `GET /api/tenants/:slug/pulse-render` stays 100% intact.

import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { buildRouter, createHandler, requireHumanRoute } from '../src/app.js';
import {
  DashboardPreviews,
  DEFAULT_DASHBOARD_VIEWPORTS,
  dashboardRepoPath,
  OperatorTickets,
  PulseRender,
  parseViewportWidths,
  TENANT_RENDER_IDENTITY,
  tenantDashboardPath,
  tenantDashboardPreviewRequest,
  tenantDashboardRenderRequest,
  validateDashboardPreviewDocument,
} from '../src/pulserender.js';
import { FakeAudit } from './fakes.js';

const T0 = 1_700_000_000_000;
const HEAD_SHA = 'a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2';
const OTHER_SHA = 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef';

const VALID_V2_DASHBOARD = {
  schema: 'pulse.dashboard.v2',
  id: 'fleet-health',
  section: 'ops',
  title: 'Fleet Health Overview',
  visibility: 'shared',
  blocks: [
    {
      id: 'summary',
      type: 'text',
      markdown: 'All systems nominal.',
    },
    {
      id: 'open-work',
      type: 'table',
      dataSource: {
        ref: 'open-cards',
        query: { select: [{ col: 'owner' }, { col: 'count' }] },
      },
      columns: [
        { field: 'owner', label: 'Owner' },
        { field: 'count', label: 'Open' },
      ],
    },
  ],
};

function b64Json(obj) {
  const raw = typeof obj === 'string' ? obj : JSON.stringify(obj);
  return {
    type: 'file',
    encoding: 'base64',
    size: Buffer.byteLength(raw, 'utf8'),
    content: Buffer.from(raw, 'utf8').toString('base64'),
  };
}

function makeFakeGithub({ pulls = {}, files = {} } = {}) {
  const calls = [];
  let mergeCalled = false;
  return {
    calls,
    get mergeCalled() {
      return mergeCalled;
    },
    async pullRequest(repo, number) {
      calls.push({ op: 'pullRequest', repo, number });
      const key = `${repo}#${number}`;
      if (!Object.hasOwn(pulls, key)) {
        const err = new Error('Not Found');
        err.status = 404;
        throw err;
      }
      return pulls[key];
    },
    async contentsEntry(repo, path, ref) {
      calls.push({ op: 'contentsEntry', repo, path, ref });
      const key = `${repo}:${ref}:${path}`;
      if (!Object.hasOwn(files, key)) return null;
      return files[key];
    },
    async mergePullRequest() {
      mergeCalled = true;
      throw new Error('preview must never merge');
    },
  };
}

function makeRenderHarness({ github = null, tenantPolicies = null, onFetch, reply } = {}) {
  const audit = new FakeAudit();
  const tickets = new OperatorTickets({ now: () => T0 });
  const previews = new DashboardPreviews({ now: () => T0 });
  const seen = [];
  const pr = new PulseRender({
    audit,
    tickets,
    previews,
    github,
    tenantPolicies: tenantPolicies ?? {
      acme: [{ repo: 'org/acme-content', paths: ['dashboards/**'] }],
    },
    now: () => T0,
    sidecarUrlTemplate: 'http://gateway.{namespace}.svc.cluster.local:9090',
    pulseUrlTemplate: 'https://{slug}-pulse.example.test',
    namespaceOf: async (slug) => (slug === 'hub' ? 'hub' : `spoke-${slug}`),
    fetch: async (url, init) => {
      const body = JSON.parse(init.body);
      const parsed = new URL(body.url);
      const ticket = parsed.searchParams.get('ticket');
      const next = parsed.searchParams.get('next');
      const nextUrl = new URL(next, 'https://pulse.invalid');
      const previewToken = nextUrl.searchParams.get('token');
      const call = {
        url,
        init,
        body,
        ticket,
        next,
        nextPathname: nextUrl.pathname,
        previewToken,
        tickets,
        previews,
      };
      seen.push(call);
      onFetch?.(call);
      if (reply) return reply(call);
      return {
        ok: true,
        status: 200,
        json: async () => ({
          image: { mimeType: 'image/png', base64: `UE5H_${body.width}` },
          width: body.width,
          height: body.height,
          fullPage: body.fullPage,
          url: body.url,
          finalUrl: `https://acme-pulse.example.test${nextUrl.pathname}`,
          status: 200,
          title: 'Fleet Health Overview · Pulse',
          text: `Rendered at ${body.width}px with ticket=${ticket} preview=${previewToken || 'none'}`,
          consoleErrors: body.width === 390 ? [`warn ${ticket} ${previewToken || ''}`] : [],
          kind: 'public',
        }),
      };
    },
  });
  return { pr, audit, tickets, previews, seen };
}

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
  acme: { kind: 'tenant', slug: 'acme', persona: '' },
  acmePersona: { kind: 'tenant', slug: 'acme', persona: 'builder' },
  other: { kind: 'tenant', slug: 'other', persona: '' },
  hubPulse: { kind: 'hub-agent', slug: null, persona: 'pulse', scopes: ['tenants:read'] },
  hubMain: { kind: 'hub-agent', slug: null, persona: 'main', scopes: ['requests:read'] },
  runner: { kind: 'runner', slug: 'acme', runId: 'run-1' },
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
      Promise.reject(Object.assign(new Error('unauthenticated'), { status: 401 })),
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

test('tenantDashboardPath enforces strict /dashboards/... allowlist and refuses /admin, non-dashboard, private, and traversal paths', () => {
  assert.deepEqual(tenantDashboardPath('/dashboards/ops/fleet-health'), {
    path: '/dashboards/ops/fleet-health',
    pathname: '/dashboards/ops/fleet-health',
  });
  assert.deepEqual(tenantDashboardPath('/dashboards/ops/fleet-health?v=shared&theme=dark'), {
    path: '/dashboards/ops/fleet-health?v=shared&theme=dark',
    pathname: '/dashboards/ops/fleet-health',
  });
  assert.deepEqual(tenantDashboardPath('/dashboards/preview'), {
    path: '/dashboards/preview',
    pathname: '/dashboards/preview',
  });

  // Non-dashboard & admin paths refused with 403.
  for (const forbidden of [
    '/admin',
    '/admin?tab=models',
    '/website',
    '/',
    '/kiosk/my-bundle',
    '/api/admin/requests',
    '/spend',
    '/dashboards/ops/fleet-health?v=private',
  ]) {
    assert.throws(
      () => tenantDashboardPath(forbidden),
      (e) => e.status === 403,
      `expected 403 for ${forbidden}`,
    );
  }

  // Malformed / traversal / external URLs refused with 400.
  for (const bad of [
    '',
    'dashboards/ops/fleet-health',
    '/dashboards/../admin',
    '/dashboards/%2e%2e/admin',
    '/dashboards/ops%2f..%2fadmin',
    '//evil.example/dashboards/ops/a',
    'https://evil.example/dashboards/ops/a',
    '/dashboards/ops/a#frag',
    '/dashboards/ops/a?unknown=1',
    '/dashboards/ops/a?theme=neon',
  ]) {
    assert.throws(
      () => tenantDashboardPath(bad),
      (e) => e.status === 400,
      `expected 400 for ${bad}`,
    );
  }
});

test('dashboardRepoPath and request validators enforce dashboards/** .json, pr/sha, and viewport bounds', () => {
  assert.equal(
    dashboardRepoPath('dashboards/ops/fleet-health.json'),
    'dashboards/ops/fleet-health.json',
  );
  assert.throws(
    () => dashboardRepoPath('kiosk/my-bundle/index.html'),
    (e) => e.status === 403,
  );
  assert.throws(
    () => dashboardRepoPath('site/pages/index.astro'),
    (e) => e.status === 403,
  );
  assert.throws(
    () => dashboardRepoPath('dashboards/secrets/creds.json'),
    (e) => e.status === 403,
  );
  assert.throws(
    () => dashboardRepoPath('dashboards/ops/health.yaml'),
    (e) => e.status === 400,
  );
  assert.throws(
    () => dashboardRepoPath('dashboards/../kiosk/x.json'),
    (e) => e.status === 400,
  );
  assert.throws(
    () => dashboardRepoPath('/dashboards/ops/health.json'),
    (e) => e.status === 400,
  );

  assert.deepEqual(parseViewportWidths({}), [...DEFAULT_DASHBOARD_VIEWPORTS]);
  assert.deepEqual(parseViewportWidths({ width: '390' }), [390]);
  assert.deepEqual(parseViewportWidths({ viewports: '1280,390' }), [1280, 390]);
  assert.throws(
    () => parseViewportWidths({ viewports: '1280,900,640,480,390' }),
    (e) => e.status === 400,
  );
  assert.throws(
    () => parseViewportWidths({ width: '100' }),
    (e) => e.status === 400,
  );

  const req = tenantDashboardRenderRequest({ path: '/dashboards/ops/fleet-health' });
  assert.deepEqual(req.widths, [1280, 390]);

  assert.throws(
    () => tenantDashboardPreviewRequest({ path: 'dashboards/ops/fleet-health.json' }),
    (e) => e.status === 400 && /pr or sha/.test(e.message),
  );
  assert.throws(
    () => tenantDashboardPreviewRequest({ path: 'dashboards/ops/fleet-health.json', pr: '0' }),
    (e) => e.status === 400,
  );
  assert.throws(
    () => tenantDashboardPreviewRequest({ path: 'dashboards/ops/fleet-health.json', sha: 'short' }),
    (e) => e.status === 400,
  );
});

test('validateDashboardPreviewDocument accepts valid v2 and fails closed on embed, html-kiosk, public, v1, and malformed JSON', () => {
  const ok = validateDashboardPreviewDocument(
    JSON.stringify(VALID_V2_DASHBOARD),
    'dashboards/ops/fleet-health.json',
  );
  assert.equal(ok.ok, true);
  assert.equal(ok.document.id, 'fleet-health');

  // Top-level embed block
  assert.equal(
    validateDashboardPreviewDocument({
      ...VALID_V2_DASHBOARD,
      blocks: [
        ...VALID_V2_DASHBOARD.blocks,
        { id: 'kiosk-1', type: 'embed', bundleId: 'my-bundle', datasets: ['open-cards'] },
      ],
    }).ok,
    false,
  );

  // Nested embed inside section
  assert.equal(
    validateDashboardPreviewDocument({
      ...VALID_V2_DASHBOARD,
      blocks: [
        {
          id: 'sec-1',
          type: 'section',
          title: 'Nested',
          blocks: [
            { id: 'kiosk-nested', type: 'embed', bundleId: 'my-bundle', datasets: ['open-cards'] },
          ],
        },
      ],
    }).ok,
    false,
  );

  // html-kiosk panel
  assert.equal(
    validateDashboardPreviewDocument({
      ...VALID_V2_DASHBOARD,
      blocks: [{ id: 'legacy-kiosk', type: 'html-kiosk', bundleId: 'b1' }],
    }).ok,
    false,
  );

  // visibility: public refused
  assert.equal(
    validateDashboardPreviewDocument({
      ...VALID_V2_DASHBOARD,
      visibility: 'public',
      shareToken: 'a'.repeat(24),
    }).ok,
    false,
  );

  // v1 schema refused
  assert.equal(
    validateDashboardPreviewDocument({
      schema: 'pulse.dashboard.v1',
      id: 'old',
      section: 'ops',
      title: 'Legacy v1',
      visibility: 'shared',
      panels: [],
    }).ok,
    false,
  );

  // malformed JSON refused
  assert.equal(validateDashboardPreviewDocument('{not-json').ok, false);
});

test('PL F7 (1): fixture dashboard renders at 1280 and 390 through a tenant token with read-only viewerOnly ticket, scrubbed output, and audit', async () => {
  const consumedGrants = [];
  const { pr, audit, tickets, seen } = makeRenderHarness({
    onFetch: (call) => {
      consumedGrants.push(call.tickets.consume('acme', call.ticket));
    },
  });

  await serve(pr, async (base) => {
    const res = await fetch(
      `${base}/api/tenants/acme/dashboards/render?path=${encodeURIComponent('/dashboards/ops/fleet-health')}`,
      { headers: { authorization: 'Bearer acmePersona' } },
    );
    assert.equal(res.status, 200);
    const body = await res.json();

    assert.equal(body.slug, 'acme');
    assert.equal(body.path, '/dashboards/ops/fleet-health');
    assert.equal(body.allowedPath, '/dashboards/ops/fleet-health');
    assert.equal(body.identity, TENANT_RENDER_IDENTITY);
    assert.equal(body.role, 'viewer');
    assert.equal(body.viewerOnly, true);
    assert.equal(body.signedIn, true);
    assert.equal(body.viewports.length, 2);
    assert.deepEqual(
      body.viewports.map((v) => v.width),
      [1280, 390],
    );
    assert.equal(body.viewports[0].image.base64, 'UE5H_1280');
    assert.equal(body.viewports[1].image.base64, 'UE5H_390');
    assert.equal(body.image.base64, 'UE5H_1280');
    assert.equal(body.status, 200);
    assert.equal(body.title, 'Fleet Health Overview · Pulse');
    assert.match(body.text, /Rendered at 1280px/);
    assert.equal(body.viewports[1].consoleErrors.length, 1);

    // Every ticket was read-only, single-path-scoped, scrubbed, and revoked.
    assert.equal(consumedGrants.length, 2);
    for (const grant of consumedGrants) {
      assert.deepEqual(grant, {
        email: TENANT_RENDER_IDENTITY,
        role: 'viewer',
        path: '/dashboards/ops/fleet-health',
        viewerOnly: true,
        allowedPath: '/dashboards/ops/fleet-health',
        scope: 'dashboard-render',
      });
    }
    const dumped = JSON.stringify(body);
    for (const call of seen) {
      assert.ok(!dumped.includes(call.ticket), 'ticket scrubbed from response');
    }
    assert.equal(tickets.size, 0, 'all tickets revoked after render');

    // Audit event recorded without image bytes or tickets.
    assert.equal(audit.events.length, 1);
    const ev = audit.events[0];
    assert.equal(ev.event, 'pulse.dashboard-rendered');
    assert.equal(ev.slug, 'acme');
    assert.equal(ev.actor, 'tenant:acme/builder');
    assert.equal(ev.subject, '/dashboards/ops/fleet-health');
    assert.deepEqual(ev.data.widths, [1280, 390]);
    assert.equal(ev.data.role, 'viewer');
    assert.equal(ev.data.viewerOnly, true);
    assert.equal(ev.data.consoleErrors, 1);
    const evDump = JSON.stringify(ev);
    assert.ok(!evDump.includes('UE5H_'), 'audit never stores image bytes');
    for (const call of seen) {
      assert.ok(!evDump.includes(call.ticket), 'audit never stores ticket');
    }
  });
});

test('PL F7 (2): PR preview renders before merge at PR head SHA, stages single-use preview token, scrubs and revokes both secrets, and audits', async () => {
  const github = makeFakeGithub({
    pulls: {
      'org/acme-content#42': { number: 42, headSha: HEAD_SHA, state: 'open' },
    },
    files: {
      [`org/acme-content:${HEAD_SHA}:dashboards/ops/fleet-health.json`]:
        b64Json(VALID_V2_DASHBOARD),
    },
  });
  const consumedTickets = [];
  const consumedPreviews = [];
  const { pr, audit, tickets, previews, seen } = makeRenderHarness({
    github,
    onFetch: (call) => {
      consumedTickets.push(call.tickets.consume('acme', call.ticket));
      assert.equal(call.nextPathname, '/dashboards/preview');
      assert.ok(call.previewToken, 'preview token passed to Pulse preview page');
      consumedPreviews.push(call.previews.consume('acme', call.previewToken));
    },
  });

  await serve(pr, async (base) => {
    const res = await fetch(
      `${base}/api/tenants/acme/dashboards/preview?pr=42&path=${encodeURIComponent('dashboards/ops/fleet-health.json')}`,
      { headers: { authorization: 'Bearer acmePersona' } },
    );
    assert.equal(res.status, 200);
    const body = await res.json();

    assert.equal(github.mergeCalled, false, 'PR preview must never merge');
    assert.equal(body.slug, 'acme');
    assert.equal(body.path, '/dashboards/preview');
    assert.equal(body.allowedPath, '/dashboards/preview');
    assert.equal(body.role, 'viewer');
    assert.equal(body.viewerOnly, true);
    assert.equal(body.signedIn, true);
    assert.equal(body.previewConsumed, true);
    assert.deepEqual(body.preview, {
      repo: 'org/acme-content',
      path: 'dashboards/ops/fleet-health.json',
      sha: HEAD_SHA,
      pr: 42,
      dashboardId: 'fleet-health',
      section: 'ops',
      title: 'Fleet Health Overview',
      theme: 'light',
    });
    assert.deepEqual(
      body.viewports.map((v) => v.width),
      [1280, 390],
    );
    assert.equal(consumedTickets.length, 2);
    assert.equal(consumedPreviews.length, 2);
    for (const grant of consumedTickets) {
      assert.equal(grant.viewerOnly, true);
      assert.equal(grant.allowedPath, '/dashboards/preview');
      assert.equal(grant.scope, 'dashboard-preview');
      assert.equal(grant.role, 'viewer');
    }
    for (const p of consumedPreviews) {
      assert.equal(p.document.schema, 'pulse.dashboard.v2');
      assert.equal(p.document.id, 'fleet-health');
      assert.equal(p.meta.sha, HEAD_SHA);
      assert.equal(p.meta.pr, 42);
    }

    // Both tickets and preview tokens are scrubbed from reply and revoked.
    const dumped = JSON.stringify(body);
    for (const call of seen) {
      assert.ok(!dumped.includes(call.ticket), 'ticket scrubbed from preview reply');
      assert.ok(!dumped.includes(call.previewToken), 'previewToken scrubbed from preview reply');
    }
    assert.equal(tickets.size, 0, 'all tickets revoked');
    assert.equal(previews.size, 0, 'all preview tokens revoked');

    // Audit event recorded without image bytes, tickets, or preview tokens.
    assert.equal(audit.events.length, 1);
    const ev = audit.events[0];
    assert.equal(ev.event, 'pulse.dashboard-preview-rendered');
    assert.equal(ev.data.pr, 42);
    assert.equal(ev.data.sha, HEAD_SHA);
    assert.equal(ev.data.repo, 'org/acme-content');
    assert.equal(ev.data.path, 'dashboards/ops/fleet-health.json');
    assert.equal(ev.data.previewConsumed, true);
    const evDump = JSON.stringify(ev);
    assert.ok(!evDump.includes('UE5H_'), 'audit never stores image bytes');
    for (const call of seen) {
      assert.ok(!evDump.includes(call.ticket));
      assert.ok(!evDump.includes(call.previewToken));
    }

    // Explicit sha matching works; mismatched pr + sha is refused with 409.
    const shaRes = await fetch(
      `${base}/api/tenants/acme/dashboards/preview?sha=${HEAD_SHA}&path=${encodeURIComponent('dashboards/ops/fleet-health.json')}&width=1280`,
      { headers: { authorization: 'Bearer acme' } },
    );
    assert.equal(shaRes.status, 200);
    const shaBody = await shaRes.json();
    assert.equal(shaBody.viewports.length, 1);
    assert.equal(shaBody.preview.pr, null);
    assert.equal(shaBody.preview.sha, HEAD_SHA);

    const mismatch = await fetch(
      `${base}/api/tenants/acme/dashboards/preview?pr=42&sha=${OTHER_SHA}&path=${encodeURIComponent('dashboards/ops/fleet-health.json')}`,
      { headers: { authorization: 'Bearer acme' } },
    );
    assert.equal(mismatch.status, 409);
  });
});

test('PL F7 (3 & 4): another tenant token is refused with 403, /admin & non-dashboard paths refused, and consume routes stay own-Pulse-only', async () => {
  const github = makeFakeGithub({
    pulls: {
      'org/acme-content#42': { number: 42, headSha: HEAD_SHA, state: 'open' },
    },
    files: {
      [`org/acme-content:${HEAD_SHA}:dashboards/ops/fleet-health.json`]:
        b64Json(VALID_V2_DASHBOARD),
    },
  });
  const { pr, previews } = makeRenderHarness({ github });

  await serve(pr, async (base) => {
    // Another tenant, hub agents, runners, and humans are refused with 403 on render & preview.
    for (const who of ['other', 'hubMain', 'hubPulse', 'runner', 'casey', 'spokeAdmin']) {
      const r1 = await fetch(
        `${base}/api/tenants/acme/dashboards/render?path=/dashboards/ops/fleet-health`,
        { headers: { authorization: `Bearer ${who}` } },
      );
      assert.equal(r1.status, 403, `render refused for ${who}`);

      const r2 = await fetch(
        `${base}/api/tenants/acme/dashboards/preview?pr=42&path=dashboards/ops/fleet-health.json`,
        { headers: { authorization: `Bearer ${who}` } },
      );
      assert.equal(r2.status, 403, `preview refused for ${who}`);
    }

    // Hub token is admitted on both tenant render & preview.
    const hubRender = await fetch(
      `${base}/api/tenants/acme/dashboards/render?path=/dashboards/ops/fleet-health&width=1280`,
      { headers: { authorization: 'Bearer hub' } },
    );
    assert.equal(hubRender.status, 200);

    // /admin and non-dashboard paths refused for tenant's own token.
    for (const [badPath, expectedStatus] of [
      ['/admin', 403],
      ['/admin?tab=models', 403],
      ['/website', 403],
      ['/', 403],
      ['/kiosk/my-bundle', 403],
      ['/dashboards/ops/fleet-health?v=private', 403],
      ['/dashboards/../admin', 400],
      ['/dashboards/%2e%2e/admin', 400],
      ['//evil.example/dashboards/ops/a', 400],
    ]) {
      const r = await fetch(
        `${base}/api/tenants/acme/dashboards/render?path=${encodeURIComponent(badPath)}`,
        { headers: { authorization: 'Bearer acme' } },
      );
      assert.equal(r.status, expectedStatus, `expected ${expectedStatus} for ${badPath}`);
    }

    // Preview path outside dashboards/** or kiosk/** refused.
    for (const [badRepoPath, expectedStatus] of [
      ['kiosk/my-bundle/index.html', 403],
      ['site/pages/index.astro', 403],
      ['dashboards/../admin.json', 400],
      ['dashboards/ops/not-json.txt', 400],
    ]) {
      const r = await fetch(
        `${base}/api/tenants/acme/dashboards/preview?pr=42&path=${encodeURIComponent(badRepoPath)}`,
        { headers: { authorization: 'Bearer acme' } },
      );
      assert.equal(r.status, expectedStatus, `expected ${expectedStatus} for ${badRepoPath}`);
    }

    // Dashboard preview consume route: own Pulse service token (no persona) only; single-use, slug-bound.
    const minted = previews.mint({
      slug: 'acme',
      document: VALID_V2_DASHBOARD,
      meta: {
        repo: 'org/acme-content',
        path: 'dashboards/ops/fleet-health.json',
        sha: HEAD_SHA,
        pr: 42,
      },
    });
    const consumePreview = (who, slug, token) =>
      fetch(`${base}/api/tenants/${slug}/pulse/dashboard-previews/consume`, {
        method: 'POST',
        headers: { authorization: `Bearer ${who}`, 'content-type': 'application/json' },
        body: JSON.stringify({ token }),
      });

    for (const who of [
      'other',
      'acmePersona',
      'hubPulse',
      'hubMain',
      'casey',
      'hub',
      'spokeAdmin',
    ]) {
      assert.equal(
        (await consumePreview(who, 'acme', minted.id)).status,
        403,
        `preview consume refused for ${who}`,
      );
    }
    assert.equal(
      (await consumePreview('other', 'other', minted.id)).status,
      404,
      'cross-tenant preview token lookup returns 404',
    );
    const okConsume = await consumePreview('acme', 'acme', minted.id);
    assert.equal(okConsume.status, 200);
    const consumedBody = await okConsume.json();
    assert.equal(consumedBody.document.id, 'fleet-health');
    assert.ok(!JSON.stringify(consumedBody).includes(minted.id), 'consume never echoes token');
    assert.equal(
      (await consumePreview('acme', 'acme', minted.id)).status,
      410,
      'preview token is single use',
    );
  });

  // Humans are never admitted on tenant dashboard render/preview/consume routes.
  for (const [method, pat] of [
    ['GET', '/api/tenants/:slug/dashboards/render'],
    ['GET', '/api/tenants/:slug/dashboards/preview'],
    ['POST', '/api/tenants/:slug/pulse/dashboard-previews/consume'],
  ]) {
    assert.throws(
      () => requireHumanRoute(PRINCIPALS.casey, method, pat, { slug: 'acme' }),
      (e) => e.status === 403,
    );
    assert.throws(
      () => requireHumanRoute(PRINCIPALS.spokeAdmin, method, pat, { slug: 'acme' }),
      (e) => e.status === 403,
    );
  }
});

test('PL F7 (5): embed, html-kiosk, public, v1, malformed, missing, oversized, and binary PR candidates fail closed without minting any ticket', async () => {
  const embedDoc = {
    ...VALID_V2_DASHBOARD,
    blocks: [{ id: 'e1', type: 'embed', bundleId: 'my-bundle', datasets: ['open-cards'] }],
  };
  const kioskDoc = {
    ...VALID_V2_DASHBOARD,
    blocks: [{ id: 'k1', type: 'html-kiosk', bundleId: 'my-bundle' }],
  };
  const publicDoc = {
    ...VALID_V2_DASHBOARD,
    visibility: 'public',
    shareToken: 's'.repeat(24),
  };
  const v1Doc = {
    schema: 'pulse.dashboard.v1',
    id: 'legacy',
    section: 'ops',
    title: 'Legacy',
    visibility: 'shared',
    panels: [],
  };
  const github = makeFakeGithub({
    pulls: {
      'org/acme-content#7': { number: 7, headSha: HEAD_SHA, state: 'open' },
    },
    files: {
      [`org/acme-content:${HEAD_SHA}:dashboards/ops/embed.json`]: b64Json(embedDoc),
      [`org/acme-content:${HEAD_SHA}:dashboards/ops/kiosk.json`]: b64Json(kioskDoc),
      [`org/acme-content:${HEAD_SHA}:dashboards/ops/public.json`]: b64Json(publicDoc),
      [`org/acme-content:${HEAD_SHA}:dashboards/ops/v1.json`]: b64Json(v1Doc),
      [`org/acme-content:${HEAD_SHA}:dashboards/ops/bad.json`]: b64Json('{broken'),
      [`org/acme-content:${HEAD_SHA}:dashboards/ops/huge.json`]: {
        type: 'file',
        encoding: 'base64',
        size: 512 * 1024,
        content: Buffer.from('{}').toString('base64'),
      },
      [`org/acme-content:${HEAD_SHA}:dashboards/ops/bin.json`]: {
        type: 'file',
        encoding: 'base64',
        size: 4,
        content: Buffer.from([0x00, 0x01, 0x02, 0x03]).toString('base64'),
      },
    },
  });
  const { pr, tickets, previews, seen } = makeRenderHarness({ github });

  await serve(pr, async (base) => {
    const cases = [
      ['dashboards/ops/embed.json', 422],
      ['dashboards/ops/kiosk.json', 422],
      ['dashboards/ops/public.json', 422],
      ['dashboards/ops/v1.json', 422],
      ['dashboards/ops/bad.json', 422],
      ['dashboards/ops/missing.json', 404],
      ['dashboards/ops/huge.json', 413],
      ['dashboards/ops/bin.json', 415],
    ];
    for (const [path, expected] of cases) {
      const res = await fetch(
        `${base}/api/tenants/acme/dashboards/preview?pr=7&path=${encodeURIComponent(path)}`,
        { headers: { authorization: 'Bearer acme' } },
      );
      assert.equal(res.status, expected, `expected ${expected} for ${path}`);
    }
    assert.equal(seen.length, 0, 'sidecar was never called for refused preview documents');
    assert.equal(tickets.size, 0, 'no viewer tickets left behind');
    assert.equal(previews.size, 0, 'no preview tokens left behind');
  });
});

test('PL F7 (6): existing hub-admin GET /api/tenants/:slug/pulse-render stays intact alongside tenant dashboard routes', async () => {
  const { pr, audit } = makeRenderHarness({
    onFetch: (call) => {
      const grant = call.tickets.consume('acme', call.ticket);
      // Hub-admin MS11 tickets keep their exact original shape without viewerOnly.
      assert.deepEqual(grant, {
        email: 'casey@example.test',
        role: 'viewer',
        path: '/admin?tab=models',
      });
    },
  });

  await serve(pr, async (base) => {
    // Hub-admin still renders /admin via pulse-render.
    const adminRes = await fetch(
      `${base}/api/tenants/acme/pulse-render?path=${encodeURIComponent('/admin?tab=models')}`,
      { headers: { authorization: 'Bearer casey' } },
    );
    assert.equal(adminRes.status, 200);
    const adminBody = await adminRes.json();
    assert.equal(adminBody.operator, 'casey@example.test');
    assert.equal(adminBody.signedIn, true);
    assert.equal(audit.events.at(-1).event, 'pulse.rendered');

    // Tenant token is still refused on hub-admin pulse-render.
    const tenantOnAdminRoute = await fetch(
      `${base}/api/tenants/acme/pulse-render?path=/dashboards/ops/fleet-health`,
      { headers: { authorization: 'Bearer acme' } },
    );
    assert.equal(tenantOnAdminRoute.status, 403);
  });
});
