// Fast path (plan C22, PRD 5.6 (3)): the 5-minute no-model check that wakes the mentioned or owning
// persona when a card gets a new mention, a `## REPORT` / `## REVIEW`, or a human comment; events are
// diffed against a per-card cursor, coalesced per card, one bounded `run-turn` per wake (the C21
// issuance), never while a turn is in flight or inside the cooldown. The Planka webhook receiver
// (`POST /api/tenants/:slug/hooks/planka`) verifies a shared secret, refuses replays and feeds the
// same pipeline; audit `hook.planka.received`.

import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { buildRouter, createHandler } from '../src/app.js';
import { createAuthenticator, mintTenantToken } from '../src/auth.js';
import { validateDirectiveInput, validateRunTurnParams } from '../src/directives.js';
import {
  assistantOwned,
  classifyComments,
  coalesceEvents,
  codingAgentProgress,
  FASTPATH_DEFAULTS,
  FASTPATH_RULES,
  FastPath,
  renderFastPathComment,
  STALL_SWEEP_KINDS,
} from '../src/fastpath.js';
import {
  cardOfPlankaEvent,
  createPlankaHook,
  parsePlankaWebhookSecrets,
} from '../src/hooks/planka.js';
import { TenantJwtSigner, verifyTenantJwt } from '../src/jwt.js';
import { MemoryMentionQueue } from '../src/mention-queue.js';
import { mentionDeliveryPayload } from '../src/mention-router.js';
import { aliasesForTenant } from '../src/persona-alias.js';
import { renderRunnerNote, renderRunnerReport } from '../src/reporting.js';
import { parseSweepTenants } from '../src/sweep.js';
import { FakeAudit, MemPool } from './fakes.js';

const NOW = Date.parse('2026-09-22T12:00:00.000Z');
const m = (n) => new Date(NOW - n * 60_000).toISOString(); // n minutes ago
const AGENTS = ['owner-persona', 'sophia-marketing', 'coding-agent'];
const cm = (o) => ({
  id: o.id,
  cardId: o.cardId || 'C01',
  by: o.by,
  userId: o.userId || `u-${o.by}`,
  text: o.text ?? '',
  shape: o.shape ?? null,
  kind: o.kind ?? null,
  createdAt: o.at,
});
const card = (o) => ({
  id: o.id || 'C01',
  name: o.name || `${o.id || 'C01'} — unit`,
  list: o.list || 'In Progress',
  listId: 'l-1',
  assignees: o.assignees || ['owner_persona'],
  lastComment: o.lastComment === undefined ? null : o.lastComment,
  state: { card: o.id || 'C01', status: 'in-progress' },
});

test('rules and defaults: three fast-path rules, five-minute interval, fifteen-minute cooldown; run-turn accepts them', () => {
  assert.deepEqual([...FASTPATH_RULES], ['MENTION', 'REPORT', 'HUMAN_COMMENT']);
  assert.equal(FASTPATH_DEFAULTS.intervalSeconds, 300);
  assert.equal(FASTPATH_DEFAULTS.cooldownSeconds, 900);
  const p = validateRunTurnParams({
    agent: 'owner-persona',
    cardId: 'C01',
    boardId: 'b1',
    rule: 'MENTION',
    message: 'x',
    timeoutSeconds: 300,
    tools: ['planka_get_card'],
    model: 'litellm/default',
    correlationId: 'sweep:canary:C01:1',
  });
  assert.equal(p.rule, 'MENTION');
  assert.throws(
    () => validateRunTurnParams({ ...p, rule: 'NUDGE' }),
    (e) => e.status === 400,
  );
});

test('classifyComments: new mention -> MENTION for the mentioned persona; new REPORT/REVIEW by someone else -> REPORT for the owner; human comment -> HUMAN_COMMENT for the owner; no change -> nothing', () => {
  const ctx = { cursorAt: m(30), owner: 'owner-persona', agents: AGENTS };
  const c = card({ id: 'C01' });
  const mention = classifyComments(
    c,
    [cm({ id: 'k1', by: 'casey', text: 'please look @sophia_marketing', at: m(5) })],
    ctx,
  );
  assert.equal(mention.length, 1);
  assert.deepEqual(
    {
      rule: mention[0].rule,
      target: mention[0].target,
      by: mention[0].by,
      commentId: mention[0].commentId,
      cardId: mention[0].cardId,
    },
    { rule: 'MENTION', target: 'sophia-marketing', by: 'casey', commentId: 'k1', cardId: 'C01' },
  );
  const report = classifyComments(
    c,
    [
      cm({
        id: 'k2',
        by: 'coding_agent',
        text: '## REPORT qa\nPR opened',
        shape: 'REPORT',
        kind: 'qa',
        at: m(4),
      }),
    ],
    ctx,
  );
  assert.deepEqual([report[0].rule, report[0].target], ['REPORT', 'owner-persona']);
  const review = classifyComments(
    c,
    [
      cm({
        id: 'k3',
        by: 'sophia_marketing',
        text: '## REVIEW changes\nfix the title',
        shape: 'REVIEW',
        kind: 'changes',
        at: m(4),
      }),
    ],
    ctx,
  );
  assert.deepEqual(
    [review[0].rule, review[0].target],
    ['REPORT', 'owner-persona'],
    'a REVIEW is a report to the owner',
  );
  const human = classifyComments(
    c,
    [cm({ id: 'k4', by: 'casey', text: 'approved, go ahead', at: m(3) })],
    ctx,
  );
  assert.deepEqual([human[0].rule, human[0].target], ['HUMAN_COMMENT', 'owner-persona']);
  assert.deepEqual(
    classifyComments(c, [cm({ id: 'k0', by: 'casey', text: 'old', at: m(45) })], ctx),
    [],
    'nothing newer than the cursor',
  );
  assert.deepEqual(
    classifyComments(c, [cm({ id: 'k5', by: 'casey', text: 'same id as the cursor', at: m(30) })], {
      ...ctx,
      cursorId: 'k5',
    }),
    [],
    'the cursor comment itself',
  );
});

test('classifyComments: queued and running coding-agent progress does not wake; a terminal report and a non-progress report still do', () => {
  const ctx = { cursorAt: m(30), owner: 'owner-persona', agents: AGENTS };
  const c = card({ id: 'C01' });
  const runner = {
    id: 'a7584750-1111-4222-8333-555555555555',
    repo: 'example-org/example-repo',
    branch: 'card/7-akaunting',
    base: 'main',
    title: 'Akaunting full-control change',
    requester: 'hub',
  };
  const at = { now: () => NOW };
  const progress = (state) => renderRunnerReport(runner, state, {}, at);
  for (const state of ['queued', 'running']) {
    const text = progress(state);
    assert.equal(codingAgentProgress({ shape: 'REPORT', kind: 'coding-agent', text }), true);
    assert.deepEqual(
      classifyComments(
        c,
        [
          cm({
            id: `p-${state}`,
            by: 'coding-agent',
            text,
            shape: 'REPORT',
            kind: 'coding-agent',
            at: m(5),
          }),
        ],
        ctx,
      ),
      [],
    );
    assert.deepEqual(
      classifyComments(
        c,
        [
          cm({
            id: `h-${state}`,
            by: 'casey',
            text,
            shape: 'REPORT',
            kind: 'coding-agent',
            at: m(5),
          }),
        ],
        ctx,
      ),
      [],
      'a progress comment is not a human comment either',
    );
  }
  const failedText = renderRunnerReport(
    runner,
    'failed',
    {
      error:
        'diff outside the allowed paths (OWNS / repo policy), checkout reverted: services/control-api/openapi.yaml',
    },
    at,
  );
  const failed = classifyComments(
    c,
    [
      cm({
        id: 'p-failed',
        by: 'coding-agent',
        text: failedText,
        shape: 'REPORT',
        kind: 'coding-agent',
        at: m(4),
      }),
    ],
    ctx,
  );
  assert.deepEqual([failed[0].rule, failed[0].target], ['REPORT', 'owner-persona']);
  const doneText = renderRunnerReport(
    runner,
    'succeeded',
    {
      pr: { url: 'https://github.com/example-org/example-repo/pull/1', number: 1, sha: 'abc1234' },
    },
    at,
  );
  const done = classifyComments(
    c,
    [
      cm({
        id: 'p-ok',
        by: 'coding-agent',
        text: doneText,
        shape: 'REPORT',
        kind: 'coding-agent',
        at: m(3),
      }),
    ],
    ctx,
  );
  assert.deepEqual([done[0].rule, done[0].target], ['REPORT', 'owner-persona']);
  const note = renderRunnerNote(
    { ...runner, status: 'running' },
    { ageSeconds: 600, now: () => NOW },
  );
  assert.match(note, /^## SWEEP RUNNER/);
  assert.doesNotMatch(note, /## REPORT/);
  assert.deepEqual(
    classifyComments(
      c,
      [cm({ id: 'p-note', by: 'casey', text: note, shape: 'SWEEP', kind: 'RUNNER', at: m(2) })],
      ctx,
    ),
    [],
  );
});

test("classifyComments: the owner's own comment, a SWEEP comment and a mention of a human wake nobody; an owner mentioning another persona wakes that persona; a report by the owner is not a report to the owner", () => {
  const ctx = { cursorAt: m(30), owner: 'owner-persona', agents: AGENTS };
  const c = card({ id: 'C01' });
  assert.deepEqual(
    classifyComments(
      c,
      [
        cm({
          id: 'k1',
          by: 'owner_persona',
          text: '## REPORT progress\nhalf done',
          shape: 'REPORT',
          kind: 'progress',
          at: m(5),
        }),
      ],
      ctx,
    ),
    [],
  );
  assert.deepEqual(
    classifyComments(
      c,
      [
        cm({
          id: 'k2',
          by: 'canary_api',
          text: '## SWEEP NO_REPORT\nstalled',
          shape: 'SWEEP',
          kind: 'NO_REPORT',
          at: m(5),
        }),
      ],
      ctx,
    ),
    [],
    'the sweep is not activity',
  );
  assert.deepEqual(
    classifyComments(
      c,
      [cm({ id: 'k3', by: 'sophia_marketing', text: '@casey can you approve?', at: m(5) })],
      ctx,
    ),
    [],
    'a persona mentioning a human is the mail hand-off (C14), not a wake',
  );
  const cross = classifyComments(
    c,
    [cm({ id: 'k4', by: 'owner_persona', text: '@sophia_marketing your turn', at: m(5) })],
    ctx,
  );
  assert.deepEqual([cross[0].rule, cross[0].target], ['MENTION', 'sophia-marketing']);
  const humanMention = classifyComments(
    c,
    [cm({ id: 'k5', by: 'casey', text: '@sophia_marketing and @owner_persona both', at: m(5) })],
    ctx,
  );
  assert.deepEqual(
    humanMention.map((e) => [e.rule, e.target]).sort(),
    [
      ['MENTION', 'owner-persona'],
      ['MENTION', 'sophia-marketing'],
    ],
    'every mentioned persona gets an event; the human comment itself is folded into the mentions',
  );
  const selfMention = classifyComments(
    c,
    [cm({ id: 'k6', by: 'casey', text: 'thanks @casey', at: m(5) })],
    ctx,
  );
  assert.deepEqual(
    [selfMention[0].rule, selfMention[0].target],
    ['HUMAN_COMMENT', 'owner-persona'],
    'a human comment mentioning only humans wakes the owner',
  );
});

test('classifyComments: the hub chief-of-staff account is main; an unmapped mention is a reason and does not replace the owner wake', () => {
  const aliases = aliasesForTenant('hub');
  const ctx = { cursorAt: m(30), owner: 'main', agents: ['sophia-marketing'], aliases };
  const c = card({ id: 'VIS-IMG-01', assignees: ['Carlos Hub Admin'] });
  assert.deepEqual(
    classifyComments(c, [cm({ id: 'k1', by: 'Carlos Hub Admin', text: 'on it', at: m(5) })], ctx),
    [],
    'the chief commenting is the persona, not a human',
  );
  const human = classifyComments(
    c,
    [cm({ id: 'k2', by: 'casey', text: 'ship it', at: m(5) })],
    ctx,
  );
  assert.deepEqual(
    [human[0].rule, human[0].target, human[0].by],
    ['HUMAN_COMMENT', 'main', 'casey'],
  );
  const mention = classifyComments(
    c,
    [cm({ id: 'k3', by: 'sophia_marketing', text: '@carlos the image is stuck', at: m(5) })],
    ctx,
  );
  assert.deepEqual([mention[0].rule, mention[0].target], ['MENTION', 'main']);
  const markup = classifyComments(
    c,
    [cm({ id: 'k4', by: 'sophia_marketing', text: 'see @[Carlos Hub Admin](u-carlos)', at: m(5) })],
    ctx,
  );
  assert.deepEqual([markup[0].rule, markup[0].target], ['MENTION', 'main']);
  const admin = classifyComments(
    c,
    [cm({ id: 'k8', by: 'owner_persona', text: '@carlos-admin', at: m(5) })],
    ctx,
  );
  assert.deepEqual([admin[0].rule, admin[0].target], ['MENTION', 'main']);
  const handle = classifyComments(
    c,
    [cm({ id: 'k9', by: 'casey', text: '@hub-ops status', at: m(5) })],
    ctx,
  );
  assert.deepEqual([handle[0].rule, handle[0].target], ['MENTION', 'main']);
  const opsName = classifyComments(
    card({ id: 'VIS-IMG-02', assignees: ['Hub Ops'] }),
    [cm({ id: 'k10', by: 'Hub Ops', text: 'on it', at: m(5) })],
    ctx,
  );
  assert.deepEqual(opsName, [], 'Hub Ops commenting is the same persona');
  const spokeDoor = classifyComments(
    card({ id: 'SP-1', assignees: ['owner_persona'] }),
    [cm({ id: 'k11', by: 'casey', text: '@antonio-admin', at: m(5) })],
    {
      cursorAt: m(30),
      owner: 'owner-persona',
      agents: AGENTS,
      aliases: aliasesForTenant('brightwire'),
    },
  );
  assert.deepEqual([spokeDoor[0].rule, spokeDoor[0].target], ['MENTION', 'main']);
  const dropped = [];
  const mixed = classifyComments(
    c,
    [cm({ id: 'k5', by: 'casey', text: 'ask @nobody', at: m(5) })],
    { ...ctx, dropped },
  );
  assert.deepEqual(
    [mixed[0].rule, mixed[0].target],
    ['HUMAN_COMMENT', 'main'],
    'an unmapped mention does not eat the owner wake',
  );
  assert.equal(dropped[0].reason, 'unmapped-persona');
  assert.match(dropped[0].detail, /@nobody is not a board persona/);
  const noOwner = [];
  const orphan = classifyComments(c, [cm({ id: 'k6', by: 'casey', text: 'hello', at: m(5) })], {
    cursorAt: m(30),
    owner: null,
    agents: [],
    aliases: {},
    dropped: noOwner,
  });
  assert.deepEqual(orphan, []);
  assert.equal(noOwner[0].reason, 'unmapped-owner');
  assert.match(noOwner[0].detail, /casey/);
  assert.deepEqual(
    classifyComments(c, [cm({ id: 'k7', by: 'sophia_marketing', text: '@carlos', at: m(5) })], {
      cursorAt: m(30),
      owner: 'owner-persona',
      agents: AGENTS,
      aliases: aliasesForTenant('canary'),
    }),
    [],
    'a spoke does not treat @carlos as main',
  );
});

test('classifyComments: an assistant-owned card routes REPORT and a stall SWEEP to hub-admin-assistant, and a human author does not turn the report into HUMAN_COMMENT', () => {
  const c = card({ id: 'C09' });
  c.state = { ...c.state, owner_type: 'assistant' };
  assert.equal(assistantOwned(c), true);
  const ctx = { cursorAt: m(30), owner: 'owner-persona', agents: AGENTS };
  const humanReport = classifyComments(
    c,
    [
      cm({
        id: 'k1',
        by: 'casey',
        text: '## REPORT claude-code\nPR opened',
        shape: 'REPORT',
        kind: 'claude-code',
        at: m(5),
      }),
    ],
    ctx,
  );
  assert.equal(humanReport.length, 1);
  assert.deepEqual(
    {
      rule: humanReport[0].rule,
      target: humanReport[0].target,
      via: humanReport[0].via,
      reason: humanReport[0].reason,
    },
    { rule: 'REPORT', target: 'hub-admin-assistant', via: 'mention', reason: 'REPORT' },
  );
  const stall = classifyComments(
    c,
    [
      cm({
        id: 'k2',
        by: 'canary_api',
        text: '## SWEEP NO_REPORT\nstalled',
        shape: 'SWEEP',
        kind: 'NO_REPORT',
        at: m(4),
      }),
    ],
    ctx,
  );
  assert.deepEqual(
    stall,
    [],
    'SWEEP bookkeeping never loops through fastpath; sweep routes directly',
  );
  assert.equal(
    classifyComments(
      c,
      [
        cm({
          id: 'k3',
          by: 'canary_api',
          text: '## SWEEP HUMAN_NO_MENTION\n',
          shape: 'SWEEP',
          kind: 'HUMAN_NO_MENTION',
          at: m(4),
        }),
      ],
      ctx,
    ).length,
    0,
    'human-only is not the stale flag',
  );
  const persona = card({ id: 'C01' });
  assert.equal(
    classifyComments(
      persona,
      [
        cm({
          id: 'k4',
          by: 'canary_api',
          text: '## SWEEP NO_REPORT\nstalled',
          shape: 'SWEEP',
          kind: 'NO_REPORT',
          at: m(4),
        }),
      ],
      ctx,
    ).length,
    0,
    'a persona card still ignores SWEEP',
  );
  assert.ok(STALL_SWEEP_KINDS.includes('QA_WAIT'));
  assert.deepEqual(
    [...STALL_SWEEP_KINDS],
    [
      'NO_REPORT',
      'STOPPED_NO_REPORT',
      'OVERDUE',
      'CODER_FAILED',
      'QUESTION_WAIT',
      'QA_WAIT',
      'REVIEW_WAIT',
      'NEAR_DONE',
    ],
    'a posted ## SWEEP REVIEW_WAIT is an assistant stale wake, and OVERDUE stays a stall kind',
  );
});

test("classifyComments: a timed-out or failed ## REPORT coding-agent after another runner's succeeded pull request wakes nobody; a timeout with no prior success still wakes the owner", () => {
  const SHA = 'a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0';
  const ctx = { cursorAt: m(50), owner: 'owner-persona', agents: AGENTS };
  const c = card({ id: 'C01' });
  const succeeded = cm({
    id: 'k1',
    by: 'coding-agent',
    text: `## REPORT coding-agent\nrunner: r-good-11111111\nstate: **succeeded**\npr.url: https://github.com/org/repo/pull/8\npr.number: 8\npr.sha: ${SHA}`,
    shape: 'REPORT',
    kind: 'coding-agent',
    at: m(60),
  });
  const dup = cm({
    id: 'k2',
    by: 'coding-agent',
    text: '## REPORT coding-agent\nrunner: r-dupe-22222222\nstate: **timed-out**\nerror_class: no result within timeout',
    shape: 'REPORT',
    kind: 'coding-agent',
    at: m(5),
  });
  const dropped = [];
  assert.deepEqual(
    classifyComments(c, [succeeded, dup], { ...ctx, dropped }),
    [],
    'the duplicate timeout did not move the pull-request head',
  );
  assert.equal(dropped[0].reason, 'duplicate-terminal-report');
  assert.equal(dropped[0].cardId, 'C01');
  const solo = classifyComments(c, [dup], ctx);
  assert.deepEqual(
    [solo[0].rule, solo[0].target],
    ['REPORT', 'owner-persona'],
    'a timeout with no prior success still wakes',
  );
  const same = cm({
    id: 'k3',
    by: 'coding-agent',
    text: '## REPORT coding-agent\nrunner: r-good-11111111\nstate: **timed-out**\nerror_class: no result within timeout',
    shape: 'REPORT',
    kind: 'coding-agent',
    at: m(5),
  });
  assert.equal(
    classifyComments(c, [succeeded, same], ctx).length,
    1,
    'the succeeded runner timing out later still wakes',
  );
  const noSha = cm({
    id: 'k4',
    by: 'coding-agent',
    text: '## REPORT coding-agent\nrunner: r-good-11111111\nstate: **succeeded**\npr.url: https://github.com/org/repo/pull/8',
    shape: 'REPORT',
    kind: 'coding-agent',
    at: m(60),
  });
  assert.equal(
    classifyComments(c, [noSha, dup], ctx).length,
    1,
    'a prior success without a pull-request SHA still wakes',
  );
  const failed = cm({
    id: 'k5',
    by: 'coding-agent',
    text: '## REPORT coding-agent\nrunner: r-dupe-22222222\nstate: **failed**\nerror: boom',
    shape: 'REPORT',
    kind: 'coding-agent',
    at: m(4),
  });
  assert.deepEqual(
    classifyComments(c, [succeeded, failed], ctx),
    [],
    'a failed report by a different runner is quiet the same way',
  );
  // An assistant-owned card: the duplicate is quiet there too.
  const assistant = card({ id: 'C09' });
  assistant.state = { ...assistant.state, owner_type: 'assistant' };
  assert.deepEqual(classifyComments(assistant, [succeeded, dup], ctx), []);
  const wake = classifyComments(assistant, [dup], ctx);
  assert.equal(wake.length, 1, 'with no prior success the assistant card still routes the report');
  assert.equal(wake[0].target, 'hub-admin-assistant');
});

test('coalesceEvents: one wake per card, the strongest rule wins (MENTION > HUMAN_COMMENT > REPORT), the latest time and the merged count are kept; different cards stay apart', () => {
  const ev = (rule, cardId, target, at, id) => ({
    rule,
    cardId,
    target,
    at,
    by: 'x',
    commentId: id,
    detail: `${rule} ${id}`,
  });
  const out = coalesceEvents([
    ev('REPORT', 'C01', 'owner-persona', m(9), 'a'),
    ev('HUMAN_COMMENT', 'C01', 'owner-persona', m(8), 'b'),
    ev('MENTION', 'C01', 'sophia-marketing', m(7), 'c'),
    ev('REPORT', 'C02', 'owner-persona', m(6), 'd'),
    ev('HUMAN_COMMENT', 'C02', 'owner-persona', m(5), 'e'),
  ]);
  assert.equal(out.length, 2);
  const c01 = out.find((w) => w.cardId === 'C01');
  assert.deepEqual(
    { rule: c01.rule, target: c01.target, merged: c01.merged, at: c01.at },
    { rule: 'MENTION', target: 'sophia-marketing', merged: 3, at: m(7) },
  );
  const c02 = out.find((w) => w.cardId === 'C02');
  assert.deepEqual(
    { rule: c02.rule, target: c02.target, merged: c02.merged },
    { rule: 'HUMAN_COMMENT', target: 'owner-persona', merged: 2 },
  );
  assert.deepEqual(coalesceEvents([]), []);
});

// ---------------------------------------------------------------------------
// Integration: fake governed gateway (boards, comments, writes recorded), fake directives, MemPool.
const { privateKey } = generateKeyPairSync('ed25519');
const signer = new TenantJwtSigner({
  privateKeyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }),
  ttlSeconds: 600,
});

function makeBoard(
  cards,
  { owner = 'owner_persona', epic = true, name = 'Runway', status = 'executing' } = {},
) {
  const epicCard = {
    id: 'EPIC',
    name: 'EPIC — Runway',
    list: 'Backlog',
    listId: 'l-0',
    assignees: [],
    lastComment: null,
    state: { card: 'EPIC', status, owner, human: 'casey', reviewer: 'sophia_marketing' },
  };
  return {
    board: { id: 'b1', name, projectId: 'p1' },
    lists: [
      { id: 'l-0', name: 'Backlog', cards: 1 },
      { id: 'l-1', name: 'In Progress', cards: 1 },
      { id: 'l-5', name: 'Human Review', cards: 1 },
    ],
    epic: epic ? epicCard : null,
    cards: epic ? [epicCard, ...cards] : [...cards],
    generatedAt: new Date(NOW).toISOString(),
  };
}

function fakeGateway(state) {
  const calls = [];
  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw);
    const name = body.params?.name;
    const args = body.params?.arguments || {};
    calls.push({ name, args, token: (req.headers.authorization || '').replace(/^Bearer /, '') });
    let out;
    switch (name) {
      case 'planka_list_projects':
        out = { items: [{ id: 'p1', name: 'Runway', isHidden: false }] };
        break;
      case 'planka_list_boards':
        out = { projectId: 'p1', boards: [{ id: 'b1', name: 'Runway', projectId: 'p1' }] };
        break;
      case 'planka_board_summary':
        out = state.board();
        break;
      case 'planka_list_comments':
        out = {
          cardId: args.cardId,
          comments: (state.comments[args.cardId] || []).slice(-(args.limit || 10)),
        };
        break;
      case 'planka_create_comment':
        state.written.push({ cardId: args.cardId, text: args.text });
        out = { item: { id: `cm-${state.written.length}`, cardId: args.cardId } };
        break;
      case 'planka_get_card':
        out = {
          item: {
            id: args.cardId,
            // biome-ignore lint/complexity/useOptionalChain: rewrite can change short-circuit behavior
            description: (state.descriptions && state.descriptions[args.cardId]) || '',
          },
        };
        break;
      default:
        out = null;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        jsonrpc: '2.0',
        id: body.id,
        result: { content: [{ type: 'text', text: JSON.stringify(out) }] },
      }),
    );
  });
  return {
    server,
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

class FakeDirectives {
  constructor() {
    this.created = [];
    this.inflight = [];
  }
  async create(slug, input, principal) {
    validateDirectiveInput(input);
    const d = {
      id: `dir-${this.created.length + 1}`,
      slug,
      ...input,
      requester: principal.requester,
      status: 'queued',
    };
    this.created.push({ slug, input, principal, d });
    return d;
  }
  async list(slug, { status } = {}) {
    return [...this.inflight, ...this.created.map((c) => c.d)].filter(
      (d) => d.slug === slug && (!status || d.status === status),
    );
  }
}

function last(cards, comments) {
  // board_summary's lastComment view of the comments store
  return cards.map((c) => {
    const cs = comments[c.id] || [];
    const l = cs[cs.length - 1];
    return {
      ...c,
      lastComment: l ? { shape: l.shape, kind: l.kind, by: l.by, at: l.createdAt } : null,
    };
  });
}

function build({
  url,
  mode = 'act',
  directives = new FakeDirectives(),
  pool = null,
  tokens = [],
  audit = new FakeAudit(),
  now = () => NOW,
  cooldownSeconds = 900,
  slug = 'canary',
  personaAliases = {},
  hubSlug = 'hub',
  mentionQueue = null,
  assistantRoute = 'off',
}) {
  const memPool = pool || new MemPool({ project_fastpath: [], tokens });
  const fp = new FastPath({
    pool: memPool,
    audit,
    tenantJwt: signer,
    gatewayUrl: url,
    directives,
    now,
    config: {
      intervalSeconds: 300,
      cooldownSeconds,
      mode,
      hubSlug,
      assistantRoute,
      tenants: parseSweepTenants(JSON.stringify({ [slug]: { enabled: true, mode } })),
      personaAliases,
      turn: {
        timeoutSeconds: 300,
        model: 'litellm/default',
        tools: [
          'planka_get_card',
          'planka_list_comments',
          'planka_create_comment',
          'planka_move_card',
        ],
        maxPerRun: 5,
      },
    },
  });
  fp.mentionQueue = mentionQueue;
  return { fp, pool: memPool, audit, directives };
}

// The hub's routable agents (fail-closed routing): unrevoked `hub-agent` token rows, the roster
// `Conversations.knownHubPersonas()` reads. A revoked row never makes an agent routable.
const hubAgentToken = (slug, persona, { revoked = false } = {}) => ({
  kind: 'hub-agent',
  slug,
  persona,
  revoked_at: revoked ? '2026-11-01T00:00:00Z' : null,
});

test('fast path run: the first sighting only baselines cursors (no wake); a new human comment on a Human Review card then wakes the owner with one run-turn, a timestamped ## SWEEP comment, audit fastpath.run, zero model calls; an unchanged board does nothing', async () => {
  const comments = {
    C04: [
      cm({
        id: 'k0',
        cardId: 'C04',
        by: 'owner_persona',
        text: '## DECISION NEEDED\n@casey publish?',
        shape: 'DECISION NEEDED',
        at: m(120),
      }),
    ],
  };
  const cards = [card({ id: 'C01' }), card({ id: 'C04', list: 'Human Review' })];
  const state = { comments, written: [], board: () => makeBoard(last(cards, comments)) };
  const gw = fakeGateway(state);
  const url = await gw.start();
  try {
    let t = NOW;
    const { fp, pool, audit, directives } = build({ url, now: () => t });
    assert.equal(fp.enabled, true);
    const first = await fp.runTenant('canary');
    assert.equal(first.counts.wakes, 0, 'baseline run wakes nobody');
    assert.equal(first.counts.events, 0);
    assert.equal(first.counts.cards, 3);
    assert.ok(
      !gw.calls.some((c) => c.name === 'planka_list_comments'),
      'a baseline never fetches comments',
    );
    assert.equal(
      pool.tables.project_fastpath.filter((r) => r.slug === 'canary').length,
      3,
      'one cursor per card incl. the EPIC',
    );
    for (const c of gw.calls)
      assert.equal(verifyTenantJwt(c.token, signer.publicKeyPem).slug, 'canary');
    assert.equal(
      audit.events.filter((e) => e.event === 'fastpath.run').length,
      0,
      'quiet ticks are not audited',
    );
    // Casey answers on the Human Review card.
    t = NOW + 3 * 60_000;
    comments.C04.push(
      cm({
        id: 'k1',
        cardId: 'C04',
        by: 'casey',
        text: 'yes, publish it',
        at: new Date(t - 60_000).toISOString(),
      }),
    );
    const before = gw.calls.length;
    const second = await fp.runTenant('canary');
    assert.equal(second.counts.events, 1);
    assert.equal(second.counts.wakes, 1);
    assert.equal(second.counts.modelCalls, 0);
    const fetched = gw.calls
      .slice(before)
      .filter((c) => c.name === 'planka_list_comments')
      .map((c) => c.args.cardId);
    assert.deepEqual(fetched, ['C04'], 'comments fetched for the changed card only');
    assert.equal(directives.created.length, 1);
    const p = directives.created[0].input.params;
    assert.equal(directives.created[0].input.type, 'run-turn');
    assert.equal(directives.created[0].input.ticket, 'C04');
    assert.equal(directives.created[0].principal.requester, 'control-api');
    assert.deepEqual(
      {
        agent: p.agent,
        cardId: p.cardId,
        boardId: p.boardId,
        rule: p.rule,
        model: p.model,
        timeoutSeconds: p.timeoutSeconds,
      },
      {
        agent: 'owner-persona',
        cardId: 'C04',
        boardId: 'b1',
        rule: 'HUMAN_COMMENT',
        model: 'litellm/default',
        timeoutSeconds: 300,
      },
    );
    assert.match(p.correlationId, /^sweep:canary:C04:\d+$/);
    assert.match(p.message, /## SWEEP HUMAN_COMMENT/);
    assert.match(p.message, /casey/);
    assert.match(p.message, new RegExp(`bw_correlation_id: ${p.correlationId}`));
    assert.doesNotMatch(
      p.message,
      /yes, publish it/,
      'the comment text never travels in the directive',
    );
    assert.equal(state.written.length, 1, 'one ## SWEEP comment');
    assert.equal(state.written[0].cardId, 'C04');
    assert.match(state.written[0].text, /^## SWEEP HUMAN_COMMENT/);
    assert.match(
      state.written[0].text,
      new RegExp(new Date(t - 60_000).toISOString().replace(/\./g, '\\.')),
      'event timestamp',
    );
    assert.match(
      state.written[0].text,
      new RegExp(new Date(t).toISOString().replace(/\./g, '\\.')),
      'wake timestamp',
    );
    assert.match(state.written[0].text, /owner-persona/);
    assert.match(state.written[0].text, /dir-1/);
    assert.match(state.written[0].text, /no model was called/);
    const run = audit.events.find((e) => e.event === 'fastpath.run');
    assert.equal(run.slug, 'canary');
    assert.equal(run.actor, 'control-api');
    assert.deepEqual(
      {
        events: run.data.counts.events,
        wakes: run.data.counts.wakes,
        modelCalls: run.data.counts.modelCalls,
        trigger: run.data.trigger,
      },
      { events: 1, wakes: 1, modelCalls: 0, trigger: 'schedule' },
    );
    const cur = pool.tables.project_fastpath.find((r) => r.card_id === 'C04');
    assert.equal(cur.last_comment_id, 'k1');
    assert.ok(cur.last_wake_at, 'wake recorded on the cursor');
    // Nothing new: no fetch, no wake, no write (the SWEEP comment we wrote is not in the fake store; the summary is unchanged).
    t += 5 * 60_000;
    const before3 = gw.calls.length;
    const third = await fp.runTenant('canary');
    assert.equal(third.counts.events, 0);
    assert.equal(third.counts.wakes, 0);
    assert.ok(!gw.calls.slice(before3).some((c) => c.name === 'planka_list_comments'));
    assert.equal(directives.created.length, 1);
    assert.equal(state.written.length, 1);
  } finally {
    gw.stop();
  }
});

test('coalescing and bounds: several new comments on one card make one wake; a mention wins over the owner wake; a card with a run-turn in flight or inside the cooldown is suppressed (cursor still advances); wakes per run are capped', async () => {
  const comments = { C01: [], C02: [], C03: [] };
  const cards = [card({ id: 'C01' }), card({ id: 'C02' }), card({ id: 'C03' })];
  const state = { comments, written: [], board: () => makeBoard(last(cards, comments)) };
  const gw = fakeGateway(state);
  const url = await gw.start();
  try {
    let t = NOW;
    const directives = new FakeDirectives();
    const { fp, pool, audit } = build({ url, now: () => t, directives });
    fp.cfg.turn.maxPerRun = 2;
    await fp.runTenant('canary'); // baseline
    t += 60_000;
    comments.C01.push(
      cm({
        id: 'a1',
        cardId: 'C01',
        by: 'coding_agent',
        text: '## REPORT qa\nPR up',
        shape: 'REPORT',
        kind: 'qa',
        at: new Date(t - 40_000).toISOString(),
      }),
    );
    comments.C01.push(
      cm({
        id: 'a2',
        cardId: 'C01',
        by: 'casey',
        text: 'looks good @sophia_marketing review please',
        at: new Date(t - 30_000).toISOString(),
      }),
    );
    comments.C01.push(
      cm({
        id: 'a3',
        cardId: 'C01',
        by: 'casey',
        text: 'also fix the title',
        at: new Date(t - 20_000).toISOString(),
      }),
    );
    comments.C02.push(
      cm({
        id: 'b1',
        cardId: 'C02',
        by: 'casey',
        text: 'ping',
        at: new Date(t - 20_000).toISOString(),
      }),
    );
    comments.C03.push(
      cm({
        id: 'c1',
        cardId: 'C03',
        by: 'casey',
        text: 'ping',
        at: new Date(t - 20_000).toISOString(),
      }),
    );
    directives.inflight.push({
      id: 'dir-old',
      slug: 'canary',
      type: 'run-turn',
      status: 'dispatched',
      ticket: 'C02',
      params: { cardId: 'C02', agent: 'owner-persona' },
    });
    const out = await fp.runTenant('canary');
    assert.equal(out.counts.events, 5);
    assert.equal(out.counts.wakes, 2, 'C01 (coalesced) and C03; C02 is in flight');
    assert.equal(out.counts.suppressed, 1);
    const c01 = directives.created.find((d) => d.input.params.cardId === 'C01');
    assert.equal(
      c01.input.params.agent,
      'sophia-marketing',
      'the mentioned persona takes the turn',
    );
    assert.equal(c01.input.params.rule, 'MENTION');
    assert.match(c01.input.params.message, /3 event/);
    assert.ok(!directives.created.some((d) => d.input.params.cardId === 'C02'));
    assert.deepEqual(out.boards[0].wakes.find((w) => w.cardId === 'C02').suppressed, 'in-flight');
    const inflightAudit = audit.events.find((e) => e.event === 'fastpath.run');
    assert.ok(
      inflightAudit.data.suppressions.some(
        (s) => s.reason === 'in-flight' && s.cardId === 'C02' && s.target === 'owner-persona',
      ),
      inflightAudit.data.suppressions,
    );
    assert.equal(
      pool.tables.project_fastpath.find((r) => r.card_id === 'C02').last_comment_id,
      'b1',
      'cursor advanced even when suppressed',
    );
    assert.equal(
      state.written.filter((w) => w.cardId === 'C02').length,
      0,
      'no comment for a suppressed wake',
    );
    // Cooldown: another human comment on C01 two minutes later is consumed but wakes nobody.
    t += 2 * 60_000;
    comments.C01.push(
      cm({
        id: 'a4',
        cardId: 'C01',
        by: 'casey',
        text: 'one more thing',
        at: new Date(t - 10_000).toISOString(),
      }),
    );
    directives.created.length = 0;
    const cool = await fp.runTenant('canary');
    assert.equal(cool.counts.events, 1);
    assert.equal(cool.counts.wakes, 0);
    assert.equal(cool.boards[0].wakes[0].suppressed, 'cooldown');
    assert.ok(
      audit.events
        .at(-1)
        .data.suppressions.some((s) => s.reason === 'cooldown' && s.cardId === 'C01'),
    );
    assert.equal(
      pool.tables.project_fastpath.find((r) => r.card_id === 'C01').last_comment_id,
      'a4',
    );
    // Cap: after the cooldown, three cards with events but maxPerRun 2 -> two wakes, one capped.
    t += 20 * 60_000;
    directives.inflight.length = 0;
    for (const id of ['C01', 'C02', 'C03'])
      comments[id].push(
        cm({
          id: `${id}-z`,
          cardId: id,
          by: 'casey',
          text: 'go',
          at: new Date(t - 5_000).toISOString(),
        }),
      );
    const capped = await fp.runTenant('canary');
    assert.equal(capped.counts.wakes, 2);
    assert.equal(capped.boards[0].wakes.filter((w) => w.suppressed === 'cap').length, 1);
    assert.ok(audit.events.at(-1).data.suppressions.some((s) => s.reason === 'cap'));
  } finally {
    gw.stop();
  }
});

test('report mode detects and persists but writes nothing and issues no turn; comment mode writes the ## SWEEP comment without a turn; unknown tenants and a missing signing key are inert', async () => {
  for (const mode of ['report', 'comment']) {
    const comments = { C01: [] };
    const cards = [card({ id: 'C01' })];
    const state = { comments, written: [], board: () => makeBoard(last(cards, comments)) };
    const gw = fakeGateway(state);
    const url = await gw.start();
    try {
      let t = NOW;
      const { fp, directives, audit } = build({ url, mode, now: () => t });
      await fp.runTenant('canary');
      t += 60_000;
      comments.C01.push(
        cm({
          id: 'x1',
          cardId: 'C01',
          by: 'casey',
          text: 'hello',
          at: new Date(t - 5_000).toISOString(),
        }),
      );
      const out = await fp.runTenant('canary');
      assert.equal(out.counts.events, 1, mode);
      assert.equal(out.counts.wakes, 0, `${mode}: no turn`);
      assert.equal(directives.created.length, 0);
      assert.equal(state.written.length, mode === 'comment' ? 1 : 0, mode);
      assert.equal(audit.events.filter((e) => e.event === 'fastpath.run').length, 1);
      await assert.rejects(fp.runTenant('nobody'), (e) => e.status === 404);
    } finally {
      gw.stop();
    }
  }
  const off = new FastPath({
    pool: new MemPool(),
    audit: new FakeAudit(),
    tenantJwt: null,
    gatewayUrl: 'http://x',
    config: { tenants: parseSweepTenants('{"canary":{"enabled":true}}') },
  });
  assert.equal(off.enabled, false);
  await assert.rejects(off.runTenant('canary'), (e) => e.status === 503);
});

test('hub chief-of-staff: a human comment on a card owned by Carlos Hub Admin wakes main, and @carlos from another persona wakes main', async () => {
  const comments = { C01: [], C02: [] };
  const cards = [
    card({ id: 'C01', assignees: ['Carlos Hub Admin'] }),
    card({ id: 'C02', assignees: ['sophia_marketing'] }),
  ];
  const state = { comments, written: [], board: () => makeBoard(last(cards, comments)) };
  const gw = fakeGateway(state);
  const url = await gw.start();
  try {
    let t = NOW;
    const { fp, directives, audit } = build({
      url,
      slug: 'hub',
      personaAliases: { hub: aliasesForTenant('hub') },
      tokens: [hubAgentToken('hub', 'main')],
      now: () => t,
    });
    await fp.runTenant('hub');
    t += 60_000;
    comments.C01.push(
      cm({
        id: 'h1',
        cardId: 'C01',
        by: 'casey',
        text: 'the image is ready',
        at: new Date(t - 30_000).toISOString(),
      }),
    );
    comments.C02.push(
      cm({
        id: 'h2',
        cardId: 'C02',
        by: 'sophia_marketing',
        text: '@carlos this is blocked',
        at: new Date(t - 20_000).toISOString(),
      }),
    );
    const out = await fp.runTenant('hub');
    assert.equal(out.counts.wakes, 2);
    assert.equal(out.counts.modelCalls, 0);
    const agents = directives.created
      .map((d) => [d.input.params.cardId, d.input.params.agent, d.input.params.rule])
      .sort();
    assert.deepEqual(agents, [
      ['C01', 'main', 'HUMAN_COMMENT'],
      ['C02', 'main', 'MENTION'],
    ]);
    assert.match(
      directives.created.find((d) => d.input.params.cardId === 'C01').input.params.message,
      /by casey/,
    );
    assert.equal(audit.events.filter((e) => e.event === 'fastpath.run').length, 1);
    // His own comment is the persona, not a human, and does not wake him.
    t += 60_000;
    comments.C01.push(
      cm({
        id: 'h3',
        cardId: 'C01',
        by: 'Carlos Hub Admin',
        text: 'taking it',
        at: new Date(t - 5_000).toISOString(),
      }),
    );
    const own = await fp.runTenant('hub');
    assert.equal(own.counts.events, 0);
    assert.equal(own.counts.wakes, 0);
    assert.equal(directives.created.length, 2);
  } finally {
    gw.stop();
  }
});

test('fail-closed wake targets: operator-seat and a revoked seat are suppressed before a run-turn exists; main and a minted hub-agent persona still wake', async () => {
  const comments = { C01: [], C02: [], C03: [], C04: [] };
  const cards = [
    card({ id: 'C01', assignees: ['operator_seat'] }),
    card({ id: 'C02', assignees: ['retired_agent'] }),
    card({ id: 'C03', assignees: ['sophia_marketing'] }),
    card({ id: 'C04', assignees: ['main'] }),
  ];
  const state = { comments, written: [], board: () => makeBoard(last(cards, comments)) };
  const gw = fakeGateway(state);
  const url = await gw.start();
  try {
    let t = NOW;
    // The hub's canonical roster: sophia-marketing minted, retired-agent minted but revoked.
    // operator-seat was never minted (ADR-006: the operator seat is attended tooling, not a persona).
    // main is the gateway persona behind the hub tenant key and stays routable with no token row.
    const pool = new MemPool({
      project_fastpath: [],
      tokens: [
        hubAgentToken('hub', 'sophia-marketing'),
        hubAgentToken('hub', 'retired-agent', { revoked: true }),
      ],
    });
    const { fp, directives, audit } = build({
      url,
      pool,
      slug: 'hub',
      personaAliases: { hub: aliasesForTenant('hub') },
      now: () => t,
    });
    await fp.runTenant('hub');
    t += 60_000;
    for (const id of ['C01', 'C02', 'C03', 'C04'])
      comments[id].push(
        cm({
          id: `f-${id}`,
          cardId: id,
          by: 'casey',
          text: 'please look',
          at: new Date(t - 5_000).toISOString(),
        }),
      );
    const out = await fp.runTenant('hub');
    assert.equal(out.counts.events, 4);
    assert.equal(out.counts.wakes, 2, 'only the routable targets wake');
    assert.equal(out.counts.suppressed, 2);
    assert.equal(out.counts.modelCalls, 0);
    const agents = directives.created
      .map((d) => [d.input.params.cardId, d.input.params.agent, d.input.type])
      .sort();
    assert.deepEqual(
      agents,
      [
        ['C03', 'sophia-marketing', 'run-turn'],
        ['C04', 'main', 'run-turn'],
      ],
      'a minted hub agent and main still get their run-turn',
    );
    assert.ok(
      !directives.created.some((d) => ['C01', 'C02'].includes(d.input.params.cardId)),
      'no directive for an unroutable target',
    );
    const wakes = out.boards[0].wakes;
    assert.equal(wakes.find((w) => w.cardId === 'C01').suppressed, 'unknown-agent');
    assert.equal(wakes.find((w) => w.cardId === 'C02').suppressed, 'unknown-agent');
    assert.equal(wakes.find((w) => w.cardId === 'C03').suppressed, null);
    assert.equal(wakes.find((w) => w.cardId === 'C04').suppressed, null);
    const run = audit.events.find((e) => e.event === 'fastpath.run');
    const seat = run.data.suppressions.find((s) => s.target === 'operator-seat');
    assert.equal(seat.reason, 'unknown-agent');
    assert.equal(seat.cardId, 'C01');
    assert.match(seat.detail, /operator-seat is not a routable hub agent/);
    const retired = run.data.suppressions.find((s) => s.target === 'retired-agent');
    assert.equal(retired.reason, 'unknown-agent');
    assert.equal(retired.cardId, 'C02');
    assert.equal(
      state.written.filter((w) => ['C01', 'C02'].includes(w.cardId)).length,
      0,
      'a suppressed wake writes no ## SWEEP comment',
    );
    assert.equal(state.written.length, 2, 'the routable wakes still write theirs');
    for (const id of ['C01', 'C02', 'C03', 'C04']) {
      assert.equal(
        pool.tables.project_fastpath.find((r) => r.card_id === id).last_comment_id,
        `f-${id}`,
        `cursor advanced for ${id} even when suppressed`,
      );
    }
  } finally {
    gw.stop();
  }
});

test('an unreadable hub roster fails the board before cursors advance, and the same comment wakes once the roster is readable', async () => {
  const comments = { C01: [] };
  const cards = [card({ id: 'C01', assignees: ['sophia_marketing'] })];
  const state = { comments, written: [], board: () => makeBoard(last(cards, comments)) };
  const gw = fakeGateway(state);
  const url = await gw.start();
  try {
    let t = NOW;
    const pool = new MemPool({
      project_fastpath: [],
      tokens: [hubAgentToken('hub', 'sophia-marketing')],
    });
    const query = pool.query.bind(pool);
    let rosterDown = false;
    pool.query = (sql, args) => {
      if (rosterDown && /FROM tokens/i.test(String(sql)))
        return Promise.reject(new Error('roster down'));
      return query(sql, args);
    };
    const { fp, directives } = build({
      url,
      pool,
      slug: 'hub',
      personaAliases: { hub: aliasesForTenant('hub') },
      now: () => t,
    });
    await fp.runTenant('hub');
    t += 60_000;
    comments.C01.push(
      cm({
        id: 'f-C01',
        cardId: 'C01',
        by: 'casey',
        text: 'please look',
        at: new Date(t - 5_000).toISOString(),
      }),
    );
    rosterDown = true;
    const failed = await fp.runTenant('hub');
    assert.equal(failed.counts.errors, 1);
    assert.match(failed.boardErrors[0].error, /roster down/);
    assert.equal(directives.created.length, 0, 'an unreadable roster mints no run-turn');
    assert.equal(
      pool.tables.project_fastpath.find((r) => r.card_id === 'C01').last_comment_id,
      null,
      'the cursor stays put so the comment is retried',
    );
    rosterDown = false;
    const retried = await fp.runTenant('hub');
    assert.equal(retried.counts.wakes, 1);
    assert.equal(directives.created.length, 1);
    assert.equal(directives.created[0].input.params.agent, 'sophia-marketing');
    assert.equal(directives.created[0].input.type, 'run-turn');
  } finally {
    gw.stop();
  }
});

test('a display-name owner with no alias falls through to the epic persona; with neither, the audit names unmapped-owner and nothing is thrown', async () => {
  const comments = { C01: [] };
  const cards = [card({ id: 'C01', assignees: ['Carlos Hub Admin'] })];
  const state = { comments, written: [], board: () => makeBoard(last(cards, comments)) };
  const gw = fakeGateway(state);
  const url = await gw.start();
  try {
    let t = NOW;
    const spoke = build({ url, slug: 'canary', now: () => t });
    await spoke.fp.runTenant('canary');
    t += 60_000;
    comments.C01.push(
      cm({
        id: 's1',
        cardId: 'C01',
        by: 'casey',
        text: 'hello',
        at: new Date(t - 5_000).toISOString(),
      }),
    );
    const fell = await spoke.fp.runTenant('canary');
    assert.equal(fell.counts.wakes, 1);
    assert.equal(
      spoke.directives.created[0].input.params.agent,
      'owner-persona',
      'an unmapped display name does not block the epic owner and does not 400',
    );
  } finally {
    gw.stop();
  }
  const comments2 = { C01: [] };
  const cards2 = [card({ id: 'C01', assignees: ['Carlos Hub Admin'] })];
  const state2 = {
    comments: comments2,
    written: [],
    board: () => makeBoard(last(cards2, comments2), { owner: 'Carlos Hub Admin' }),
  };
  const gw2 = fakeGateway(state2);
  const url2 = await gw2.start();
  try {
    let t = NOW;
    const { fp, directives, audit } = build({ url: url2, slug: 'canary', now: () => t });
    await fp.runTenant('canary');
    t += 60_000;
    comments2.C01.push(
      cm({
        id: 'u1',
        cardId: 'C01',
        by: 'casey',
        text: 'still waiting',
        at: new Date(t - 5_000).toISOString(),
      }),
    );
    const out = await fp.runTenant('canary');
    assert.equal(out.counts.events, 0);
    assert.equal(out.counts.wakes, 0);
    assert.equal(directives.created.length, 0);
    const row = audit.events.find((e) => e.event === 'fastpath.run');
    assert.equal(row.data.suppressions[0].reason, 'unmapped-owner');
    assert.equal(row.data.suppressions[0].cardId, 'C01');
    assert.match(row.data.suppressions[0].detail, /casey/);
  } finally {
    gw2.stop();
  }
});

test('a work card whose parent is the placeholder EPIC still wakes the epic owner on a human comment', async () => {
  const vis = card({ id: 'C07', name: 'VIS-IMG-01', list: 'Backlog', assignees: [] });
  vis.state = { card: 'C07', status: 'backlog', parent: 'EPIC' };
  const comments = { C07: [] };
  const cards = [vis];
  const state = { comments, written: [], board: () => makeBoard(last(cards, comments)) };
  const gw = fakeGateway(state);
  const url = await gw.start();
  try {
    let t = NOW;
    const { fp, directives } = build({ url, now: () => t });
    await fp.runTenant('canary');
    t += 60_000;
    comments.C07.push(
      cm({
        id: 'v1',
        cardId: 'C07',
        by: 'casey',
        text: 'please rerun the proof',
        at: new Date(t - 5_000).toISOString(),
      }),
    );
    const out = await fp.runTenant('canary');
    assert.equal(out.counts.wakes, 1);
    assert.equal(directives.created.length, 1);
    assert.deepEqual(
      {
        agent: directives.created[0].input.params.agent,
        cardId: directives.created[0].input.params.cardId,
        rule: directives.created[0].input.params.rule,
      },
      { agent: 'owner-persona', cardId: 'C07', rule: 'HUMAN_COMMENT' },
    );
  } finally {
    gw.stop();
  }
});

test('VIS-IMG-01 with no board epic is skipped, not woken; a comment hook records data.skipped and a schedule tick does not', async () => {
  const vis = card({
    id: '1889744241735763724',
    name: 'VIS-IMG-01',
    list: 'Backlog',
    assignees: ['engineering'],
  });
  vis.state = { card: 'VIS-IMG-01', status: 'backlog', parent: 'EPIC' };
  const comments = {
    '1889744241735763724': [
      cm({
        id: 'c1',
        cardId: '1889744241735763724',
        by: 'casey',
        text: 'Carlos, please rerun the proof',
        at: m(5),
      }),
    ],
  };
  const cards = [vis];
  const state = {
    comments,
    written: [],
    board: () => makeBoard(last(cards, comments), { epic: false, name: 'Hub Operations' }),
  };
  const gw = fakeGateway(state);
  const url = await gw.start();
  try {
    const { fp, directives, audit } = build({ url, now: () => NOW });
    const scheduled = await fp.runTenant('canary');
    assert.equal(scheduled.counts.wakes, 0);
    assert.equal(scheduled.counts.boards, 0);
    assert.equal(scheduled.skipped, undefined, 'a schedule tick does not publish skipped[]');
    assert.equal(directives.created.length, 0);
    assert.equal(
      audit.events.filter((e) => e.event === 'fastpath.run').length,
      0,
      'a schedule tick that only skips stays unaudited',
    );
    assert.ok(
      !gw.calls.some((c) => c.name === 'planka_list_comments'),
      'a skipped board is not classified',
    );

    const hooked = await fp.runTenant('canary', {
      trigger: 'hook:commentCreate',
      focus: '1889744241735763724',
    });
    assert.equal(hooked.counts.wakes, 0);
    assert.equal(directives.created.length, 0);
    assert.deepEqual(hooked.skipped, [
      {
        boardId: 'b1',
        boardName: 'Hub Operations',
        reason: 'noEpic',
        cardId: '1889744241735763724',
      },
    ]);
    const row = audit.events.find((e) => e.event === 'fastpath.run');
    assert.equal(row.data.trigger, 'hook:commentCreate');
    assert.equal(row.data.focus, '1889744241735763724');
    assert.deepEqual(row.data.skipped, hooked.skipped);

    state.board = () =>
      makeBoard(last(cards, comments), { status: 'done', name: 'Hub Operations' });
    const done = await fp.runTenant('canary', {
      trigger: 'hook:commentCreate',
      focus: '1889744241735763724',
    });
    assert.equal(done.counts.wakes, 0);
    assert.deepEqual(done.skipped, [
      { boardId: 'b1', boardName: 'Hub Operations', reason: 'done', cardId: '1889744241735763724' },
    ]);
    assert.deepEqual(audit.events.at(-1).data.skipped, done.skipped);
  } finally {
    gw.stop();
  }
});

test('a rejected run-turn is a turn-error suppression with the error on the audit row', async () => {
  const comments = { C01: [] };
  const cards = [card({ id: 'C01' })];
  const state = { comments, written: [], board: () => makeBoard(last(cards, comments)) };
  const gw = fakeGateway(state);
  const url = await gw.start();
  try {
    let t = NOW;
    const directives = new FakeDirectives();
    directives.create = async () => {
      throw Object.assign(
        new Error('params.agent must be a persona id (lowercase letters, digits, dashes)'),
        { status: 400 },
      );
    };
    const { fp, audit } = build({ url, directives, now: () => t });
    await fp.runTenant('canary');
    t += 60_000;
    comments.C01.push(
      cm({
        id: 'e1',
        cardId: 'C01',
        by: 'casey',
        text: 'go',
        at: new Date(t - 5_000).toISOString(),
      }),
    );
    const out = await fp.runTenant('canary');
    assert.equal(out.counts.wakes, 0);
    assert.equal(out.counts.errors, 1);
    assert.equal(out.boards[0].wakes[0].suppressed, 'turn-error');
    assert.equal(state.written.length, 0, 'a rejected turn writes no ## SWEEP comment');
    const row = audit.events.find((e) => e.event === 'fastpath.run');
    assert.equal(row.data.suppressions[0].reason, 'turn-error');
    assert.match(row.data.suppressions[0].detail, /persona id/);
    assert.equal(row.data.suppressions[0].target, 'owner-persona');
  } finally {
    gw.stop();
  }
});

test('renderFastPathComment carries the rule, who and when, the woken persona, the directive id and the no-model line', () => {
  const text = renderFastPathComment(
    {
      rule: 'MENTION',
      cardId: 'C01',
      target: 'sophia-marketing',
      by: 'casey',
      at: m(1),
      merged: 2,
      detail: 'mentioned @sophia_marketing',
    },
    { wokeAt: new Date(NOW).toISOString(), directiveId: 'dir-9', mode: 'act', runId: 'r1' },
  );
  assert.match(text, /^## SWEEP MENTION\n/);
  assert.match(text, /casey/);
  assert.match(text, /sophia-marketing/);
  assert.match(text, /dir-9/);
  assert.match(text, /2 events/);
  assert.match(text, /no model was called/);
});

// ---------------------------------------------------------------------------
// Webhook receiver
// biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
const SECRET = 'planka-hook-' + 's'.repeat(32);
// biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
const OTHER = 'planka-hook-' + 'o'.repeat(32);
const q = (o = {}) => new URLSearchParams(o);
const commentEvent = (o = {}) => ({
  event: 'commentCreate',
  data: {
    item: {
      id: o.id || 'k9',
      cardId: o.cardId || 'C04',
      userId: 'u1',
      text: 'yes, publish it',
      createdAt: o.at || new Date(NOW - 10_000).toISOString(),
    },
    included: {},
  },
  prevData: null,
  user: { id: 'u1', username: 'casey' },
});

test('parsePlankaWebhookSecrets: per-slug JSON plus a shared fallback; cardOfPlankaEvent maps comment, card and notification events', () => {
  // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
  const s = parsePlankaWebhookSecrets('{"canary":"' + SECRET + '","alpha":"' + OTHER + '"}', '');
  assert.equal(s.for('canary'), SECRET);
  assert.equal(s.for('alpha'), OTHER);
  assert.equal(s.for('nobody'), null);
  assert.equal(s.configured, true);
  // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
  const shared = parsePlankaWebhookSecrets('', 'shared-' + 'x'.repeat(30));
  // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
  assert.equal(shared.for('anyone'), 'shared-' + 'x'.repeat(30));
  assert.equal(parsePlankaWebhookSecrets('', '').configured, false);
  assert.throws(() => parsePlankaWebhookSecrets('{"Bad Slug":"x"}', ''), /slug/);
  assert.throws(() => parsePlankaWebhookSecrets('{"canary":"short"}', ''), /16/);
  assert.deepEqual(cardOfPlankaEvent(commentEvent()), {
    kind: 'comment',
    cardId: 'C04',
    boardId: null,
    at: new Date(NOW - 10_000).toISOString(),
  });
  assert.deepEqual(
    cardOfPlankaEvent({
      event: 'cardUpdate',
      data: { item: { id: 'C01', boardId: 'b1', listId: 'l-5', updatedAt: m(1) } },
      prevData: { item: { listId: 'l-1' } },
    }),
    { kind: 'card', cardId: 'C01', boardId: 'b1', at: m(1) },
  );
  assert.deepEqual(
    cardOfPlankaEvent({
      event: 'actionCreate',
      data: { item: { id: 'a1', cardId: 'C02', type: 'commentCard', createdAt: m(1) } },
    }),
    { kind: 'comment', cardId: 'C02', boardId: null, at: m(1) },
  );
  assert.deepEqual(
    cardOfPlankaEvent({
      event: 'notificationCreate',
      data: { item: { id: 'n1', cardId: 'C03', type: 'mentionInComment', createdAt: m(1) } },
    }),
    { kind: 'notification', cardId: 'C03', boardId: null, at: m(1) },
  );
  assert.equal(cardOfPlankaEvent({ event: 'userCreate', data: { item: { id: 'u9' } } }), null);
  assert.equal(cardOfPlankaEvent({}), null);
});

test("webhook: bad or missing secret -> 401 (another tenant's secret too); good -> 202 and the same pipeline; audit hook.planka.received; a replay is 202 duplicate without a second run; a stale event and an unsupported event are accepted without a run; unconfigured -> 503", async () => {
  const runs = [];
  const fastpath = {
    enabled: true,
    async poke(slug, opts) {
      runs.push({ slug, ...opts });
      return { runId: 'r1', counts: { events: 1, wakes: 1 } };
    },
  };
  const audit = new FakeAudit();
  const tenants = { get: async (s) => (['canary', 'alpha'].includes(s) ? { slug: s } : null) };
  let t = NOW;
  const hook = createPlankaHook({
    secrets: parsePlankaWebhookSecrets(JSON.stringify({ canary: SECRET, alpha: OTHER }), ''),
    audit,
    tenants,
    fastpath,
    now: () => t,
    replayWindowSeconds: 600,
  });
  const body = commentEvent();
  await assert.rejects(
    hook({ params: { slug: 'canary' }, body, query: q(), headers: {} }),
    (e) => e.status === 401,
  );
  await assert.rejects(
    hook({
      params: { slug: 'canary' },
      body,
      query: q(),
      headers: { authorization: 'Bearer wrong' },
    }),
    (e) => e.status === 401,
  );
  await assert.rejects(
    hook({
      params: { slug: 'canary' },
      body,
      query: q(),
      headers: { authorization: `Bearer ${OTHER}` },
    }),
    (e) => e.status === 401,
    "alpha's secret does not open canary",
  );
  await assert.rejects(
    hook({
      params: { slug: 'nobody' },
      body,
      query: q(),
      headers: { authorization: `Bearer ${SECRET}` },
    }),
    (e) => e.status === 401,
    'unknown slug is indistinguishable from a bad secret',
  );
  assert.equal(runs.length, 0);
  const ok = await hook({
    params: { slug: 'canary' },
    body,
    query: q(),
    headers: { authorization: `Bearer ${SECRET}` },
  });
  assert.equal(ok.status, 202);
  assert.deepEqual(
    {
      accepted: ok.body.accepted,
      duplicate: ok.body.duplicate,
      event: ok.body.event,
      cardId: ok.body.cardId,
    },
    { accepted: true, duplicate: false, event: 'commentCreate', cardId: 'C04' },
  );
  assert.equal(runs.length, 1);
  assert.deepEqual(
    { slug: runs[0].slug, cardId: runs[0].cardId, trigger: runs[0].trigger },
    { slug: 'canary', cardId: 'C04', trigger: 'hook:commentCreate' },
  );
  const ev = audit.events.find((e) => e.event === 'hook.planka.received');
  assert.equal(ev.slug, 'canary');
  assert.equal(ev.actor, 'planka');
  assert.deepEqual(
    {
      event: ev.data.event,
      cardId: ev.data.cardId,
      duplicate: ev.data.duplicate,
      ran: ev.data.ran,
    },
    { event: 'commentCreate', cardId: 'C04', duplicate: false, ran: true },
  );
  assert.equal(
    JSON.stringify(ev).includes('yes, publish it'),
    false,
    'comment text never reaches the audit',
  );
  assert.equal(JSON.stringify(ev).includes(SECRET), false);
  // Replay of the same delivery.
  const dup = await hook({
    params: { slug: 'canary' },
    body,
    query: q(),
    headers: { 'x-axle-webhook-secret': SECRET },
  });
  assert.equal(dup.status, 202);
  assert.equal(dup.body.duplicate, true);
  assert.equal(runs.length, 1, 'no second run');
  // The same body after the replay window is a new delivery again.
  t += 601_000;
  const later = await hook({
    params: { slug: 'canary' },
    body: commentEvent({ id: 'k10', at: new Date(t - 5_000).toISOString() }),
    query: q({ secret: SECRET }),
    headers: {},
  });
  assert.equal(later.body.duplicate, false);
  assert.equal(runs.length, 2);
  // Stale: an event whose item timestamp is older than the replay window is recorded, not run.
  const stale = await hook({
    params: { slug: 'canary' },
    body: commentEvent({ id: 'k11', at: new Date(t - 3600_000).toISOString() }),
    query: q(),
    headers: { authorization: `Bearer ${SECRET}` },
  });
  assert.equal(stale.status, 202);
  assert.equal(stale.body.stale, true);
  assert.equal(runs.length, 2);
  // Unsupported event: accepted, audited as ignored, no run.
  const ign = await hook({
    params: { slug: 'canary' },
    body: { event: 'userCreate', data: { item: { id: 'u2' } } },
    query: q(),
    headers: { authorization: `Bearer ${SECRET}` },
  });
  assert.equal(ign.status, 202);
  assert.equal(ign.body.ignored, true);
  assert.equal(runs.length, 2);
  const un = createPlankaHook({
    secrets: parsePlankaWebhookSecrets('', ''),
    audit,
    tenants,
    fastpath,
  });
  await assert.rejects(
    un({
      params: { slug: 'canary' },
      body,
      query: q(),
      headers: { authorization: `Bearer ${SECRET}` },
    }),
    (e) => e.status === 503,
  );
  const noFast = createPlankaHook({
    secrets: parsePlankaWebhookSecrets(JSON.stringify({ canary: SECRET }), ''),
    audit,
    tenants,
    fastpath: { enabled: false },
  });
  const off = await noFast({
    params: { slug: 'canary' },
    body: commentEvent({ id: 'k12', at: new Date(t).toISOString() }),
    query: q(),
    headers: { authorization: `Bearer ${SECRET}` },
  });
  assert.equal(off.status, 202);
  assert.equal(off.body.ran, false, 'accepted and audited even when the fast path is off');
});

test('createHandler: the tenant hook path is matched by pattern without a bearer token; the manual trigger route needs the hub token or directives:diagnostic', async () => {
  const runs = [];
  const fastpath = {
    enabled: true,
    async poke(slug, opts) {
      runs.push({ slug, ...opts });
      return { runId: 'r1' };
    },
    async runTenant(slug, opts) {
      runs.push({ slug, manual: true, ...opts });
      return { runId: 'r2', counts: {} };
    },
  };
  const audit = new FakeAudit();
  const tenants = {
    get: async (s) => (s === 'canary' ? { slug: s } : null),
    mustExist: async (s) => ({ slug: s }),
    list: async () => [],
  };
  const hook = createPlankaHook({
    secrets: parsePlankaWebhookSecrets(JSON.stringify({ canary: SECRET }), ''),
    audit,
    tenants,
    fastpath,
    now: () => NOW,
  });
  const canaryTok = mintTenantToken('canary');
  const router = buildRouter({
    tenants,
    directives: {},
    telemetry: {},
    requests: {},
    tokens: {},
    audit,
    breakglass: {},
    fastpath,
  });
  const authenticator = createAuthenticator({
    hubToken: 'H'.repeat(48),
    lookupTenantToken: async (hash) =>
      hash === canaryTok.hash ? { id: 't1', slug: 'canary' } : null,
  });
  const server = createServer(
    createHandler({
      router,
      authenticator,
      readiness: async () => true,
      hooks: { '/api/tenants/:slug/hooks/planka': hook },
    }),
  );
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const res = await fetch(`${base}/api/tenants/canary/hooks/planka`, {
      method: 'POST',
      headers: { authorization: `Bearer ${SECRET}`, 'content-type': 'application/json' },
      body: JSON.stringify(commentEvent()),
    });
    assert.equal(res.status, 202);
    assert.equal((await res.json()).cardId, 'C04');
    assert.equal(runs.length, 1);
    const bad = await fetch(`${base}/api/tenants/canary/hooks/planka`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(commentEvent()),
    });
    assert.equal(bad.status, 401);
    const get = await fetch(`${base}/api/tenants/canary/hooks/planka`, {
      headers: { authorization: `Bearer ${'H'.repeat(48)}` },
    });
    assert.equal(get.status, 405, 'hooks are POST only; other methods fall through to the router');
    const manual = await fetch(`${base}/api/tenants/canary/fastpath`, {
      method: 'POST',
      headers: { authorization: `Bearer ${'H'.repeat(48)}`, 'content-type': 'application/json' },
      body: '{}',
    });
    assert.equal(manual.status, 200);
    assert.equal(runs.at(-1).manual, true);
    assert.equal(runs.at(-1).trigger, 'hub');
    const tenantTrigger = await fetch(`${base}/api/tenants/canary/fastpath`, {
      method: 'POST',
      headers: { authorization: `Bearer ${canaryTok.token}`, 'content-type': 'application/json' },
      body: '{}',
    });
    assert.equal(tenantTrigger.status, 403, 'a tenant token cannot trigger the fast path');
  } finally {
    server.close();
  }
});

test('assistant-owned REPORT on the hub enqueues axle.work.v1 for hub-admin-assistant and does not run-turn the persona; a stall SWEEP does the same', async () => {
  const origin =
    '## WHERE IT STANDS\n- Origin: Casey in #ghost-website, thread nbjfnpqbrprsjgwuy61httsifh, post zt6axtpisiba3xorf9ipqcj9wc.\n';
  const comments = { C09: [] };
  const assistantCard = card({ id: 'C09', name: 'WEB-PRD-PLAN' });
  assistantCard.state = {
    ...assistantCard.state,
    owner_type: 'assistant',
    card: 'web-prd-plan',
    origin: 'thread:nbjfnpqbrprsjgwuy61httsifh',
  };
  const cards = [assistantCard];
  const state = {
    comments,
    written: [],
    descriptions: { C09: origin },
    board: () => makeBoard(last(cards, comments)),
  };
  const gw = fakeGateway(state);
  const url = await gw.start();
  const queue = new MemoryMentionQueue({ now: () => NOW });
  try {
    let t = NOW;
    const { fp, directives } = build({
      url,
      now: () => t,
      hubSlug: 'canary',
      mentionQueue: queue,
      assistantRoute: 'live',
    });
    await fp.runTenant('canary');
    t = NOW + 3 * 60_000;
    comments.C09.push(
      cm({
        id: 'k-report',
        cardId: 'C09',
        by: 'casey',
        text: '## REPORT claude-code\nPR 1276 is up. The diff is long and must not be copied onto the wake.',
        shape: 'REPORT',
        kind: 'claude-code',
        at: new Date(t - 60_000).toISOString(),
      }),
    );
    const report = await fp.runTenant('canary');
    assert.equal(report.counts.wakes, 1);
    assert.equal(directives.created.length, 0, 'the operator seat is not woken');
    assert.equal(state.written.length, 1);
    assert.match(state.written[0].text, /## SWEEP REPORT/);
    assert.match(state.written[0].text, /woke hub-admin-assistant/);
    assert.match(state.written[0].text, /mention event:[a-f0-9]{24}/);
    assert.doesNotMatch(state.written[0].text, /The diff is long/);
    const rows = await queue.listForSweep({ limit: 10 });
    assert.equal(rows.length, 1);
    assert.equal(rows[0].kind, 'event');
    assert.equal(rows[0].rule, 'hub-admin-assistant');
    assert.equal(rows[0].mode, 'responders');
    assert.equal(rows[0].rootId, 'nbjfnpqbrprsjgwuy61httsifh');
    assert.equal(rows[0].channelName, '');
    assert.equal(rows[0].text, '');
    assert.equal(rows[0].caps.event, 'card.report');
    assert.equal(rows[0].caps.boardId, 'b1');
    assert.equal(rows[0].caps.commentId, 'k-report');
    const body = mentionDeliveryPayload(
      rows[0],
      { name: 'hub-admin-assistant', mention: 'hub-admin-assistant' },
      'del-1',
    );
    assert.equal(body.schema, 'axle.work.v1');
    assert.deepEqual(
      {
        kind: body.kind,
        cardId: body.cardId,
        rootId: body.rootId,
        channelName: body.channelName,
        reason: body.reason,
      },
      {
        kind: 'event',
        cardId: 'C09',
        rootId: 'nbjfnpqbrprsjgwuy61httsifh',
        channelName: '',
        reason: 'REPORT',
      },
    );
    assert.equal(body.text, undefined, 'comment text stays off the work payload');
    directives.inflight.push({
      slug: 'canary',
      status: 'dispatched',
      type: 'run-turn',
      params: { cardId: 'C09' },
    });
    // A new event inside the persona cooldown merges into the pending row.
    t += 60_000;
    comments.C09.push(
      cm({
        id: 'k-comment',
        by: 'casey',
        text: 'please continue',
        at: new Date(t - 1_000).toISOString(),
      }),
    );
    assert.equal((await fp.runTenant('canary')).counts.wakes, 1);
    const merged = await queue.listForSweep();
    assert.equal(merged.length, 1);
    assert.equal(merged[0].caps.merged, 2);
    assert.equal(merged[0].caps.event, 'card.comment');
    queue.rows.get(merged[0].postId).status = 'handled';
    t += 60_000;
    comments.C09.push(
      cm({
        id: 'k-review',
        by: 'casey',
        text: '## REVIEW codex',
        shape: 'REVIEW',
        at: new Date(t - 1_000).toISOString(),
      }),
    );
    assert.equal((await fp.runTenant('canary')).counts.wakes, 1);
    assert.equal(
      (await queue.listForSweep()).length,
      1,
      'handled row allows the next event immediately',
    );
    assert.equal(queue.rows.size, 2);
    assert.equal(directives.created.length, 0);
  } finally {
    gw.stop();
  }
});

test('assistant shape routing is independent of author and suppresses every bookkeeping heading', () => {
  const c = { id: '1', state: { owner_type: 'assistant' } };
  for (const by of ['casey', 'coding-agent', 'owner-persona']) {
    for (const shape of ['REPORT', 'REVIEW', null]) {
      const text = shape ? `## ${shape} codex` : 'please follow up';
      const [e] = classifyComments(c, [{ id: 'x', by, text, at: m(1) }]);
      assert.equal(e.event, shape ? 'card.report' : 'card.comment');
    }
    for (const shape of [
      'DISPATCH',
      'PROGRESS',
      'SWEEP',
      'DECISION NEEDED',
      'ESCALATION',
      'WHATEVER',
    ]) {
      assert.deepEqual(
        classifyComments(c, [{ id: 'x', by, text: `## ${shape}\n@hub-admin-assistant`, at: m(1) }]),
        [],
      );
    }
  }
  assert.equal(
    classifyComments(c, [{ text: '@hub-admin-assistant please', at: m(1) }])[0].event,
    'card.mention',
  );
  assert.deepEqual(
    classifyComments({ ...c, state: { owner_type: 'human' } }, [{ text: '## REPORT', at: m(1) }], {
      owner: 'owner-persona',
    }),
    [],
  );
});

test('assistantRoute defaults off; shadow audits STATE origin and preserves the old persona wake; live works without an EPIC', async () => {
  for (const assistantRoute of ['off', 'shadow', 'live']) {
    let t = NOW;
    const c = card({ id: 'C01' });
    c.state.owner_type = 'assistant';
    c.state.origin = 'thread:nbjfnpqbrprsjgwuy61httsifh';
    const comments = { C01: [] };
    const state = {
      comments,
      written: [],
      board: () => {
        const b = makeBoard(last([c], comments));
        if (assistantRoute === 'live') {
          b.epic = null;
          b.cards = b.cards.filter((x) => x.id !== 'EPIC');
        }
        return b;
      },
    };
    const gw = fakeGateway(state);
    const url = await gw.start();
    try {
      const queue = new MemoryMentionQueue({ now: () => t });
      const { fp, directives, audit } = build({
        url,
        now: () => t,
        hubSlug: 'canary',
        tokens: [hubAgentToken('canary', 'owner-persona')],
        mentionQueue: queue,
        assistantRoute,
      });
      await fp.runTenant('canary');
      t += 60_000;
      comments.C01.push(
        cm({
          id: 'r1',
          by: 'casey',
          text: '## REPORT codex',
          shape: 'REPORT',
          at: new Date(t - 1000).toISOString(),
        }),
      );
      const result = await fp.runTenant('canary');
      assert.equal(result.counts.errors, 0);
      assert.equal(directives.created.length, assistantRoute === 'live' ? 0 : 1);
      assert.equal(queue.rows.size, assistantRoute === 'live' ? 1 : 0);
      assert.equal(
        audit.events.filter((e) => e.event === 'event.shadow').length,
        assistantRoute === 'shadow' ? 1 : 0,
      );
    } finally {
      gw.stop();
    }
  }
});

test('persona proposal wakes once; decision copies and clearance on later passes stay quiet', () => {
  const c = card({});
  const ctx = { owner: 'owner-persona', agents: [...AGENTS, 'main'], cursorAt: m(30) };
  const initial = cm({
    id: 'p1',
    by: 'casey',
    text: '## PROPOSAL C01|blocked|fix\nExact scope',
    at: m(20),
  });
  assert.equal(classifyComments(c, [initial], ctx).length, 1);
  assert.equal(
    classifyComments(c, [{ ...initial, by: 'main' }], ctx).length,
    1,
    'Monday main also wakes the named owner',
  );
  assert.deepEqual(classifyComments(c, [initial], { ...ctx, cursorAt: m(20), cursorId: 'p1' }), []);
  for (const decision of ['approved', 'rejected']) {
    const copy = cm({
      id: 'p2',
      by: 'casey',
      text: `## PROPOSAL C01|blocked|fix\nDECIDED: ${decision} — scope @owner_persona`,
      at: m(10),
    });
    assert.deepEqual(classifyComments(c, [copy], { ...ctx, cursorAt: m(20) }), []);
  }
  const cleared = cm({
    id: 'p3',
    by: 'casey',
    text: '## UNBLOCKED fixed @owner_persona',
    at: m(5),
  });
  assert.deepEqual(classifyComments(c, [cleared], { ...ctx, cursorAt: m(10) }), []);
  assert.equal(
    classifyComments(c, [cm({ id: 'h', by: 'casey', text: 'please review', at: m(1) })], ctx)
      .length,
    1,
  );
});
