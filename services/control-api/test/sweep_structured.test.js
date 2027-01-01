// Sweep and fast path on lossless tool results (2026-09-24): every sweep.run audited boards:0 because
// mcp-planka's clip() cut planka_list_projects at 12,000 characters and parseToolResult fell back to a
// string, so `projects.items` was undefined and the tenant looked empty. Here: structuredContent is read
// first, a non-JSON read answer is an error on the audit record, boards come from the projects answer's
// included.boards, one failing board does not blind the rest, and the list profiles (standard,
// workflow-v1, anything else skipped) decide which rules read which list.

import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { FastPath } from '../src/fastpath.js';
import { TenantJwtSigner } from '../src/jwt.js';
import {
  BOARD_PROFILES,
  boardProfile,
  DEFAULT_THRESHOLDS,
  evaluateBoard,
  parseSweepTenants,
  parseToolResult,
  projectBoards,
  Sweep,
} from '../src/sweep.js';
import { FakeAudit, MemPool } from './fakes.js';

const NOW = Date.parse('2026-09-22T12:00:00.000Z');
const h = (n) => new Date(NOW - n * 3600_000).toISOString();
const { privateKey } = generateKeyPairSync('ed25519');
const signer = new TenantJwtSigner({
  privateKeyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }),
  ttlSeconds: 600,
});
const STANDARD = ['Backlog', 'In Progress', 'QA', 'Question', 'Blockers', 'Human Review', 'Done'];
const WORKFLOW_V1 = [
  'Intake',
  'P0 Research',
  'Plan',
  'Ready',
  'In Progress',
  'Review',
  'Human Review',
  'Blockers',
  'Done',
];

function card(id, list, o = {}) {
  return {
    id,
    name: `${id} — unit`,
    list,
    listId: `l-${list}`,
    labels: [],
    assignees: ['owner-persona'],
    dueDate: null,
    isDueCompleted: false,
    overdue: false,
    createdAt: h(48),
    updatedAt: o.updatedAt || h(3),
    state: { card: id, status: 'in-progress' },
    stateError: null,
    lastComment:
      o.lastComment === undefined
        ? { shape: 'REPORT', kind: 'progress', by: 'owner-persona', at: h(1) }
        : o.lastComment,
  };
}
function summary(boardId, lists, cards, o = {}) {
  const epic = {
    ...card('EPIC', lists[0], { lastComment: null }),
    name: 'EPIC — project',
    state: {
      card: 'EPIC',
      status: o.status || 'executing',
      owner: 'owner-persona',
      human: 'casey',
    },
  };
  return {
    board: { id: boardId, name: o.name || `Board ${boardId}`, projectId: o.projectId || 'p1' },
    lists: lists.map((n) => ({ id: `l-${n}`, name: n, cards: 0 })),
    epic: o.noEpic ? null : epic,
    cards: o.noEpic ? cards : [epic, ...cards],
    generatedAt: new Date(NOW).toISOString(),
  };
}

// A realistic Planka 2.1 `GET /projects` rendered the way mcp-planka < 0.7.0 answered: pretty JSON cut at 12,000.
function clippedProjectsText(n = 15) {
  const items = Array.from({ length: n }, (_, i) => ({
    id: `91000000000000005${String(i).padStart(2, '0')}`,
    name: `Department project ${i} with a long legacy name`,
    description: null,
    backgroundType: 'gradient',
    backgroundGradient: 'ocean-dive',
    isHidden: false,
    ownerProjectManagerId: null,
    backgroundImageId: null,
    isFavorite: false,
    createdAt: h(900),
    updatedAt: h(20),
  }));
  const boards = items.flatMap((p) =>
    [1, 2, 3].map((j) => ({
      id: `${p.id}${j}`,
      projectId: p.id,
      name: `${p.name} board ${j}`,
      position: 65536 * j,
      defaultView: 'kanban',
      defaultCardType: 'project',
      createdAt: h(900),
      updatedAt: h(20),
    })),
  );
  return JSON.stringify(
    { items, included: { projectManagers: [], boards, boardMemberships: [], users: [] } },
    null,
    2,
  ).slice(0, 12000);
}

/**
 * Governed-gateway stand-in. projects: 'structured' (mcp-planka 0.7.0: structuredContent + text),
 * 'text' (JSON text only, no included.boards: the list_boards path), 'clipped' (the pre-0.7.0 failure).
 */
function gateway({ projects = 'structured', boards = {}, failBoard = null } = {}) {
  const calls = [];
  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw);
    const name = body.params?.name;
    const args = body.params?.arguments || {};
    calls.push({ name, args });
    const all = Object.values(boards);
    const reply = (result) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result }));
    };
    const doc = (out) => reply({ content: [{ type: 'text', text: JSON.stringify(out) }] });
    switch (name) {
      case 'planka_list_projects': {
        const items = [
          { id: 'p1', name: 'Axle platform', isHidden: false },
          { id: 'p2', name: 'Hub operations', isHidden: false },
          { id: 'p9', name: 'Axle templates', isHidden: true },
        ];
        const included = {
          boards: [
            ...all.map((b) => ({
              id: b.board.id,
              projectId: b.board.projectId,
              name: b.board.name,
              position: 1,
            })),
            { id: 'tpl', projectId: 'p9', name: 'Template: project board', position: 1 },
          ],
        };
        if (projects === 'clipped')
          return reply({ content: [{ type: 'text', text: clippedProjectsText() }] });
        if (projects === 'text') return doc({ items });
        // Text deliberately cut: the client must read structuredContent, never the text.
        return reply({
          content: [
            {
              type: 'text',
              text: '{"items": [\n[truncated: 99999 chars over the 40000-char text limit',
            },
          ],
          structuredContent: { items, included },
        });
      }
      case 'planka_list_boards':
        return doc({
          projectId: args.projectId,
          boards: all
            .filter((b) => b.board.projectId === args.projectId)
            .map((b) => ({ id: b.board.id, name: b.board.name, projectId: args.projectId })),
        });
      case 'planka_board_summary':
        if (args.boardId === failBoard)
          return reply({
            isError: true,
            content: [{ type: 'text', text: 'Planka HTTP 500 (hub): upstream' }],
          });
        return reply({
          content: [{ type: 'text', text: '{"board": [truncated' }],
          structuredContent: boards[args.boardId],
        });
      case 'planka_list_comments':
        return doc({ cardId: args.cardId, comments: [] });
      case 'planka_get_card':
        return doc({ item: { id: args.cardId, description: '' } });
      default:
        return doc(null);
    }
  });
  return {
    calls,
    async start() {
      await new Promise((r) => server.listen(0, '127.0.0.1', r));
      return `http://127.0.0.1:${server.address().port}`;
    },
    stop() {
      server.close();
    },
  };
}

const sweepOf = (url, audit = new FakeAudit(), pool = new MemPool()) => ({
  audit,
  pool,
  sweep: new Sweep({
    pool,
    audit,
    tenantJwt: signer,
    gatewayUrl: url,
    now: () => NOW,
    config: {
      intervalSeconds: 3600,
      mode: 'report',
      tenants: parseSweepTenants('{"hub":{"enabled":true,"mode":"report"}}'),
      thresholds: DEFAULT_THRESHOLDS,
    },
  }),
});

test('parseToolResult: structuredContent wins over the text; expect object rejects non-JSON, clipped and non-object answers', () => {
  const doc = { items: [{ id: 'p1' }] };
  const rpc = (result) => JSON.stringify({ jsonrpc: '2.0', id: 1, result });
  assert.deepEqual(
    parseToolResult(
      rpc({ content: [{ type: 'text', text: '{"items": [' }], structuredContent: doc }),
      { expect: 'object' },
    ),
    doc,
  );
  assert.deepEqual(
    parseToolResult(rpc({ content: [{ type: 'text', text: JSON.stringify(doc) }] }), {
      expect: 'object',
    }),
    doc,
  );
  assert.throws(
    () =>
      parseToolResult(rpc({ content: [{ type: 'text', text: clippedProjectsText() }] }), {
        expect: 'object',
        tool: 'planka_list_projects',
      }),
    /planka_list_projects answered 12000 chars of non-JSON text \(no structuredContent\)/,
  );
  assert.throws(
    () =>
      parseToolResult(
        rpc({
          content: [
            { type: 'text', text: '{"a":[1,\n[truncated: 5000 chars over the 100-char text limit' },
          ],
        }),
        { expect: 'object' },
      ),
    /cut it at its text limit/,
  );
  assert.throws(
    () =>
      parseToolResult(rpc({ content: [{ type: 'text', text: '(no projects)' }] }), {
        expect: 'object',
      }),
    /non-JSON text/,
  );
  assert.throws(
    () =>
      parseToolResult(rpc({ content: [{ type: 'text', text: '[1,2]' }] }), { expect: 'object' }),
    /an array, not a JSON object/,
  );
  assert.equal(
    parseToolResult(rpc({ content: [{ type: 'text', text: 'Created card (id: 9)' }] })),
    'Created card (id: 9)',
    'writes keep their text',
  );
});

test('the pre-0.7.0 clipped planka_list_projects is now a loud sweep.run error, not boards:0', async () => {
  const gw = gateway({ projects: 'clipped' });
  const url = await gw.start();
  try {
    const { sweep, audit } = sweepOf(url);
    const out = await sweep.runTenant('hub');
    assert.equal(out.counts.errors, 1);
    assert.match(out.error, /planka_list_projects answered 12000 chars of non-JSON text/);
    const ev = audit.events.find((e) => e.event === 'sweep.run');
    assert.match(ev.data.error, /non-JSON text/);
    assert.equal(ev.data.counts.boards, 0);
  } finally {
    gw.stop();
  }
});

test('structured answers: boards come from included.boards (no planka_list_boards), hidden projects skipped, counts say what was seen', async () => {
  const boards = {
    b1: summary('b1', STANDARD, [
      card('C01', 'In Progress', {
        lastComment: { shape: 'DISPATCH', kind: null, by: 'owner-persona', at: h(9) },
      }),
    ]),
    b2: summary('b2', STANDARD, [card('C02', 'Done')], { projectId: 'p2', status: 'done' }),
    b3: summary('b3', ['Backlog', 'This Week', 'In Progress', 'Review', 'Published'], [], {
      projectId: 'p2',
      noEpic: true,
      name: 'Cadence',
    }),
  };
  const gw = gateway({ boards });
  const url = await gw.start();
  try {
    const { sweep, audit, pool } = sweepOf(url);
    const out = await sweep.runTenant('hub');
    assert.equal(out.error, undefined, out.error);
    assert.ok(
      !gw.calls.some((c) => c.name === 'planka_list_boards'),
      'one planka_list_projects call lists every board',
    );
    assert.ok(
      !gw.calls.some((c) => c.name === 'planka_board_summary' && c.args.boardId === 'tpl'),
      'the hidden template project is skipped',
    );
    assert.equal(out.counts.projects, 2);
    assert.equal(out.counts.boardsSeen, 3);
    assert.equal(out.counts.boards, 1);
    assert.deepEqual(out.counts.skipped, { noEpic: 1, done: 1, nonStandard: 0 });
    assert.deepEqual(
      out.counts.rules,
      { UNDISPATCHABLE: 1 },
      'an empty description is not a stall',
    );
    assert.equal(JSON.parse(pool.tables.project_sweep[0].snapshot).profile, 'standard');
    const ev = audit.events.find((e) => e.event === 'sweep.run');
    assert.equal(ev.data.counts.boards, 1);
    assert.deepEqual(ev.data.skipped, [
      { boardId: 'b2', boardName: 'Board b2', reason: 'done' },
      { boardId: 'b3', boardName: 'Cadence', reason: 'noEpic' },
    ]);
    assert.deepEqual(out.skipped, ev.data.skipped);
  } finally {
    gw.stop();
  }
});

test('JSON text without included.boards (older servers): one planka_list_boards per visible project', async () => {
  const boards = { b1: summary('b1', STANDARD, [card('C01', 'In Progress')]) };
  const gw = gateway({ projects: 'text', boards });
  const url = await gw.start();
  try {
    const { sweep } = sweepOf(url);
    const out = await sweep.runTenant('hub');
    assert.equal(out.counts.boards, 1);
    assert.deepEqual(
      gw.calls
        .filter((c) => c.name === 'planka_list_boards')
        .map((c) => c.args.projectId)
        .sort(),
      ['p1', 'p2'],
    );
  } finally {
    gw.stop();
  }
});

test('list profiles: standard and workflow-v1 are known, Review takes the QA rules on workflow-v1, anything else is skipped and named on the audit record', async () => {
  assert.deepEqual(
    BOARD_PROFILES.map((p) => p.name),
    ['standard', 'workflow-v1'],
  );
  assert.equal(boardProfile(STANDARD.map((name) => ({ name }))).name, 'standard');
  assert.equal(
    boardProfile([...STANDARD, 'Parking lot'].map((name) => ({ name }))).name,
    'standard',
    'extra lists are allowed',
  );
  assert.deepEqual(boardProfile(WORKFLOW_V1.map((name) => ({ name }))), {
    name: 'workflow-v1',
    roles: { Review: 'QA' },
  });
  assert.equal(
    boardProfile(['Backlog', 'Drafting', 'Review', 'Published'].map((name) => ({ name }))),
    null,
  );

  const wf = summary(
    'w1',
    WORKFLOW_V1,
    [
      card('W01', 'Review', {
        lastComment: { shape: 'REPORT', kind: 'qa', by: 'owner-persona', at: h(30) },
      }),
      card('W02', 'P0 Research', {
        lastComment: { shape: null, kind: null, by: 'owner-persona', at: h(200) },
      }),
      card('W03', 'In Progress', {
        lastComment: { shape: 'DISPATCH', kind: null, by: 'owner-persona', at: h(9) },
      }),
    ],
    { name: 'Spoke project workflow v1' },
  );
  const r = evaluateBoard(wf, {
    now: NOW,
    thresholds: DEFAULT_THRESHOLDS,
    listRoles: boardProfile(wf.lists).roles,
  });
  assert.deepEqual(r.findings.map((f) => `${f.rule}:${f.cardId}`).sort(), [
    'NO_REPORT:W03',
    'QA_WAIT:W01',
  ]);
  assert.match(r.findings.find((f) => f.rule === 'QA_WAIT').detail, /^in Review for 30h/);
  assert.deepEqual(
    evaluateBoard(wf, { now: NOW, thresholds: DEFAULT_THRESHOLDS }).findings.map((f) => f.rule),
    ['NO_REPORT'],
    'without the role, Review reads as no rule',
  );

  const legacy = summary(
    'x1',
    ['Backlog', 'Drafting', 'Review', 'Scheduled', 'Published'],
    [card('X01', 'Drafting')],
    { projectId: 'p2', name: 'Content' },
  );
  const gw = gateway({ boards: { w1: wf, x1: legacy } });
  const url = await gw.start();
  try {
    const { sweep, audit, pool } = sweepOf(url);
    const out = await sweep.runTenant('hub');
    assert.equal(out.counts.boards, 1);
    assert.equal(out.counts.skipped.nonStandard, 1);
    assert.deepEqual(
      out.counts.rules,
      { QA_WAIT: 1, UNDISPATCHABLE: 1 },
      'an empty In Progress description is undispatchable, not NO_REPORT',
    );
    assert.equal(JSON.parse(pool.tables.project_sweep[0].snapshot).profile, 'workflow-v1');
    const ev = audit.events.find((e) => e.event === 'sweep.run');
    assert.deepEqual(ev.data.nonStandard, [
      {
        boardId: 'x1',
        name: 'Content',
        lists: ['Backlog', 'Drafting', 'Review', 'Scheduled', 'Published'],
      },
    ]);
    assert.deepEqual(ev.data.skipped, [
      { boardId: 'x1', boardName: 'Content', reason: 'nonStandard' },
    ]);
    assert.deepEqual(out.skipped, ev.data.skipped);
    assert.ok(
      !pool.tables.project_sweep.some((row) => row.board_id === 'x1'),
      'a skipped board is not persisted',
    );
  } finally {
    gw.stop();
  }
});

test('one failing board is on the audit record and the other boards are still swept', async () => {
  const boards = {
    b1: summary('b1', STANDARD, [card('C01', 'In Progress')]),
    b2: summary('b2', STANDARD, [card('C02', 'In Progress')], { projectId: 'p2' }),
  };
  const gw = gateway({ boards, failBoard: 'b1' });
  const url = await gw.start();
  try {
    const { sweep, audit } = sweepOf(url);
    const out = await sweep.runTenant('hub');
    assert.equal(out.error, undefined);
    assert.equal(out.counts.boards, 1);
    assert.equal(out.counts.errors, 1);
    const ev = audit.events.find((e) => e.event === 'sweep.run');
    assert.equal(ev.data.boardErrors.length, 1);
    assert.equal(ev.data.boardErrors[0].boardId, 'b1');
    assert.match(ev.data.boardErrors[0].error, /Planka HTTP 500/);
  } finally {
    gw.stop();
  }
});

test('projectBoards: a malformed projects answer throws instead of yielding no boards', async () => {
  await assert.rejects(
    projectBoards({ call: async () => ({ tenant: 'hub' }) }, 'hub'),
    /no items array/,
  );
  await assert.rejects(
    projectBoards(
      {
        // biome-ignore lint/correctness/noUnusedFunctionParameters: parameter is part of the existing signature
        call: async (s, name) =>
          name === 'planka_list_projects' ? { items: [{ id: 'p1' }] } : { projectId: 'p1' },
      },
      'hub',
    ),
    /no boards array/,
  );
  const ok = await projectBoards(
    { call: async () => ({ items: [], included: { boards: [] } }) },
    'hub',
  );
  assert.deepEqual(
    ok,
    { projects: 0, hiddenProjects: 0, boards: [] },
    'a user who is a member of nothing is a visible zero, not an error',
  );
});

test('fast path: same enumeration; a clipped projects answer is a fastpath.run error; structured answers check the boards', async () => {
  const pool = new MemPool({ project_fastpath: [] });
  const cfg = {
    intervalSeconds: 300,
    cooldownSeconds: 900,
    mode: 'report',
    tenants: parseSweepTenants('{"hub":{"enabled":true,"mode":"report"}}'),
  };
  const bad = gateway({ projects: 'clipped' });
  const badUrl = await bad.start();
  try {
    const audit = new FakeAudit();
    const fp = new FastPath({
      pool,
      audit,
      tenantJwt: signer,
      gatewayUrl: badUrl,
      now: () => NOW,
      config: cfg,
    });
    const out = await fp.runTenant('hub');
    assert.match(out.error, /non-JSON text/);
    assert.match(audit.events.find((e) => e.event === 'fastpath.run').data.error, /non-JSON text/);
  } finally {
    bad.stop();
  }
  const good = gateway({
    boards: {
      b1: summary('b1', STANDARD, [card('C01', 'In Progress')]),
      w1: summary('w1', WORKFLOW_V1, [card('W01', 'Review')], { projectId: 'p2' }),
    },
    failBoard: 'w1',
  });
  const goodUrl = await good.start();
  try {
    const audit = new FakeAudit();
    const fp = new FastPath({
      pool,
      audit,
      tenantJwt: signer,
      gatewayUrl: goodUrl,
      now: () => NOW,
      config: cfg,
    });
    const out = await fp.runTenant('hub');
    assert.equal(out.error, undefined);
    assert.equal(out.counts.projects, 2);
    assert.equal(out.counts.boardsSeen, 2);
    assert.equal(out.counts.boards, 1);
    assert.equal(out.counts.errors, 1);
    assert.ok(!good.calls.some((c) => c.name === 'planka_list_boards'));
    assert.equal(
      audit.events.find((e) => e.event === 'fastpath.run').data.boardErrors[0].boardId,
      'w1',
    );
  } finally {
    good.stop();
  }
});
