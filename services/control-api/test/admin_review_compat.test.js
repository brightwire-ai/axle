// Dual-name Admin Review / Human Review compatibility (issue #84).
// Discovery, sweep profiles, hold, move rules, topology, and authorization.

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { isAllowedAssistantCardMove } from '../src/assistant-session-contract.js';
import {
  AssistantSettings,
  MemoryAssistantSettingsStore,
  NeedsAdminCoordinator,
} from '../src/assistant-settings.js';
import { boardRow } from '../src/fleetprojects.js';
import { HubPlanka } from '../src/hub-planka.js';
import { HUB_PLANKA_TOOLS, humanReviewHold, humanReviewRows } from '../src/hub-planka-contract.js';
import { reviewDisposition } from '../src/review-hold.js';
import {
  REVIEW_LIST_CANONICAL,
  REVIEW_LIST_LEGACY,
  resolveReviewMoveTarget,
} from '../src/review-list-compat.js';
import { assertHubTopologyOwns } from '../src/runners.js';
import { MANDATORY_HOLD_LABELS } from '../src/stale-drafts.js';
import { boardProfile, isHumanGate, isUnblockList, LISTS } from '../src/sweep.js';
import { decisionNeeded } from '../src/thread-loop.js';
import { isNeedsAdminListName } from '../src/ticket-routing.js';
import { FakeAudit } from './fakes.js';

const STANDARD_LEGACY = [
  'Backlog',
  'In Progress',
  'QA',
  'Question',
  'Blockers',
  'Human Review',
  'Done',
];
const STANDARD_ADMIN = [
  'Backlog',
  'In Progress',
  'QA',
  'Question',
  'Blockers',
  'Admin Review',
  'Done',
];
const WORKFLOW_V1_ADMIN = [
  'Intake',
  'P0 Research',
  'Plan',
  'Ready',
  'In Progress',
  'Review',
  'Admin Review',
  'Blockers',
  'Done',
];

test('humanReviewRows lists Admin Review cards and matches by list id first', () => {
  const rows = humanReviewRows(
    {
      lists: [
        { id: 'l-backlog', name: 'Backlog' },
        { id: 'l-admin', name: 'Admin Review' },
      ],
      cards: [
        {
          id: '1',
          name: 'Needs a decision',
          list: 'Backlog',
          listId: 'l-admin',
          updatedAt: '2026-12-01T00:00:00.000Z',
          labels: ['needs-human'],
          state: { status: 'needs-human', owner_type: 'persona' },
        },
        {
          id: '2',
          name: 'Working',
          list: 'Admin Review',
          listId: 'l-backlog',
          updatedAt: '2026-12-02T00:00:00.000Z',
        },
      ],
    },
    { id: '101', name: 'Platform', projectName: 'Axle platform' },
    Date.parse('2026-12-10T00:00:00.000Z'),
  );
  assert.deepEqual(
    rows.map((row) => row.cardId),
    ['1'],
  );
});

test('humanReviewRows lists legacy Human Review cards and dedupes mixed boards by card id', () => {
  const rows = humanReviewRows(
    {
      lists: [
        { id: 'l-admin', name: 'Admin Review' },
        { id: 'l-human', name: 'Human Review' },
      ],
      cards: [
        {
          id: 'dup',
          name: 'On admin',
          list: 'Admin Review',
          listId: 'l-admin',
          updatedAt: '2026-12-01T00:00:00.000Z',
        },
        {
          id: 'dup',
          name: 'On admin again',
          list: 'Human Review',
          listId: 'l-human',
          updatedAt: '2026-12-01T00:00:00.000Z',
        },
        {
          id: 'legacy',
          name: 'On human',
          list: 'Human Review',
          listId: 'l-human',
          updatedAt: '2026-12-02T00:00:00.000Z',
        },
      ],
    },
    { id: '101', name: 'Platform', projectName: 'Axle platform' },
  );
  assert.deepEqual(rows.map((row) => row.cardId).sort(), ['dup', 'legacy']);
});

test('boardProfile accepts Admin Review as the standard and workflow-v1 review list', () => {
  assert.equal(boardProfile(STANDARD_LEGACY.map((name) => ({ name }))).name, 'standard');
  const admin = boardProfile(STANDARD_ADMIN.map((name) => ({ name })));
  assert.equal(admin.name, 'standard');
  assert.equal(admin.roles['Admin Review'], LISTS.humanReview);
  const workflow = boardProfile(WORKFLOW_V1_ADMIN.map((name) => ({ name })));
  assert.equal(workflow.name, 'workflow-v1');
  assert.equal(workflow.roles['Admin Review'], LISTS.humanReview);
});

test('review list names are unblock lists and human gates for human-owned cards', () => {
  assert.equal(isUnblockList('Admin Review'), true);
  assert.equal(isUnblockList('Human Review'), true);
  const humanCard = {
    list: 'Admin Review',
    state: { status: 'human-review', owner_type: 'human' },
  };
  assert.equal(isHumanGate(humanCard, 'Admin Review'), true);
  const agentCard = {
    list: 'Admin Review',
    state: { status: 'qa', owner_type: 'persona' },
  };
  assert.equal(isHumanGate(agentCard, LISTS.humanReview), false);
});

test('human-only cards stay human gates wherever they sit', () => {
  const card = {
    list: 'In Progress',
    labels: ['human-only'],
    state: { status: 'in-progress', owner_type: 'persona' },
  };
  assert.equal(reviewDisposition(card), 'human');
  assert.equal(humanReviewHold(card), 'human');
  assert.equal(isHumanGate(card, 'In Progress'), true);
});

test('protected, hard-limit, and needs-admin cues stay human gates outside the review list', () => {
  for (const labels of [['protected'], ['hard-limit']]) {
    const card = {
      list: 'In Progress',
      labels,
      state: { status: 'in-progress', owner_type: 'persona' },
    };
    assert.equal(isHumanGate(card, 'In Progress'), true, labels[0]);
  }
  const statusCard = {
    list: 'In Progress',
    labels: [],
    state: { status: 'needs-admin', owner_type: 'persona' },
  };
  assert.equal(isHumanGate(statusCard, 'In Progress'), true);
});

test('Admin Review is a Needs Admin routing list and reaches handleCardEntry', async () => {
  assert.equal(isNeedsAdminListName('Admin Review'), true);
  assert.equal(isNeedsAdminListName('Human Review'), true);
  assert.equal(isNeedsAdminListName('Needs Admin'), true);
  const settings = new AssistantSettings({
    store: new MemoryAssistantSettingsStore(),
    audit: new FakeAudit(),
    deploymentId: 'dep-admin-review',
  });
  const coordinator = new NeedsAdminCoordinator({
    assistantSettings: settings,
    audit: new FakeAudit(),
    deploymentId: 'dep-admin-review',
  });
  const result = await coordinator.handleCardEntry({
    card: { id: 'card-admin-review', name: 'Routine decision', list: 'Admin Review' },
    boardId: 'board-platform',
    listName: 'Admin Review',
    trigger: 'event',
  });
  assert.notEqual(result.reason, 'not_needs_admin_list');
  assert.equal(result.action, 'auto_mode_off');
});

test('restricted assistant may move to either review list name', () => {
  assert.equal(isAllowedAssistantCardMove('In Progress', 'Admin Review'), true);
  assert.equal(isAllowedAssistantCardMove('In Progress', 'Human Review'), true);
  assert.equal(isAllowedAssistantCardMove('In Progress', 'Done'), false);
  assert.equal(isAllowedAssistantCardMove('Blockers', 'To Do'), true);
});

test('topology gate accepts either review list and still refuses other lists', () => {
  assert.doesNotThrow(() =>
    assertHubTopologyOwns(['roster.yaml'], {
      slug: 'hub',
      cardId: '1',
      cardList: 'Admin Review',
    }),
  );
  assert.doesNotThrow(() =>
    assertHubTopologyOwns(['roster.yaml'], {
      slug: 'hub',
      cardId: '1',
      cardList: 'Human Review',
    }),
  );
  assert.throws(
    () =>
      assertHubTopologyOwns(['roster.yaml'], {
        slug: 'hub',
        cardId: '1',
        cardList: 'Ready',
      }),
    (err) => err.status === 403,
  );
});

test('thread loop treats Admin Review as a decision wait', () => {
  assert.equal(decisionNeeded({ list: 'Admin Review' }), 'a decision on this card');
  assert.equal(decisionNeeded({ list: 'Human Review' }), 'a decision on this card');
});

test('stale drafts keep admin-review holds alongside legacy human-review', () => {
  assert.ok(MANDATORY_HOLD_LABELS.includes('human-review'));
  assert.ok(MANDATORY_HOLD_LABELS.includes('admin-review'));
  assert.ok(MANDATORY_HOLD_LABELS.includes('needs-human'));
});

test('fleet project rows count Admin Review cards as review-list cards', () => {
  const row = boardRow('hub', {
    board: { id: 'b1', name: 'Platform', projectId: 'p1' },
    lists: STANDARD_ADMIN.map((name, i) => ({ id: `l${i}`, name })),
    cards: [
      {
        id: 'c1',
        list: 'Admin Review',
        state: { status: 'human-review', owner_type: 'human' },
      },
    ],
    findings: [],
  });
  assert.equal(row.profile, 'standard');
  assert.equal(row.waitingOnHuman, 1);
});

test('move-by-name resolves either review name on a single-review board and fails closed when mixed', () => {
  const legacy = resolveReviewMoveTarget(
    [
      { id: 'l1', name: 'Backlog', type: 'active' },
      { id: 'l2', name: 'Human Review', type: 'active' },
    ],
    'Admin Review',
  );
  assert.equal(legacy.list.id, 'l2');
  const admin = resolveReviewMoveTarget(
    [
      { id: 'l1', name: 'Backlog', type: 'active' },
      { id: 'l3', name: 'Admin Review', type: 'active' },
    ],
    'Human Review',
  );
  assert.equal(admin.list.id, 'l3');
  const mixed = resolveReviewMoveTarget(
    [
      { id: 'l2', name: 'Human Review', type: 'active' },
      { id: 'l3', name: 'Admin Review', type: 'active' },
    ],
    'Admin Review',
  );
  assert.equal(mixed.error, 'ambiguous');
});

test('canonical MCP review tool is advertised beside the legacy alias', () => {
  const names = HUB_PLANKA_TOOLS.map((tool) => tool.name);
  assert.ok(names.includes('planka_list_admin_review'));
  assert.ok(names.includes('planka_list_human_review'));
  const canonical = HUB_PLANKA_TOOLS.find((tool) => tool.name === 'planka_list_admin_review');
  const legacy = HUB_PLANKA_TOOLS.find((tool) => tool.name === 'planka_list_human_review');
  assert.equal(canonical.tier, 'read');
  assert.equal(canonical.edgeOnly, true);
  assert.equal(legacy.edgeOnly, true);
  assert.deepEqual(canonical.args, legacy.args);
  assert.equal(REVIEW_LIST_CANONICAL, 'Admin Review');
  assert.equal(REVIEW_LIST_LEGACY, 'Human Review');
});

const ADMIN = {
  kind: 'human',
  role: 'hub-admin',
  binding: 'hub',
  email: 'admin@example.test',
  subject: 'sub-admin',
  client: 'mcp-axle',
};
const RESTRICTED = {
  kind: 'assistant',
  tier: 'restricted',
  role: 'hub-admin-assistant',
  binding: 'hub',
  session: { cardId: '1001' },
};
const POLLER = {
  kind: 'assistant',
  tier: 'poller',
  role: 'hub-admin-assistant',
  binding: 'hub',
};
const HUB_AGENT = { kind: 'hub-agent', persona: 'main', role: 'admin' };

function reviewAuthHub() {
  const calls = [];
  const client = {
    async call(_slug, name, args) {
      calls.push({ name, args });
      if (name === 'planka_list_projects') {
        return {
          items: [{ id: '11', name: 'Axle platform' }],
          included: { boards: [{ id: '101', projectId: '11', name: 'Platform' }] },
        };
      }
      if (name === 'planka_board_summary') {
        return {
          lists: [
            { id: '2001', name: 'In Progress' },
            { id: '2002', name: 'Admin Review' },
            { id: '2003', name: 'Done' },
          ],
          cards: [
            {
              id: '1001',
              name: 'Needs a decision',
              list: 'Admin Review',
              listId: '2002',
              updatedAt: '2026-12-01T00:00:00.000Z',
            },
          ],
        };
      }
      if (name === 'planka_get_card') {
        return {
          item: {
            id: String(args.cardId),
            boardId: '101',
            listId: '2001',
            listName: 'In Progress',
            name: `Card ${args.cardId}`,
          },
        };
      }
      if (name === 'planka_list_lists') {
        return {
          lists: [
            { id: '2001', name: 'In Progress', type: 'active' },
            { id: '2002', name: 'Admin Review', type: 'active' },
            { id: '2003', name: 'Done', type: 'active' },
          ],
        };
      }
      if (name === 'planka_move_card') return { ok: true, cardId: args.cardId };
      return { ok: true, name };
    },
  };
  const humanClient = {
    async call(_slug, name, args) {
      calls.push({ name, args, human: true });
      if (name === 'planka_move_card') return { ok: true, cardId: args.cardId };
      return { ok: true, name };
    },
  };
  const hub = new HubPlanka({
    slug: 'hub',
    config: {
      enabled: true,
      allowWrites: true,
      humanWrites: true,
      projects: ['Axle platform'],
      bindings: [{ subject: ADMIN.subject, email: ADMIN.email }],
    },
    client,
    humanClient,
  });
  return { hub, calls };
}

test('authorization to list or move review cards is unchanged for either list name', async () => {
  const { hub } = reviewAuthHub();
  for (const name of ['planka_list_admin_review', 'planka_list_human_review']) {
    const listed = await hub.call(ADMIN, { name, arguments: {} });
    assert.equal(listed.cards.length, 1);
    await assert.rejects(() => hub.call(HUB_AGENT, { name, arguments: {} }), /hub-admin/);
    await assert.rejects(() => hub.call(POLLER, { name, arguments: {} }), /hub-admin/);
    await assert.rejects(
      () => hub.call({ ...ADMIN, binding: 'tenant:example' }, { name, arguments: {} }),
      /spoke principals cannot use hub Planka/,
    );
  }

  for (const listName of ['Admin Review', 'Human Review']) {
    const moved = await hub.call(RESTRICTED, {
      name: 'planka_move_card',
      arguments: { cardId: '1001', listName },
    });
    assert.equal(moved.ok, true);
  }
  await assert.rejects(
    () =>
      hub.call(RESTRICTED, {
        name: 'planka_move_card',
        arguments: { cardId: '1001', listName: 'Done' },
      }),
    /Admin Review or Human Review/,
  );
  await assert.rejects(
    () =>
      hub.call(RESTRICTED, {
        name: 'planka_move_card',
        arguments: { cardId: '2002', listName: 'Admin Review' },
      }),
    /not bound to this card/,
  );
  await assert.rejects(
    () =>
      hub.call(HUB_AGENT, {
        name: 'planka_move_card',
        arguments: { cardId: '1001', listName: 'Admin Review' },
      }),
    /hub-admin/,
  );
  const adminMove = await hub.call(ADMIN, {
    name: 'planka_move_card',
    arguments: { cardId: '1001', listName: 'Admin Review' },
  });
  assert.equal(adminMove.ok, true);
});

test('restricted assistant move uses listId when both listId and listName are sent', async () => {
  const { hub } = reviewAuthHub();
  await assert.rejects(
    () =>
      hub.call(RESTRICTED, {
        name: 'planka_move_card',
        arguments: { cardId: '1001', listName: 'Admin Review', listId: '2003' },
      }),
    /Admin Review or Human Review/,
  );
  const moved = await hub.call(RESTRICTED, {
    name: 'planka_move_card',
    arguments: { cardId: '1001', listName: 'Done', listId: '2002' },
  });
  assert.equal(moved.ok, true);
});
