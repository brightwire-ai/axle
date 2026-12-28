// Hub ticket follow-up timer (docs/plan/hub-ticket-loop-plan.md).

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MemoryMentionQueue } from '../src/mention-queue.js';
import { Requests } from '../src/requests.js';
import {
  FOLLOWUP_ESCALATED_PREFIX,
  FOLLOWUP_REMINDER_PREFIX,
  followupCount,
  planFollowup,
  TICKET_FOLLOWUP_DEFAULTS,
  TicketFollowup,
} from '../src/ticket-followup.js';
import { buildTicketHubWake, ticketWakeCorrelation } from '../src/ticket-wake.js';
import { FakeAudit, FakeDirectives, FakeReqPool } from './fakes.js';

const HOUR = 3_600_000;
const NOW = Date.parse('2026-12-16T20:00:00.000Z');
const cfg = { ...TICKET_FOLLOWUP_DEFAULTS, enabled: true };
const id = '2b5ab0fe-cdde-4fb3-adc3-11b5e0b6bf0b';

function row(over = {}) {
  return {
    id,
    slug: 'brightwire',
    kind: 'support',
    status: 'open',
    createdAt: new Date(NOW - 10 * HOUR).toISOString(),
    updatedAt: new Date(NOW - 10 * HOUR).toISOString(),
    lastCommentAt: new Date(NOW - 6 * HOUR).toISOString(),
    ...over,
  };
}

function wake(n) {
  return {
    type: 'run-turn',
    status: 'done',
    params: { correlationId: ticketWakeCorrelation(id, `fu${n}`) },
  };
}

test('an active open ticket is left alone', () => {
  const r = row({ lastCommentAt: new Date(NOW - HOUR).toISOString() });
  assert.equal(planFollowup(r, { cfg, now: NOW }).action, 'none');
});

test('a quiet open ticket gets follow-up wakes fu1..fu3, then one assistant escalation', () => {
  assert.deepEqual(planFollowup(row(), { cfg, now: NOW }), {
    action: 'wake',
    eventKey: 'fu1',
    n: 1,
  });
  assert.equal(planFollowup(row(), { prior: [wake(1)], cfg, now: NOW }).eventKey, 'fu2');
  const after = planFollowup(row(), { prior: [wake(1), wake(2), wake(3)], cfg, now: NOW });
  assert.equal(after.action, 'escalate');
  const comments = [{ author: 'control-api', body: `${FOLLOWUP_ESCALATED_PREFIX} x` }];
  assert.equal(
    planFollowup(row(), { prior: [wake(1), wake(2), wake(3)], comments, cfg, now: NOW }).action,
    'none',
  );
});

test('a comment wake does not count as a follow-up', () => {
  const comment = {
    type: 'run-turn',
    params: { correlationId: ticketWakeCorrelation(id, 'abcdef12') },
  };
  assert.equal(followupCount(id, [comment, wake(1)]), 1);
});

test('needs-human gets at most maxReminders reminders', () => {
  const r = row({ status: 'needs-human' });
  assert.equal(planFollowup(r, { cfg, now: NOW }).action, 'remind');
  const comments = [1, 2].map(() => ({
    author: 'control-api',
    body: `${FOLLOWUP_REMINDER_PREFIX} x`,
  }));
  assert.equal(planFollowup(r, { comments, cfg, now: NOW }).action, 'none');
  const spoofed = [1, 2].map(() => ({
    author: 'tenant:brightwire/main',
    body: `${FOLLOWUP_REMINDER_PREFIX} x`,
  }));
  assert.equal(planFollowup(r, { comments: spoofed, cfg, now: NOW }).action, 'remind');
});

test('excluded ids and slugs, site-publish, and rows past the lookback are skipped', () => {
  const c = { ...cfg, excludeIds: ['2b5ab0fe'], excludeSlugs: ['other'] };
  assert.equal(planFollowup(row(), { cfg: c, now: NOW }).action, 'none');
  assert.equal(planFollowup(row({ id: 'x1', slug: 'other' }), { cfg: c, now: NOW }).action, 'none');
  assert.equal(planFollowup(row({ kind: 'site-publish' }), { cfg, now: NOW }).action, 'none');
  const old = row({ createdAt: new Date(NOW - 40 * 24 * HOUR).toISOString() });
  assert.equal(planFollowup(old, { cfg, now: NOW }).reason, 'lookback');
});

test('the follow-up wake says followup and tells the seat to close the loop', () => {
  const built = buildTicketHubWake(
    { id, slug: 'brightwire', kind: 'support' },
    { eventKey: 'fu2' },
  );
  assert.match(built.params.message, /Event: followup/);
  assert.match(built.params.message, /tracked_elsewhere/);
  assert.equal(built.params.correlationId, ticketWakeCorrelation(id, 'fu2'));
  const created = buildTicketHubWake({ id, slug: 'brightwire', kind: 'support' });
  assert.match(created.params.message, /Event: created/);
  assert.match(created.params.message, /hub admin assistant/);
});

test('ticket escalation "assistant" enqueues the assistant row even under humanEscalation', async () => {
  const now = () => NOW;
  const posts = [];
  const requests = new Requests({
    pool: new FakeReqPool({ now }),
    audit: new FakeAudit(),
    github: null,
    fleet: {},
    directives: new FakeDirectives(),
    now,
    hubSlug: 'hub',
    humanEscalation: true,
    ticketEscalation: 'assistant',
    chat: { enabled: true, post: async (t) => posts.push(t) },
  });
  requests.mentionQueue = new MemoryMentionQueue();
  const res = await requests.enqueueHubAdminMention(
    { id, slug: 'brightwire', kind: 'support' },
    'hub-agent:sonya-support',
    'r',
  );
  assert.equal(res, 'enqueued');
  assert.equal(posts.length, 0);
});

test('default escalation under humanEscalation still posts the human alert', async () => {
  const now = () => NOW;
  const posts = [];
  const requests = new Requests({
    pool: new FakeReqPool({ now }),
    audit: new FakeAudit(),
    github: null,
    fleet: {},
    directives: new FakeDirectives(),
    now,
    hubSlug: 'hub',
    humanEscalation: true,
    chat: { enabled: true, post: async (t) => posts.push(t) },
  });
  requests.mentionQueue = new MemoryMentionQueue();
  const res = await requests.enqueueHubAdminMention(
    { id, slug: 'brightwire', kind: 'support' },
    'a',
    'r',
  );
  assert.equal(res, 'skipped_human_escalation');
  assert.equal(posts.length, 1);
  const routed = await requests.enqueueHubAdminMention(
    { id, slug: 'brightwire', kind: 'support' },
    'a',
    'r',
    { route: 'assistant' },
  );
  assert.equal(routed, 'enqueued');
});

test('run wakes a quiet open ticket and respects maxPerRun', async () => {
  const calls = [];
  const fake = {
    hubSlug: 'hub',
    directives: { listByTicket: async () => [] },
    list: async () => [row(), row({ id: 'b2', lastCommentAt: null }), row({ id: 'c3' })],
    commentsFor: async () => [],
    safeWakeTicket: async (r, spec) => {
      calls.push([r.id, spec.eventKey]);
      return { woke: true };
    },
    writeRequestComment: async () => {},
    enqueueHubAdminMention: async () => 'enqueued',
  };
  const f = new TicketFollowup({
    requests: fake,
    config: { ...cfg, maxPerRun: 2 },
    now: () => NOW,
  });
  const out = await f.run();
  assert.equal(out.woke, 2);
  assert.deepEqual(calls[0], [id, 'fu1']);
});

test('run escalates to the assistant after the last follow-up', async () => {
  const mentions = [];
  const comments = [];
  const fake = {
    hubSlug: 'hub',
    directives: { listByTicket: async () => [wake(1), wake(2), wake(3)] },
    list: async () => [row()],
    commentsFor: async () => [],
    safeWakeTicket: async () => ({ woke: true }),
    writeRequestComment: async (_r, author, text) => comments.push([author, text]),
    enqueueHubAdminMention: async (_r, _a, reason, opts) => mentions.push([reason, opts]),
  };
  const out = await new TicketFollowup({ requests: fake, config: cfg, now: () => NOW }).run();
  assert.equal(out.escalated, 1);
  assert.equal(mentions[0][1].route, 'assistant');
  assert.ok(comments[0][1].startsWith(FOLLOWUP_ESCALATED_PREFIX));
});

test('disabled does nothing', async () => {
  const f = new TicketFollowup({
    requests: {
      list: async () => {
        throw new Error('no');
      },
    },
    config: {},
  });
  assert.equal(f.start(), false);
  assert.deepEqual(await f.run(), { skipped: true });
});

test('start runs a prompt startup pass without waiting for intervalSeconds and never overlaps with interval ticks', async () => {
  let active = 0;
  let maxConcurrent = 0;
  let runs = 0;
  let releaseFirst;
  const firstStarted = new Promise((resolve) => {
    releaseFirst = resolve;
  });
  let unblockFirst;
  const firstGate = new Promise((resolve) => {
    unblockFirst = resolve;
  });
  const fake = {
    hubSlug: 'hub',
    directives: { listByTicket: async () => [] },
    list: async () => {
      runs += 1;
      active += 1;
      if (active > maxConcurrent) maxConcurrent = active;
      try {
        if (runs === 1) {
          releaseFirst();
          await firstGate;
        }
        return [];
      } finally {
        active -= 1;
      }
    },
    commentsFor: async () => [],
    safeWakeTicket: async () => ({ woke: false }),
    writeRequestComment: async () => {},
    enqueueHubAdminMention: async () => 'enqueued',
  };
  const f = new TicketFollowup({
    requests: fake,
    config: { ...cfg, intervalSeconds: 0.03, startupDelayMs: 5 },
    now: () => NOW,
  });
  try {
    assert.equal(f.start(), true);
    assert.equal(f.start(), false, 'second start is a no-op');
    await firstStarted;
    assert.equal(runs, 1, 'startup pass ran promptly before interval elapsed');
    // Hold the first pass across multiple interval ticks (30ms each) to verify overlap guard.
    await new Promise((r) => setTimeout(r, 85));
    assert.equal(maxConcurrent, 1, 'interval ticks must never overlap an in-flight startup pass');
    assert.equal(runs, 1, 'overlapping interval ticks are skipped while startup pass is running');
    unblockFirst();
    // Wait for one subsequent interval tick to run cleanly after the first finishes.
    await new Promise((r) => setTimeout(r, 60));
    assert.ok(runs >= 2, 'subsequent interval tick runs after startup pass completes');
    assert.equal(maxConcurrent, 1, 'concurrency stays 1 across ticks');
  } finally {
    f.stop();
  }
});
