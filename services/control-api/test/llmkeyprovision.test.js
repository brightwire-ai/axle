import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildRouter } from '../src/app.js';
import { LlmKeyProvision, validateLlmKeyInput } from '../src/llmkeyprovision.js';

const principal = { kind: 'hub' };
function setup() {
  const events = [];
  const calls = [];
  const state = { secret: null, versions: [], alias: false, failStore: false };
  const llmproxy = {
    enabled: true,
    listKeyRows: async () => (state.alias ? [{ key_alias: 'tenant-canary' }] : []),
    allowlist: async () => ({ models: ['gemini-2.5-flash', 'grok-4.7'], sha: 'allow-sha' }),
    request: async (_method, path, { body }) => {
      calls.push({ path, body });
      if (path === '/key/generate') {
        state.alias = true;
        // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
        return { key: 'sk-' + 'x'.repeat(40) };
      }
      if (path === '/key/delete') {
        state.alias = false;
        return {};
      }
      throw new Error('unexpected LiteLLM route');
    },
  };
  const gcp = {
    getSecret: async () => state.secret,
    countSecretVersions: async () => state.versions.length,
    createSecret: async (_name, labels) => {
      state.secret = { labels };
      return true;
    },
    addSecretVersion: async (_name, value) => {
      if (state.failStore) throw new Error('storage down');
      state.versions.push(value);
    },
  };
  const svc = new LlmKeyProvision({
    llmproxy,
    gcp,
    github: { getFile: async () => ({ text: 'budgets:\n  monthlyUsd: 180\n', sha: 'budget-sha' }) },
    tenants: { mustExist: async () => ({ slug: 'canary' }) },
    secrets: { enabled: true, authorize: async () => ({ family: 'tenant', slug: 'canary' }) },
    audit: {
      append: async (event) => {
        events.push(event);
        return { id: String(events.length) };
      },
    },
    fleet: { repo: 'your-org/fleet-repo', base: 'main' },
  });
  return { svc, state, calls, events };
}

test('tenant key mint writes only Secret Manager, with fleet budget and models; retry is a no-op', async () => {
  const { svc, state, calls, events } = setup();
  const out = await svc.provision(
    'canary',
    { reason: 'Provision new canary spoke', ticket: 'LP09' },
    principal,
  );
  assert.deepEqual(out, {
    alias: 'tenant-canary',
    secretName: 'tenant--canary--LLM_PROXY_KEY',
    created: true,
    alreadyExists: false,
    versionCount: 1,
    budgetUsd: 180,
    modelCount: 2,
  });
  assert.equal(state.versions.length, 1);
  assert.deepEqual(calls[0].body, {
    key_alias: 'tenant-canary',
    models: ['gemini-2.5-flash', 'grok-4.7'],
    max_budget: 180,
    budget_duration: '30d',
    metadata: {
      tags: ['tenant:canary'],
      tenant: 'canary',
      minted_by: 'control-api',
      purpose: 'tenant provisioning',
    },
  });
  assert.equal(
    (await svc.provision('canary', { reason: 'Retry canary provisioning' }, principal))
      .alreadyExists,
    true,
  );
  assert.equal(calls.length, 1);
  assert.ok(
    !JSON.stringify({ out, events }).includes(state.versions[0]),
    'no key returned or audited',
  );
});

test('mismatched alias/secret state fails closed and storage failure revokes new key', async () => {
  const { svc, state, calls, events } = setup();
  state.alias = true;
  await assert.rejects(
    svc.provision('canary', { reason: 'Provision canary key' }, principal),
    (e) => e.status === 409,
  );
  state.alias = false;
  state.failStore = true;
  await assert.rejects(
    svc.provision('canary', { reason: 'Provision canary key' }, principal),
    (e) => e.status === 502,
  );
  assert.deepEqual(
    calls.map((c) => c.path),
    ['/key/generate', '/key/delete'],
  );
  assert.equal(state.alias, false);
  assert.equal(state.versions.length, 0);
  assert.equal(events.at(-1).data.revoked, true);
});

test('input is closed, redacts audit reason and rejects hub slug', async () => {
  assert.throws(
    () => validateLlmKeyInput({ reason: 'valid reason', key: 'injected' }),
    (e) => e.status === 400,
  );
  assert.throws(
    () => validateLlmKeyInput({ reason: 'short' }),
    (e) => e.status === 400,
  );
  const { svc } = setup();
  await assert.rejects(
    svc.provision('hub', { reason: 'Provision hub tenant' }, principal),
    (e) => e.status === 400,
  );
  assert.equal(
    // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
    validateLlmKeyInput({ reason: 'token sk-' + 'x'.repeat(40) }).reason.includes('x'.repeat(40)),
    false,
  );
});

test('HTTP route accepts hub token or scoped admin persona only', async () => {
  let called = 0;
  const router = buildRouter({
    tenants: {},
    directives: {},
    telemetry: {},
    requests: {},
    tokens: {},
    audit: {},
    breakglass: {},
    llmkeyprovision: {
      provision: async () => {
        called++;
        return { created: true };
      },
    },
  });
  const route = router.match('POST', '/api/tenants/canary/llm-key');
  assert.ok(route);
  await assert.rejects(
    route.route.handlers[0]({
      principal: { kind: 'tenant', slug: 'canary' },
      params: route.params,
      body: {},
    }),
    (e) => e.status === 403,
  );
  await assert.rejects(
    route.route.handlers[0]({
      principal: {
        kind: 'hub-agent',
        role: 'modelops',
        scopes: ['llmproxy:reconcile', 'secrets:provision'],
      },
      params: route.params,
      body: {},
    }),
    (e) => e.status === 403,
  );
  await assert.rejects(
    route.route.handlers[0]({
      principal: { kind: 'hub-agent', role: 'admin', scopes: ['llmproxy:reconcile'] },
      params: route.params,
      body: {},
    }),
    (e) => e.status === 403,
  );
  assert.equal(called, 0);
  assert.deepEqual(await route.route.handlers[0]({ principal, params: route.params, body: {} }), {
    created: true,
  });
  assert.deepEqual(
    await route.route.handlers[0]({
      principal: {
        kind: 'hub-agent',
        role: 'admin',
        scopes: ['llmproxy:reconcile', 'secrets:provision'],
      },
      params: route.params,
      body: {},
    }),
    { created: true },
  );
  assert.equal(called, 2);
});
