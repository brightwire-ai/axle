import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { buildRouter, createHandler } from '../src/app.js';
import { instructionsDigestOf } from '../src/specialist-templates.js';
import {
  MemorySpecialistRepo,
  PgSpecialistRepo,
  readSpokeEntitlement,
  Specialists,
  siteModuleEnabled,
} from '../src/specialists.js';
import { FakeAudit } from './fakes.js';

const instructions =
  'Own the website preview work, read the source before editing, and return a verified dev link. Never publish production.';
const template = {
  role: 'website',
  version: '1.0.0',
  digest: 'a'.repeat(64),
  instructionsDigest: instructionsDigestOf(instructions),
  defaults: { id: 'website', name: 'Website' },
  body: {
    description: 'Send website preview work. Do not send production publish.',
    delegate: 'Send one batch of website feedback. Do not send publish requests.',
    modelTier: 'plan',
    skills: ['website-module', 'recall'],
    canSpawn: ['engineering', 'reviewer'],
  },
  documentSkills: { sharepoint: ['sharepoint-client'] },
};
const ent = {
  siteModuleEnabled: true,
  packSeats: ['main', 'engineering', 'reviewer'],
  backplane: ['engineering', 'reviewer'],
  dataAccess: ['workspace', 'sharepoint'],
  maxPersonas: 8,
  spendCeilingUsd: 50,
  selfServiceSpendUsd: 50,
};
const principal = { kind: 'tenant', slug: 'example' };
function setup(over = {}) {
  const repo = new MemorySpecialistRepo(),
    audit = new FakeAudit();
  const directives = {
    created: [],
    async create(...args) {
      this.created.push(args);
    },
  };
  const api = new Specialists({
    repo,
    audit,
    directives,
    entitlement: async () => ({ ...ent, ...over }),
    templates: async () => ({ status: 'ok', templates: { website: template } }),
  });
  return { api, repo, audit, directives };
}

test('module authorization is explicit, enabled and not uninstalling', () => {
  for (const text of [
    '',
    'modules: []',
    'modules: [{name: site}]',
    'modules: [{name: site, enabled: false}]',
    'modules: [{name: site, enabled: true, state: uninstall}]',
  ])
    assert.equal(siteModuleEnabled(text), false);
  assert.equal(siteModuleEnabled('modules: [{name: site, enabled: true}]'), true);
  assert.equal(siteModuleEnabled('modules: {site: {enabled: true}}'), true);
  assert.equal(siteModuleEnabled('modules: {site: {enabled: true, state: uninstall}}'), false);
  assert.equal(
    readSpokeEntitlement('', {}, { modulesText: 'modules: [{name: site, enabled: true}]' })
      .siteModuleEnabled,
    true,
  );
});

test('module creates default from its mounted template, derives grants, and retries preserve it', async () => {
  const { api, repo, directives } = setup();
  const result = await api.ensureSiteSeat(
    'example',
    { instructions, extraTools: ['exec'], dataAccess: ['gdrive'], modelTier: 'max' },
    principal,
  );
  assert.deepEqual(result, { id: 'website', status: 'active', created: true });
  const row = await repo.get('example', 'website');
  assert.deepEqual(row.spec.skills, ['website-module', 'recall', 'sharepoint-client']);
  assert.deepEqual(row.spec.dataAccess, ent.dataAccess);
  assert.deepEqual(row.spec.extraTools, []);
  assert.equal(row.spec.modelTier, 'plan');
  assert.equal(row.spec.template.name, 'website');
  assert.equal(directives.created.length, 1);
  assert.deepEqual(await api.ensureSiteSeat('example', { instructions }, principal), {
    id: 'website',
    status: 'active',
    created: false,
  });
  assert.equal(directives.created.length, 1);
});

test('existing active or pending website specialist and proposal are never updated', async () => {
  for (const status of ['active', 'pending']) {
    const { api, repo } = setup();
    await repo.save({
      slug: 'example',
      id: 'marketing',
      status,
      spec: { skills: ['website-module'] },
      proposal: { instructions: 'pending human choice' },
    });
    const before = await repo.get('example', 'marketing');
    assert.deepEqual(await api.ensureSiteSeat('example', { instructions }, principal), {
      id: 'marketing',
      status,
      created: false,
    });
    assert.deepEqual(await repo.get('example', 'marketing'), before);
    assert.equal((await repo.list('example')).length, 1);
  }
});

test('disabled modules, missing templates, modified instructions and retired ids fail closed', async () => {
  await assert.rejects(
    () =>
      setup({ siteModuleEnabled: false }).api.ensureSiteSeat(
        'example',
        { instructions },
        principal,
      ),
    (e) => e.status === 403,
  );
  const { api, repo } = setup();
  await assert.rejects(
    // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
    () => api.ensureSiteSeat('example', { instructions: instructions + ' change' }, principal),
    (e) => e.status === 409,
  );
  api.templates = async () => ({ status: 'absent', templates: {} });
  await assert.rejects(
    () => api.ensureSiteSeat('example', { instructions }, principal),
    (e) => e.status === 409,
  );
  await repo.save({ slug: 'example', id: 'website', status: 'retired', spec: {}, proposal: null });
  await assert.rejects(
    () => api.ensureSiteSeat('example', { instructions }, principal),
    (e) => e.status === 409,
  );
});

test('insert-only persistence refuses concurrent replacement instead of overwriting a proposal', async () => {
  const { repo } = setup();
  const row = {
    slug: 'example',
    id: 'website',
    status: 'pending',
    spec: {},
    proposal: { instructions: 'human choice' },
  };
  await repo.save(row);
  await assert.rejects(
    () => repo.save({ ...row, status: 'active', proposal: null }, { ifAbsent: true }),
    (e) => e.status === 409,
  );
  assert.deepEqual((await repo.get('example', 'website')).proposal, row.proposal);
  let statement = '';
  const pg = new PgSpecialistRepo({
    async query(sql) {
      statement = sql;
      return { rowCount: 0, rows: [] };
    },
  });
  await assert.rejects(
    () => pg.save(row, { ifAbsent: true }),
    (e) => e.status === 409,
  );
  assert.match(statement, /ON CONFLICT \(slug, id\) DO NOTHING/);
  assert.doesNotMatch(statement, /DO UPDATE/);
});

test('route accepts only the same-tenant sidecar; agent personas, hub and cross-tenant callers cannot provision', async () => {
  const { api } = setup();
  const router = buildRouter({
    tenants: { mustExist: async () => ({}) },
    directives: {},
    telemetry: {},
    requests: {},
    tokens: {},
    audit: {},
    breakglass: {},
    specialists: api,
  });
  let caller = principal;
  const server = createServer(
    createHandler({
      router,
      authenticator: { authenticate: async () => caller },
      readiness: async () => true,
    }),
  );
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try {
    const url = `http://127.0.0.1:${server.address().port}/api/tenants/example/module-specialists/site`;
    for (const other of [
      { kind: 'tenant', slug: 'example', persona: 'main' },
      { kind: 'tenant', slug: 'other' },
      { kind: 'hub' },
      { kind: 'hub-agent', slug: 'hub' },
    ]) {
      caller = other;
      const response = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ instructions }),
      });
      assert.equal(response.status, 403);
    }
    caller = principal;
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ instructions }),
    });
    assert.equal(response.status, 200);
    assert.equal((await response.json()).id, 'website');
  } finally {
    await new Promise((r) => server.close(r));
  }
});

test('module fills only existing helpers on a custom spoke, without bypassing validation', async () => {
  for (const helpers of [[], ['reviewer'], ['engineering', 'reviewer']]) {
    const { api, repo } = setup({ packSeats: ['main', ...helpers], backplane: helpers });
    await api.ensureSiteSeat('example', { instructions }, principal);
    assert.deepEqual((await repo.get('example', 'website')).spec.canSpawn, helpers);
  }
  const { api } = setup({ packSeats: ['main', 'custom'], backplane: ['custom'], maxPersonas: 2 });
  await assert.rejects(
    () => api.ensureSiteSeat('example', { instructions }, principal),
    (e) => e.status === 400 && /maxPersonas 2 would be 3/.test(e.message),
  );
  await assert.rejects(
    () =>
      setup().api.create(
        'example',
        {
          ...template.body,
          id: 'test',
          name: 'Test',
          requestedBy: 'Test missing helper refusal',
          instructions,
          canSpawn: ['missing'],
        },
        principal,
      ),
    (e) => e.status === 400 && /canSpawn missing/.test(e.message),
  );
});

test('multiline custom roster preserves the fleet persona cap and counts 15 plus Website once', async () => {
  const text = `gateway:
  mcpPersonaClients:
    personas: [main, custom-one,
      custom-two]
budgets:
  maxPersonas: 20
`;
  assert.equal(readSpokeEntitlement(text).maxPersonas, 20);
  assert.equal(readSpokeEntitlement(text, { maxPersonas: 17 }).maxPersonas, 17);
  const packSeats = ['main', ...Array.from({ length: 14 }, (_, i) => `custom-${i}`)];
  const { api, repo } = setup({
    packSeats,
    backplane: packSeats.slice(1),
    maxPersonas: readSpokeEntitlement(text).maxPersonas,
  });
  await api.ensureSiteSeat('example', { instructions }, principal);
  assert.equal((await repo.list('example')).length, 1);
  await assert.rejects(
    () =>
      setup({ packSeats, backplane: packSeats.slice(1), maxPersonas: 15 }).api.ensureSiteSeat(
        'example',
        { instructions },
        principal,
      ),
    (e) => e.status === 400 && /maxPersonas 15 would be 16/.test(e.message),
  );
});

test('template default grants never leak connected Books or bank onto the website seat (Cohort PRD F2)', async () => {
  const dataAccess = ['workspace', 'sharepoint', 'books', 'bank'];
  const { api, repo } = setup({ dataAccess });
  await api.ensureSiteSeat('example', { instructions }, principal);
  assert.deepEqual((await repo.get('example', 'website')).spec.dataAccess, [
    'workspace',
    'sharepoint',
  ]);
});
