// Standard Remote MCP Server Integrations (PRD remote-mcp-integrations, U3):
// - Full SSRF matrix (http://, RFC1918, loopback, 169.254.169.254, IPv6 private, *.svc.cluster.local, private redirect)
// - Default-off 404
// - Tool read-only classification (readOnlyHint + conservative verb heuristics)
// - Spoke-admin self-service on allowlisted hosts (active) vs unlisted hosts (pending_approval) vs write refusal
// - Bearer credentials stored ONLY in Secret Manager (tenant--<slug>--REMOTE_MCP_<ID>), never in Postgres/response/audit
// - Cross-tenant isolation and internal credential broker auth

import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { gzipSync } from 'node:zlib';
import { buildRouter, createHandler } from '../src/app.js';
import { createAuthenticator } from '../src/auth.js';
import {
  assertSafeRemoteMcpUrl,
  classifyToolReadOnly,
  isHostAllowed,
  isPrivateIp,
  pinnedFetch,
  pinnedLookup,
  RemoteMcp,
  safeFetch,
  secretNameForConnector,
} from '../src/remote-mcp.js';
import { FakeAudit, FakeGcp } from './fakes.js';

const HUB_TOKEN = 'hub-secret-token-for-remote-mcp-tests';
const BROKER_SECRET = 'broker-internal-secret-for-tests';
const syntheticJwt = (sub, sig) =>
  [
    Buffer.from('{"alg":"RS256"}').toString('base64url'),
    Buffer.from(JSON.stringify({ sub })).toString('base64url'),
    sig,
  ].join('.');
const HUB_ADMIN_JWT = syntheticJwt('admin', 'sig-hub-admin');
const ACME_ADMIN_JWT = syntheticJwt('acme-admin', 'sig-acme-admin');
const OTHER_ADMIN_JWT = syntheticJwt('other-admin', 'sig-other-admin');

/** Minimal in-memory pool supporting remote_mcp_connectors CRUD queries. */
class RemoteMcpPool {
  constructor() {
    this.rows = new Map();
  }
  async query(sql, params = []) {
    const q = sql.trim().replace(/\s+/g, ' ');
    if (q.startsWith('INSERT INTO remote_mcp_connectors')) {
      const [
        id,
        slug,
        name,
        url,
        host,
        auth_type,
        secret_name,
        mode,
        allowed_tools,
        allowed_personas,
        discovered_tools,
        status,
        oauth_metadata,
        created_by,
        created_at,
        last_verified_at,
      ] = params;
      for (const existing of this.rows.values()) {
        if (existing.slug === slug && existing.name === name) {
          throw Object.assign(new Error('duplicate connector name'), { code: '23505' });
        }
      }
      const row = {
        id,
        slug,
        name,
        url,
        host,
        auth_type,
        secret_name,
        mode,
        allowed_tools: JSON.parse(allowed_tools),
        allowed_personas: JSON.parse(allowed_personas),
        discovered_tools: JSON.parse(discovered_tools),
        status,
        oauth_metadata: JSON.parse(oauth_metadata),
        created_by,
        created_at,
        updated_at: created_at,
        last_verified_at,
      };
      this.rows.set(id, row);
      return { rows: [row] };
    }
    if (q.startsWith('SELECT * FROM remote_mcp_connectors WHERE slug = $1 AND id = $2')) {
      const r = this.rows.get(params[1]);
      return { rows: r && r.slug === params[0] ? [r] : [] };
    }
    if (q.startsWith('SELECT * FROM remote_mcp_connectors WHERE slug = $1 ORDER BY')) {
      const list = [...this.rows.values()]
        .filter((r) => r.slug === params[0])
        .sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)));
      return { rows: list };
    }
    if (q.startsWith('UPDATE remote_mcp_connectors')) {
      const [slug, id, allowed_tools, allowed_personas, status, updated_at] = params;
      const r = this.rows.get(id);
      if (!r || r.slug !== slug) return { rows: [] };
      const next = {
        ...r,
        allowed_tools: JSON.parse(allowed_tools),
        allowed_personas: JSON.parse(allowed_personas),
        status,
        updated_at,
      };
      this.rows.set(id, next);
      return { rows: [next] };
    }
    if (q.startsWith('DELETE FROM remote_mcp_connectors')) {
      const [slug, id] = params;
      const r = this.rows.get(id);
      if (!r || r.slug !== slug) return { rows: [] };
      this.rows.delete(id);
      return { rows: [{ id: r.id, name: r.name, host: r.host }] };
    }
    throw new Error(`unexpected SQL in RemoteMcpPool: ${q}`);
  }
}

test('SSRF matrix: refuses http://, RFC1918, loopback, cloud metadata, IPv6 private, cluster DNS, and private redirects', async () => {
  for (const ip of [
    '127.0.0.1',
    '10.0.0.1',
    '100.64.0.1',
    '169.254.169.254',
    '172.16.0.1',
    '192.168.1.1',
    '0.0.0.0',
    '224.0.0.1',
    '::1',
    '::',
    'fc00::1',
    'fd12::1',
    'fe80::1',
    '::ffff:127.0.0.1',
    '::ffff:169.254.169.254',
    '::ffff:7f00:1',
    '[::1]',
    '64:ff9b::7f00:1',
    '64:ff9b::a9fe:a9fe',
    '2002:7f00:1::',
    '2002:a9fe:a9fe::',
    '::127.0.0.1',
    '::7f00:1',
    '::10.0.0.1',
    '::ffff:0:127.0.0.1',
    'fec0::1',
    'feff::1',
  ]) {
    assert.equal(isPrivateIp(ip), true, ip);
  }
  assert.equal(isPrivateIp('93.184.216.34'), false);
  assert.equal(isPrivateIp('2606:2800:220:1:248:1893:25c8:1946'), false);
  assert.equal(isPrivateIp('::ffff:5db8:d822'), false);

  for (const [url, status] of [
    ['http://api.example.com/mcp', 400],
    ['https://user:pass@api.example.com/mcp', 400],
    ['https://localhost/mcp', 403],
    ['https://control-api.platform.svc.cluster.local/mcp', 403],
    ['https://metadata.google.internal/computeMetadata/v1/', 403],
    ['https://169.254.169.254/latest/meta-data/', 403],
    ['https://10.0.0.5/mcp', 403],
    ['https://127.0.0.1/mcp', 403],
    ['https://[::1]/mcp', 403],
    ['https://[::ffff:7f00:1]/mcp', 403],
    ['https://[64:ff9b::7f00:1]/mcp', 403],
    ['https://[2002:7f00:1::]/mcp', 403],
    ['https://[::127.0.0.1]/mcp', 403],
    ['https://[fec0::1]/mcp', 403],
  ]) {
    await assert.rejects(
      assertSafeRemoteMcpUrl(url, { resolveHost: async () => ['93.184.216.34'] }),
      (e) => e.status === status,
      url,
    );
  }

  // DNS rebinding to RFC1918 / metadata IP is blocked.
  await assert.rejects(
    assertSafeRemoteMcpUrl('https://evil.example.com/mcp', {
      resolveHost: async () => ['169.254.169.254'],
    }),
    (e) => e.status === 403,
  );

  // Redirect to private metadata IP is blocked on hop 1.
  await assert.rejects(
    safeFetch(
      'https://public.example.com/mcp',
      { method: 'GET' },
      {
        resolveHost: async (h) =>
          h === 'public.example.com' ? ['93.184.216.34'] : ['169.254.169.254'],
        fetchImpl: async () => ({
          status: 302,
          ok: false,
          headers: new Headers({ location: 'https://169.254.169.254/latest/meta-data/' }),
        }),
      },
    ),
    (e) => e.status === 403,
  );
});

test('pinned lookup returns the validated address and refuses a private one', async () => {
  const lookup = pinnedLookup(['93.184.216.34']);
  const seen = await new Promise((resolve, reject) => {
    lookup('mcp.example.test', {}, (err, address, family) => {
      if (err) reject(err);
      else resolve({ address, family });
    });
  });
  assert.deepEqual(seen, { address: '93.184.216.34', family: 4 });

  await assert.rejects(
    () =>
      new Promise((resolve, reject) => {
        pinnedLookup(['127.0.0.1'])('mcp.example.test', {}, (err, address) => {
          if (err) reject(err);
          else resolve(address);
        });
      }),
  );
});

function localLookup(_hostname, options, callback) {
  if (options?.all) callback(null, [{ address: '127.0.0.1', family: 4 }]);
  else callback(null, '127.0.0.1', 4);
}

async function withLocalServer(handler, run) {
  const srv = createServer(handler);
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const { port } = srv.address();
  try {
    await run(port);
  } finally {
    await new Promise((resolve) => srv.close(resolve));
  }
}

test('pinned fetch refuses a response that exceeds the byte cap', async () => {
  await withLocalServer(
    (_req, res) => {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('abcdefghij');
    },
    async (port) => {
      await assert.rejects(
        pinnedFetch(`http://127.0.0.1:${port}/mcp`, { maxBytes: 4 }, ['127.0.0.1'], {
          lookup: localLookup,
        }),
        /size limit/,
      );
    },
  );
});

test('pinned fetch decodes a gzip response within the byte cap', async () => {
  const payload = '{"ok":true}';
  await withLocalServer(
    (_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json', 'content-encoding': 'gzip' });
      res.end(gzipSync(payload));
    },
    async (port) => {
      const res = await pinnedFetch(
        `http://127.0.0.1:${port}/mcp`,
        { maxBytes: 1024 },
        ['127.0.0.1'],
        {
          lookup: localLookup,
        },
      );
      assert.equal(res.status, 200);
      assert.equal(await res.text(), payload);
    },
  );
});

test('host allowlist and read-only tool classifier', () => {
  assert.equal(isHostAllowed('api.githubcopilot.com', ['api.githubcopilot.com']), true);
  assert.equal(isHostAllowed('mcp.axle.example.com', ['*.axle.example.com']), true);
  assert.equal(isHostAllowed('axle.example.com', ['*.axle.example.com']), false);
  assert.equal(isHostAllowed('evil.com', ['*.axle.example.com']), false);

  assert.equal(
    classifyToolReadOnly({ name: 'custom_op', annotations: { readOnlyHint: true } }).readOnly,
    true,
  );
  assert.equal(
    classifyToolReadOnly({
      name: 'list_repos',
      annotations: { readOnlyHint: true, destructiveHint: true },
    }).readOnly,
    false,
  );
  assert.equal(classifyToolReadOnly({ name: 'list_issues' }).readOnly, true);
  assert.equal(classifyToolReadOnly({ name: 'create_issue' }).readOnly, false);
  assert.equal(classifyToolReadOnly({ name: 'ambiguous_action' }).readOnly, false);
});

test('HTTP lifecycle: default-off 404, discover, spoke-admin self-service vs pending_approval, Secret Manager bearer storage, cross-tenant isolation, and gateway broker', async () => {
  const pool = new RemoteMcpPool();
  const audit = new FakeAudit();
  const gcp = new FakeGcp();
  gcp.accessManagedSecretValue = async (name) => {
    const s = gcp.secrets[name];
    return s?.versions?.length ? s.versions[s.versions.length - 1] : null;
  };
  const BEARER_SENTINEL = `fixture_bearer_${'b'.repeat(24)}`;
  const tenants = {
    mustExist: async (slug) => {
      if (!['acme', 'other', 'hub'].includes(slug)) {
        throw Object.assign(new Error('unknown tenant'), { status: 404 });
      }
      return { slug };
    },
    get: async (slug) => (['acme', 'other', 'hub'].includes(slug) ? { slug } : null),
    list: async () => [{ slug: 'acme' }, { slug: 'other' }],
  };
  const fakeFetch = async (url, init) => {
    if (url.endsWith('/.well-known/oauth-protected-resource')) {
      return new Response(JSON.stringify({ resource: 'https://mcp.allowed.example/mcp' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    const body = JSON.parse(String(init?.body || '{}'));
    if (body.method === 'initialize') {
      return new Response(
        JSON.stringify({ jsonrpc: '2.0', id: 1, result: { protocolVersion: '2025-03-26' } }),
        {
          status: 200,
          headers: { 'content-type': 'application/json', 'mcp-session-id': 'sess-1' },
        },
      );
    }
    if (body.method === 'tools/list') {
      return new Response(
        JSON.stringify({
          jsonrpc: '2.0',
          id: 2,
          result: {
            tools: [
              {
                name: 'list_issues',
                description: 'List issues',
                annotations: { readOnlyHint: true },
              },
              {
                name: 'delete_repo',
                description: 'Delete repo',
                annotations: { destructiveHint: true },
              },
            ],
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    return new Response('not found', { status: 404 });
  };

  const makeServer = (enabled) => {
    const remoteMcp = new RemoteMcp({
      pool,
      gcp,
      audit,
      tenants,
      config: {
        enabled,
        allowedHosts: ['mcp.allowed.example', '*.trusted.example'],
        allowWriteTools: false,
        brokerSecret: BROKER_SECRET,
      },
      fetchImpl: fakeFetch,
      resolveHost: async () => ['93.184.216.34'],
    });
    const oidc = {
      verify: async (tok) => {
        if (tok === HUB_ADMIN_JWT) {
          return {
            kind: 'human',
            email: 'admin@example.test',
            client: 'pulse',
            role: 'hub-admin',
            binding: 'hub',
            scopes: ['tenants:read'],
          };
        }
        if (tok === ACME_ADMIN_JWT) {
          return {
            kind: 'human',
            email: 'lead@acme.example',
            client: 'pulse',
            role: 'spoke-admin',
            binding: 'tenant:acme',
            slug: 'acme',
            scopes: ['secrets:write-value'],
          };
        }
        if (tok === OTHER_ADMIN_JWT) {
          return {
            kind: 'human',
            email: 'lead@other.example',
            client: 'pulse',
            role: 'spoke-admin',
            binding: 'tenant:other',
            slug: 'other',
            scopes: ['secrets:write-value'],
          };
        }
        throw Object.assign(new Error('invalid'), { status: 401 });
      },
    };
    const router = buildRouter({
      tenants,
      audit,
      remoteMcp,
      directives: {},
      telemetry: {},
      tokens: {},
      breakglass: {},
      requests: { list: async () => [] },
    });
    const authenticator = createAuthenticator({
      hubToken: HUB_TOKEN,
      lookupTenantToken: async () => null,
      oidc,
    });
    return createServer(createHandler({ router, authenticator }));
  };

  // Default-off returns 404.
  const offSrv = makeServer(false);
  await new Promise((r) => offSrv.listen(0, '127.0.0.1', r));
  try {
    const res = await fetch(
      `http://127.0.0.1:${offSrv.address().port}/api/tenants/acme/remote-mcp`,
      {
        headers: { authorization: `Bearer ${HUB_ADMIN_JWT}` },
      },
    );
    assert.equal(res.status, 404);
  } finally {
    await new Promise((r) => offSrv.close(r));
  }

  // Enabled lifecycle.
  const srv = makeServer(true);
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${srv.address().port}`;
  const call = async (method, path, { token, body, headers = {} } = {}) => {
    const res = await fetch(`${base}${path}`, {
      method,
      headers: {
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
        ...headers,
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    return { status: res.status, json: text ? JSON.parse(text) : null };
  };

  try {
    // 1. Spoke admin discovers tools on allowlisted host.
    const disc = await call('POST', '/api/tenants/acme/remote-mcp/discover', {
      token: ACME_ADMIN_JWT,
      body: { url: 'https://mcp.allowed.example/mcp', bearerToken: BEARER_SENTINEL },
    });
    assert.equal(disc.status, 200);
    assert.equal(disc.json.hostAllowed, true);
    assert.equal(disc.json.readOnlyCount, 1);
    assert.equal(disc.json.writeCount, 1);
    assert.equal(JSON.stringify(disc.json).includes(BEARER_SENTINEL), false);

    // 2. Spoke admin creates read-only bearer connector on allowlisted host -> active!
    const created = await call('POST', '/api/tenants/acme/remote-mcp', {
      token: ACME_ADMIN_JWT,
      body: {
        name: 'linear-ro',
        url: 'https://mcp.allowed.example/mcp',
        authType: 'bearer',
        bearerToken: BEARER_SENTINEL,
        mode: 'read-only',
        allowedTools: ['list_issues'],
      },
    });
    assert.equal(created.status, 201);
    assert.equal(created.json.status, 'active');
    assert.equal(created.json.hasSecret, true);
    assert.equal(JSON.stringify(created.json).includes(BEARER_SENTINEL), false);
    const id = created.json.id;
    const expectedSecretName = secretNameForConnector('acme', id);
    assert.deepEqual(gcp.secrets[expectedSecretName].versions, [BEARER_SENTINEL]);
    // Postgres row never holds the bearer token.
    assert.equal(JSON.stringify([...pool.rows.values()]).includes(BEARER_SENTINEL), false);
    // Audit never holds the bearer token.
    assert.equal(JSON.stringify(audit.events).includes(BEARER_SENTINEL), false);

    // 3. Spoke admin on unlisted host -> pending_approval (and cannot self-approve).
    const pending = await call('POST', '/api/tenants/acme/remote-mcp', {
      token: ACME_ADMIN_JWT,
      body: {
        name: 'custom-unlisted',
        url: 'https://unlisted.example.org/mcp',
        authType: 'none',
        mode: 'read-only',
      },
    });
    assert.equal(pending.status, 201);
    assert.equal(pending.json.status, 'pending_approval');
    assert.equal(
      (
        await call('PATCH', `/api/tenants/acme/remote-mcp/${pending.json.id}`, {
          token: ACME_ADMIN_JWT,
          body: { status: 'active' },
        })
      ).status,
      403,
    );
    // Hub admin approves it -> active.
    assert.equal(
      (
        await call('PATCH', `/api/tenants/acme/remote-mcp/${pending.json.id}`, {
          token: HUB_ADMIN_JWT,
          body: { status: 'active' },
        })
      ).json.status,
      'active',
    );

    // 4. Write mode refused (403) when allowWriteTools is false.
    assert.equal(
      (
        await call('POST', '/api/tenants/acme/remote-mcp', {
          token: HUB_ADMIN_JWT,
          body: {
            name: 'write-attempt',
            url: 'https://mcp.allowed.example/mcp',
            authType: 'none',
            mode: 'read-write',
          },
        })
      ).status,
      403,
    );

    // 5. Cross-tenant isolation: other spoke admin gets 403 on acme.
    assert.equal(
      (await call('GET', '/api/tenants/acme/remote-mcp', { token: OTHER_ADMIN_JWT })).status,
      403,
    );
    assert.equal(
      (await call('DELETE', `/api/tenants/acme/remote-mcp/${id}`, { token: OTHER_ADMIN_JWT }))
        .status,
      403,
    );

    // 6. Internal credential broker: refuses spoke/human (403), succeeds with hub token or broker secret.
    assert.equal(
      (
        await call('GET', `/api/internal/remote-mcp/acme/${id}/credentials`, {
          token: HUB_ADMIN_JWT,
        })
      ).status,
      403,
    );
    const brokered = await call('GET', `/api/internal/remote-mcp/acme/${id}/credentials`, {
      token: HUB_TOKEN,
    });
    assert.equal(brokered.status, 200);
    assert.equal(brokered.json.bearerToken, BEARER_SENTINEL);
    assert.deepEqual(brokered.json.allowedTools, ['list_issues']);

    // 7. Delete connector works for spoke admin.
    assert.equal(
      (await call('DELETE', `/api/tenants/acme/remote-mcp/${id}`, { token: ACME_ADMIN_JWT }))
        .status,
      200,
    );
    assert.equal(
      (await call('GET', `/api/tenants/acme/remote-mcp/${id}`, { token: ACME_ADMIN_JWT })).status,
      404,
    );
  } finally {
    await new Promise((r) => srv.close(r));
  }
});
