import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import {
  migratePlanka,
  parseArgs,
  planBoardMigration,
  rollbackPlanka,
} from '../migrate-planka-admin-review.mjs';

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
  };
  return { client, state, writes };
}

function buildMatrixBoards() {
  return [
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
    {
      item: { id: 'b-mixed-labels', projectId: 'proj-platform', name: 'Mixed labels board' },
      included: {
        lists: [{ id: 'l-mlb-ar', name: 'Admin Review', type: 'active' }],
        labels: [
          { id: 'lb-mlb-na', name: 'needs-admin', color: 'pumpkin-orange' },
          { id: 'lb-mlb-nh', name: 'needs-human', color: 'pumpkin-orange' },
        ],
        cards: [{ id: 'c-mlb-1', listId: 'l-mlb-ar', name: 'Only legacy label' }],
        cardLabels: [{ cardId: 'c-mlb-1', labelId: 'lb-mlb-nh' }],
      },
    },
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

test('parseArgs defaults to dry-run and parses rollback flags', () => {
  const def = parseArgs([], {});
  assert.equal(def.dryRun, true);
  const apply = parseArgs(['--apply', '--manifest', 'out.json'], {});
  assert.equal(apply.dryRun, false);
  assert.equal(apply.manifest, 'out.json');
  const rollback = parseArgs(['--rollback', 'out.json'], {});
  assert.equal(rollback.rollback, 'out.json');
  assert.equal(rollback.dryRun, true);
  const rollbackApply = parseArgs(['--rollback', 'out.json', '--apply'], {});
  assert.equal(rollbackApply.dryRun, false);
  assert.throws(() => parseArgs(['--dry-run', '--apply'], {}), /dry-run and --apply/);
  assert.throws(() => parseArgs(['--apply', '--dry-run'], {}), /dry-run and --apply/);
});

test('dry-run performs zero writes across the entire board matrix', async () => {
  const { client, state, writes } = makeFakePlanka(buildMatrixBoards());
  const before = structuredClone(state);
  const report = await migratePlanka({ client, dryRun: true, includeHubTickets: true });
  assert.equal(report.dryRun, true);
  assert.equal(report.boardsScanned, 7);
  assert.equal(report.writesCount, 0);
  assert.equal(writes.length, 0);
  assert.deepEqual(state, before);
  assert.equal(report.plannedWrites, 2);
});

test('apply renames in place, holds mixed boards, skips archived, and a second apply writes nothing', async () => {
  const { client, state, writes } = makeFakePlanka(buildMatrixBoards());
  const first = await migratePlanka({ client, dryRun: false });
  assert.equal(first.writesCount, 1);
  assert.equal(writes.length, 1);
  assert.equal(first.manifest.renames.length, 1);

  const legacy = state.find((b) => b.item.id === 'b-legacy');
  assert.equal(legacy.included.lists.find((l) => l.id === 'l-leg-hr').name, 'Admin Review');
  assert.equal(legacy.included.cards[0].listId, 'l-leg-hr');
  assert.deepEqual(legacy.included.cards[0].history, ['h1']);
  assert.equal(legacy.included.labels.find((l) => l.id === 'lb-leg-nh').name, 'needs-human');

  const mixedListsReport = first.boards.find((b) => b.boardId === 'b-mixed-lists');
  assert.equal(mixedListsReport.listAction, 'hold-mixed');
  const mixedLabelsReport = first.boards.find((b) => b.boardId === 'b-mixed-labels');
  assert.equal(mixedLabelsReport.labelAction, 'none');

  const archived = state.find((b) => b.item.id === 'b-archived');
  assert.equal(archived.included.lists[0].name, 'Human Review');

  const wf = state.find((b) => b.item.id === 'b-workflow');
  assert.deepEqual(
    wf.included.lists.map((l) => l.name),
    ['Backlog', 'Review', 'Published'],
  );
  assert.equal(wf.included.labels[0].name, 'needs-human');

  const tickets = state.find((b) => b.item.id === 'b-tickets');
  assert.equal(tickets.included.lists.find((l) => l.id === 'l-ht-nh').name, 'Needs Human');

  const second = await migratePlanka({ client, dryRun: false });
  assert.equal(second.writesCount, 0);
  assert.equal(second.plannedWrites, 0);
  assert.equal(writes.length, 1);
});

test('--rename-labels opts in to the needs-human rename and rollback restores those labels', async () => {
  const { client, state, writes } = makeFakePlanka(buildMatrixBoards());
  const first = await migratePlanka({ client, dryRun: false, renameLabels: true });
  assert.equal(first.writesCount, 4);
  assert.equal(writes.length, 4);
  const legacy = state.find((b) => b.item.id === 'b-legacy');
  assert.equal(legacy.included.labels.find((l) => l.id === 'lb-leg-nh').name, 'needs-admin');
  const mixedLabelsReport = first.boards.find((b) => b.boardId === 'b-mixed-labels');
  assert.equal(mixedLabelsReport.labelAction, 'hold-mixed-labels');
  const rolled = await rollbackPlanka({ client, manifest: first.manifest, dryRun: false });
  assert.equal(rolled.writesCount, 4);
  assert.equal(legacy.included.labels.find((l) => l.id === 'lb-leg-nh').name, 'needs-human');
});

test('rollback restores names from the manifest and a second rollback writes nothing', async () => {
  const { client, state, writes } = makeFakePlanka(buildMatrixBoards());
  const applied = await migratePlanka({ client, dryRun: false });
  const planned = await rollbackPlanka({ client, manifest: applied.manifest });
  assert.equal(planned.dryRun, true);
  assert.equal(planned.writesCount, 0);
  const first = await rollbackPlanka({ client, manifest: applied.manifest, dryRun: false });
  assert.equal(first.writesCount, 1);
  const legacy = state.find((b) => b.item.id === 'b-legacy');
  assert.equal(legacy.included.lists.find((l) => l.id === 'l-leg-hr').name, 'Human Review');
  assert.equal(legacy.included.labels.find((l) => l.id === 'lb-leg-nh').name, 'needs-human');
  const second = await rollbackPlanka({ client, manifest: applied.manifest, dryRun: false });
  assert.equal(second.writesCount, 0);
  assert.equal(writes.length, 2);
});

test('--include-hub-tickets renames the tickets decision list in place', async () => {
  const { client, state } = makeFakePlanka(buildMatrixBoards());
  const run1 = await migratePlanka({ client, dryRun: false, includeHubTickets: true });
  assert.equal(run1.writesCount, 2);
  const tickets = state.find((b) => b.item.id === 'b-tickets');
  assert.equal(tickets.included.lists.find((l) => l.id === 'l-ht-nh').name, 'Needs Admin');
  assert.equal(tickets.included.cards[0].listId, 'l-ht-nh');
  const run2 = await migratePlanka({ client, dryRun: false, includeHubTickets: true });
  assert.equal(run2.writesCount, 0);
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
});

test('migratePlanka never overwrites an existing manifest and reports a path only after a write', async () => {
  const { client } = makeFakePlanka(buildMatrixBoards());
  const dir = mkdtempSync(join(tmpdir(), 'admin-review-manifest-'));
  const path = join(dir, 'planka-admin-review-manifest.json');
  writeFileSync(path, `${JSON.stringify({ version: 1, renames: [{ id: 'keep-me' }] }, null, 2)}\n`);
  const first = await migratePlanka({ client, dryRun: false, manifestPath: path });
  assert.equal(JSON.parse(readFileSync(path, 'utf8')).renames[0].id, 'keep-me');
  assert.ok(first.manifestPath);
  assert.notEqual(first.manifestPath, path);
  assert.equal(existsSync(first.manifestPath), true);
  assert.equal(JSON.parse(readFileSync(first.manifestPath, 'utf8')).renames[0].id, 'l-leg-hr');
  const second = await migratePlanka({ client, dryRun: false, manifestPath: path });
  assert.equal(second.writesCount, 0);
  assert.equal(second.manifestPath, null);
  assert.equal(JSON.parse(readFileSync(path, 'utf8')).renames[0].id, 'keep-me');
  const siblings = readdirSync(dir).filter((name) => name !== 'planka-admin-review-manifest.json');
  assert.equal(siblings.length, 1);
});

test('a failed first rename reports no manifest path', async () => {
  const { client } = makeFakePlanka(buildMatrixBoards());
  client.renameList = async () => {
    throw new Error('Planka PATCH failed (502)');
  };
  const dir = mkdtempSync(join(tmpdir(), 'admin-review-first-fail-'));
  const manifestPath = join(dir, 'partial.json');
  await assert.rejects(
    () => migratePlanka({ client, dryRun: false, manifestPath }),
    (err) => {
      assert.match(String(err.message), /502/);
      assert.equal(err.manifestPath, null);
      return true;
    },
  );
  assert.equal(existsSync(manifestPath), false);
});

test('a mid-run PATCH failure still records completed renames on the manifest', async () => {
  const { client, state } = makeFakePlanka(buildMatrixBoards());
  const original = client.renameList.bind(client);
  let calls = 0;
  client.renameList = async (listId, name) => {
    calls += 1;
    if (calls > 1) throw new Error('Planka PATCH failed (502)');
    return original(listId, name);
  };
  const extra = {
    item: { id: 'b-legacy-2', projectId: 'proj-platform', name: 'Second legacy board' },
    included: {
      lists: [{ id: 'l-leg2-hr', name: 'Human Review', type: 'active' }],
      labels: [],
      cards: [{ id: 'c-leg2', listId: 'l-leg2-hr', name: 'Second' }],
      cardLabels: [],
    },
  };
  state.push(extra);
  const dir = mkdtempSync(join(tmpdir(), 'admin-review-partial-'));
  const manifestPath = join(dir, 'partial.json');
  await assert.rejects(
    () => migratePlanka({ client, dryRun: false, manifestPath }),
    (err) => {
      assert.match(String(err.message), /502/);
      assert.equal(err.manifestPath, manifestPath);
      return true;
    },
  );
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  assert.equal(manifest.renames.length, 1);
  assert.equal(manifest.renames[0].fromName, 'Human Review');
});
