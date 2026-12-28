import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import { mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { sha256Hex } from '../auth.js';
import { ReloadableJson, validatePolicy } from '../config.js';
import { TenantJwtVerifier } from '../jwt.js';
import { createGateway } from '../server.js';
import type { AuditRecord, PolicyDocument } from '../types.js';
import {
  validateWorkspacePolicy,
  type WorkspaceContext,
  type WorkspacePolicy,
} from '../workspace.js';

const workspace: WorkspacePolicy = {
  version: 1,
  enabled: true,
  revision: 'r1',
  connections: {
    google: { provider: 'google', providerTenantId: 'C123', state: 'setup' },
    microsoft: { provider: 'microsoft', providerTenantId: 'tenant-guid', state: 'setup' },
  },
  actors: {
    enrollment: {
      kind: 'workload',
      connections: ['google', 'microsoft'],
      capabilities: ['connection.inspect'],
      purposes: ['diagnostics'],
    },
  },
};
const context: WorkspaceContext = {
  version: 1,
  actor: 'enrollment',
  kind: 'workload',
  connection: 'google',
  purpose: 'diagnostics',
  revision: 'r1',
};
const { privateKey, publicKey } = generateKeyPairSync('ed25519');
const verifier = new TenantJwtVerifier([
  publicKey.export({ type: 'spki', format: 'pem' }) as string,
]);
function mint(overrides: Record<string, unknown> = {}) {
  const now = Math.floor(Date.now() / 1000);
  const h = Buffer.from(JSON.stringify({ alg: 'EdDSA', typ: 'JWT' })).toString('base64url');
  const p = Buffer.from(
    JSON.stringify({
      iss: 'axle-control-api',
      aud: 'axle-workspace-gateway',
      sub: 'tenant:canary',
      slug: 'canary',
      iat: now,
      exp: now + 300,
      jti: 'test',
      workspace: context,
      ...overrides,
    }),
  ).toString('base64url');
  return `${h}.${p}.${sign(null, Buffer.from(`${h}.${p}`), privateKey).toString('base64url')}`;
}
const rpc = (name = 'gmail_status', args = {}) => ({
  jsonrpc: '2.0',
  id: 1,
  method: 'tools/call',
  params: { name, arguments: args },
});

test('Workspace JWT rejects overlong, future-issued, missing/extra and malformed context', () => {
  const now = Math.floor(Date.now() / 1000);
  assert.equal(verifier.verify(mint()).ok, true);
  for (const change of [
    { aud: 'axle-governed-gateway' },
    { workspace: undefined },
    { exp: now + 301 },
    { iat: now + 10 },
    { iat: null },
    { jti: '' },
    { workspace: null },
    { workspace: {} },
    { workspace: { ...context, purpose: 'ingestion' } },
    { workspace: { ...context, version: 2 } },
    { workspace: { ...context, capabilities: ['mail.send'] } },
  ]) {
    assert.equal(verifier.verify(mint(change)).ok, false, JSON.stringify(change));
  }
});

test('Workspace schema rejects unknown authority and isolates invalid tenant config', () => {
  assert.deepEqual(validateWorkspacePolicy(workspace), workspace);
  for (const bad of [
    null,
    {},
    { ...workspace, version: 2 },
    { ...workspace, enabled: 'true' },
    { ...workspace, extra: true },
    {
      ...workspace,
      actors: { main: { ...workspace.actors.enrollment, capabilities: ['mail.send'] } },
    },
    {
      ...workspace,
      actors: { main: { ...workspace.actors.enrollment, connections: ['missing'] } },
    },
  ]) {
    assert.throws(() => validateWorkspacePolicy(bad));
    const p = validatePolicy({
      servers: {},
      policySets: {},
      tenants: { canary: { workspace: bad }, legacy: {} },
    });
    assert.ok(p.tenants.canary?.workspaceError);
    assert.equal(p.tenants.legacy?.workspaceError, undefined);
  }
  assert.throws(() => validatePolicy({ workspaceCapabilities: ['mail.send'] }));
});

test('fail-closed reload removes stale authority after invalid or missing policy, recovers on repair', () => {
  const dir = mkdtempSync(join(tmpdir(), 'workspace-policy-'));
  const file = join(dir, 'policy.json');
  try {
    writeFileSync(file, '{"servers":{},"tenants":{},"policySets":{}}');
    const p = new ReloadableJson(file, validatePolicy, 0, Date.now, true);
    assert.ok(p.get());
    writeFileSync(file, '{');
    assert.equal(p.get(), null);
    assert.ok(p.error);
    writeFileSync(file, '{"servers":{},"tenants":{},"policySets":{}}');
    assert.ok(p.get());
    unlinkSync(file);
    assert.equal(p.get(), null);
  } finally {
    rmSync(dir, { recursive: true });
  }
});

test('HTTP enforcement denies bypasses before upstream; both provider diagnostics and legacy compatibility', async () => {
  let received = 0;
  const audits: AuditRecord[] = [];
  const upstream = http.createServer((_req, res) => {
    received++;
    res.end('{}');
  });
  await new Promise<void>((r) => upstream.listen(0, '127.0.0.1', r));
  const upstreamUrl = `http://127.0.0.1:${(upstream.address() as { port: number }).port}`;
  const policy: PolicyDocument = {
    workspaceCapabilities: ['connection.inspect'],
    servers: Object.fromEntries(
      ['gmail', 'gdrive', 'outlook', 'sharepoint', 'planka'].map((s) => [
        s,
        {
          upstream: upstreamUrl,
          tools: {
            gmail_status: 'read',
            gdrive_status: 'read',
            outlook_whoami: 'read',
            sharepoint_status: 'read',
            gmail_list_messages: 'read',
          },
        },
      ]),
    ),
    policySets: { default: { tiers: { read: { decision: 'allow' } } } },
    tenants: {
      canary: {
        servers: ['gmail', 'gdrive', 'outlook', 'sharepoint', 'planka'],
        policySet: 'default',
        rateLimitPerMinute: 10000,
        workspace: structuredClone(workspace),
        personas: ['forged'],
      },
      legacy: { servers: ['gmail'], policySet: 'default' },
    },
  };
  const handle = createGateway({
    policy: () => policy,
    tokens: () => ({
      canary: { sha256: sha256Hex('legacy-canary-token-1234') },
      legacy: { sha256: sha256Hex('legacy-other-token-12345') },
    }),
    jwt: () => verifier,
    audit: { write: (v) => audits.push(v) },
  });
  const gateway = http.createServer((req, res) => void handle(req, res));
  await new Promise<void>((r) => gateway.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${(gateway.address() as { port: number }).port}`;
  async function call({
    path = '/mcp/gmail',
    token = mint(),
    body = rpc() as unknown,
    method = 'POST',
    headers = {},
  } = {}) {
    const r = await fetch(url + path, {
      method,
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', ...headers },
      ...(method === 'POST' ? { body: JSON.stringify(body) } : {}),
    });
    await r.text();
    return r.status;
  }
  try {
    assert.equal(await call(), 200);
    assert.equal(await call({ path: '/mcp/gdrive', body: rpc('gdrive_status') }), 200);
    for (const [s, tool] of [
      ['outlook', 'outlook_whoami'],
      ['sharepoint', 'sharepoint_status'],
    ]) {
      assert.equal(
        await call({
          path: `/mcp/${s}`,
          body: rpc(tool),
          token: mint({ workspace: { ...context, connection: 'microsoft' } }),
        }),
        200,
      );
    }
    assert.equal(received, 4);
    for (const change of [
      { token: 'legacy-canary-token-1234' },
      { token: mint({ workspace: undefined, aud: 'axle-governed-gateway' }) },
      { headers: { 'x-axle-persona': 'forged' } },
      { body: rpc('gmail_list_messages') },
      { body: rpc('gmail_status', { user: 'other' }) },
      { body: [rpc(), rpc('gmail_list_messages')] },
      { body: [rpc()] },
      { body: { jsonrpc: '2.0', id: 1, method: 'resources/read', params: {} } },
      { method: 'GET' },
      { method: 'DELETE' },
      { path: '/mcp/gmail/admin' },
      { path: '/mcp/gmail?session=old' },
      { headers: { 'mcp-session-id': 'old' } },
      { path: '/mcp/planka' },
      { path: '/mcp/outlook', body: rpc('outlook_whoami') },
      { token: mint({ workspace: { ...context, revision: 'old' } }) },
      { token: mint({ workspace: { ...context, actor: 'unknown' } }) },
    ]) {
      assert.equal(await call(change), 403, JSON.stringify(change));
      assert.equal(received, 4, 'denied request never reaches provider');
    }
    for (const mutate of [
      () => {
        policy.workspaceCapabilities = [];
      },
      () => {
        // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
        policy.tenants.canary!.workspace!.enabled = false;
      },
      () => {
        // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
        policy.tenants.canary!.workspace!.connections.google!.state = 'disabled';
      },
      () => {
        // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
        policy.tenants.canary!.workspace!.actors = {};
      },
      () => {
        // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
        policy.tenants.canary!.workspace!.revision = 'r2';
      },
    ]) {
      policy.workspaceCapabilities = ['connection.inspect'];
      // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
      policy.tenants.canary!.workspace = structuredClone(workspace);
      mutate();
      assert.equal(await call(), 403);
      assert.equal(received, 4);
    }
    assert.equal(
      await call({ token: 'legacy-other-token-12345', body: rpc('gmail_list_messages') }),
      200,
    );
    assert.equal(received, 5);
    assert.ok(audits.some((a) => a.workspace?.actor === 'enrollment'));
    assert.ok(audits.some((a) => a.decision === 'deny:workspace-identity-required'));
  } finally {
    gateway.closeAllConnections();
    upstream.closeAllConnections();
    await Promise.all([
      new Promise<void>((r) => gateway.close(() => r())),
      new Promise<void>((r) => upstream.close(() => r())),
    ]);
  }
});
