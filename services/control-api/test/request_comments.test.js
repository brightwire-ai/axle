// Append-only request comments. A comment is not a decision: it does not write the
// requests row, so payloadHash and updatedAt stay valid for approve/reject/close/applied.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { requestPayloadHash } from '../src/confirmations.js';
import {
  COMMENT_BODY_MAX,
  commentAuthor,
  normalizeCommentBody,
  Requests,
} from '../src/requests.js';
import { FakeAudit, FakeReqPool } from './fakes.js';

const admin = {
  kind: 'human',
  role: 'hub-admin',
  binding: 'hub',
  email: 'Casey@Brightwire.ai',
  subject: 'casey',
  scopes: ['requests:read', 'requests:approve'],
};
const agent = { kind: 'hub-agent', role: 'modelops', persona: 'miguel', scopes: [] };
const spoke = { kind: 'tenant', slug: 'canary', persona: 'owner' };
const otherSpoke = { kind: 'tenant', slug: 'other', persona: 'owner' };
const spokeAdmin = {
  kind: 'human',
  role: 'spoke-admin',
  binding: 'tenant:canary',
  email: 'it@canary.example',
  scopes: ['secrets:write-value'],
};
const otherAdmin = {
  kind: 'human',
  role: 'spoke-admin',
  binding: 'tenant:other',
  email: 'it@other.example',
  scopes: ['secrets:write-value'],
};

function build() {
  const audit = new FakeAudit();
  const pool = new FakeReqPool({ now: () => Date.parse('2026-10-23T12:00:00.000Z') });
  const requests = new Requests({
    pool,
    audit,
    github: null,
    fleet: {},
    now: () => Date.parse('2026-10-23T15:00:00.000Z'),
  });
  return { audit, pool, requests };
}

async function support(requests, slug = 'canary') {
  return requests.create(
    slug,
    {
      kind: 'support',
      summary: 'gateway will not start',
      payload: { category: 'incident', severity: 'high' },
    },
    spoke,
  );
}

test('schema stores comments append-only and off the requests row', () => {
  const sql = readFileSync(new URL('../src/schema.sql', import.meta.url), 'utf8');
  assert.match(sql, /CREATE TABLE IF NOT EXISTS request_comments/);
  assert.match(sql, /request_comments is append-only/);
  assert.match(sql, /BEFORE UPDATE OR DELETE ON request_comments/);
  assert.doesNotMatch(sql, /ALTER TABLE requests ADD COLUMN IF NOT EXISTS comments/);
});

test('comment author comes from the verified principal', () => {
  assert.equal(commentAuthor(admin), 'hub-admin:casey@brightwire.ai');
  assert.equal(commentAuthor(agent), 'hub-agent:miguel');
  assert.equal(commentAuthor({ kind: 'hub' }), 'hub');
  assert.equal(commentAuthor(spoke), 'spoke:canary:owner');
  assert.equal(commentAuthor(spokeAdmin), 'spoke-admin:it@canary.example');
  assert.equal(commentAuthor({ kind: 'hub-agent', role: 'support' }), null);
});

test('normalizeCommentBody caps length and redacts secrets', () => {
  const token = `ghp_${'A'.repeat(36)}`;
  const redacted = normalizeCommentBody(`token ${token} in the log`);
  assert.equal(redacted.body.includes(token), false);
  assert.match(redacted.body, /\[redacted:github-token\]/);
  assert.equal(redacted.redactions['github-token'], 1);
  assert.throws(() => normalizeCommentBody(''), /markdown text/);
  assert.throws(() => normalizeCommentBody('   '), /markdown text/);
  assert.throws(() => normalizeCommentBody('x'.repeat(COMMENT_BODY_MAX + 1)), /at most 4000/);
  assert.throws(() => normalizeCommentBody('ok\u0000'), /markdown text/);
  assert.equal(normalizeCommentBody('ok').body, 'ok');
});

test('hub admin and hub agent append comments; the requests row and hash stay put', async () => {
  const { requests, audit, pool } = build();
  const created = await support(requests);
  const fixed = new Date('2026-10-01T00:00:00.000Z');
  pool.rows[0].updatedAt = fixed;
  const before = await requests.get(created.id);
  const hash = requestPayloadHash(before);
  const first = await requests.addComment(created.id, admin, {
    body: 'Looked at the gateway log.\nNo crash loop.',
  });
  assert.equal(first.comment.author, 'hub-admin:casey@brightwire.ai');
  assert.equal(first.comment.body, 'Looked at the gateway log.\nNo crash loop.');
  assert.equal(first.request.status, 'open');
  assert.equal(first.request.updatedAt, fixed.toISOString());
  assert.equal(first.request.payloadHash, hash);
  assert.equal(first.request.decidedBy, null);
  assert.equal(pool.rows[0].updatedAt, fixed);
  assert.equal(pool.rows[0].status, 'open');

  const token = `ghp_${'B'.repeat(36)}`;
  const second = await requests.addComment(created.id, agent, { body: `second note ${token}` });
  assert.equal(second.comment.author, 'hub-agent:miguel');
  assert.equal(second.comment.body.includes(token), false);
  assert.match(second.comment.body, /\[redacted:github-token\]/);
  const ev = audit.events.find(
    (e) => e.event === 'request.commented' && e.data.commentId === second.comment.id,
  );
  assert.equal(ev.actor, 'hub-agent:miguel');
  assert.equal(JSON.stringify(ev).includes(token), false);
  assert.equal(ev.data.redactionCount, 1);

  const got = await requests.get(created.id);
  assert.equal(got.status, 'open');
  assert.equal(got.updatedAt, fixed);
  assert.deepEqual(
    got.comments.map((c) => c.author),
    ['hub-admin:casey@brightwire.ai', 'hub-agent:miguel'],
  );
  assert.equal(requestPayloadHash(got), hash);
  const listed = await requests.list({ slug: 'canary' });
  assert.equal(listed[0].comments, undefined, 'list responses omit comment bodies');

  const only = await requests.listComments(created.id, spoke);
  assert.equal(only.comments.length, 2);
  assert.equal(only.comments[1].body.includes(token), false);

  await requests.addComment(created.id, { kind: 'hub' }, { body: 'break-glass note' });
  const closed = await requests.get(created.id);
  pool.rows[0].status = 'closed';
  pool.rows[0].closeReason = 'duplicate';
  const onClosed = await requests.addComment(created.id, admin, {
    body: 'still a note after close',
  });
  assert.equal(onClosed.request.status, 'closed');
  assert.equal((await requests.get(created.id)).status, 'closed');
  assert.ok(closed.comments.length >= 3);
});

test('the owning spoke may comment; another spoke, a spoke user, and a runner may not', async () => {
  const { requests } = build();
  const created = await support(requests);
  const fromSpoke = await requests.addComment(created.id, spoke, {
    body: 'the attachment name is Parliament-MSA.pdf',
  });
  assert.equal(fromSpoke.comment.author, 'spoke:canary:owner');
  const fromAdmin = await requests.addComment(created.id, spokeAdmin, {
    body: 'saved a copy in the allowlisted folder',
  });
  assert.equal(fromAdmin.comment.author, 'spoke-admin:it@canary.example');
  await assert.rejects(
    requests.addComment(created.id, otherSpoke, { body: 'from the other spoke' }),
    (e) => e.status === 403 && /owning spoke/.test(e.message),
  );
  await assert.rejects(
    requests.addComment(created.id, otherAdmin, { body: 'from the other admin' }),
    (e) => e.status === 403 && /owning spoke/.test(e.message),
  );
  await assert.rejects(
    requests.addComment(
      created.id,
      { kind: 'human', role: 'spoke-user', binding: 'tenant:canary', email: 'a@canary.example' },
      { body: 'user' },
    ),
    (e) => e.status === 403,
  );
  await assert.rejects(
    requests.addComment(created.id, { kind: 'runner', runnerId: 'r1' }, { body: 'runner' }),
    (e) => e.status === 403,
  );
  await assert.rejects(
    requests.addComment(created.id, { kind: 'hub-agent', role: 'support' }, { body: 'no persona' }),
    (e) => e.status === 403 && /persona/.test(e.message),
  );
  await assert.rejects(
    requests.addComment('missing', admin, { body: 'nope' }),
    (e) => e.status === 404,
  );
  await assert.rejects(
    requests.addComment(created.id, admin, { body: 'x', author: 'hub-admin:forged@example' }),
    (e) => e.status === 400 && /unexpected field author/.test(e.message),
  );
  await assert.rejects(requests.addComment(created.id, admin, {}), (e) => e.status === 400);
  await assert.rejects(
    requests.addComment(created.id, admin, { body: '' }),
    (e) => e.status === 400,
  );

  const own = await requests.listComments(created.id, spoke);
  assert.equal(own.comments.length, 2);
  await assert.rejects(requests.listComments(created.id, otherSpoke), (e) => e.status === 403);
  const asAdmin = await requests.listComments(created.id, spokeAdmin);
  assert.equal(asAdmin.slug, 'canary');
  await assert.rejects(requests.listComments(created.id, otherAdmin), (e) => e.status === 403);
  await assert.rejects(
    requests.listComments(created.id, {
      kind: 'human',
      role: 'spoke-user',
      binding: 'tenant:canary',
    }),
    (e) => e.status === 403,
  );
  await assert.rejects(
    requests.listComments(created.id, {
      kind: 'human',
      role: 'hub-admin',
      binding: 'hub',
      scopes: [],
    }),
    (e) => e.status === 403 && /requests:read/.test(e.message),
  );
  const asAgent = await requests.listComments(created.id, agent);
  assert.equal(asAgent.id, created.id);
  await requests.addComment(created.id, admin, { body: 'visible to the owning spoke' });
  assert.equal((await requests.listComments(created.id, spoke)).comments.length, 3);
  assert.equal((await requests.get(created.id)).comments.length, 3);
});
