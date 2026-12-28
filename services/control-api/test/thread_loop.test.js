// Opt-in thread loop: card-to-thread binding, one follow-up, parked stall suppression, digest.

import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { TenantJwtSigner } from '../src/jwt.js';
import { MemoryMentionQueue } from '../src/mention-queue.js';
import { DEFAULT_THRESHOLDS, evaluateBoard, parseSweepTenants, Sweep } from '../src/sweep.js';
import {
  ageLabel,
  cardIdsInText,
  createMattermostPoster,
  DEFAULT_MACHINE_AUTHORS,
  decisionNeeded,
  digestDue,
  digestMessages,
  followupFor,
  MemoryThreadBindings,
  parseThreadLoopConfig,
  rememberCardsInText,
  renderFollowup,
  threadRootFromCard,
} from '../src/thread-loop.js';
import { FakeAudit, MemPool } from './fakes.js';

const NOW = Date.parse('2026-09-22T12:00:00.000Z');
const h = (n, base = NOW) => new Date(base - n * 3600_000).toISOString();
const TH = { ...DEFAULT_THRESHOLDS };
const ROOT = 'nbjfnpqbrprsjgwuy61httsifh';
const CARD = '1911926773046577047';
const LIST_NAMES = ['Backlog', 'In Progress', 'QA', 'Question', 'Blockers', 'Human Review', 'Done'];

function card(o) {
  const listId = `l-${LIST_NAMES.indexOf(o.list)}`;
  return {
    id: o.id,
    name: o.name || `${o.id} — unit`,
    listId,
    list: o.list,
    labels: o.labels || [],
    assignees: o.assignees || ['owner-persona'],
    dueDate: o.dueDate ?? null,
    isDueCompleted: false,
    overdue: o.overdue ?? false,
    createdAt: o.createdAt || h(48),
    updatedAt: o.updatedAt || h(3),
    listChangedAt: o.listChangedAt || null,
    state:
      o.state === null
        ? null
        : {
            card: o.id,
            status: o.status || 'in-progress',
            owner_type: o.ownerType || 'persona',
            ...(o.state || {}),
          },
    stateError: null,
    lastComment:
      o.lastComment === undefined
        ? { shape: 'REPORT', kind: 'progress', by: 'owner-persona', at: h(1) }
        : o.lastComment,
  };
}
const epicCard = (o = {}) =>
  card({
    id: 'EPIC',
    name: 'EPIC — Runway',
    list: 'Backlog',
    createdAt: h(72),
    lastComment: null,
    ...o,
    state: {
      card: 'EPIC',
      status: 'executing',
      human: 'casey',
      owner: 'owner-persona',
      ...(o.state || {}),
    },
  });
function board(cards, o = {}) {
  const all = [epicCard(o.epic || {}), ...cards];
  const counts = new Map();
  for (const c of all) counts.set(c.listId, (counts.get(c.listId) || 0) + 1);
  return {
    board: { id: o.boardId || 'b1', name: o.boardName || 'Runway', projectId: 'p1' },
    lists: LIST_NAMES.map((n, i) => ({ id: `l-${i}`, name: n, cards: counts.get(`l-${i}`) || 0 })),
    epic: all[0],
    cards: all,
    generatedAt: new Date(NOW).toISOString(),
  };
}
const ctx = (o = {}) => ({
  now: NOW,
  thresholds: TH,
  runners: [],
  comments: {},
  descriptions: {},
  priorFindings: {},
  ...o,
});
const fires = (r, rule) => r.findings.some((f) => f.rule === rule);

const { privateKey } = generateKeyPairSync('ed25519');
const signer = new TenantJwtSigner({
  privateKeyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }),
  ttlSeconds: 600,
});

function fakeGateway({ boards, comments = {} }) {
  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw);
    const name = body.params?.name;
    const args = body.params?.arguments || {};
    let out = null;
    if (name === 'planka_list_projects')
      out = { items: [{ id: 'p1', name: 'Runway', isHidden: false }] };
    else if (name === 'planka_list_boards')
      out = {
        projectId: args.projectId,
        boards: Object.values(boards).map((b) => ({
          id: b.board.id,
          name: b.board.name,
          projectId: 'p1',
        })),
      };
    else if (name === 'planka_board_summary') out = boards[args.boardId];
    else if (name === 'planka_list_comments')
      out = { cardId: args.cardId, comments: comments[args.cardId] || [] };
    else if (name === 'planka_get_card')
      out = { item: { id: args.cardId, description: '## BRIEF\nnote\n' } };
    else out = { item: { id: args.cardId || 'x' } };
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
    async start() {
      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
      return `http://127.0.0.1:${server.address().port}`;
    },
    stop() {
      server.close();
    },
  };
}

test('thread loop config stays off unless the flag is set', () => {
  const off = parseThreadLoopConfig({});
  assert.equal(off.enabled, false);
  assert.equal(off.followup, 'post');
  assert.equal(off.staleHours, 24);
  assert.equal(off.digest.hour, 8);
  assert.equal(off.digest.timeZone, 'America/Chicago');
  assert.equal(off.digest.weekdays, true);
  assert.deepEqual(off.botAuthors, [...DEFAULT_MACHINE_AUTHORS]);
  assert.throws(() => parseThreadLoopConfig({ THREAD_LOOP_FOLLOWUP: 'email' }), /post or wake/);
});

test('a reply records a card-to-thread binding and a second reply reuses it', async () => {
  const store = new MemoryThreadBindings();
  const text = `agent started, card ${CARD}, I'll report back`;
  assert.deepEqual(cardIdsInText(text), [CARD]);
  const first = await rememberCardsInText(store, {
    text,
    rootId: ROOT,
    channelId: 'chan',
    channelName: 'hub-ops',
    source: 'reply',
  });
  assert.equal(first.length, 1);
  assert.equal(first[0].reused, false);
  assert.equal(first[0].row.rootId, ROOT);
  const again = await rememberCardsInText(store, {
    text,
    rootId: ROOT,
    channelId: 'chan',
    channelName: 'hub-ops',
  });
  assert.equal(again[0].reused, true);
  assert.equal(again[0].row.lastSignature, '');
  const fromCard = threadRootFromCard({
    state: { origin: `thread:${ROOT}` },
    description: 'Origin: #hub-ops, thread otherrootid0000000000000000, post p',
  });
  assert.equal(fromCard, ROOT);
  const fromLine = threadRootFromCard({ description: `Origin: #hub-ops, thread ${ROOT}, post p` });
  assert.equal(fromLine, ROOT);
});

test('follow-up text names the card, the thread change, a merged PR, a failed job, and one stale note', () => {
  const snap = {
    list: 'In Progress',
    status: 'in-progress',
    owner: 'assistant',
    pull: 'none',
    job: 'running',
  };
  const binding = { lastSignature: '' };
  const first = followupFor(binding, snap, {
    now: NOW,
    staleHours: 24,
    activityAt: h(1),
    parked: false,
  });
  assert.equal(first.post, false);
  assert.equal(first.reason, 'initial');
  const moved = followupFor(
    { lastSignature: first.signature },
    { ...snap, list: 'Done', status: 'done', pull: 'merged', job: 'succeeded' },
    { now: NOW, activityAt: h(1) },
  );
  assert.equal(moved.post, true);
  assert.equal(moved.reason, 'pull');
  const text = renderFollowup({ id: CARD, name: 'PM-OPENLOOP' }, moved);
  assert.match(text, new RegExp(CARD));
  assert.match(text, /PM-OPENLOOP/);
  assert.match(text, /moved from In Progress to Done/);
  assert.match(text, /its pull request merged/);
  assert.match(text, /its job finished/);
  const failed = followupFor(
    { lastSignature: first.signature },
    { ...snap, job: 'failed' },
    { now: NOW, activityAt: h(1) },
  );
  assert.match(renderFollowup({ id: CARD, name: 'PM-OPENLOOP' }, failed), /its job failed/);
  const closed = followupFor(
    { lastSignature: first.signature },
    { ...snap, pull: 'closed' },
    { now: NOW, activityAt: h(1) },
  );
  assert.match(
    renderFollowup({ id: CARD, name: 'PM-OPENLOOP' }, closed),
    /its pull request closed/,
  );
  const stale = followupFor({ lastSignature: '' }, snap, {
    now: NOW,
    staleHours: 24,
    activityAt: h(30),
    parked: false,
  });
  assert.equal(stale.post, true);
  assert.equal(stale.reason, 'stale');
  assert.match(renderFollowup({ id: CARD, name: 'PM-OPENLOOP' }, stale), /no update for 30h/);
  const parked = followupFor({ lastSignature: '' }, snap, {
    now: NOW,
    staleHours: 24,
    activityAt: h(30),
    parked: true,
  });
  assert.equal(parked.post, false);
  const again = followupFor({ lastSignature: stale.signature }, snap, {
    now: NOW,
    staleHours: 24,
    activityAt: h(30),
  });
  assert.equal(again, null);
});

test('a bound card posts one follow-up when it moves, then stays quiet', async () => {
  const work = card({
    id: CARD,
    name: 'PM-OPENLOOP',
    list: 'In Progress',
    ownerType: 'assistant',
    state: { origin: `thread:${ROOT}` },
    lastComment: { shape: 'REPORT', kind: 'progress', by: 'owner-persona', at: h(1) },
  });
  const b = board([work]);
  const gw = fakeGateway({ boards: { b1: b } });
  const url = await gw.start();
  const posts = [];
  try {
    const sweep = new Sweep({
      pool: new MemPool(),
      audit: new FakeAudit(),
      tenantJwt: signer,
      gatewayUrl: url,
      config: {
        mode: 'act',
        tenants: parseSweepTenants('{"canary":{"enabled":true,"mode":"act"}}'),
        thresholds: TH,
        threadLoop: {
          enabled: true,
          followup: 'post',
          staleHours: 24,
          botAuthors: [...DEFAULT_MACHINE_AUTHORS],
        },
      },
      threadPoster: async (post) => {
        posts.push(post);
        return { ok: true, id: 'posted' };
      },
      now: () => NOW,
    });
    await sweep.runTenant('canary');
    assert.equal(posts.length, 0);
    const binding = (await sweep.threadBindings.forCard(CARD))[0];
    assert.equal(binding.rootId, ROOT);
    assert.ok(binding.lastSignature);
    work.list = 'Done';
    work.state.status = 'done';
    await sweep.runTenant('canary');
    assert.equal(posts.length, 1);
    assert.equal(posts[0].rootId, ROOT);
    assert.match(posts[0].message, new RegExp(CARD));
    assert.match(posts[0].message, /moved from In Progress to Done/);
    assert.doesNotMatch(posts[0].message, /@hub-admin-assistant/);
    await sweep.runTenant('canary');
    assert.equal(posts.length, 1);
  } finally {
    gw.stop();
  }
});

test('wake follow-up enqueues a work event that carries the thread root', async () => {
  const work = card({
    id: CARD,
    name: 'PM-OPENLOOP',
    list: 'In Progress',
    state: { origin: `thread:${ROOT}` },
    lastComment: { shape: 'REPORT', kind: 'progress', by: 'owner-persona', at: h(1) },
  });
  const b = board([work]);
  const gw = fakeGateway({ boards: { b1: b } });
  const url = await gw.start();
  try {
    const queue = new MemoryMentionQueue({ now: () => NOW });
    const sweep = new Sweep({
      pool: new MemPool(),
      audit: new FakeAudit(),
      tenantJwt: signer,
      gatewayUrl: url,
      config: {
        mode: 'act',
        tenants: parseSweepTenants('{"canary":{"enabled":true,"mode":"act"}}'),
        thresholds: TH,
        threadLoop: {
          enabled: true,
          followup: 'wake',
          staleHours: 24,
          botAuthors: [...DEFAULT_MACHINE_AUTHORS],
        },
      },
      now: () => NOW,
    });
    sweep.mentionQueue = queue;
    await sweep.runTenant('canary');
    work.list = 'QA';
    work.state.status = 'qa';
    await sweep.runTenant('canary');
    const rows = [...queue.rows.values()].filter((row) => row.caps?.event === 'card.followup');
    assert.equal(rows.length, 1);
    assert.equal(rows[0].rootId, ROOT);
    assert.equal(rows[0].caps.origin.rootId, ROOT);
    assert.equal(rows[0].caps.cardId, CARD);
  } finally {
    gw.stop();
  }
});

test('bot and responder comments are not activity, so a human wait is not reset', () => {
  const quiet = card({
    id: 'C01',
    list: 'In Progress',
    createdAt: h(10),
    updatedAt: h(1),
    lastComment: { shape: 'REPORT', kind: 'progress', by: 'grok-bot', at: h(1) },
  });
  assert.equal(fires(evaluateBoard(board([quiet]), ctx()), 'NO_REPORT'), false);
  assert.equal(
    fires(
      evaluateBoard(board([quiet]), ctx({ machineAuthors: DEFAULT_MACHINE_AUTHORS })),
      'NO_REPORT',
    ),
    true,
  );
  const human = {
    id: 'h1',
    by: 'casey',
    text: '@casey approve the cutover',
    at: h(24 * 5),
    shape: null,
  };
  const bot = { id: 'b1', by: 'hub-admin-assistant', text: 'still looking', at: h(1), shape: null };
  const waiting = card({
    id: 'C01',
    list: 'Human Review',
    ownerType: 'human',
    status: 'needs-human',
    lastComment: bot,
  });
  const comments = { C01: [human, bot] };
  assert.equal(fires(evaluateBoard(board([waiting]), ctx({ comments })), 'HUMAN_NO_MENTION'), true);
  const opted = evaluateBoard(
    board([waiting]),
    ctx({ comments, machineAuthors: DEFAULT_MACHINE_AUTHORS }),
  );
  assert.equal(fires(opted, 'HUMAN_NO_MENTION'), false);
  assert.equal(fires(opted, 'HUMAN_WAIT'), true);
});

test('digest names each card, the decision, and the age, one message per human', () => {
  const thursdayEight = Date.parse('2026-11-19T14:00:00.000Z');
  assert.equal(
    digestDue(thursdayEight, { timeZone: 'America/Chicago', hour: 8, weekdays: true }).due,
    true,
  );
  assert.equal(
    digestDue(thursdayEight, {
      timeZone: 'America/Chicago',
      hour: 8,
      weekdays: true,
      lastDate: '2026-11-19',
    }).due,
    false,
  );
  assert.equal(
    digestDue(Date.parse('2026-11-19T13:00:00.000Z'), { timeZone: 'America/Chicago', hour: 8 }).due,
    false,
  );
  assert.equal(
    digestDue(Date.parse('2026-11-21T14:00:00.000Z'), {
      timeZone: 'America/Chicago',
      hour: 8,
      weekdays: true,
    }).due,
    false,
  );
  const decision = decisionNeeded(
    { id: CARD, list: 'Human Review' },
    [
      { by: 'grok-bot', text: 'Decision needed: ignore this bot note', shape: null },
      { by: 'casey', text: 'Decision needed: approve the cutover', shape: null },
    ],
    { machineAuthors: DEFAULT_MACHINE_AUTHORS },
  );
  assert.equal(decision, 'approve the cutover');
  const messages = digestMessages(
    [
      {
        human: 'casey',
        cardId: CARD,
        name: 'PM-OPENLOOP',
        list: 'Human Review',
        decision,
        ageMs: 50 * 3600_000,
      },
      {
        human: 'casey',
        cardId: '1911926773046577048',
        name: 'Older',
        list: 'Blockers',
        decision: 'unstick the blocker',
        ageMs: 72 * 3600_000,
      },
      {
        human: 'alex',
        cardId: '1911926773046577049',
        name: 'Alex card',
        list: 'Human Review',
        decision: 'pick a vendor',
        ageMs: 5 * 3600_000,
      },
    ],
    { date: '2026-11-19' },
  );
  assert.equal(messages.length, 2);
  assert.equal(messages[0].human, 'alex');
  assert.match(messages[0].text, /@alex — waiting on you \(1\)/);
  assert.match(messages[0].text, /pick a vendor/);
  assert.match(messages[0].text, /5h/);
  const casey = messages[1].text;
  assert.match(casey, /@casey — waiting on you \(2\) — 2026-11-19/);
  assert.match(casey, /Older \(1911926773046577048\) — Blockers — 3d — unstick the blocker/);
  assert.match(
    casey,
    new RegExp(
      `PM-OPENLOOP \\(${CARD}\\) — Human Review — ${ageLabel(50 * 3600_000)} — approve the cutover`,
    ),
  );
  assert.ok(casey.indexOf('Older') < casey.indexOf('PM-OPENLOOP'));
});

test('parked HUMAN_HANDOFF is not re-queued; the digest carries the decision and the age', async () => {
  const at = Date.parse('2026-11-19T14:00:00.000Z');
  const parked = card({
    id: CARD,
    name: 'PM-OPENLOOP',
    list: 'Human Review',
    ownerType: 'human',
    status: 'needs-human',
    listChangedAt: h(50, at),
    createdAt: h(50, at),
    updatedAt: h(1, at),
    lastComment: { shape: 'SWEEP', kind: 'HUMAN_HANDOFF', by: 'control-api', at: h(1, at) },
  });
  const comments = {
    [CARD]: [
      {
        id: 'c1',
        by: 'casey',
        text: 'Decision needed: approve the cutover',
        createdAt: h(20, at),
        shape: null,
      },
    ],
  };
  const b = board([parked]);
  const gw = fakeGateway({ boards: { b1: b }, comments });
  const url = await gw.start();
  const posts = [];
  const queued = [];
  try {
    const sweep = new Sweep({
      pool: new MemPool(),
      audit: new FakeAudit(),
      tenantJwt: signer,
      gatewayUrl: url,
      config: {
        hubSlug: 'hub',
        assistantRoute: 'live',
        mode: 'act',
        tenants: parseSweepTenants('{"hub":{"enabled":true,"mode":"act"}}'),
        thresholds: TH,
        threadLoop: {
          enabled: true,
          followup: 'post',
          staleHours: 24,
          botAuthors: [...DEFAULT_MACHINE_AUTHORS],
          digest: { hour: 8, timeZone: 'America/Chicago', weekdays: true, channel: 'hub-ops' },
        },
      },
      threadPoster: async (post) => {
        posts.push(post);
        return { ok: true, id: 'digest' };
      },
      now: () => at,
    });
    sweep.mentionQueue = {
      enqueueEvent: async (row) => {
        queued.push(row);
        return { postId: row.postId, status: 'pending' };
      },
    };
    await sweep.runTenant('hub');
    assert.equal(queued.length, 0);
    assert.equal(posts.length, 1);
    assert.equal(posts[0].channelName, 'hub-ops');
    assert.match(posts[0].message, /@casey — waiting on you \(1\) — 2026-11-19/);
    assert.match(posts[0].message, new RegExp(CARD));
    assert.match(posts[0].message, /approve the cutover/);
    assert.match(posts[0].message, /2d/);
    await sweep.runTenant('hub');
    assert.equal(posts.length, 1);
    assert.equal(queued.length, 0);
  } finally {
    gw.stop();
  }
});

test('the system follow-up posts in the thread and does not go through the mention queue', async () => {
  const calls = [];
  const poster = createMattermostPoster({
    url: 'https://chat.example.test',
    token: 't'.repeat(20),
    team: 'brightwire',
    fetchImpl: async (url, init) => {
      calls.push({ url: String(url), body: init.body ? JSON.parse(init.body) : null });
      if (String(url).endsWith(`/posts/${ROOT}`)) {
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ id: ROOT, channel_id: 'chan-1' }),
        };
      }
      return { ok: true, status: 201, text: async () => JSON.stringify({ id: 'new-post' }) };
    },
  });
  const posted = await poster({
    rootId: ROOT,
    message: `Card ${CARD} (PM-OPENLOOP) moved from In Progress to Done.`,
  });
  assert.equal(posted.ok, true);
  assert.equal(posted.id, 'new-post');
  // biome-ignore lint/complexity/useOptionalChain: rewrite can change short-circuit behavior
  const write = calls.find((call) => call.body && call.body.message);
  assert.equal(write.body.channel_id, 'chan-1');
  assert.equal(write.body.root_id, ROOT);
  assert.equal(write.body.props.from_axle, true);
  assert.equal(write.body.props.axle_thread_followup, true);
  assert.equal(
    calls.some((call) => String(call.url).includes('/mentions')),
    false,
  );
});
