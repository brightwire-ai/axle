// Hub Planka proxy: hub-admin only, hub tenant only, project allowlist, flags, audit.

import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';
import { requireHumanRoute } from '../src/app.js';
import { DISPATCH_TIMEOUT_MAX, dispatchGaps, parseCardBrief } from '../src/card-dispatch.js';
import { HubPlanka, plankaAuditFields } from '../src/hub-planka.js';
import {
  archiveEligibility,
  HUB_PLANKA_ARCHIVE_RULES,
  HUB_PLANKA_HUMAN_REVIEW_LIST,
  HUB_PLANKA_TOOLS,
  humanPlankaKeyId,
  humanPlankaSecretName,
  humanReviewRows,
  plankaMentionAnswered,
} from '../src/hub-planka-contract.js';
import { HUMAN_PLANKA_JWT_AUDIENCE, TenantJwtSigner } from '../src/jwt.js';
import { GatewayToolClient } from '../src/sweep.js';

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
    { id: '33', name: 'Spoke secret', isHidden: false, description: 'do-not-leak' },
  ],
  included: {
    boards: [
      { id: '101', projectId: '11', name: 'Platform' },
      { id: '202', projectId: '22', name: 'Ops' },
      { id: '303', projectId: '33', name: 'Foreign' },
    ],
    projectManagers: [
      { projectId: '11', userId: '7' },
      { projectId: '33', userId: '8' },
    ],
    users: [
      { id: '7', name: 'Casey', username: 'casey' },
      { id: '8', name: 'Foreign User', username: 'foreign' },
    ],
  },
};

function setup({
  enabled = true,
  allowWrites = true,
  projects,
  humanWrites = false,
  bindings = [],
  humanClient = null,
} = {}) {
  const calls = [];
  const audit = [];
  const client = {
    async call(slug, name, args) {
      calls.push({ slug, name, args });
      if (name === 'planka_list_projects') return PROJECTS;
      if (name === 'planka_list_lists') {
        if (args.boardId === '101')
          return { lists: [{ id: '1001', name: 'Backlog', type: 'active' }] };
        if (args.boardId === '202')
          return { lists: [{ id: '2001', name: 'Backlog', type: 'active' }] };
        return { lists: [] };
      }
      if (name === 'planka_get_card') {
        if (args.cardId === '501') return { item: { id: '501', boardId: '101', name: 'EPIC' } };
        if (args.cardId === '909')
          return { item: { id: '909', boardId: '303', name: 'Foreign card' } };
        return { item: { id: args.cardId } };
      }
      if (name === 'planka_status')
        return {
          tenant: 'hub',
          configured: true,
          writesEnabled: true,
          apiUrl: 'http://planka.hub.svc/api',
          persona: null,
        };
      if (name === 'planka_list_mentions') {
        return {
          tenant: 'hub',
          mentions: [
            { id: 'm1', boardId: '101', cardId: '501', excerpt: 'allowed note' },
            { id: 'm2', boardId: '303', cardId: '909', excerpt: 'secret-excerpt' },
            { id: 'm3', cardId: '1', excerpt: 'no-board' },
          ],
        };
      }
      if (name === 'planka_create_card') return { id: '501', name: args.name };
      if (name === 'planka_create_comment') return `Added comment to card ${args.cardId}.`;
      if (name === 'planka_create_board_from_template')
        return { boardId: '202', projectId: '22', name: args.name };
      return { ok: true, name };
    },
  };
  const hub = new HubPlanka({
    slug: 'hub',
    config: {
      enabled,
      allowWrites,
      humanWrites,
      projects: projects || ['Axle platform', 'Hub operations'],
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

function boundWriter() {
  const humanCalls = [];
  const humanClient = {
    async call(slug, name, args, options) {
      humanCalls.push({ slug, name, args, human: options?.human || null });
      if (name === 'planka_create_card') return { id: '501', name: args.name };
      if (name === 'planka_create_comment') return `Added comment to card ${args.cardId}.`;
      if (name === 'planka_create_board_from_template')
        return { boardId: '202', projectId: '22', name: args.name };
      return { ok: true, name };
    },
  };
  return { humanCalls, humanClient, bindings: [{ subject: admin.subject, email: admin.email }] };
}

test('the contract names every mcp-planka tool and nothing else', () => {
  const yaml = readFileSync(new URL('../../mcp/planka/tools.yaml', import.meta.url), 'utf8');
  const names = [...yaml.matchAll(/- name: ((?:planka|deploy)_[a-z0-9_]+)/g)].map((m) => m[1]);
  assert.deepEqual(
    HUB_PLANKA_TOOLS.filter((tool) => !tool.edgeOnly).map((tool) => tool.name),
    names,
  );
  assert.deepEqual(
    HUB_PLANKA_TOOLS.filter((tool) => tool.edgeOnly).map((tool) => tool.name),
    ['planka_card_event_visibility', 'planka_list_admin_review', 'planka_list_human_review'],
  );
});

test('the route admits a hub admin and refuses other human roles', () => {
  assert.doesNotThrow(() => requireHumanRoute(admin, 'POST', '/api/hub/planka'));
  assert.doesNotThrow(() => requireHumanRoute(admin, 'POST', '/api/hub/deploy/seed'));
  assert.throws(
    () =>
      requireHumanRoute(
        {
          kind: 'human',
          role: 'operator',
          binding: 'hub',
          email: 'a@b.c',
          subject: 's',
          client: 'mcp-axle',
        },
        'POST',
        '/api/hub/planka',
      ),
    (err) => err.status === 403,
  );
  assert.throws(
    () => requireHumanRoute({ ...admin, binding: 'tenant:acme' }, 'POST', '/api/hub/planka'),
    (err) =>
      err.status === 403 && /spoke principals cannot use hub Planka on this edge/.test(err.message),
  );
  assert.throws(
    () => requireHumanRoute({ ...admin, binding: 'tenant:acme' }, 'POST', '/api/hub/deploy/seed'),
    (err) =>
      err.status === 403 && /spoke principals cannot use hub Planka on this edge/.test(err.message),
  );
});

test('non-admin, wrong client, and a named slug never reach the gateway', async () => {
  const { hub, calls, audit } = setup();
  await assert.rejects(
    () =>
      hub.call(
        { kind: 'hub-agent', persona: 'main', role: 'admin' },
        { name: 'planka_list_projects' },
      ),
    /hub-admin/,
  );
  await assert.rejects(
    () => hub.call({ kind: 'hub', slug: null }, { name: 'planka_list_projects' }),
    /hub-admin/,
  );
  await assert.rejects(
    () => hub.call({ ...admin, binding: 'tenant:acme' }, { name: 'planka_list_projects' }),
    /spoke principals cannot use hub Planka on this edge/,
  );
  await assert.rejects(
    () => hub.call({ ...admin, client: 'browser' }, { name: 'planka_list_projects' }),
    /Axle MCP client/,
  );
  await assert.rejects(
    () => hub.call(admin, { name: 'planka_list_projects', slug: 'brightwire' }),
    /unexpected field slug/,
  );
  await assert.rejects(
    () => hub.call(admin, { name: 'planka_list_projects', arguments: { tenant: 'acme' } }),
    /unexpected argument tenant/,
  );
  assert.equal(calls.length, 0);
  assert.ok(audit.every((row) => row.slug === 'hub' && row.event === 'hub.planka.denied'));
});

test('disabled and write-off flags make no gateway call', async () => {
  const off = setup({ enabled: false, allowWrites: true });
  await assert.rejects(
    () => off.hub.call(admin, { name: 'planka_list_projects', arguments: {} }),
    /disabled/,
  );
  assert.equal(off.calls.length, 0);
  const reads = setup({ enabled: true, allowWrites: false });
  const listed = await reads.hub.call(admin, { name: 'planka_list_projects', arguments: {} });
  assert.deepEqual(
    listed.items.map((item) => item.name),
    ['Axle platform', 'Hub operations'],
  );
  await assert.rejects(
    () =>
      reads.hub.call(admin, {
        name: 'planka_create_card',
        arguments: { listId: '1001', name: 'Canary' },
      }),
    /writes are disabled/,
  );
  assert.equal(
    reads.calls.some((call) => call.name === 'planka_create_card'),
    false,
  );
});

test('list_projects drops other hub projects and their users', async () => {
  const { hub, calls } = setup();
  const listed = await hub.call(admin, { name: 'planka_list_projects', arguments: {} });
  assert.equal(JSON.stringify(listed).includes('Spoke secret'), false);
  assert.equal(JSON.stringify(listed).includes('do-not-leak'), false);
  assert.equal(JSON.stringify(listed).includes('Foreign'), false);
  assert.deepEqual(
    listed.items.map((item) => item.id),
    ['11', '22'],
  );
  assert.deepEqual(
    listed.included.boards.map((board) => board.id),
    ['101', '202'],
  );
  assert.deepEqual(
    listed.included.users.map((user) => user.username),
    ['casey'],
  );
  assert.deepEqual(
    calls.map((call) => call.slug),
    ['hub'],
  );
});

test('a card write is scoped to an allowlisted board, uses the human credential, and is audited without the text', async () => {
  const writer = boundWriter();
  const { hub, calls, audit } = setup({
    humanWrites: true,
    bindings: writer.bindings,
    humanClient: writer.humanClient,
  });
  const text = '## REPORT\n\nsecret-phrase in the comment body';
  const result = await hub.call(admin, {
    name: 'planka_create_comment',
    arguments: { cardId: '501', text },
  });
  assert.equal(result, 'Added comment to card 501.');
  assert.deepEqual(
    calls.map((call) => call.name),
    ['planka_get_card', 'planka_list_projects'],
  );
  assert.equal(
    calls.some((call) => call.name === 'planka_create_comment'),
    false,
  );
  assert.deepEqual(
    writer.humanCalls.map((call) => call.name),
    ['planka_create_comment'],
  );
  assert.deepEqual(writer.humanCalls[0].human, {
    subject: 'sub-casey',
    email: 'casey@example.test',
  });
  assert.equal(writer.humanCalls[0].slug, 'hub');
  const row = audit.find((item) => item.event === 'hub.planka.call');
  assert.equal(JSON.stringify(row).includes('secret-phrase'), false);
  assert.equal(JSON.stringify(row).includes(text), false);
  assert.deepEqual(row.data.fields, ['text']);
  assert.equal(row.data.cardId, '501');
  assert.equal(row.data.projectName, 'Axle platform');
  assert.equal(row.data.email, 'casey@example.test');
  assert.equal(row.data.oidcSubject, 'sub-casey');
  assert.equal(row.actor, 'human:casey@example.test via mcp-axle');
});

test('an unbound hub admin cannot write, and a bound admin cannot write on the hub tenant key', async () => {
  const unbound = setup({ humanWrites: true });
  await assert.rejects(
    () =>
      unbound.hub.call(admin, {
        name: 'planka_create_comment',
        arguments: { cardId: '501', text: 'hello' },
      }),
    (err) =>
      err.status === 403 &&
      /not bound to a Planka user/.test(err.message) &&
      /nothing was modified/.test(err.message) &&
      /HUMAN_CASEY_D4CCFA84_API_KEY/.test(err.message),
  );
  assert.equal(
    unbound.calls.some((call) => call.name === 'planka_create_comment'),
    false,
  );
  const denied = unbound.audit.find((row) => row.event === 'hub.planka.denied');
  assert.equal(denied.data.email, 'casey@example.test');
  assert.equal(denied.data.oidcSubject, 'sub-casey');
  assert.equal(JSON.stringify(denied).includes('hello'), false);

  const bound = setup({
    humanWrites: false,
    bindings: [{ subject: admin.subject, email: admin.email }],
  });
  await assert.rejects(
    () =>
      bound.hub.call(admin, {
        name: 'planka_create_comment',
        arguments: { cardId: '501', text: 'hello' },
      }),
    (err) =>
      err.status === 403 &&
      /per-person Planka credential is not loaded/.test(err.message) &&
      /nothing was modified/.test(err.message),
  );
  assert.equal(
    bound.calls.some((call) => call.name === 'planka_create_comment'),
    false,
  );

  const other = setup({
    humanWrites: true,
    bindings: [{ subject: 'someone-else', email: admin.email }],
  });
  await assert.rejects(
    () =>
      other.hub.call(admin, {
        name: 'planka_create_comment',
        arguments: { cardId: '501', text: 'hello' },
      }),
    /different Keycloak subject/,
  );
  assert.equal(
    other.calls.some((call) => call.name === 'planka_create_comment'),
    false,
  );
});

test('a card on another hub project is refused before the write', async () => {
  const { hub, calls } = setup();
  await assert.rejects(
    () =>
      hub.call(admin, {
        name: 'planka_move_card',
        arguments: { cardId: '909', listName: 'In Progress' },
      }),
    /not on an allowlisted/,
  );
  assert.equal(
    calls.some((call) => call.name === 'planka_move_card'),
    false,
  );
});

test('create_card refuses a list outside the allowlist and accepts one inside it', async () => {
  const { hub, calls } = setup();
  await assert.rejects(
    () =>
      hub.call(admin, { name: 'planka_create_card', arguments: { listId: '3001', name: 'Nope' } }),
    /list is not on an allowlisted/,
  );
  assert.equal(
    calls.some((call) => call.name === 'planka_create_card'),
    false,
  );
  const writer = boundWriter();
  const accepted = setup({
    humanWrites: true,
    bindings: writer.bindings,
    humanClient: writer.humanClient,
  });
  const created = await accepted.hub.call(admin, {
    name: 'planka_create_card',
    arguments: { listId: '1001', name: 'Canary card', description: 'keep-me-out-of-audit' },
  });
  assert.equal(created.id, '501');
  assert.equal(
    accepted.calls.some((call) => call.name === 'planka_create_card'),
    false,
  );
  const write = writer.humanCalls.filter((call) => call.name === 'planka_create_card');
  assert.equal(write.length, 1);
  assert.equal(write[0].args.description, 'keep-me-out-of-audit');
  assert.equal(JSON.stringify(accepted.audit).includes('keep-me-out-of-audit'), false);
});

test('create_card succeeds immediately after creating a board under an allowlisted project and on a warm index', async () => {
  let clock = 1_700_000_000_000;
  const boards = [
    { id: '101', projectId: '11', name: 'Platform' },
    { id: '202', projectId: '22', name: 'Ops' },
    { id: '303', projectId: '33', name: 'Foreign' },
  ];
  const listsByBoard = new Map([
    [
      '101',
      [
        { id: '1001', name: 'Backlog', type: 'active' },
        { id: '1098', name: '', type: 'archive' },
        { id: '1099', name: '', type: 'trash' },
      ],
    ],
    ['202', [{ id: '2001', name: 'Backlog', type: 'active' }]],
    ['303', [{ id: '3001', name: 'Backlog', type: 'active' }]],
  ]);
  const calls = [];
  const humanCalls = [];
  const audit = [];
  const client = {
    async call(slug, name, args) {
      calls.push({ slug, name, args });
      if (name === 'planka_list_projects') {
        return {
          items: PROJECTS.items,
          included: { ...PROJECTS.included, boards: [...boards] },
        };
      }
      if (name === 'planka_list_lists') {
        return { lists: [...(listsByBoard.get(String(args.boardId)) || [])] };
      }
      return { ok: true, name };
    },
  };
  const humanClient = {
    async call(slug, name, args, options) {
      humanCalls.push({ slug, name, args, human: options?.human || null });
      if (name === 'planka_create_board_from_template') {
        boards.push({ id: '404', projectId: '11', name: args.name });
        listsByBoard.set('404', [
          { id: '4001', name: 'Backlog', type: 'active' },
          { id: '4098', name: '', type: 'archive' },
          { id: '4099', name: '', type: 'trash' },
        ]);
        return {
          boardId: '404',
          projectId: '11',
          name: args.name,
          lists: [{ id: '4001', name: 'Backlog' }],
        };
      }
      if (name === 'planka_create_card') return { id: '555', name: args.name };
      return { ok: true, name };
    },
  };
  const hub = new HubPlanka({
    slug: 'hub',
    config: {
      enabled: true,
      allowWrites: true,
      humanWrites: true,
      projects: ['Axle platform', 'Hub operations'],
      bindings: [{ subject: admin.subject, email: admin.email }],
    },
    audit: {
      append: async (row) => {
        audit.push(row);
        return row;
      },
    },
    client,
    humanClient,
    now: () => clock,
  });

  // Warm the index, create a board, and immediately create a card on its Backlog at the same tick.
  await hub.call(admin, {
    name: 'planka_create_board_from_template',
    arguments: { projectId: '11', name: 'Immediate Board', kind: 'project' },
  });
  const immediate = await hub.call(admin, {
    name: 'planka_create_card',
    arguments: { listId: '4001', name: 'Work card' },
  });
  assert.equal(immediate.id, '555');

  // A board created out-of-band (e.g. another replica) while this instance has a warm index
  // must also resolve after refreshing on cache miss.
  clock += 1_000;
  boards.push({ id: '505', projectId: '22', name: 'External Board' });
  listsByBoard.set('505', [
    { id: '5001', name: 'Backlog', type: 'active' },
    { id: '5098', name: '', type: 'archive' },
    { id: '5099', name: '', type: 'trash' },
  ]);
  const external = await hub.call(admin, {
    name: 'planka_create_card',
    arguments: { listId: '5001', name: 'Cross-replica card' },
  });
  assert.equal(external.id, '555');

  // Lists outside the allowlist remain denied with 403 even on a warm index.
  await assert.rejects(
    () =>
      hub.call(admin, {
        name: 'planka_create_card',
        arguments: { listId: '3001', name: 'Foreign card' },
      }),
    (err) => err.status === 403 && /list is not on an allowlisted hub project/.test(err.message),
  );
  assert.equal(
    humanCalls.filter((call) => call.name === 'planka_create_card').length,
    2,
    'foreign list write must never reach the gateway',
  );
});

test('create_card rejects archive, trash, and closed lists with a distinct 400 error and invalidates cache on archive_list', async () => {
  const clock = 1_700_000_000_000;
  const lists = [
    { id: '1001', name: 'Backlog', type: 'active' },
    { id: '1002', name: '[ARCHIVED 2026-12-01] Old', type: 'closed' },
    { id: '1098', name: '', type: 'archive' },
    { id: '1099', name: '', type: 'trash' },
  ];
  const humanCalls = [];
  const audit = [];
  const client = {
    async call(_slug, name, args) {
      if (name === 'planka_list_projects') return PROJECTS;
      if (name === 'planka_list_lists') {
        if (args.boardId === '101') return { lists: lists.map((l) => ({ ...l })) };
        return { lists: [] };
      }
      return { ok: true, name };
    },
  };
  const humanClient = {
    async call(slug, name, args, options) {
      humanCalls.push({ slug, name, args, human: options?.human || null });
      if (name === 'planka_archive_list') {
        const target = lists.find((l) => l.id === String(args.listId));
        if (target) target.type = 'closed';
        return { listId: args.listId, type: 'closed', archived: true };
      }
      if (name === 'planka_create_card') return { id: '601', name: args.name };
      return { ok: true, name };
    },
  };
  const hub = new HubPlanka({
    slug: 'hub',
    config: {
      enabled: true,
      allowWrites: true,
      humanWrites: true,
      projects: ['Axle platform', 'Hub operations'],
      bindings: [{ subject: admin.subject, email: admin.email }],
    },
    audit: {
      append: async (row) => {
        audit.push(row);
        return row;
      },
    },
    client,
    humanClient,
    now: () => clock,
  });

  for (const [listId, kind] of [
    ['1098', 'archive'],
    ['1099', 'trash'],
    ['1002', 'closed'],
  ]) {
    await assert.rejects(
      () =>
        hub.call(admin, {
          name: 'planka_create_card',
          arguments: { listId, name: 'Should fail' },
        }),
      (err) =>
        err.status === 400 &&
        new RegExp(kind).test(err.message) &&
        /active list/i.test(err.message),
      `expected distinct 400 error for ${kind} list`,
    );
  }
  assert.equal(
    humanCalls.filter((call) => call.name === 'planka_create_card').length,
    0,
    'non-active list writes must not reach the gateway',
  );
  assert.ok(audit.every((row) => row.event === 'hub.planka.denied'));

  // Active list succeeds, then archiving it invalidates cached list metadata immediately.
  const ok = await hub.call(admin, {
    name: 'planka_create_card',
    arguments: { listId: '1001', name: 'Active card' },
  });
  assert.equal(ok.id, '601');

  await hub.call(admin, { name: 'planka_archive_list', arguments: { listId: '1001' } });
  await assert.rejects(
    () =>
      hub.call(admin, {
        name: 'planka_create_card',
        arguments: { listId: '1001', name: 'After archive' },
      }),
    (err) => err.status === 400 && /closed/.test(err.message) && /active list/i.test(err.message),
  );
  assert.equal(humanCalls.filter((call) => call.name === 'planka_create_card').length, 1);
});

test('list tools are write tier, scoped to allowlisted boards, and written as the bound hub admin', async () => {
  for (const name of ['planka_create_list', 'planka_update_list', 'planka_archive_list']) {
    assert.equal(HUB_PLANKA_TOOLS.find((tool) => tool.name === name)?.tier, 'write', name);
  }
  const { hub, calls } = setup();
  await assert.rejects(
    () =>
      hub.call(admin, { name: 'planka_create_list', arguments: { boardId: '303', name: 'Nope' } }),
    /board is not on an allowlisted/,
  );
  await assert.rejects(
    () =>
      hub.call(admin, { name: 'planka_update_list', arguments: { listId: '3001', name: 'Nope' } }),
    /list is not on an allowlisted/,
  );
  await assert.rejects(
    () => hub.call(admin, { name: 'planka_archive_list', arguments: { listId: '3001' } }),
    /list is not on an allowlisted/,
  );
  await assert.rejects(
    () => hub.call(admin, { name: 'planka_update_list', arguments: { listId: '1001' } }),
    /provide one of name, position/,
  );
  await assert.rejects(
    () =>
      hub.call(admin, {
        name: 'planka_update_list',
        arguments: { listId: '1001', name: 'x', boardId: '303' },
      }),
    /unexpected argument boardId/,
  );
  await assert.rejects(
    () =>
      hub.call(admin, {
        name: 'planka_create_list',
        arguments: { boardId: '101', name: 'x'.repeat(129) },
      }),
    /too long/,
  );
  assert.equal(
    calls.some((call) => /^planka_(create|update|archive)_list$/.test(call.name)),
    false,
  );
  const reads = setup({ allowWrites: false });
  await assert.rejects(
    () => reads.hub.call(admin, { name: 'planka_archive_list', arguments: { listId: '1001' } }),
    /writes are disabled/,
  );
  const writer = boundWriter();
  const accepted = setup({
    humanWrites: true,
    bindings: writer.bindings,
    humanClient: writer.humanClient,
  });
  await accepted.hub.call(admin, {
    name: 'planka_create_list',
    arguments: { boardId: '202', name: 'Inbox' },
  });
  await accepted.hub.call(admin, {
    name: 'planka_update_list',
    arguments: { listId: '2001', name: 'Later', position: 65536 },
  });
  await accepted.hub.call(admin, { name: 'planka_archive_list', arguments: { listId: '1001' } });
  assert.deepEqual(
    writer.humanCalls.map((call) => call.name),
    ['planka_create_list', 'planka_update_list', 'planka_archive_list'],
  );
  assert.equal(
    accepted.calls.some((call) => /^planka_(create|update|archive)_list$/.test(call.name)),
    false,
    'never the hub tenant key',
  );
  const rows = accepted.audit.filter((row) => row.event === 'hub.planka.call');
  assert.deepEqual(
    rows.map((row) => row.subject),
    ['planka_create_list', 'planka_update_list', 'planka_archive_list'],
  );
  assert.equal(rows[1].data.listId, '2001');
  assert.equal(rows[1].data.boardId, '202');
  assert.equal(
    JSON.stringify(accepted.audit).includes('Later'),
    false,
    'audit carries field names, not values',
  );
});

test('membership, project, board and label tools are write tier, allowlist-scoped, and written as the bound hub admin', async () => {
  const names = [
    'planka_create_project',
    'planka_update_project',
    'planka_create_board',
    'planka_create_label',
    'planka_update_label',
    'planka_add_board_member',
    'planka_remove_board_member',
    'planka_add_project_manager',
    'planka_remove_project_manager',
  ];
  for (const name of names)
    assert.equal(HUB_PLANKA_TOOLS.find((tool) => tool.name === name)?.tier, 'write', name);
  assert.equal(
    HUB_PLANKA_TOOLS.find((tool) => tool.name === 'planka_list_board_members')?.tier,
    'read',
  );
  const { hub, calls } = setup();
  await assert.rejects(
    () =>
      hub.call(admin, {
        name: 'planka_add_board_member',
        arguments: { boardId: '303', user: 'main' },
      }),
    /board is not on an allowlisted/,
  );
  await assert.rejects(
    () =>
      hub.call(admin, {
        name: 'planka_add_project_manager',
        arguments: { project: 'Spoke secret', user: 'main' },
      }),
    /not an allowlisted/,
  );
  await assert.rejects(
    () =>
      hub.call(admin, {
        name: 'planka_create_board',
        arguments: { projectId: '33', name: 'Nope' },
      }),
    /not an allowlisted/,
  );
  await assert.rejects(
    () => hub.call(admin, { name: 'planka_create_project', arguments: { name: 'Elsewhere' } }),
    /not an allowlisted/,
  );
  await assert.rejects(
    () =>
      hub.call(admin, {
        name: 'planka_update_project',
        arguments: { projectId: '11', name: 'Elsewhere' },
      }),
    /not an allowlisted/,
  );
  await assert.rejects(
    () =>
      hub.call(admin, {
        name: 'planka_update_project',
        arguments: { projectId: '33', description: 'x' },
      }),
    /not an allowlisted/,
  );
  await assert.rejects(
    () =>
      hub.call(admin, {
        name: 'planka_add_board_member',
        arguments: { boardId: '101', user: 'main', role: 'manager' },
      }),
    /must be one of|enum|role/,
  );
  assert.equal(
    calls.some((call) => names.includes(call.name)),
    false,
  );
  const reads = setup({ allowWrites: false });
  await assert.rejects(
    () =>
      reads.hub.call(admin, {
        name: 'planka_add_board_member',
        arguments: { boardId: '101', user: 'main' },
      }),
    /writes are disabled/,
  );
  const writer = boundWriter();
  const accepted = setup({
    humanWrites: true,
    bindings: writer.bindings,
    humanClient: writer.humanClient,
  });
  await accepted.hub.call(admin, {
    name: 'planka_add_board_member',
    arguments: { boardId: '101', user: 'reviewer', role: 'viewer' },
  });
  await accepted.hub.call(admin, {
    name: 'planka_remove_board_member',
    arguments: { boardId: '202', user: 'reviewer' },
  });
  await accepted.hub.call(admin, {
    name: 'planka_add_project_manager',
    arguments: { project: 'Hub operations', user: 'main' },
  });
  await accepted.hub.call(admin, {
    name: 'planka_create_board',
    arguments: { projectId: '11', name: 'Roadmap' },
  });
  await accepted.hub.call(admin, {
    name: 'planka_create_label',
    arguments: { boardId: '101', name: 'p0', color: 'berry-red' },
  });
  await accepted.hub.call(admin, {
    name: 'planka_update_label',
    arguments: { boardId: '101', labelId: '9', name: 'p1' },
  });
  await accepted.hub.call(admin, {
    name: 'planka_create_project',
    arguments: { name: 'Hub operations' },
  });
  await accepted.hub.call(admin, {
    name: 'planka_update_project',
    arguments: { projectId: '22', description: 'secret plan' },
  });
  assert.deepEqual(
    writer.humanCalls.map((call) => call.name),
    [
      'planka_add_board_member',
      'planka_remove_board_member',
      'planka_add_project_manager',
      'planka_create_board',
      'planka_create_label',
      'planka_update_label',
      'planka_create_project',
      'planka_update_project',
    ],
  );
  assert.equal(
    accepted.calls.some((call) => names.includes(call.name)),
    false,
    'never the hub tenant key',
  );
  const rows = accepted.audit.filter((row) => row.event === 'hub.planka.call');
  assert.equal(rows[0].data.boardId, '101');
  assert.equal(rows[2].data.projectId, '22');
  assert.equal(rows[5].data.labelId, '9');
  const text = JSON.stringify(accepted.audit);
  for (const value of ['reviewer', 'Roadmap', 'berry-red', 'secret plan'])
    assert.equal(text.includes(value), false, value);
});

test('board-from-template refuses a project outside the allowlist', async () => {
  const { hub, calls } = setup();
  await assert.rejects(
    () =>
      hub.call(admin, {
        name: 'planka_create_board_from_template',
        arguments: { project: 'Spoke secret', name: 'CANARY', kind: 'project' },
      }),
    /not an allowlisted/,
  );
  assert.equal(
    calls.some((call) => call.name === 'planka_create_board_from_template'),
    false,
  );
  const writer = boundWriter();
  const accepted = setup({
    humanWrites: true,
    bindings: writer.bindings,
    humanClient: writer.humanClient,
  });
  const board = await accepted.hub.call(admin, {
    name: 'planka_create_board_from_template',
    arguments: { project: 'Hub operations', name: 'CANARY axle-mcp', kind: 'project' },
  });
  assert.equal(board.projectId, '22');
  assert.equal(
    accepted.calls.some((call) => call.name === 'planka_create_board_from_template'),
    false,
  );
  assert.equal(
    writer.humanCalls.some((call) => call.name === 'planka_create_board_from_template'),
    true,
  );
});

test('destructive tools are withheld and mentions drop other boards', async () => {
  const { hub, calls } = setup();
  await assert.rejects(
    () => hub.call(admin, { name: 'planka_delete_card', arguments: { cardId: '501' } }),
    /withheld/,
  );
  assert.equal(calls.length, 0);
  // Casey 2026-10-08: deletes stay approval-gated. A bound hub admin with writes on still gets no delete here.
  const writer = boundWriter();
  const bound = setup({
    humanWrites: true,
    bindings: writer.bindings,
    humanClient: writer.humanClient,
  });
  for (const [name, args] of [
    ['planka_delete_card', { cardId: '501' }],
    ['planka_delete_list', { listId: '1001' }],
    ['planka_delete_label', { boardId: '101', labelId: '9' }],
    ['planka_delete_board', { boardId: '101' }],
    ['planka_delete_project', { projectId: '11' }],
  ]) {
    assert.equal(HUB_PLANKA_TOOLS.find((tool) => tool.name === name)?.tier, 'destructive', name);
    await assert.rejects(() => bound.hub.call(admin, { name, arguments: args }), /withheld/, name);
  }
  assert.equal(writer.humanCalls.length, 0);
  assert.equal(bound.calls.length, 0);
  const mentions = await hub.call(admin, { name: 'planka_list_mentions', arguments: {} });
  assert.equal(JSON.stringify(mentions).includes('secret-excerpt'), false);
  assert.equal(JSON.stringify(mentions).includes('no-board'), false);
  assert.deepEqual(
    mentions.mentions.map((row) => row.id),
    ['m1'],
  );
});

const NOW = Date.parse('2026-10-28T12:00:00Z');
const daysAgo = (n) => new Date(NOW - n * 24 * 60 * 60 * 1000).toISOString();

function archiveSetup(summaries, { bound = true, allowWrites = true } = {}) {
  const calls = [];
  const audit = [];
  const humanCalls = [];
  const projects = {
    ...PROJECTS,
    included: {
      ...PROJECTS.included,
      boards: [
        ...PROJECTS.included.boards,
        { id: '404', projectId: '22', name: '[ARCHIVED 2026-09-01] Old ops' },
      ],
    },
  };
  const client = {
    async call(slug, name, args) {
      calls.push({ slug, name, args });
      if (name === 'planka_list_projects') return projects;
      if (name === 'planka_board_summary') return summaries[args.boardId];
      return { ok: true };
    },
  };
  const humanClient = {
    async call(slug, name, args, options) {
      humanCalls.push({ slug, name, args, human: options?.human || null });
      return { boardId: args.boardId, name: args.name };
    },
  };
  const hub = new HubPlanka({
    slug: 'hub',
    config: {
      enabled: true,
      allowWrites,
      humanWrites: true,
      projects: ['Axle platform', 'Hub operations'],
      bindings: bound ? [{ subject: admin.subject, email: admin.email }] : [],
    },
    audit: {
      append: async (row) => {
        audit.push(row);
        return row;
      },
    },
    client,
    humanClient,
    now: () => NOW,
  });
  return { hub, calls, audit, humanCalls };
}

const summary = (name, cards, epicStatus) => ({
  board: { id: 'x', name },
  epic: epicStatus
    ? { id: 'e1', state: { schema: 'card-state.v1', card: 'EPIC', status: epicStatus } }
    : null,
  cards,
});

test('archive_board is an edge-composed write that the contract still names, never forwarded to the gateway', () => {
  const tool = HUB_PLANKA_TOOLS.find((item) => item.name === 'planka_archive_board');
  assert.equal(tool.tier, 'write');
  assert.equal(tool.composed, 'planka_rename_board');
  assert.equal(HUB_PLANKA_ARCHIVE_RULES.minIdleDays, 30);
  assert.deepEqual(Object.keys(tool.args), [
    'boardId',
    'reason',
    'supersededBy',
    'idleDays',
    'dryRun',
  ]);
});

test('archiveEligibility checks each reason against the board summary', () => {
  const doneCards = [
    { list: 'Done', updatedAt: daysAgo(3) },
    { list: '[ARCHIVED 2026-09-01] Done', updatedAt: daysAgo(40) },
  ];
  assert.equal(
    archiveEligibility(summary('B', doneCards, 'done'), { reason: 'epic_done' }, NOW).eligible,
    true,
  );
  assert.equal(
    archiveEligibility(summary('B', doneCards, 'superseded'), { reason: 'epic_done' }, NOW)
      .eligible,
    true,
  );
  assert.match(
    archiveEligibility(summary('B', doneCards, 'executing'), { reason: 'epic_done' }, NOW).why,
    /executing/,
  );
  assert.equal(
    archiveEligibility(summary('B', doneCards), { reason: 'epic_done' }, NOW).eligible,
    false,
  );
  assert.equal(
    archiveEligibility(summary('B', doneCards), { reason: 'all_cards_done' }, NOW).eligible,
    true,
  );
  const mixed = [...doneCards, { list: 'Human Review', updatedAt: daysAgo(50) }];
  assert.match(
    archiveEligibility(summary('B', mixed), { reason: 'all_cards_done' }, NOW).why,
    /1 of 3 cards/,
  );
  assert.equal(
    archiveEligibility(summary('B', []), { reason: 'all_cards_done' }, NOW).eligible,
    false,
  );
  const idle = [
    { list: 'Backlog', createdAt: daysAgo(90), updatedAt: daysAgo(45) },
    { list: 'In Progress', updatedAt: daysAgo(31) },
  ];
  const ok = archiveEligibility(summary('B', idle), { reason: 'idle' }, NOW);
  assert.equal(ok.eligible, true);
  assert.equal(ok.evidence.idleDays, 31);
  assert.equal(
    archiveEligibility(summary('B', idle), { reason: 'idle', idleDays: 60 }, NOW).eligible,
    false,
  );
  assert.equal(
    archiveEligibility(summary('B', idle), { reason: 'idle', idleDays: 5 }, NOW).evidence
      .thresholdDays,
    30,
    'never under the minimum',
  );
  assert.equal(archiveEligibility(summary('B', []), { reason: 'idle' }, NOW).eligible, false);
  assert.equal(
    archiveEligibility(summary('B', idle), { reason: 'superseded' }, NOW).eligible,
    false,
  );
  assert.equal(
    archiveEligibility(summary('B', idle), { reason: 'superseded', supersededBy: '202' }, NOW)
      .eligible,
    true,
  );
});

test('archive_board renames an eligible board as the bound hub admin and audits the reason', async () => {
  const { hub, calls, audit, humanCalls } = archiveSetup({
    101: summary('Platform', [{ list: 'Done', updatedAt: daysAgo(2) }], 'done'),
  });
  const out = await hub.call(admin, {
    name: 'planka_archive_board',
    arguments: { boardId: '101', reason: 'epic_done' },
  });
  assert.equal(out.archived, true);
  assert.equal(out.name, '[ARCHIVED 2026-10-28] Platform');
  assert.equal(out.previousName, 'Platform');
  assert.match(out.undo, /planka_rename_board/);
  assert.deepEqual(
    humanCalls.map((call) => [call.name, call.args]),
    [['planka_rename_board', { boardId: '101', name: '[ARCHIVED 2026-10-28] Platform' }]],
  );
  assert.deepEqual(humanCalls[0].human, { subject: 'sub-casey', email: 'casey@example.test' });
  assert.equal(
    calls.some(
      (call) => call.name === 'planka_archive_board' || call.name === 'planka_rename_board',
    ),
    false,
    'never the gateway tool, never the hub tenant key',
  );
  const row = audit.find(
    (item) => item.event === 'hub.planka.call' && item.subject === 'planka_archive_board',
  );
  assert.equal(row.data.boardId, '101');
  assert.equal(row.data.archive.reason, 'epic_done');
  assert.equal(row.data.archive.eligible, true);
  assert.equal(row.data.archive.dryRun, false);
});

test('archive_board dryRun and refusals write nothing', async () => {
  const idle = summary('Ops', [{ list: 'In Progress', updatedAt: daysAgo(10) }]);
  const { hub, audit, humanCalls } = archiveSetup({
    202: idle,
    101: summary('Platform', [{ list: 'Done', updatedAt: daysAgo(1) }]),
  });
  const dry = await hub.call(admin, {
    name: 'planka_archive_board',
    arguments: { boardId: '202', reason: 'idle', dryRun: true },
  });
  assert.equal(dry.dryRun, true);
  assert.equal(dry.eligible, false);
  assert.equal(dry.evidence.idleDays, 10);
  await assert.rejects(
    () =>
      hub.call(admin, {
        name: 'planka_archive_board',
        arguments: { boardId: '202', reason: 'idle' },
      }),
    (err) => err.status === 409 && /nothing was modified/.test(err.message),
  );
  await assert.rejects(
    () =>
      hub.call(admin, {
        name: 'planka_archive_board',
        arguments: { boardId: '202', reason: 'superseded' },
      }),
    /needs supersededBy/,
  );
  await assert.rejects(
    () =>
      hub.call(admin, {
        name: 'planka_archive_board',
        arguments: { boardId: '202', reason: 'superseded', supersededBy: '202' },
      }),
    /different board/,
  );
  await assert.rejects(
    () =>
      hub.call(admin, {
        name: 'planka_archive_board',
        arguments: { boardId: '202', reason: 'superseded', supersededBy: '303' },
      }),
    /not on an allowlisted/,
  );
  await assert.rejects(
    () =>
      hub.call(admin, {
        name: 'planka_archive_board',
        arguments: { boardId: '202', reason: 'superseded', supersededBy: '404' },
      }),
    /already archived/,
  );
  await assert.rejects(
    () =>
      hub.call(admin, {
        name: 'planka_archive_board',
        arguments: { boardId: '202', reason: 'idle', supersededBy: '101' },
      }),
    /only for reason superseded/,
  );
  await assert.rejects(
    () =>
      hub.call(admin, {
        name: 'planka_archive_board',
        arguments: { boardId: '303', reason: 'idle' },
      }),
    /not on an allowlisted/,
  );
  await assert.rejects(
    () =>
      hub.call(admin, {
        name: 'planka_archive_board',
        arguments: { boardId: '202', reason: 'stale' },
      }),
    /must be one of/,
  );
  await assert.rejects(
    () =>
      hub.call(admin, {
        name: 'planka_archive_board',
        arguments: { boardId: '202', reason: 'idle', idleDays: 7 },
      }),
    /below 30/,
  );
  assert.equal(humanCalls.length, 0);
  assert.ok(
    audit.some(
      (row) => row.event === 'hub.planka.denied' && /archive refused/.test(row.data.reason),
    ),
  );
  const superseded = await hub.call(admin, {
    name: 'planka_archive_board',
    arguments: { boardId: '202', reason: 'superseded', supersededBy: '101' },
  });
  assert.equal(superseded.archived, true);
  assert.equal(superseded.supersededBy, '101');
});

test('archive_board is idempotent, needs writes on, and an unbound admin cannot archive', async () => {
  const already = archiveSetup({ 404: summary('[ARCHIVED 2026-09-01] Old ops', []) });
  const again = await already.hub.call(admin, {
    name: 'planka_archive_board',
    arguments: { boardId: '404', reason: 'idle' },
  });
  assert.equal(again.alreadyArchived, true);
  assert.equal(already.humanCalls.length, 0);
  const off = archiveSetup({ 101: summary('Platform', [], 'done') }, { allowWrites: false });
  await assert.rejects(
    () =>
      off.hub.call(admin, {
        name: 'planka_archive_board',
        arguments: { boardId: '101', reason: 'epic_done' },
      }),
    /writes are disabled/,
  );
  const unbound = archiveSetup({ 101: summary('Platform', [], 'done') }, { bound: false });
  await assert.rejects(
    () =>
      unbound.hub.call(admin, {
        name: 'planka_archive_board',
        arguments: { boardId: '101', reason: 'epic_done' },
      }),
    /not bound to a Planka user/,
  );
  assert.equal(unbound.humanCalls.length, 0);
  await assert.rejects(
    () =>
      unbound.hub.call(
        { kind: 'hub-agent', persona: 'main', role: 'admin' },
        { name: 'planka_archive_board', arguments: { boardId: '101', reason: 'epic_done' } },
      ),
    /hub-admin/,
  );
});

function sweepSetup({
  summaries = {},
  notifications = [],
  comments = {},
  plankaUserId = '7',
  bound = true,
} = {}) {
  const calls = [];
  const audit = [];
  const humanCalls = [];
  const projects = {
    ...PROJECTS,
    included: {
      ...PROJECTS.included,
      boards: [
        ...PROJECTS.included.boards,
        { id: '404', projectId: '22', name: '[ARCHIVED 2026-09-01] Old ops' },
      ],
    },
  };
  const client = {
    async call(slug, name, args) {
      calls.push({ slug, name, args });
      if (name === 'planka_list_projects') return projects;
      if (name === 'planka_board_summary') {
        if (summaries[args.boardId] instanceof Error) throw summaries[args.boardId];
        return summaries[args.boardId] || { cards: [] };
      }
      if (name === 'planka_list_comments')
        return { cardId: args.cardId, comments: comments[args.cardId] || [] };
      if (name === 'planka_list_mentions')
        return { tenant: 'hub', mentions: [{ id: 'tenant-user', boardId: '101', cardId: '501' }] };
      return { ok: true };
    },
  };
  const humanClient = {
    async call(slug, name, args, options) {
      humanCalls.push({ slug, name, args, human: options?.human || null });
      if (name === 'planka_list_mentions') return { tenant: 'hub', mentions: notifications };
      return { ok: true };
    },
  };
  const hub = new HubPlanka({
    slug: 'hub',
    config: {
      enabled: true,
      allowWrites: true,
      humanWrites: true,
      projects: ['Axle platform', 'Hub operations'],
      bindings: bound
        ? [
            {
              subject: admin.subject,
              email: admin.email,
              ...(plankaUserId ? { plankaUserId } : {}),
            },
          ]
        : [],
    },
    audit: {
      append: async (row) => {
        audit.push(row);
        return row;
      },
    },
    client,
    humanClient,
    now: () => NOW,
  });
  return { hub, calls, audit, humanCalls };
}

test('humanReviewRows keeps Human Review cards with idle days and short state fields', () => {
  const rows = humanReviewRows(
    {
      epic: { state: { card: 'EPIC', status: 'in_progress' } },
      cards: [
        {
          id: '1',
          name: 'Needs Casey',
          list: 'Human Review',
          labels: ['needs-human'],
          assignees: ['casey'],
          updatedAt: daysAgo(6),
          state: {
            card: 'C1',
            status: 'needs-human',
            owner: 'engineering',
            owner_type: 'persona',
            budget: { cap: 5 },
          },
        },
        { id: '2', name: 'Working', list: 'In Progress', updatedAt: daysAgo(1) },
        {
          id: '3',
          name: 'no state',
          list: 'human review',
          createdAt: daysAgo(2),
          stateError: 'no STATE block',
        },
      ],
    },
    { id: '101', name: 'Platform', projectName: 'Axle platform' },
    NOW,
  );
  assert.equal(HUB_PLANKA_HUMAN_REVIEW_LIST, 'Human Review');
  assert.deepEqual(
    rows.map((row) => [row.cardId, row.idleDays]),
    [
      ['1', 6],
      ['3', 2],
    ],
  );
  assert.deepEqual(rows[0].state, {
    card: 'C1',
    status: 'needs-human',
    owner: 'engineering',
    owner_type: 'persona',
  });
  assert.equal(rows[0].epicStatus, 'in_progress');
  assert.equal(
    rows[0].hold,
    'human',
    'needs-human status is waiting on a person even when owner_type is persona',
  );
  assert.equal(rows[1].stateError, 'no STATE block');
  assert.equal(
    rows[1].hold,
    'return',
    'a Human Review card with no STATE block is not waiting on Casey',
  );
  assert.equal(rows[0].reviewTarget, 'admin');
  assert.equal(rows[1].reviewTarget, 'return');
});

test('humanReviewRows and planka_list_admin_review scan Admin Review + Human Review, dedupe by cardId, and expose list metadata', async () => {
  const mixedSummary = {
    epic: { state: { card: 'EPIC', status: 'in_progress' } },
    lists: [
      { id: 'l-backlog', name: 'Backlog' },
      { id: 'l-admin', name: 'Admin Review' },
      { id: 'l-human', name: 'Human Review' },
    ],
    cards: [
      {
        id: '10',
        name: 'Routine admin review',
        listId: 'l-admin',
        list: 'Admin Review',
        labels: ['needs-admin'],
        updatedAt: daysAgo(4),
        state: { card: 'C10', status: 'admin-review', owner_type: 'persona' },
      },
      {
        id: '10',
        name: 'Duplicate copy on legacy list',
        listId: 'l-human',
        list: 'Human Review',
        labels: ['needs-human'],
        updatedAt: daysAgo(4),
        state: { card: 'C10', status: 'human-review', owner_type: 'persona' },
      },
      {
        id: '11',
        name: 'Protected human-only gate',
        listId: 'l-human',
        list: 'Human Review',
        labels: ['human-only'],
        updatedAt: daysAgo(7),
        state: { card: 'C11', status: 'human-review', owner_type: 'human' },
      },
    ],
  };
  const rows = humanReviewRows(
    mixedSummary,
    { id: '101', name: 'Platform', projectName: 'Axle platform' },
    NOW,
  );
  assert.equal(rows.length, 2, 'duplicate cardId across Admin Review and Human Review is deduped');
  assert.deepEqual(
    rows.map((r) => ({
      cardId: r.cardId,
      listId: r.listId,
      list: r.list,
      listKind: r.listKind,
      hold: r.hold,
      reviewTarget: r.reviewTarget,
    })),
    [
      {
        cardId: '10',
        listId: 'l-admin',
        list: 'Admin Review',
        listKind: 'admin',
        hold: 'human',
        reviewTarget: 'admin',
      },
      {
        cardId: '11',
        listId: 'l-human',
        list: 'Human Review',
        listKind: 'legacy',
        hold: 'human',
        reviewTarget: 'human',
      },
    ],
  );

  const { hub } = sweepSetup({ summaries: { 101: mixedSummary, 202: { lists: [], cards: [] } } });
  const canonical = await hub.call(admin, { name: 'planka_list_admin_review', arguments: {} });
  const legacy = await hub.call(admin, { name: 'planka_list_human_review', arguments: {} });
  assert.deepEqual(canonical, legacy);
  assert.deepEqual(
    canonical.cards.map((r) => r.cardId),
    ['11', '10'],
  );
});

test('list_human_review reads every allowlisted, unarchived board with the tenant key and sorts by idle days', async () => {
  const { hub, calls, audit, humanCalls } = sweepSetup({
    summaries: {
      101: {
        cards: [
          { id: '11', name: 'old', list: 'Human Review', updatedAt: daysAgo(9) },
          { id: '12', name: 'new', list: 'Human Review', updatedAt: daysAgo(1) },
        ],
      },
      202: new Error('gateway timeout x-api-key=abc123'),
      303: { cards: [{ id: '99', name: 'foreign', list: 'Human Review', updatedAt: daysAgo(30) }] },
      404: {
        cards: [{ id: '44', name: 'archived', list: 'Human Review', updatedAt: daysAgo(50) }],
      },
    },
  });
  const out = await hub.call(admin, { name: 'planka_list_human_review', arguments: {} });
  assert.equal(out.boards, 2);
  assert.deepEqual(
    out.cards.map((row) => row.cardId),
    ['11', '12'],
  );
  assert.equal(out.cards[0].board, 'Platform');
  assert.equal(out.errors.length, 1);
  assert.equal(out.errors[0].boardId, '202');
  assert.equal(JSON.stringify(out).includes('abc123'), false);
  assert.deepEqual(
    calls
      .filter((call) => call.name === 'planka_board_summary')
      .map((call) => call.args.boardId)
      .sort(),
    ['101', '202'],
  );
  assert.equal(hub.boardSummaries.get('101').at, NOW);
  assert.equal(hub.boardSummaries.has('202'), false);
  assert.equal(humanCalls.length, 0);
  assert.equal(audit.at(-1).event, 'hub.planka.call');
  assert.equal(audit.at(-1).data.cards, 2);

  const aged = await hub.call(admin, {
    name: 'planka_list_human_review',
    arguments: { minDays: 5, limit: 1 },
  });
  assert.deepEqual(
    aged.cards.map((row) => row.cardId),
    ['11'],
  );
  assert.equal(aged.total, 1);
  const one = await hub.call(admin, {
    name: 'planka_list_human_review',
    arguments: { projectId: '22' },
  });
  assert.equal(one.boards, 1);
  assert.equal(one.cards.length, 0);
  await assert.rejects(
    () => hub.call(admin, { name: 'planka_list_human_review', arguments: { projectId: '33' } }),
    /not an allowlisted hub project/,
  );
  await assert.rejects(
    () =>
      hub.call(
        { kind: 'hub-agent', persona: 'main', role: 'admin' },
        { name: 'planka_list_human_review', arguments: {} },
      ),
    /hub-admin/,
  );
});

test("list_mentions forMe reads the caller's own notifications and unanswered drops the ones they commented after", async () => {
  const notifications = [
    { id: 'n1', boardId: '101', cardId: '501', createdAt: daysAgo(3), excerpt: '@casey approve?' },
    { id: 'n2', boardId: '101', cardId: '502', createdAt: daysAgo(2), excerpt: '@casey look' },
    { id: 'n3', boardId: '303', cardId: '909', createdAt: daysAgo(1), excerpt: 'foreign-secret' },
  ];
  const comments = {
    501: [{ userId: '7', createdAt: daysAgo(2) }],
    502: [
      { userId: '7', createdAt: daysAgo(4) },
      { userId: '9', createdAt: daysAgo(1) },
    ],
  };
  const { hub, humanCalls, calls } = sweepSetup({ notifications, comments });
  const all = await hub.call(admin, { name: 'planka_list_mentions', arguments: { forMe: true } });
  assert.deepEqual(
    all.mentions.map((row) => row.id),
    ['n1', 'n2'],
  );
  assert.equal(humanCalls[0].name, 'planka_list_mentions');
  assert.deepEqual(humanCalls[0].args, {});
  assert.equal(humanCalls[0].human.subject, admin.subject);
  assert.equal(
    calls.some((call) => call.name === 'planka_list_mentions'),
    false,
    'forMe never reads the hub tenant user',
  );

  const open = await hub.call(admin, {
    name: 'planka_list_mentions',
    arguments: { forMe: true, unanswered: true },
  });
  assert.deepEqual(
    open.mentions.map((row) => [row.id, row.answered]),
    [['n2', false]],
  );
  assert.equal(
    calls.some((call) => call.name === 'planka_list_comments' && call.args.cardId === '909'),
    false,
  );

  const noId = sweepSetup({ notifications, comments, plankaUserId: '' });
  const unknown = await noId.hub.call(admin, {
    name: 'planka_list_mentions',
    arguments: { forMe: true, unanswered: true },
  });
  assert.deepEqual(
    unknown.mentions.map((row) => [row.id, row.answered]),
    [
      ['n1', null],
      ['n2', null],
    ],
  );
  assert.match(unknown.answeredCheck, /plankaUserId/);

  await assert.rejects(
    () => hub.call(admin, { name: 'planka_list_mentions', arguments: { unanswered: true } }),
    /unanswered needs forMe/,
  );
  const unbound = sweepSetup({ notifications, bound: false });
  await assert.rejects(
    () => unbound.hub.call(admin, { name: 'planka_list_mentions', arguments: { forMe: true } }),
    /not bound to a Planka user/,
  );
  assert.equal(unbound.humanCalls.length, 0);
});

test('plankaMentionAnswered needs a later comment by that person', () => {
  const mention = { createdAt: daysAgo(3) };
  assert.equal(plankaMentionAnswered(mention, [{ userId: '7', createdAt: daysAgo(2) }], '7'), true);
  assert.equal(
    plankaMentionAnswered(mention, [{ userId: '7', createdAt: daysAgo(4) }], '7'),
    false,
  );
  assert.equal(
    plankaMentionAnswered(mention, [{ userId: '8', createdAt: daysAgo(1) }], '7'),
    false,
  );
  assert.equal(plankaMentionAnswered(mention, [], ''), null);
});

test('status omits the upstream API URL', async () => {
  const { hub } = setup();
  const status = await hub.call(admin, { name: 'planka_status', arguments: {} });
  assert.equal(status.configured, true);
  assert.equal(status.upstreamWritesEnabled, true);
  assert.equal(status.tenant, 'hub');
  assert.equal(status.writesUseHubTenantKey, false);
  assert.equal(status.authorship, 'per-person');
  assert.equal(JSON.stringify(status).includes('planka.hub'), false);
  assert.equal(JSON.stringify(status).includes('apiUrl'), false);
  assert.equal(JSON.stringify(status).includes('API_KEY'), false);
});

test('statusView surfaces missing or stale hub__API_KEY and enforces configured: false', () => {
  const { hub } = setup();

  const missing = hub.statusView({
    tenant: 'hub',
    configured: false,
    tenantKeyConfigured: false,
    keyValid: false,
    reason: "Planka tenant key for 'hub' is not configured (only persona keys are)",
    writesEnabled: false,
  });
  assert.equal(missing.configured, false);
  assert.equal(missing.tenantKeyConfigured, false);
  assert.equal(missing.keyValid, false);
  assert.match(missing.reason, /tenant key/i);

  const stale401 = hub.statusView({
    tenant: 'hub',
    configured: false,
    tenantKeyConfigured: true,
    keyValid: false,
    reason: "Planka tenant key for 'hub' was rejected (HTTP 401)",
    writesEnabled: true,
  });
  assert.equal(stale401.configured, false);
  assert.equal(stale401.tenantKeyConfigured, true);
  assert.equal(stale401.keyValid, false);
  assert.match(stale401.reason, /401/);

  // Defense in depth: inconsistent upstream configured:true cannot override false tenantKeyConfigured or keyValid
  const forcedMissing = hub.statusView({
    tenant: 'hub',
    configured: true,
    tenantKeyConfigured: false,
    writesEnabled: false,
  });
  assert.equal(forcedMissing.configured, false);
  assert.equal(forcedMissing.tenantKeyConfigured, false);

  const forcedStale = hub.statusView({
    tenant: 'hub',
    configured: true,
    tenantKeyConfigured: true,
    keyValid: false,
    reason: "Planka tenant key for 'hub' was rejected (HTTP 403)",
    writesEnabled: false,
  });
  assert.equal(forcedStale.configured, false);
  assert.equal(forcedStale.keyValid, false);
  assert.match(forcedStale.reason, /403/);

  const healthy = hub.statusView({
    tenant: 'hub',
    configured: true,
    tenantKeyConfigured: true,
    keyValid: true,
    reason: null,
    writesEnabled: true,
  });
  assert.equal(healthy.configured, true);
  assert.equal(healthy.tenantKeyConfigured, true);
  assert.equal(healthy.keyValid, true);
  assert.equal('reason' in healthy, false);

  const probeUnknown = hub.statusView({
    tenant: 'hub',
    configured: true,
    tenantKeyConfigured: true,
    keyValid: null,
    reason: null,
    writesEnabled: true,
  });
  assert.equal(probeUnknown.configured, true);
  assert.equal(probeUnknown.tenantKeyConfigured, true);
  assert.equal('keyValid' in probeUnknown, false);
});

test('the human key id is not the hub tenant key, and a human gateway call does not reuse the tenant token', async () => {
  assert.equal(humanPlankaKeyId('casey@example.test'), 'HUMAN_CASEY_D4CCFA84');
  assert.equal(
    humanPlankaSecretName('casey@example.test'),
    'int--planka--hub--HUMAN_CASEY_D4CCFA84_API_KEY',
  );
  assert.equal(humanPlankaSecretName('casey@example.test').endsWith('--API_KEY'), false);
  const { privateKey } = generateKeyPairSync('ed25519');
  const signer = new TenantJwtSigner({
    privateKeyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }),
    now: () => Date.parse('2026-10-02T00:00:00Z'),
  });
  const seen = [];
  const client = new GatewayToolClient({
    url: 'http://gateway.test',
    tenantJwt: signer,
    server: 'planka',
    fetch: async (url, init) => {
      seen.push({
        url,
        authorization: init.headers.authorization,
        persona: init.headers['x-axle-persona'] || '',
      });
      return {
        ok: true,
        text: async () =>
          JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            result: {
              content: [{ type: 'text', text: '{"ok":true}' }],
              structuredContent: { ok: true },
            },
          }),
      };
    },
  });
  await client.call('hub', 'planka_list_projects', {});
  await client.call(
    'hub',
    'planka_create_comment',
    { cardId: '1', text: 'x' },
    { human: { subject: 'sub-casey', email: 'Casey@Example.test' } },
  );
  assert.equal(seen.length, 2);
  assert.notEqual(seen[0].authorization, seen[1].authorization);
  const humanPayload = JSON.parse(
    Buffer.from(seen[1].authorization.slice('Bearer '.length).split('.')[1], 'base64url').toString(
      'utf8',
    ),
  );
  const tenantPayload = JSON.parse(
    Buffer.from(seen[0].authorization.slice('Bearer '.length).split('.')[1], 'base64url').toString(
      'utf8',
    ),
  );
  assert.equal(humanPayload.aud, HUMAN_PLANKA_JWT_AUDIENCE);
  assert.deepEqual(humanPayload.human, { sub: 'sub-casey', email: 'casey@example.test' });
  assert.equal(tenantPayload.human, undefined);
  assert.equal(seen[1].persona, '');
});

test('audit field helper keeps ids out of the field list', () => {
  assert.deepEqual(plankaAuditFields({ cardId: '1', text: 'x', listName: 'QA' }), [
    'listName',
    'text',
  ]);
});

test('hub runner timeout is what runners_create accepts; UNDISPATCHABLE still allows 3600', () => {
  const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
  const values = parse(readFileSync(join(root, 'charts/axle-hub/values.yaml'), 'utf8'));
  assert.equal(values.runners.timeoutSeconds, 3600);
  assert.equal(values.runners.job.activeDeadlineSeconds, 3600);
  const card = (timeout) =>
    [
      '## BRIEF',
      'Write the release note for the card.',
      '## SCOPE',
      'repo: example-org/fleet',
      'base: main',
      '## VERIFY',
      '- the note names the card',
      '## BUDGET',
      'budget_usd: 2',
      `timeout_seconds: ${timeout}`,
      'runner: coding',
    ].join('\n');
  assert.equal(
    parseCardBrief(card(values.runners.timeoutSeconds), {
      maxTimeoutSeconds: values.runners.timeoutSeconds,
    }).timeoutSeconds,
    3600,
  );
  assert.throws(
    () =>
      parseCardBrief(card(DISPATCH_TIMEOUT_MAX + 1), {
        maxTimeoutSeconds: values.runners.timeoutSeconds,
      }),
    /timeout_seconds must be an integer between 60 and 3600/,
  );
  assert.deepEqual(dispatchGaps(card(values.runners.timeoutSeconds)), []);
  assert.deepEqual(dispatchGaps(card(DISPATCH_TIMEOUT_MAX)), []);
  assert.deepEqual(dispatchGaps(card(DISPATCH_TIMEOUT_MAX + 1)), [
    `timeout_seconds<=${DISPATCH_TIMEOUT_MAX}`,
  ]);
});
