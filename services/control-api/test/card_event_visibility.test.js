import assert from 'node:assert/strict';
import test from 'node:test';
import {
  CardEventVisibility,
  REVISION_ACTION_SKEW_MS,
  revisionReceipt,
} from '../src/card-event-visibility.js';

const anchor = '2026-11-19T00:00:00.000Z';
function setup({
  events = [],
  history = [],
  comments = [],
  updatedAt = anchor,
  complete = true,
  fail = false,
  commentsTotal = comments.length + 1,
  cardAfter = null,
  actions = [],
} = {}) {
  const queries = [];
  let cardReads = 0;
  const service = new CardEventVisibility({
    now: () => Date.parse('2026-11-20T00:00:00Z'),
    agents: ['main', 'sonya-support'],
    policy: { current: async () => ({ handles: { hub_admin: 'casey' } }) },
    // biome-ignore lint/correctness/noUnusedFunctionParameters: parameter is part of the existing signature
    gateway: async (tool, args) =>
      tool === 'planka_get_card'
        ? {
            item: (++cardReads > 1 && cardAfter) || { createdAt: anchor, updatedAt, commentsTotal },
          }
        : tool === 'planka_list_card_actions'
          ? { complete: true, actions }
          : { complete, comments: [{ id: '42', createdAt: anchor, by: 'casey' }, ...comments] },
    pool: {
      query: async (sql, args) => {
        queries.push({ sql, args });
        if (fail) throw Error('down');
        return { rows: sql.includes('UNION ALL') ? events : history };
      },
    },
  });
  return { service, queries };
}
test('enumerates pending assistant and claimed seat at one snapshot without responder filters/limits', async () => {
  const { service, queries } = setup({
    events: [
      {
        source: 'mention_queue',
        id: 'e1',
        eventIds: ['e1', 'e2'],
        status: 'acked',
        responder: 'assistant',
      },
      { source: 'directives', id: 'd1', status: 'dispatched', responder: 'main' },
    ],
  });
  const out = await service.read({ cardId: '1', decisionAnchor: '42' });
  assert.equal(out.visibility, 'complete');
  assert.equal(out.provenance, 'authorized');
  assert.deepEqual(
    out.events.map((e) => e.id),
    ['e1', 'e2', 'd1'],
  );
  assert.doesNotMatch(queries[0].sql, /LIMIT|responder\s*=/i);
  assert.deepEqual(out.sources, ['mention_queue', 'directives']);
});
test('explicit cross-source empty enumeration is complete; there is no responder-filtered API', async () => {
  assert.equal(
    (await setup().service.read({ cardId: '1', decisionAnchor: '42' })).visibility,
    'complete',
  );
});
test('missing anchor, truncated comments and unavailable sources never claim complete', async () => {
  for (const [options, decisionAnchor] of [
    [{}, 'missing'],
    [{ complete: false }, '42'],
    [{ fail: true }, '42'],
  ]) {
    assert.equal(
      (await setup(options).service.read({ cardId: '1', decisionAnchor })).visibility,
      'unknown',
    );
  }
});
test('latest description edit needs an actual editor; comments alone are insufficient', async () => {
  const updatedAt = '2026-11-19T01:00:00Z';
  assert.equal(
    (
      await setup({ updatedAt, comments: [{ by: 'casey', createdAt: updatedAt }] }).service.read({
        cardId: '1',
        decisionAnchor: '42',
      })
    ).provenance,
    'insufficient',
  );
  for (const [username, expected] of [
    ['main', 'authorized'],
    ['intruder', 'unauthorized'],
  ]) {
    const out = await setup({
      updatedAt,
      history: [
        { data: { event: 'cardUpdate', itemAt: updatedAt, editor: { id: '7', username } } },
      ],
    }).service.read({ cardId: '1', decisionAnchor: '42' });
    assert.equal(out.provenance, expected);
  }
});
test('unrecognized comment editor fails closed', async () => {
  const out = await setup({
    comments: [{ userId: '7', by: 'intruder', createdAt: '2026-11-19T01:00:00Z' }],
  }).service.read({ cardId: '1', decisionAnchor: '42' });
  assert.equal(out.provenance, 'unauthorized');
});

test('Planka underscore usernames resolve to the configured hub seat identity', async () => {
  const out = await setup({
    comments: [{ userId: '7', by: 'sonya_support', createdAt: '2026-11-19T01:00:00Z' }],
  }).service.read({ cardId: '1', decisionAnchor: '42' });
  assert.equal(out.provenance, 'authorized');
});

const commentAt = '2026-11-19T01:00:00.000Z';
const counterComment = {
  id: '99',
  userId: 'main-id',
  by: 'main',
  createdAt: commentAt,
  updatedAt: null,
};
test('attributes only a narrow, fully enumerated, stable comment-counter revision', async () => {
  for (const delta of [2, 3, 6, 10]) {
    const updatedAt = new Date(Date.parse(commentAt) + delta).toISOString();
    const out = await setup({ updatedAt, comments: [counterComment] }).service.read({
      cardId: '1',
      decisionAnchor: '42',
    });
    assert.equal(out.visibility, 'complete');
    assert.equal(out.provenance, 'authorized');
    assert.equal(out.revisionAttribution.commentId, '99');
    assert.equal(out.revisionAttribution.deltaMs, delta);
    assert.equal(out.revisionAttribution.snapshotStable, true);
  }
});
test('later content edits, missing counters, edited/unknown comments and intervening activity fail closed', async () => {
  const updatedAt = '2026-11-19T01:00:00.006Z';
  const cases = [
    { updatedAt: '2026-11-19T01:00:00.011Z', comments: [counterComment] },
    { updatedAt, comments: [counterComment], commentsTotal: 3 },
    { updatedAt, comments: [{ ...counterComment, userId: null }] },
    { updatedAt, comments: [{ ...counterComment, by: 'intruder' }] },
    { updatedAt, comments: [{ ...counterComment, updatedAt: '2026-11-19T01:00:00.004Z' }] },
    {
      updatedAt,
      comments: [counterComment],
      actions: [{ actor: 'main', timestamp: '2026-11-19T01:00:00.002Z' }],
    },
  ];
  for (const c of cases)
    assert.notEqual(
      (await setup(c).service.read({ cardId: '1', decisionAnchor: '42' })).provenance,
      'authorized',
    );
});
test('a content edit during the read invalidates comment-touch attribution', async () => {
  const updatedAt = '2026-11-19T01:00:00.006Z';
  const out = await setup({
    updatedAt,
    comments: [counterComment],
    cardAfter: { createdAt: anchor, updatedAt, commentsTotal: 2, description: 'changed' },
  }).service.read({ cardId: '1', decisionAnchor: '42' });
  assert.equal(out.provenance, 'insufficient');
  assert.ok(out.reasons.includes('card-changed-during-read'));
});

const revisedAt = '2026-11-19T02:00:00.000Z';
const offset = (ms) => new Date(Date.parse(revisedAt) + ms).toISOString();
const readRevision = (options) =>
  setup({ updatedAt: revisedAt, ...options }).service.read({ cardId: '1', decisionAnchor: '42' });
const hookRow = (ms, editor = { id: '7', username: 'main' }, event = 'cardUpdate') => ({
  data: { event, itemAt: offset(ms), editor },
});
test('an authorized moveCard or updateCard action inside the skew window is attributed', async () => {
  assert.equal(REVISION_ACTION_SKEW_MS, 50);
  for (const [type, delta] of [
    ['moveCard', 14],
    ['updateCard', -9],
    ['moveCard', 50],
    ['updateCard', -50],
  ]) {
    const out = await readRevision({
      actions: [{ type, actor: 'main', timestamp: offset(delta) }],
    });
    assert.equal(out.provenance, 'authorized');
    assert.deepEqual(out.reasons, []);
    assert.deepEqual(out.revisionAttribution, {
      kind: 'action-skew',
      source: 'activity',
      actor: 'main',
      receiptAt: offset(delta),
      cardRevision: revisedAt,
      deltaMs: delta,
      windowMs: 50,
    });
  }
});
test('a cardUpdate webhook receipt with an editor inside the skew window is attributed', async () => {
  const out = await readRevision({ history: [hookRow(-3)] });
  assert.equal(out.provenance, 'authorized');
  assert.deepEqual(out.revisionAttribution, {
    kind: 'hook-skew',
    source: 'card',
    actor: 'main',
    receiptAt: offset(-3),
    cardRevision: revisedAt,
    deltaMs: -3,
    windowMs: 50,
  });
});
test('an action and a webhook naming the same person are one actor, not a conflict', async () => {
  const out = await readRevision({
    actions: [{ type: 'updateCard', actor: 'sonya_support', userId: '7', timestamp: offset(14) }],
    history: [hookRow(20, { id: '7', username: 'sonya-support' })],
  });
  assert.equal(out.provenance, 'authorized');
  assert.equal(out.revisionAttribution.kind, 'action-skew');
});
test('exact matches are unchanged and record no revision attribution', async () => {
  for (const options of [
    { actions: [{ actor: 'main', timestamp: revisedAt }] },
    { history: [hookRow(0)] },
  ]) {
    const out = await readRevision(options);
    assert.equal(out.provenance, 'authorized');
    assert.equal('revisionAttribution' in out, false);
  }
});
test('skewed receipts that are late, anonymous, conflicting, untyped or missing stay insufficient', async () => {
  const move = (ms, extra = {}) => ({
    type: 'moveCard',
    actor: 'main',
    timestamp: offset(ms),
    ...extra,
  });
  const cases = {
    'action 51 ms after': { actions: [move(51)] },
    'action 51 ms before': { actions: [move(-51)] },
    'hook 51 ms after': { history: [hookRow(51)] },
    'two actors in the window': { actions: [move(14), move(-10, { actor: 'casey' })] },
    'action and hook disagree': {
      actions: [move(14)],
      history: [hookRow(20, { id: '8', username: 'casey' })],
    },
    'same name, different id': {
      actions: [move(14, { userId: '9' })],
      history: [hookRow(20)],
    },
    'action without actor': { actions: [move(14, { actor: null })] },
    'hook without editor id': { history: [hookRow(-3, { id: null, username: 'main' })] },
    'hook without editor username': { history: [hookRow(-3, { id: '7' })] },
    'hook with blank editor username': { history: [hookRow(-3, { id: '7', username: '   ' })] },
    'hook without editor username alongside trusted action': {
      actions: [move(14)],
      history: [hookRow(20, { id: '7' })],
    },
    'hook without editor': { history: [hookRow(-3, null)] },
    'no receipt at all': {},
    'untyped action': { actions: [{ actor: 'main', timestamp: offset(14) }] },
    'other action type': { actions: [move(14, { type: 'createCard' })] },
    'comment hook only': { history: [hookRow(-3, undefined, 'commentCreate')] },
    'unparseable timestamp': { actions: [move(0, { timestamp: 'not-a-date' })] },
  };
  for (const [name, options] of Object.entries(cases)) {
    const out = await readRevision(options);
    assert.equal(out.provenance, 'insufficient', name);
    assert.ok(out.reasons.includes('latest-card-edit-not-attributed'), name);
    assert.equal('revisionAttribution' in out, false, name);
  }
});
test('an untrusted actor inside the skew window is unauthorized', async () => {
  for (const options of [
    { actions: [{ type: 'moveCard', actor: 'intruder', timestamp: offset(14) }] },
    { history: [hookRow(-3, { id: '66', username: 'intruder' })] },
  ]) {
    const out = await readRevision(options);
    assert.equal(out.provenance, 'unauthorized');
    assert.equal(out.revisionAttribution.actor, 'intruder');
  }
});
test('an edit between the skewed receipt and the revision leaves it unattributed', async () => {
  const move = { type: 'moveCard', actor: 'main', timestamp: offset(14) };
  for (const options of [
    { actions: [move, { actor: 'main', timestamp: offset(5) }] },
    { actions: [move, { type: 'createCard', actor: 'casey', timestamp: offset(13) }] },
    { actions: [move], history: [hookRow(5, undefined, 'commentCreate')] },
    { actions: [move], history: [hookRow(5)] },
    {
      actions: [move],
      comments: [{ id: '50', by: 'main', createdAt: offset(5) }],
    },
    {
      actions: [move],
      comments: [{ id: '50', by: 'main', createdAt: offset(-900), updatedAt: offset(5) }],
      history: [
        {
          data: {
            event: 'commentUpdate',
            itemId: '50',
            itemAt: offset(5),
            editor: { id: '7', username: 'main' },
          },
        },
      ],
    },
  ]) {
    const out = await readRevision(options);
    assert.equal(out.provenance, 'insufficient');
    assert.ok(out.reasons.includes('latest-card-edit-not-attributed'));
  }
  // Writes outside the open interval do not intervene.
  const out = await readRevision({
    actions: [move, { actor: 'main', timestamp: offset(15) }],
    history: [hookRow(-1, undefined, 'commentCreate')],
  });
  assert.equal(out.provenance, 'authorized');
});
test('revisionReceipt ignores revisions at or before the anchor and counts comment edits', () => {
  const since = Date.parse(anchor);
  const card = { createdAt: anchor, updatedAt: revisedAt };
  const move = { type: 'moveCard', actor: 'main', timestamp: offset(14) };
  assert.equal(revisionReceipt({ createdAt: anchor, updatedAt: anchor }, [move], [], since), null);
  assert.equal(revisionReceipt(card, [move], [], Date.parse(offset(14))), null);
  assert.equal(revisionReceipt(card, [move], [], since).kind, 'action-skew');
  assert.equal(
    revisionReceipt(card, [move], [], since, [
      { id: '50', createdAt: offset(-900), updatedAt: offset(5) },
    ]),
    null,
  );
  assert.equal(
    revisionReceipt(card, [move], [], since, [
      { id: '50', createdAt: offset(-900), updatedAt: offset(-900) },
    ]).deltaMs,
    14,
  );
});
test('revisionReceipt rejects webhooks missing a usable editor username', () => {
  const since = Date.parse(anchor);
  const card = { createdAt: anchor, updatedAt: revisedAt };
  const move = { type: 'moveCard', actor: 'main', timestamp: offset(14) };
  for (const editor of [{ id: '7' }, { id: '7', username: '   ' }]) {
    assert.equal(revisionReceipt(card, [], [hookRow(-3, editor)], since), null);
    assert.equal(revisionReceipt(card, [], [hookRow(0, editor)], since), null);
    assert.equal(revisionReceipt(card, [move], [hookRow(20, editor)], since), null);
  }
});
