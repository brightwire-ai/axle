import assert from 'node:assert/strict';
import { test } from 'node:test';
import { requestListFilter } from '../src/app.js';
import { Requests } from '../src/requests.js';
import { FakeAudit, FakeReqPool } from './fakes.js';

const q = (s) => new URLSearchParams(s);

test('request list filter: defaults, kind and limit', () => {
  assert.deepEqual(requestListFilter(q('')), {
    status: undefined,
    kind: undefined,
    limit: 100,
    order: 'newest',
    comments: true,
  });
  assert.deepEqual(requestListFilter(q('status=needs-human&kind=support&limit=500')), {
    status: 'needs-human',
    kind: 'support',
    limit: 500,
    order: 'newest',
    comments: true,
  });
});

test('request list filter: comma-separated status and oldest-first order', () => {
  assert.deepEqual(requestListFilter(q('status=open,needs-human&order=oldest')).status, [
    'open',
    'needs-human',
  ]);
  assert.equal(requestListFilter(q('status=open,needs-human&order=oldest')).order, 'oldest');
  assert.equal(requestListFilter(q('status=open,open')).status, 'open');
  assert.equal(requestListFilter(q('status= open , needs-human ')).status.length, 2);
});

test('request list filter: the project-sweep ticket read (docs/skills/shared/project-sweep) is one valid query', () => {
  assert.deepEqual(requestListFilter(q('status=open,needs-human&order=oldest&limit=500')), {
    status: ['open', 'needs-human'],
    kind: undefined,
    limit: 500,
    order: 'oldest',
    comments: true,
  });
  assert.throws(() => requestListFilter(q('status=blocked')), /status must be one or more of/);
});

test('request list filter: rejects unknown kinds, states, orders and out-of-range limits', () => {
  assert.throws(() => requestListFilter(q('kind=nope')), /kind must be one of/);
  assert.throws(() => requestListFilter(q('status=pending')), /status must be one or more of/);
  assert.throws(() => requestListFilter(q('status=open,nope')), /status must be one or more of/);
  assert.throws(() => requestListFilter(q('order=age')), /order must be newest or oldest/);
  for (const l of ['0', '501', '1.5', 'x'])
    assert.throws(() => requestListFilter(q(`limit=${l}`)), /limit must be/);
});

test('request list: several states, oldest first, and a comment summary without bodies', async () => {
  let clock = Date.parse('2026-10-07T12:00:00.000Z');
  const pool = new FakeReqPool({ now: () => clock });
  const requests = new Requests({
    pool,
    audit: new FakeAudit(),
    github: null,
    fleet: {},
    now: () => clock,
  });
  const spoke = { kind: 'tenant', slug: 'canary', persona: 'main' };
  const make = async (summary) => {
    const r = await requests.create(
      'canary',
      { kind: 'support', summary, payload: { category: 'question' } },
      spoke,
    );
    clock += 3_600_000;
    return r;
  };
  const oldest = await make('oldest waiting ticket');
  const middle = await make('middle ticket');
  const newest = await make('newest ticket');
  pool.rows.find((r) => r.id === middle.id).status = 'needs-human';
  pool.rows.find((r) => r.id === newest.id).status = 'applied';

  await requests.addComment(
    middle.id,
    { kind: 'hub-agent', role: 'support', persona: 'sonya-support', scopes: [] },
    { body: 'Classified: support/access. Owner: sonya-support.' },
  );
  clock += 60_000;
  await requests.addComment(
    middle.id,
    { kind: 'hub-agent', role: 'support', persona: 'main', scopes: [] },
    { body: 'Decision needed: hub admin assistant marks applied after the grant.' },
  );

  const queue = await requests.list({
    status: ['open', 'needs-human'],
    order: 'oldest',
    comments: true,
  });
  assert.deepEqual(
    queue.map((r) => r.id),
    [oldest.id, middle.id],
  );
  assert.equal(queue[0].commentCount, 0);
  assert.equal(queue[0].lastCommentAt, null);
  assert.equal(queue[0].lastCommentBy, null);
  assert.equal(queue[1].commentCount, 2);
  assert.equal(queue[1].lastCommentBy, 'hub-agent:main');
  assert.match(queue[1].lastCommentAt, /^2026-10-07T/);
  assert.equal('comments' in queue[1], false);

  const newestFirst = await requests.list({});
  assert.deepEqual(
    newestFirst.map((r) => r.id),
    [newest.id, middle.id, oldest.id],
  );
  assert.equal('commentCount' in newestFirst[0], false);

  const single = await requests.list({ status: ['needs-human'], comments: true });
  assert.deepEqual(
    single.map((r) => r.id),
    [middle.id],
  );
});
