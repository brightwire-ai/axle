import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  MemorySpecialistRepo,
  normalizeSpecialist,
  readSpokeEntitlement,
  Specialists,
  toolsFor,
} from '../src/specialists.js';
import { registeredTenantMcpServers, validateTenantMcpServer } from '../src/tenant-mcp.js';
import { FakeAudit } from './fakes.js';

const DIGEST = `sha256:${'a'.repeat(64)}`;
const IMAGE = `registry.example.com/mcp/ledger@${DIGEST}`;

const FIXTURE = {
  name: 'ledger',
  image: IMAGE,
  signatureRef: `cosign:${IMAGE}`,
  identityMode: 'service',
  egress: [{ description: 'In-cluster ledger', hosts: [] }],
  tools: [
    { name: 'ledger_status', tier: 'read' },
    { name: 'ledger_list', tier: 'read' },
    { name: 'ledger_write', tier: 'write' },
  ],
};

const ENT = {
  packSeats: ['main', 'engineering', 'reviewer'],
  backplane: ['engineering', 'reviewer'],
  dataAccess: ['workspace', 'sharepoint'],
  maxPersonas: 8,
  spendCeilingUsd: 50,
  selfServiceSpendUsd: 50,
  documentsProvider: 'sharepoint',
  spokeAdminGroup: true,
  bootstrapMaxChars: 0,
  mcpServers: ['planka'],
};

const MAIN = { kind: 'tenant', slug: 'acme', persona: 'main' };
const SPOKE_ADMIN = {
  kind: 'human',
  role: 'spoke-admin',
  binding: 'tenant:acme',
  email: 'ada@acme.test',
  client: 'pulse',
};

function marketing(over = {}) {
  return {
    id: 'marketing',
    name: 'Marketing',
    description: 'Send website and campaign drafts. Do not send legal work.',
    delegate: 'Send campaign drafts and site copy. Do not send contracts.',
    requestedBy: 'Alex',
    instructions:
      'You write and review this spoke website and campaigns. Read the files before you draft.',
    skills: ['site-copy'],
    dataAccess: ['sharepoint'],
    modelTier: 'subscription',
    canSpawn: [],
    ...over,
  };
}

function harness(entitlement) {
  const repo = new MemorySpecialistRepo();
  const audit = new FakeAudit();
  const api = new Specialists({
    repo,
    audit,
    directives: {
      created: [],
      async create(slug, body) {
        this.created.push({ slug, body });
        return { id: 'd1' };
      },
    },
    entitlement: async () => entitlement,
    now: () => new Date('2026-12-31T00:00:00.000Z'),
  });
  return { api, repo, audit };
}

test('a complete tenant MCP manifest is accepted', () => {
  const result = validateTenantMcpServer(FIXTURE);
  assert.equal(result.ok, true, result.reasons?.join('; '));
  assert.equal(result.server.name, 'ledger');
});

test('registration refuses a manifest missing per-tool risk, egress, smoke tool, or signature', () => {
  const noRisk = validateTenantMcpServer({
    ...FIXTURE,
    tools: [{ name: 'ledger_status' }, { name: 'ledger_list', tier: 'read' }],
  });
  assert.equal(noRisk.ok, false);
  assert.match(noRisk.reasons.join(' '), /risk|tier/i);

  const noEgress = validateTenantMcpServer({ ...FIXTURE, egress: undefined });
  assert.equal(noEgress.ok, false);
  assert.match(noEgress.reasons.join(' '), /egress/i);

  const noSmoke = validateTenantMcpServer({
    ...FIXTURE,
    tools: [
      { name: 'ledger_list', tier: 'read' },
      { name: 'ledger_write', tier: 'write' },
    ],
  });
  assert.equal(noSmoke.ok, false);
  assert.match(noSmoke.reasons.join(' '), /status|smoke/i);

  const noSig = validateTenantMcpServer({ ...FIXTURE, signatureRef: '' });
  assert.equal(noSig.ok, false);
  assert.match(noSig.reasons.join(' '), /sign/i);

  const unsignedImage = validateTenantMcpServer({
    ...FIXTURE,
    image: 'registry.example.com/mcp/ledger:latest',
  });
  assert.equal(unsignedImage.ok, false);
  assert.match(unsignedImage.reasons.join(' '), /digest|sha256|sign/i);
});

test('delegated-user-token mode never stores a user token on the registration', () => {
  const stored = validateTenantMcpServer({
    ...FIXTURE,
    identityMode: 'delegated-user',
    userToken: 'fixture-not-a-secret',
  });
  assert.equal(stored.ok, false);
  assert.match(stored.reasons.join(' '), /token|credential/i);

  const ok = validateTenantMcpServer({
    ...FIXTURE,
    identityMode: 'delegated-user',
  });
  assert.equal(ok.ok, true, ok.reasons?.join('; '));
  assert.equal(ok.server.userToken, undefined);
  assert.equal(ok.server.accessToken, undefined);
});

test('a remote tenant MCP URL must pass the existing remote MCP URL rules', () => {
  const http = validateTenantMcpServer({
    ...FIXTURE,
    url: 'http://mcp.example.com/mcp',
  });
  assert.equal(http.ok, false);
  assert.match(http.reasons.join(' '), /https/i);

  const creds = validateTenantMcpServer({
    ...FIXTURE,
    url: 'https://user:pass@mcp.example.com/mcp',
  });
  assert.equal(creds.ok, false);
  assert.match(creds.reasons.join(' '), /credential/i);

  const loopback = validateTenantMcpServer({
    ...FIXTURE,
    url: 'https://127.0.0.1/mcp',
  });
  assert.equal(loopback.ok, false);
  assert.match(loopback.reasons.join(' '), /private|blocked|loopback|internal/i);

  const cluster = validateTenantMcpServer({
    ...FIXTURE,
    url: 'https://ledger.platform.svc.cluster.local/mcp',
  });
  assert.equal(cluster.ok, false);

  for (const url of [
    'https://[::1]/mcp',
    'https://[::ffff:127.0.0.1]/mcp',
    'https://[::ffff:7f00:1]/mcp',
    'https://[::ffff:10.0.0.1]/mcp',
    'https://[fe80::1]/mcp',
    'https://[fd12:3456:789a::1]/mcp',
    'https://10.1.2.3/mcp',
    'https://169.254.169.254/mcp',
  ]) {
    const blocked = validateTenantMcpServer({ ...FIXTURE, url });
    assert.equal(blocked.ok, false, url);
    assert.match(blocked.reasons.join(' '), /private|blocked|loopback|internal|reserved/i);
  }
});

test('a tenant server name that collides with a built-in server is refused', () => {
  for (const name of ['planka', 'sharepoint', 'gdrive', 'sharepoint-docs']) {
    const result = validateTenantMcpServer({
      ...FIXTURE,
      name,
      tools: [{ name: `${name}_status`, tier: 'read' }],
    });
    assert.equal(result.ok, false, name);
    assert.match(result.reasons.join(' '), /collides|built-in/i);
  }
  const entitlement = readSpokeEntitlement(
    `
tenantMcpServers:
  - name: planka
    image: ${IMAGE}
    signatureRef: cosign:${IMAGE}
    identityMode: service
    egress:
      - description: In-cluster
        hosts: []
    tools:
      - name: planka_status
        tier: read
`,
    {},
  );
  assert.equal((entitlement.tenantMcpServers || []).includes('planka'), false);
  assert.equal((entitlement.mcpServers || []).includes('planka'), false);
});

test('signature, digest, and egress fields are enforced rather than ignored', () => {
  const unbound = validateTenantMcpServer({
    ...FIXTURE,
    signatureRef: `cosign:registry.example.com/mcp/ledger@sha256:${'b'.repeat(64)}`,
  });
  assert.equal(unbound.ok, false);
  assert.match(unbound.reasons.join(' '), /signature|digest/i);

  const undeclaredHost = validateTenantMcpServer({
    ...FIXTURE,
    egress: [{ description: 'Ledger API', hosts: ['api.example.com'] }],
  });
  assert.equal(undeclaredHost.ok, false);
  assert.match(undeclaredHost.reasons.join(' '), /allowlist|egress/i);

  const allowed = validateTenantMcpServer(
    {
      ...FIXTURE,
      egress: [{ description: 'Ledger API', hosts: ['api.example.com'] }],
    },
    { allowedHosts: ['api.example.com'] },
  );
  assert.equal(allowed.ok, true, allowed.reasons?.join('; '));
});

test('extraTools sharepoint- and gdrive- names are checked against connected servers', async () => {
  const closed = harness({ ...ENT, dataAccess: ['workspace'], mcpServers: ['planka'] });
  await assert.rejects(
    () => closed.api.create('acme', marketing({ extraTools: ['sharepoint-other/*'] }), MAIN),
    (e) => e.status === 400 && /sharepoint-other/.test(e.message),
  );
  await assert.rejects(
    () =>
      closed.api.create(
        'acme',
        marketing({ dataAccess: ['workspace'], extraTools: ['gdrive-marketing/*'] }),
        MAIN,
      ),
    (e) => e.status === 400 && /gdrive-marketing/.test(e.message),
  );

  const open = harness({
    ...ENT,
    dataAccess: ['workspace', 'sharepoint'],
    mcpServers: ['planka', 'sharepoint'],
  });
  const pending = await open.api.create(
    'acme',
    marketing({ extraTools: ['sharepoint-marketing/*'] }),
    MAIN,
  );
  assert.equal(pending.status, 'pending');
});

test('readSpokeEntitlement lists a registered tenant server and ignores an invalid one', () => {
  const empty = readSpokeEntitlement('documents:\n  provider: none\n', {});
  assert.deepEqual(empty.tenantMcpServers || [], []);
  assert.equal((empty.mcpServers || []).includes('ledger'), false);

  const registered = readSpokeEntitlement(
    `
tenantMcpServers:
  - name: ledger
    image: ${IMAGE}
    signatureRef: cosign:${IMAGE}
    identityMode: service
    egress:
      - description: In-cluster ledger
        hosts: []
    tools:
      - name: ledger_status
        tier: read
      - name: ledger_list
        tier: read
`,
    {},
  );
  assert.deepEqual(registered.tenantMcpServers, ['ledger']);
  assert.ok(registered.mcpServers.includes('ledger'));

  const refused = readSpokeEntitlement(
    `
tenantMcpServers:
  - name: ledger
    image: ${IMAGE}
    identityMode: service
    tools:
      - name: ledger_list
        tier: read
`,
    {},
  );
  assert.deepEqual(refused.tenantMcpServers || [], []);
  assert.equal((refused.mcpServers || []).includes('ledger'), false);
});

test('registeredTenantMcpServers returns only servers that pass validation', () => {
  const names = registeredTenantMcpServers([FIXTURE, { name: 'broken' }]);
  assert.deepEqual(names, ['ledger']);
});

test('extraTools for an unregistered tenant server are refused; a registered server is approvable', async () => {
  const closed = harness(ENT);
  await assert.rejects(
    () => closed.api.create('acme', marketing({ extraTools: ['ledger/*'] }), MAIN),
    (e) => e.status === 400 && /ledger/.test(e.message),
  );

  const open = harness({
    ...ENT,
    mcpServers: ['planka', 'ledger'],
    tenantMcpServers: ['ledger'],
  });
  const pending = await open.api.create('acme', marketing({ extraTools: ['ledger/*'] }), MAIN);
  assert.equal(pending.status, 'pending');
  assert.equal(pending.approval, 'spoke-admin');
  const approved = await open.api.decide('acme', 'marketing', { decision: 'approve' }, SPOKE_ADMIN);
  assert.equal(approved.status, 'active');
  assert.deepEqual(approved.spec.extraTools, ['ledger/*']);
  const tools = toolsFor(normalizeSpecialist(marketing({ extraTools: ['ledger/*'] })));
  assert.ok(tools.includes('ledger/*'));
  const withoutGrant = toolsFor(normalizeSpecialist(marketing({ extraTools: [] })));
  assert.equal(withoutGrant.includes('ledger/*'), false);
});
