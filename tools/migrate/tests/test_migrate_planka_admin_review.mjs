import assert from 'node:assert/strict';
import { test } from 'node:test';

import { migratePlanka, parseArgs, planBoardMigration } from '../migrate-planka-admin-review.mjs';

function makeFakePlanka(seedBoards) {
  const state = structuredClone(seedBoards);
  const writes = [];
  const client = {
    async listProjects() {
      return {
        items: [
          { id: 'proj-platform', name: 'Axle platform' },
          { id: 'proj-ops', name: 'Hub operations' },
        ],
        included: {
          boards: state.map((b) => ({
            id: b.item.id,
            projectId: b.item.projectId,
            name: b.item.name,
          })),
        },
      };
    },
    async getBoard(boardId) {
      const hit = state.find((b) => String(b.item.id) === String(boardId));
      if (!hit) throw new Error(`board ${boardId} not found`);
      return structuredClone(hit);
    },
    async renameList(listId, name) {
      writes.push({ op: 'renameList', listId, name });
      for (const b of state) {
        const list = (b.included.lists || []).find((l) => String(l.id) === String(listId));
        if (list) {
          list.name = name;
          return { item: structuredClone(list) };
        }
      }
      throw new Error(`list ${listId} not found`);
    },
    async renameLabel(labelId, name) {
      writes.push({ op: 'renameLabel', labelId, name });
      for (const b of state) {
        const label = (b.included.labels || []).find((l) => String(l.id) === String(labelId));
        if (label) {
          label.name = name;
          return { item: structuredClone(label) };
        }
      }
      throw new Error(`label ${labelId} not found`);
    },
    async attachCardLabel(cardId, labelId) {
      writes.push({ op: 'attachCardLabel', cardId, labelId });
      for (const b of state) {
        if ((b.included.cards || []).some((c) => String(c.id) === String(cardId))) {
          b.included.cardLabels.push({ cardId: String(cardId), labelId: String(labelId) });
          return { item: { cardId, labelId } };
        }
      }
      throw new Error(`card ${cardId} not found`);
    },
  };
  return { client, state, writes };
}

function buildMatrixBoards() {
  return [
    // (a) New canonical board
    {
      item: { id: 'b-new', projectId: 'proj-platform', name: 'New board' },
      included: {
        lists: [
          { id: 'l-new-1', name: 'Backlog', type: 'active' },
          { id: 'l-new-ar', name: 'Admin Review', type: 'active' },
          { id: 'l-new-done', name: 'Done', type: 'active' },
        ],
        labels: [{ id: 'lb-new-na', name: 'needs-admin', color: 'pumpkin-orange' }],
        cards: [{ id: 'c-new-1', listId: 'l-new-ar', name: 'Card A' }],
        cardLabels: [{ cardId: 'c-new-1', labelId: 'lb-new-na' }],
      },
    },
    // (b) Legacy board
    {
      item: { id: 'b-legacy', projectId: 'proj-platform', name: 'Legacy board' },
      included: {
        lists: [
          { id: 'l-leg-1', name: 'Backlog', type: 'active' },
          { id: 'l-leg-hr', name: 'Human Review', type: 'active' },
          { id: 'l-leg-done', name: 'Done', type: 'active' },
        ],
        labels: [{ id: 'lb-leg-nh', name: 'needs-human', color: 'pumpkin-orange' }],
        cards: [{ id: 'c-leg-1', listId: 'l-leg-hr', name: 'Legacy Card', history: ['h1'] }],
        cardLabels: [{ cardId: 'c-leg-1', labelId: 'lb-leg-nh' }],
      },
    },
    // (c) Mixed lists board
    {
      item: { id: 'b-mixed-lists', projectId: 'proj-platform', name: 'Mixed lists board' },
      included: {
        lists: [
          { id: 'l-ml-ar', name: 'Admin Review', type: 'active' },
          { id: 'l-ml-hr', name: 'Human Review', type: 'active' },
        ],
        labels: [{ id: 'lb-ml-na', name: 'needs-admin', color: 'pumpkin-orange' }],
        cards: [
          { id: 'c-ml-1', listId: 'l-ml-ar', name: 'On Admin' },
          { id: 'c-ml-2', listId: 'l-ml-hr', name: 'On Human' },
        ],
        cardLabels: [],
      },
    },
    // (d) Mixed labels board
    {
      item: { id: 'b-mixed-labels', projectId: 'proj-platform', name: 'Mixed labels board' },
      included: {
        lists: [{ id: 'l-mlb-ar', name: 'Admin Review', type: 'active' }],
        labels: [
          { id: 'lb-mlb-na', name: 'needs-admin', color: 'pumpkin-orange' },
          { id: 'lb-mlb-nh', name: 'needs-human', color: 'pumpkin-orange' },
        ],
        cards: [
          { id: 'c-mlb-1', listId: 'l-mlb-ar', name: 'Only legacy label' },
          { id: 'c-mlb-2', listId: 'l-mlb-ar', name: 'Already both labels' },
        ],
        cardLabels: [
          { cardId: 'c-mlb-1', labelId: 'lb-mlb-nh' },
          { cardId: 'c-mlb-2', labelId: 'lb-mlb-nh' },
          { cardId: 'c-mlb-2', labelId: 'lb-mlb-na' },
        ],
      },
    },
    // (e) Archived board (must always be skipped)
    {
      item: {
        id: 'b-archived',
        projectId: 'proj-platform',
        name: '[ARCHIVED 2026-08-01] Old work',
      },
      included: {
        lists: [{ id: 'l-arch-hr', name: 'Human Review', type: 'active' }],
        labels: [{ id: 'lb-arch-nh', name: 'needs-human', color: 'pumpkin-orange' }],
        cards: [],
        cardLabels: [],
      },
    },
    // (f) Workflow board (no review list; label-only migration)
    {
      item: { id: 'b-workflow', projectId: 'proj-platform', name: 'Editorial workflow' },
      included: {
        lists: [
          { id: 'l-wf-1', name: 'Backlog', type: 'active' },
          { id: 'l-wf-2', name: 'Review', type: 'active' },
          { id: 'l-wf-3', name: 'Published', type: 'active' },
        ],
        labels: [{ id: 'lb-wf-nh', name: 'needs-human', color: 'pumpkin-orange' }],
        cards: [],
        cardLabels: [],
      },
    },
    // (g) Hub tickets board (Needs Human -> Needs Admin when --include-hub-tickets)
    {
      item: { id: 'b-tickets', projectId: 'proj-ops', name: 'Hub tickets' },
      included: {
        lists: [
          { id: 'l-ht-open', name: 'Open', type: 'active' },
          { id: 'l-ht-nh', name: 'Needs Human', type: 'active' },
          { id: 'l-ht-closed', name: 'Closed', type: 'active' },
        ],
        labels: [{ id: 'lb-ht-nh', name: 'needs-human', color: 'pumpkin-orange' }],
        cards: [{ id: 'c-ht-1', listId: 'l-ht-nh', name: 'req-123' }],
        cardLabels: [{ cardId: 'c-ht-1', labelId: 'lb-ht-nh' }],
      },
    },
  ];
}

test('parseArgs defaults to dry-run and parses all supported flags', () => {
  const def = parseArgs([], {});
  assert.equal(def.dryRun, true);
  assert.equal(def.includeHubTickets, false);
  assert.equal(def.reattachMixedLabels, false);

  const full = parseArgs(
    [
      '--apply',
      '--include-hub-tickets',
      '--reattach-mixed-labels',
      '--projects',
      'Axle platform,Hub operations',
      '--planka-url',
      'https://boards.example.com',
      '--api-key',
      'test-key',
    ],
    {},
  );
  assert.equal(full.dryRun, false);
  assert.equal(full.includeHubTickets, true);
  assert.equal(full.reattachMixedLabels, true);
  assert.deepEqual(full.projects, ['Axle platform', 'Hub operations']);
  assert.equal(full.plankaUrl, 'https://boards.example.com');
  assert.equal(full.apiKey, 'test-key');
});

test('dry-run performs zero writes across the entire board matrix', async () => {
  const { client, state, writes } = makeFakePlanka(buildMatrixBoards());
  const before = structuredClone(state);

  const report = await migratePlanka({ client, dryRun: true, includeHubTickets: true });
  assert.equal(report.dryRun, true);
  assert.equal(report.boardsScanned, 7);
  assert.equal(report.writesCount, 0);
  assert.equal(writes.length, 0);
  assert.deepEqual(state, before, 'dry-run must never mutate any board');
  assert.equal(
    report.plannedWrites,
    5,
    'legacy list+label, workflow label, hub-tickets list+label',
  );
});

test('apply renames legacy boards in-place preserving IDs/cards/history, holds mixed boards, skips archived, and 2nd run is 0-write no-op', async () => {
  const { client, state, writes } = makeFakePlanka(buildMatrixBoards());

  // First --apply run (default: no --include-hub-tickets, no --reattach-mixed-labels)
  const first = await migratePlanka({ client, dryRun: false });
  assert.equal(first.dryRun, false);
  assert.equal(first.writesCount, 4, 'legacy list+label, workflow label, hub-tickets label');
  assert.equal(writes.length, 4);

  // Verify legacy board list + label renamed IN PLACE preserving exact IDs, cards, and attachments
  const legacy = state.find((b) => b.item.id === 'b-legacy');
  const renamedList = legacy.included.lists.find((l) => l.id === 'l-leg-hr');
  assert.equal(renamedList.name, 'Admin Review');
  assert.equal(legacy.included.cards[0].listId, 'l-leg-hr', 'card stays on exact same listId');
  assert.deepEqual(legacy.included.cards[0].history, ['h1'], 'card history preserved');
  const renamedLabel = legacy.included.labels.find((l) => l.id === 'lb-leg-nh');
  assert.equal(renamedLabel.name, 'needs-admin');
  assert.equal(renamedLabel.color, 'pumpkin-orange');
  assert.deepEqual(legacy.included.cardLabels, [{ cardId: 'c-leg-1', labelId: 'lb-leg-nh' }]);

  // Verify mixed lists board held with 0 writes and both lists preserved
  const mixedListsReport = first.boards.find((b) => b.boardId === 'b-mixed-lists');
  assert.equal(mixedListsReport.listAction, 'hold-mixed');
  assert.equal(mixedListsReport.writesCount, 0);
  assert.equal(mixedListsReport.warnings.length, 1);

  // Verify mixed labels board held with 0 writes by default
  const mixedLabelsReport = first.boards.find((b) => b.boardId === 'b-mixed-labels');
  assert.equal(mixedLabelsReport.labelAction, 'hold-mixed-labels');
  assert.equal(mixedLabelsReport.writesCount, 0);

  // Verify archived board was skipped untouched
  const archived = state.find((b) => b.item.id === 'b-archived');
  assert.equal(archived.included.lists[0].name, 'Human Review');
  assert.equal(archived.included.labels[0].name, 'needs-human');

  // Verify workflow board renamed only its label and never touched lists
  const wf = state.find((b) => b.item.id === 'b-workflow');
  assert.deepEqual(
    wf.included.lists.map((l) => l.name),
    ['Backlog', 'Review', 'Published'],
  );
  assert.equal(wf.included.labels[0].name, 'needs-admin');

  // Verify Hub tickets list was NOT touched without --include-hub-tickets
  const tickets = state.find((b) => b.item.id === 'b-tickets');
  assert.equal(tickets.included.lists.find((l) => l.id === 'l-ht-nh').name, 'Needs Human');

  // SECOND --apply run: MUST be a strict 0-write no-op!
  const second = await migratePlanka({ client, dryRun: false });
  assert.equal(second.writesCount, 0, 'second --apply run must perform 0 writes');
  assert.equal(second.plannedWrites, 0, 'second --apply run must plan 0 writes');
  assert.equal(writes.length, 4, 'no additional client writes on second run');
});

test('--include-hub-tickets and --reattach-mixed-labels operate safely and idempotently', async () => {
  const { client, state, writes } = makeFakePlanka(buildMatrixBoards());

  const run1 = await migratePlanka({
    client,
    dryRun: false,
    includeHubTickets: true,
    reattachMixedLabels: true,
  });
  // 4 base renames + 1 hub tickets list rename + 1 mixed-label card reattach (c-mlb-1 only, c-mlb-2 already had both)
  assert.equal(run1.writesCount, 6);
  assert.equal(writes.length, 6);

  const tickets = state.find((b) => b.item.id === 'b-tickets');
  assert.equal(tickets.included.lists.find((l) => l.id === 'l-ht-nh').name, 'Needs Admin');
  assert.equal(tickets.included.cards[0].listId, 'l-ht-nh');

  const mixedLabels = state.find((b) => b.item.id === 'b-mixed-labels');
  assert.equal(mixedLabels.included.labels.length, 2, 'legacy label is never auto-deleted');
  assert.ok(
    mixedLabels.included.cardLabels.some(
      (cl) => cl.cardId === 'c-mlb-1' && cl.labelId === 'lb-mlb-na',
    ),
    'canonical needs-admin attached to c-mlb-1',
  );
  // c-mlb-2 was NOT double-attached
  assert.equal(
    mixedLabels.included.cardLabels.filter(
      (cl) => cl.cardId === 'c-mlb-2' && cl.labelId === 'lb-mlb-na',
    ).length,
    1,
  );

  // Second run with same flags MUST be a 0-write no-op!
  const run2 = await migratePlanka({
    client,
    dryRun: false,
    includeHubTickets: true,
    reattachMixedLabels: true,
  });
  assert.equal(run2.writesCount, 0, 'second run with opt-in flags must perform 0 writes');
  assert.equal(writes.length, 6);
});

test('planBoardMigration holds mixed Hub tickets decision lists without merging', () => {
  const plan = planBoardMigration(
    {
      item: { id: 'b-ht-mixed', name: 'Hub tickets' },
      included: {
        lists: [
          { id: 'l1', name: 'Needs Admin', type: 'active' },
          { id: 'l2', name: 'Needs Human', type: 'active' },
        ],
        labels: [],
        cards: [{ id: 'c1', listId: 'l2' }],
        cardLabels: [],
      },
    },
    { includeHubTickets: true },
  );
  assert.equal(plan.listPlan.action, 'hold-mixed');
  assert.equal(plan.writes.length, 0);
  assert.equal(plan.warnings.length, 1);
});
