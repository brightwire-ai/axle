// Cloud cost review unit CC6 (docs/plan/cloud-cost-review-plan.md section 5, docs/prd/cloud-cost-review-prd.md F5/N4).
// cloud_cost_report follows operator_policy: listed for a hub-admin session, refused for a spoke agent,
// GET /api/fleet/cloud-cost as that session's exchanged token (the route audits cost.read), no cloud credential.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { allowedToolNames, authorize, callTool, toolCatalog } from '../src/edge.js';

const principal = {
  subject: 'sub-1',
  email: 'casey@example.test',
  role: 'hub-admin',
  client: 'cursor',
};
const hubAdmin = { ...principal, kind: 'human', binding: 'hub' };
const assistant = {
  subject: 'assistant:axle-responder-claude-code',
  email: null,
  client: 'axle-responder-claude-code',
  kind: 'assistant',
  tier: 'restricted',
  role: 'hub-admin-assistant',
  binding: 'hub',
};
const serviceAccount = {
  subject: 'sub-sa',
  email: null,
  client: 'axle-responder-claude-code',
  kind: 'service-account',
  role: '',
  scopes: ['mentions:read', 'mentions:ack', 'mentions:wait'],
  binding: 'hub',
};
const hubAgent = { kind: 'hub-agent', persona: 'main', role: 'admin', binding: 'hub' };
const spokeAgent = {
  kind: 'tenant',
  role: 'spoke-admin',
  binding: 'tenant:acme',
  slug: 'acme',
  subject: 'spoke-1',
};

const report = {
  schema: 'cloud-cost-report.v1',
  provider: 'gcp',
  window: { since: '2026-10-01T00:00:00.000Z', until: '2026-10-31T00:00:00.000Z', window: '30d' },
  spend: [
    {
      day: '2026-10-01',
      service: 'Compute Engine',
      sku_group: 'N2',
      namespace: 'hub',
      cost_usd: 1.25,
    },
  ],
  summary: { total_30d_usd: 10 },
};

function neverFetch() {
  return {
    controlApiBase: 'http://control.internal',
    fetchImpl: async () => {
      throw new Error('must not be called');
    },
  };
}

test('cloud_cost_report is listed for a hub-admin session and not for a spoke or hub agent', async () => {
  for (const session of [hubAdmin, assistant]) {
    const tool = toolCatalog(process.env, session).find(
      (item) => item.name === 'cloud_cost_report',
    );
    assert.ok(tool, session.kind);
    assert.deepEqual(tool.inputSchema.required, ['since']);
    assert.deepEqual(tool.inputSchema.properties.provider.enum, ['gcp', 'azure']);
    assert.equal(tool.inputSchema.additionalProperties, false);
    assert.equal(Object.hasOwn(tool.inputSchema.properties, 'credential'), false);
    assert.match(tool.description, /no cloud credential/i);
    assert.ok(allowedToolNames(process.env, session).includes('cloud_cost_report'));
  }
  assert.equal(
    toolCatalog().some((item) => item.name === 'cloud_cost_report'),
    false,
  );
  assert.equal(
    toolCatalog(process.env, hubAgent).some((item) => item.name === 'cloud_cost_report'),
    false,
  );
  assert.equal(
    toolCatalog(process.env, spokeAgent).some((item) => item.name === 'cloud_cost_report'),
    false,
  );
  assert.equal(
    toolCatalog(process.env, serviceAccount).some((item) => item.name === 'cloud_cost_report'),
    false,
  );
  assert.equal(allowedToolNames(process.env, serviceAccount).includes('cloud_cost_report'), false);
  assert.equal(allowedToolNames(process.env, spokeAgent).includes('cloud_cost_report'), false);
  assert.equal(
    allowedToolNames(process.env, {
      kind: 'human',
      role: 'spoke-admin',
      binding: 'tenant:acme',
    }).includes('cloud_cost_report'),
    false,
  );
  assert.equal(
    allowedToolNames(process.env, { ...hubAgent, scopes: ['cost:read', 'fleet:read'] }).includes(
      'cloud_cost_report',
    ),
    false,
  );
});

test('cloud_cost_report is refused for a spoke agent before the route is called', async () => {
  const never = neverFetch();
  const spokeAuth = await authorize('mcp-token', {
    exchange: async () => ({ principal: spokeAgent, controlToken: 'spoke-token' }),
  });
  await assert.rejects(
    () => callTool('cloud_cost_report', { since: '30d' }, spokeAuth, never),
    (err) =>
      err.code === 'forbidden' &&
      /cloud_cost_report is only for a hub-admin session/.test(err.message),
  );
  const agentAuth = { principal: hubAgent, controlToken: 'agent-token' };
  await assert.rejects(
    () => callTool('cloud_cost_report', { since: '30d', provider: 'gcp' }, agentAuth, never),
    (err) => err.code === 'forbidden' && /hub-admin session/.test(err.message),
  );
  const tenantRealm = await authorize('mcp-token', {
    exchange: async () => ({
      principal: { ...principal, kind: 'human', binding: 'tenant:ec' },
      controlToken: 'tenant-token',
    }),
  });
  await assert.rejects(
    () => callTool('cloud_cost_report', { since: '30d' }, tenantRealm, never),
    (err) => err.code === 'forbidden',
  );
});

test('cloud_cost_report calls GET /api/fleet/cloud-cost and returns the route body unchanged', async () => {
  const auth = await authorize('mcp-token', {
    exchange: async () => ({ principal: hubAdmin, controlToken: 'api-token' }),
  });
  const seen = [];
  const deps = {
    controlApiBase: 'http://control.internal',
    fetchImpl: async (url, init) => {
      seen.push({ url, method: init.method, headers: init.headers, body: init.body });
      return { ok: true, status: 200, text: async () => JSON.stringify(report) };
    },
  };
  const body = await callTool('cloud_cost_report', { since: '30d' }, auth, deps);
  assert.deepEqual(body, report);
  const withProvider = await callTool(
    'cloud_cost_report',
    { since: '30d', provider: 'azure' },
    auth,
    deps,
  );
  assert.deepEqual(withProvider, report);
  assert.equal(seen.length, 2);
  assert.equal(seen[0].method, undefined);
  assert.equal(seen[0].body, undefined);
  assert.equal(new URL(seen[0].url).pathname, '/api/fleet/cloud-cost');
  assert.equal(new URL(seen[0].url).searchParams.get('since'), '30d');
  assert.equal(new URL(seen[0].url).searchParams.get('provider'), null);
  assert.equal(new URL(seen[1].url).searchParams.get('since'), '30d');
  assert.equal(new URL(seen[1].url).searchParams.get('provider'), 'azure');
  const never = neverFetch();
  await assert.rejects(
    () => callTool('cloud_cost_report', {}, auth, never),
    (err) => err.code === 'invalid_params' && /since/.test(err.message),
  );
  await assert.rejects(
    () => callTool('cloud_cost_report', { since: '30d', provider: 'aws' }, auth, never),
    (err) => err.code === 'invalid_params' && /provider/.test(err.message),
  );
  await assert.rejects(
    () => callTool('cloud_cost_report', { since: '30d', credential: 'ya29.cloud' }, auth, never),
    (err) => err.code === 'invalid_params' && /credential/.test(err.message),
  );
  const refused = {
    controlApiBase: 'http://control.internal',
    fetchImpl: async () => ({
      ok: false,
      status: 400,
      text: async () => JSON.stringify({ error: 'since must be 30d' }),
    }),
  };
  await assert.rejects(
    () => callTool('cloud_cost_report', { since: '7d' }, auth, refused),
    (err) => err.code === 'invalid_params' && /since must be 30d/.test(err.message),
  );
});

test('cloud_cost_report is audited as the session and holds no cloud credential', async () => {
  const auth = await authorize('mcp-token', {
    exchange: async () => ({ principal: hubAdmin, controlToken: 'api-token' }),
  });
  assert.equal(auth.principal.subject, 'sub-1');
  assert.notEqual(auth.controlToken, 'mcp-token');
  const audit = [];
  const body = await callTool('cloud_cost_report', { since: '30d', provider: 'gcp' }, auth, {
    controlApiBase: 'http://control.internal',
    fetchImpl: async (url, init) => {
      const headers = init.headers;
      const cloudCredential = Object.keys(headers).filter(
        (key) =>
          /key|secret|credential|azure|google|gcp|token/i.test(key) && key !== 'authorization',
      );
      assert.deepEqual(cloudCredential, []);
      assert.deepEqual(Object.keys(headers).sort(), ['accept', 'authorization']);
      assert.equal(headers.authorization, `Bearer ${auth.controlToken}`);
      assert.equal(headers.authorization.includes('mcp-token'), false);
      // The route (CC1) writes cost.read from the principal on this bearer. The session id is that principal.
      audit.push({
        event: 'cost.read',
        subject: 'fleet/cloud-cost',
        sessionId: auth.principal.subject,
        authorization: headers.authorization,
        since: new URL(url).searchParams.get('since'),
      });
      return { ok: true, status: 200, text: async () => JSON.stringify(report) };
    },
  });
  assert.deepEqual(body, report);
  assert.deepEqual(audit, [
    {
      event: 'cost.read',
      subject: 'fleet/cloud-cost',
      sessionId: 'sub-1',
      authorization: 'Bearer api-token',
      since: '30d',
    },
  ]);
  const assistantAuth = { principal: assistant, controlToken: 'sa-token' };
  const assistantAudit = [];
  await callTool('cloud_cost_report', { since: '30d' }, assistantAuth, {
    controlApiBase: 'http://control.internal',
    fetchImpl: async (_url, init) => {
      assistantAudit.push({
        sessionId: assistantAuth.principal.subject,
        authorization: init.headers.authorization,
        client: assistantAuth.principal.client,
      });
      return { ok: true, status: 200, text: async () => JSON.stringify(report) };
    },
  });
  assert.deepEqual(assistantAudit, [
    {
      sessionId: 'assistant:axle-responder-claude-code',
      authorization: 'Bearer sa-token',
      client: 'axle-responder-claude-code',
    },
  ]);
});
