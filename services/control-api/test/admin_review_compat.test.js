// Dual-name Admin Review / Human Review compatibility (issue #84).
// Discovery, sweep profiles, hold, move rules, topology, and authorization.

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { isAllowedAssistantCardMove } from '../src/assistant-session-contract.js';
import { boardRow } from '../src/fleetprojects.js';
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
