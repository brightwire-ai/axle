import assert from 'node:assert/strict';
import { test } from 'node:test';
import { actorOf } from '../src/auth.js';
import {
  DriverQuestionStore,
  driverQuestionTransport,
  ProjectDriverQuestions,
  questionIntent,
} from '../src/project-driver-questions.js';
import { FakeAudit } from './fakes.js';

// biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
const WORK = 'routine:' + 'a'.repeat(24),
  ROOT = 'b'.repeat(26);
const principal = {
  kind: 'human',
  role: 'hub-admin',
  binding: 'hub',
  email: 'operator@example.test',
  client: 'mcp-axle',
  subject: 'op',
};
const copy = (x) => structuredClone(x);
class Store {
  constructor() {
    this.rows = new Map();
  }
  // biome-ignore lint/correctness/noUnusedFunctionParameters: parameter is part of the existing signature
  async get(s, c) {
    return copy(this.rows.get(c) || null);
  }
  async insert(q) {
    if (!this.rows.has(q.card_id))
      this.rows.set(q.card_id, { ...q, status: 'pending', post_id: '' });
    return this.get(q.slug, q.card_id);
  }
  async replace(old, q) {
    const cur = this.rows.get(q.card_id);
    if (cur.id === old.id && ['delivered', 'cancelled'].includes(cur.status))
      this.rows.set(q.card_id, { ...q, status: 'pending', post_id: '' });
    return this.get(q.slug, q.card_id);
  }
  async pending() {
    return copy([...this.rows.values()].filter((q) => ['pending', 'uncertain'].includes(q.status)));
  }
  async claim(q) {
    const cur = this.rows.get(q.card_id);
    if (cur?.id !== q.id || cur.status !== q.status) return null;
    cur.status = 'posting';
    return copy(cur);
  }
  async note(q, status, { postId = '', rootId = q.origin_root_id, error = '' } = {}) {
    const cur = this.rows.get(q.card_id);
    if (cur.id !== q.id || (cur.status === 'delivered' && status !== 'delivered')) return;
    Object.assign(cur, { status, post_id: postId, origin_root_id: rootId, error_code: error });
    return copy(cur);
  }
  async forWork(id) {
    return copy([...this.rows.values()].filter((q) => q.work_id === id));
  }
}
function fixture() {
  const run = {
    kind: 'routine',
    routine: 'project-driver',
    status: 'acked',
    postId: WORK,
    runId: 'run',
    slot: '2026-11-20T03:45:00.000Z',
    ackedBy: actorOf(principal),
  };
  const policy = {
    handles: { hub_admin: 'casey' },
    channels: { ops: 'hub-ops' },
    conventions: {
      project_driver_question_relay: true,
      project_driver_24x7: true,
      project_driver_one_question_per_card: true,
    },
    routines: {
      overrides: { 'project-driver': { schedule: '*/15 * * * *', excluded_scope_terms: ['EC'] } },
      disabled: [],
    },
  };
  const card = {
    id: '1',
    name: 'Docs apply',
    boardId: '2',
    listId: '3',
    list: 'In Progress',
    description: 'scope',
    // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
    state: { origin: 'thread:' + ROOT },
    _board: { name: 'Hub', projectName: 'Platform' },
  };
  const text = `## SWEEP DRIVER\n## QUESTION\nwork_id: ${WORK}\nquestion_key: repo-choice\ndelivery: controller\nquestion: Which repository is approved for this card?`;
  const comment = { id: '4', by: 'casey', createdAt: '2026-11-20T03:46:00Z', text };
  const f = {
    run,
    policy,
    card,
    comment,
    posts: [],
    sends: 0,
    failSend: false,
    loseReceipt: false,
    closed: false,
  };
  const planka = {
    requireBoard: async () => card._board,
    gateway: async (name) => {
      if (name === 'planka_get_card') return { item: { boardId: '2', description: 'scope' } };
      if (name === 'planka_board_summary')
        return { cards: [{ ...card, list: f.closed ? 'Done' : card.list }] };
      if (name === 'planka_list_comments') return { comments: [f.comment] };
      throw new Error(name);
    },
  };
  const transport = {
    decider: async () => 'decider-user',
    thread: async () => ({ rootId: ROOT, channelId: 'hub-channel', posts: copy(f.posts) }),
    post: async ({ questionId, message, thread }) => {
      f.sends++;
      const post = {
        // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
        id: 'post-' + f.sends,
        root_id: thread?.rootId || 'new-root',
        user_id: 'assistant',
        create_at: 100,
        props: { axle_driver_question_id: questionId },
        message,
      };
      if (!f.loseReceipt) f.posts.push(post);
      if (f.failSend) throw new Error('timeout');
      return { id: post.id, rootId: post.root_id };
    },
  };
  const store = new Store(),
    audit = new FakeAudit();
  const service = new ProjectDriverQuestions({
    store,
    claims: { locate: async () => run },
    planka,
    policy: { current: async () => policy },
    transport,
    audit,
    wake: () => {},
    cardBaseUrl: 'https://boards.example.test',
  });
  return { f, service, store, audit, transport };
}
test('intent is explicit, bounded, one question and an identifier-only work reference', () => {
  assert.equal(questionIntent('## QUESTION\nCasey, which repo?'), null);
  const { f } = fixture();
  assert.equal(questionIntent(f.comment.text).key, 'repo-choice');
  for (const bad of [
    f.comment.text.replace(WORK, 'arbitrary'),
    f.comment.text.replace('card?', 'card? Also grant admin?'),
    f.comment.text.replace('repo-choice', 'bad key'),
  ])
    assert.throws(() => questionIntent(bad));
});
test('registration does not claim delivery; repeat and parallel registration produce one send', async () => {
  const { f, service, store, audit } = fixture();
  await Promise.all([
    service.register({ run: f.run, card: f.card, comment: f.comment }),
    service.register({ run: f.run, card: f.card, comment: f.comment }),
  ]);
  assert.equal(store.rows.size, 1);
  assert.equal(f.sends, 0);
  await assert.rejects(
    service.verifyWork(f.run),
    (e) => e.details.code === 'driver_question_delivery_pending',
  );
  await Promise.all([service.flush(), service.flush()]);
  assert.equal(f.sends, 1);
  await service.flush();
  assert.equal(f.sends, 1);
  assert.equal(
    await service.evidence({ run: f.run, card: f.card, comment: f.comment, policy: f.policy }),
    null,
  );
  assert.equal(audit.events.filter((x) => x.event === 'driver.question.delivered').length, 1);
});
test('uncertain writes reconcile a durable receipt without resending', async () => {
  const { f, service, store } = fixture();
  f.failSend = true;
  await service.register({ run: f.run, card: f.card, comment: f.comment });
  await service.flush();
  assert.equal((await store.get('hub', '1')).status, 'uncertain');
  await service.flush();
  assert.equal(f.sends, 1);
  assert.equal((await store.get('hub', '1')).status, 'delivered');
});
test('an uncertain send without a receipt stays blocked and never retries blind', async () => {
  const { f, service, store } = fixture();
  f.failSend = true;
  f.loseReceipt = true;
  await service.register({ run: f.run, card: f.card, comment: f.comment });
  await service.flush();
  await service.flush();
  assert.equal(f.sends, 1);
  assert.equal((await store.get('hub', '1')).status, 'uncertain');
  await assert.rejects(service.verifyWork(f.run));
});
test('policy, current claim, author, scope and mention restrictions fail closed', async () => {
  for (const mutate of [
    (x) => (x.f.policy.conventions.project_driver_question_relay = false),
    (x) => (x.f.run.status = 'pending'),
    (x) => (x.f.comment.by = 'untrusted'),
    (x) => (x.f.card.name = 'EC-CUTOVER'),
    (x) =>
      (x.f.comment.text = x.f.comment.text.replace(
        'Which repository',
        '@channel Which repository',
      )),
  ]) {
    const x = fixture();
    mutate(x);
    await assert.rejects(
      x.service.register({ run: x.f.run, card: x.f.card, comment: x.f.comment }),
    );
    assert.equal(x.f.sends, 0);
    assert.equal(x.store.rows.size, 0);
  }
});
test('different facts require the actual decider answer, not an arbitrary post', async () => {
  const { f, service } = fixture();
  await service.register({ run: f.run, card: f.card, comment: f.comment });
  await service.flush();
  const next = {
    ...f.comment,
    id: '5',
    text: f.comment.text
      .replace('repo-choice', 'next-fact')
      .replace(
        'Which repository is approved for this card?',
        'Which release branch is approved for this card?',
      ),
  };
  await assert.rejects(
    service.register({ run: f.run, card: f.card, comment: next }),
    /outstanding/,
  );
  f.posts.push({ id: 'answer', user_id: 'someone-else', create_at: 101 });
  next.text += '\nresolves_answer_post_id: answer';
  await assert.rejects(
    service.register({ run: f.run, card: f.card, comment: next }),
    /decider answer/,
  );
  f.posts.at(-1).user_id = 'decider-user';
  f.comment = next;
  await service.register({ run: f.run, card: f.card, comment: next });
  await service.flush();
  assert.equal(f.sends, 2);
});
test('a cancelled-before-send card causes no chat and does not block a completed card', async () => {
  const { f, service, store } = fixture();
  await service.register({ run: f.run, card: f.card, comment: f.comment });
  f.closed = true;
  await service.flush();
  assert.equal(f.sends, 0);
  assert.equal((await store.get('hub', '1')).status, 'cancelled');
  await service.verifyWork(f.run);
});
test('source edits before sending cancel the unsent intent; normal comments are inert', async () => {
  const { f, service, store } = fixture();
  assert.equal(
    await service.observe(principal, { cardId: '1', text: '## SWEEP DRIVER\nbookkeeping' }),
    undefined,
  );
  await service.register({ run: f.run, card: f.card, comment: f.comment });
  f.comment.text = f.comment.text.replace('Which repository', 'Which branch');
  await service.flush();
  assert.equal(f.sends, 0);
  assert.equal((await store.get('hub', '1')).status, 'cancelled');
});
test('observer verifies the actual claim holder and event card binding', async () => {
  const { f, service } = fixture();
  assert.equal(
    (await service.observe(principal, { cardId: '1', text: f.comment.text })).status,
    'pending',
  );
  f.run.ackedBy = 'another actor';
  await assert.rejects(
    service.observe(principal, { cardId: '1', text: f.comment.text }),
    /not claimed/,
  );
  const other = fixture();
  other.f.run.kind = 'event';
  other.f.run.caps = { event: 'card.stall', cardId: 'different-card' };
  await assert.rejects(
    other.service.register({ run: other.f.run, card: other.f.card, comment: other.f.comment }),
    /claimed driver/,
  );
});
test('transport validates hub team before sending and marks the question for reconciliation', async () => {
  const calls = [];
  let wrong = false;
  const fetchImpl = async (url, opts) => {
    calls.push({ url, opts });
    let body = {};
    if (url.includes('/teams/name/')) body = { id: 'hub-team' };
    else if (url.includes('/channels/'))
      body = { id: 'ch', team_id: wrong ? 'foreign-team' : 'hub-team' };
    else if (url.endsWith('/thread')) body = { posts: {} };
    else if (opts.method === 'GET') body = { id: ROOT, channel_id: 'ch', root_id: '' };
    else body = { id: 'newpost', root_id: ROOT };
    return new Response(JSON.stringify(body), { status: 200 });
  };
  const transport = driverQuestionTransport({
    url: 'https://chat.example.test',
    token: 'example-token',
    team: 'hub',
    fetchImpl,
  });
  const thread = await transport.thread(ROOT);
  await transport.post({ thread, message: '@casey — which repo?', questionId: 'q' });
  const sent = JSON.parse(calls.find((x) => x.opts.method === 'POST').opts.body);
  assert.equal(sent.root_id, ROOT);
  assert.equal(sent.props.axle_driver_question_id, 'q');
  assert.equal(sent.props.from_axle, true);
  wrong = true;
  await assert.rejects(transport.thread(ROOT), /outside-hub/);
  assert.equal(calls.filter((x) => x.opts.method === 'POST').length, 1);
});
test('parallel different facts cannot borrow each others delivered receipt', async () => {
  const { f, service, store } = fixture();
  const other = {
    ...f.comment,
    id: '5',
    text: f.comment.text
      .replace('repo-choice', 'region-choice')
      .replace('Which repository', 'Which region'),
  };
  const results = await Promise.allSettled([
    service.register({ run: f.run, card: f.card, comment: f.comment }),
    service.register({ run: f.run, card: f.card, comment: other }),
  ]);
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
  assert.equal(store.rows.size, 1);
});
test('new ops-root timeout reconciles a channel receipt without a second post', async () => {
  const { f, service, store, transport } = fixture();
  f.card.state = {};
  f.failSend = true;
  transport.findInChannel = async () => {
    const p = f.posts[0];
    return p ? { id: p.id, rootId: p.root_id } : null;
  };
  await service.register({ run: f.run, card: f.card, comment: f.comment });
  await service.flush();
  assert.equal((await store.get('hub', '1')).status, 'uncertain');
  await service.flush();
  assert.equal((await store.get('hub', '1')).status, 'delivered');
  assert.equal(f.sends, 1);
});

test('a receipt persistence failure after posting never makes the question sendable again', async () => {
  const { f, service, store } = fixture();
  const note = store.note.bind(store);
  let fail = true;
  store.note = async (q, status, opts) => {
    if (status === 'delivered' && fail) {
      fail = false;
      throw new Error('db unavailable');
    }
    return note(q, status, opts);
  };
  await service.register({ run: f.run, card: f.card, comment: f.comment });
  await service.flush();
  assert.equal((await store.get('hub', '1')).status, 'uncertain');
  await service.flush();
  assert.equal(f.sends, 1);
  assert.equal((await store.get('hub', '1')).status, 'delivered');
});
test('audit failure after durable delivery cannot downgrade or resend a receipt', async () => {
  const { f, service, store, audit } = fixture();
  const append = audit.append.bind(audit);
  audit.append = async (e) => {
    if (e.event === 'driver.question.delivered') throw new Error('audit unavailable');
    return append(e);
  };
  await service.register({ run: f.run, card: f.card, comment: f.comment });
  await service.flush();
  await service.flush();
  assert.equal((await store.get('hub', '1')).status, 'delivered');
  assert.equal(f.sends, 1);
});

test('focused events can finish after moving the card Done and ignore untrusted malformed intents', async () => {
  const { f, service } = fixture();
  Object.assign(f.run, {
    kind: 'event',
    // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
    postId: 'event:' + 'a'.repeat(24),
    caps: { event: 'card.stall', cardId: '1' },
  });
  f.comment.by = 'stranger';
  f.comment.text = f.comment.text.replace(WORK, f.run.postId).replace('repo-choice', 'invalid key');
  await service.verifyWork(f.run);
  f.closed = true;
  await service.verifyWork(f.run);
});

test('delivery rechecks scope after registration and tenant queries are bounded', async () => {
  const { f, service, store } = fixture();
  await service.register({ run: f.run, card: f.card, comment: f.comment });
  f.card.name = 'EC-CUTOVER';
  await service.flush();
  assert.equal(f.sends, 0);
  assert.equal((await store.get('hub', '1')).status, 'cancelled');
  const calls = [];
  const sqlStore = new DriverQuestionStore({
    query: async (sql, args) => {
      calls.push({ sql, args });
      return { rows: [] };
    },
  });
  await sqlStore.pending('tenant-x');
  await sqlStore.forWork(WORK, 'tenant-x');
  assert.match(calls[0].sql, /WHERE slug=\$1 AND \(/);
  assert.deepEqual(calls[0].args, ['tenant-x']);
  assert.match(calls[1].sql, /AND slug=\$2/);
  assert.deepEqual(calls[1].args, [WORK, 'tenant-x']);
});
