// Install-board seeder on the hub Planka edge, plus the manifest copy the image ships.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { requireHumanRoute } from '../src/app.js';
import { HubPlanka } from '../src/hub-planka.js';

const NAMES = [
  'install-manifest.schema.json',
  'azure-customer.yaml',
  'gcp-hub.yaml',
  'spoke-deployment.yaml',
];

test('the image copy of each install manifest matches deploy/templates', () => {
  for (const name of NAMES) {
    const canonical = readFileSync(
      new URL(`../../../deploy/templates/${name}`, import.meta.url),
      'utf8',
    );
    const image = readFileSync(
      new URL(`../../mcp/planka/templates/${name}`, import.meta.url),
      'utf8',
    );
    assert.equal(image, canonical, name);
  }
});

const admin = {
  kind: 'human',
  role: 'hub-admin',
  binding: 'hub',
  email: 'casey@example.test',
  subject: 'sub-casey',
  client: 'mcp-axle',
};

const PROJECTS = {
  items: [
    { id: '11', name: 'Axle platform', isHidden: false },
    { id: '22', name: 'Hub operations', isHidden: false },
    { id: '33', name: 'Spoke secret', isHidden: false },
  ],
  included: {
    boards: [
      { id: '101', projectId: '11', name: 'Platform' },
      { id: '202', projectId: '22', name: 'Ops' },
      { id: '303', projectId: '33', name: 'Foreign' },
    ],
  },
};

function setup({
  allowWrites = true,
  humanWrites = false,
  humanClient = null,
  bindings = [],
} = {}) {
  const calls = [];
  const audit = [];
  const client = {
    async call(slug, name, args) {
      calls.push({ slug, name, args });
      if (name === 'planka_list_projects') return PROJECTS;
      if (name === 'planka_list_lists') return { lists: [] };
      return { ok: true, name, dryRun: args.dryRun === true };
    },
  };
  const hub = new HubPlanka({
    slug: 'hub',
    config: {
      enabled: true,
      allowWrites,
      humanWrites,
      projects: ['Axle platform', 'Hub operations'],
      bindings,
    },
    audit: {
      append: async (row) => {
        audit.push(row);
        return row;
      },
    },
    client,
    humanClient,
  });
  return { hub, calls, audit };
}

test('deploy_seed_board dry-run is a read of the plan; a write uses the hub admin key', async () => {
  const off = setup({ allowWrites: false });
  const preview = await off.hub.call(admin, {
    name: 'deploy_seed_board',
    arguments: { customer: 'Tenant A Energy', profile: 'azure-customer', dryRun: true },
  });
  assert.equal(preview.dryRun, true);
  assert.deepEqual(
    off.calls.map((call) => call.name),
    ['deploy_seed_board'],
  );
  assert.equal(off.calls[0].args.customer, 'Tenant A Energy');
  await assert.rejects(
    () =>
      off.hub.call(admin, {
        name: 'deploy_seed_board',
        arguments: { customer: 'Tenant A Energy', profile: 'azure-customer', projectId: '22' },
      }),
    /writes are disabled/,
  );

  const open = setup();
  await assert.rejects(
    () =>
      open.hub.call(admin, {
        name: 'deploy_seed_board',
        arguments: { customer: 'Tenant A Energy', profile: 'azure-customer' },
      }),
    /projectId or boardId is required/,
  );
  assert.equal(
    open.calls.some((call) => call.name === 'deploy_seed_board'),
    false,
  );
  await assert.rejects(
    () =>
      open.hub.call(admin, {
        name: 'deploy_seed_board',
        arguments: { customer: 'Tenant A Energy', profile: 'azure-customer', projectId: '33' },
      }),
    /not an allowlisted hub project/,
  );
  await assert.rejects(
    () =>
      open.hub.call(admin, {
        name: 'deploy_seed_board',
        arguments: { customer: 'Tenant A Energy', profile: 'azure-customer', boardId: '303' },
      }),
    /not on an allowlisted hub project/,
  );

  const humanCalls = [];
  const writer = setup({
    humanWrites: true,
    bindings: [{ subject: admin.subject, email: admin.email }],
    humanClient: {
      async call(slug, name, args) {
        humanCalls.push({ slug, name, args });
        return { ok: true, name };
      },
    },
  });
  await writer.hub.call(admin, {
    name: 'deploy_seed_board',
    arguments: { customer: 'Tenant A Energy', profile: 'azure-customer', projectId: '22' },
  });
  assert.deepEqual(
    humanCalls.map((call) => call.name),
    ['deploy_seed_board'],
  );
  assert.equal(
    writer.calls.some((call) => call.name === 'deploy_seed_board'),
    false,
    'the hub tenant key is not used for the write',
  );
  const text = JSON.stringify(writer.audit);
  assert.equal(text.includes('Tenant A Energy'), false);
  assert.equal(text.includes('azure-customer'), false);
});

test('POST /api/hub/deploy/seed is a hub-admin route', () => {
  assert.equal(typeof requireHumanRoute, 'function');
  assert.doesNotThrow(() => requireHumanRoute(admin, 'POST', '/api/hub/deploy/seed'));
});
