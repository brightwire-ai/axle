// Hub admin routine scheduler (PRD hub-admin-kit 6.3, F5, F8; ADR-015): cron and time zones, policy resolution,
// shadow mode, live enqueue through the responders ladder, the axle.work.v1 webhook body, failover to the pull
// responder, and routine.missed with one ops line.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import {
  AssistantScheduler,
  cronMatches,
  parseCron,
  resolveCaps,
  resolveSchedule,
  resolveTimezone,
  routineFrontMatter,
  routinePostId,
  zonedParts,
} from '../src/assistant-scheduler.js';
import { log } from '../src/log.js';
import { MemoryMentionQueue, MentionQueueApi } from '../src/mention-queue.js';
import { createMentionHook, parseMentionRouterConfig } from '../src/mention-router.js';
import { scopesForHumanRole } from '../src/scopes.js';
import { FakeAudit } from './fakes.js';

const TOKEN = 'w'.repeat(32);
const SIGNING = 's'.repeat(40);

const POLICY = {
  schema: 'hub-admin-policy.v1',
  hub: { slug: 'hub', chat_provider: 'mattermost' },
  handles: { hub_admin: 'casey' },
  channels: { ops: 'hub-ops' },
  hours: {
    timezone: 'America/Chicago',
    day_start: '05:00',
    hub_hours: '07:00-19:00',
    weekdays_only: true,
  },
  routines: {
    overrides: { 'thread-follow': { schedule: '0 7-19 * * 1-5' } },
    disabled: ['pr-cleanup'],
    caps: { 'decisions-digest': { usd_per_run: 0.6 } },
  },
};

const ROUTINES = {
  'decisions-digest.md':
    '---\nname: decisions-digest\nversion: 0.1.0\nschema: hub-admin-routine.v1\ntrigger: cron\nschedule: policy.hours.day_start\ntimezone: policy.hours.timezone\ncaps:\n  usd_per_run: 1\n  minutes: 10\n---\n# body\n',
  'pr-cleanup.md':
    '---\nname: pr-cleanup\nversion: 0.1.0\nschema: hub-admin-routine.v1\ntrigger: cron\nschedule: "30 1 * * *"\ntimezone: policy.hours.timezone\n---\n',
  'mention-reply.md':
    '---\nname: mention-reply\nversion: 0.1.0\nschema: hub-admin-routine.v1\ntrigger: webhook\n---\n',
  'notes.md': '# not a routine\n',
};

function fakeDocs({
  repos = ['example-org/axle'],
  expectedRepo = 'example-org/axle',
  failList = false,
} = {}) {
  return {
    repos,
    reads: 0,
    async list({ repo, path }) {
      if (failList) throw new Error('no such directory at that ref');
      assert.equal(repo, expectedRepo);
      return {
        entries: Object.keys(ROUTINES).map((name) => ({
          type: 'file',
          name,
          path: `${path}/${name}`,
        })),
      };
    },
    async read({ path }) {
      this.reads += 1;
      return { text: ROUTINES[path.split('/').pop()] };
    },
  };
}

function rulesConfig() {
  return parseMentionRouterConfig({
    MENTION_ROUTER_ENABLED: 'true',
    MENTION_ROUTER_WEBHOOK_TOKEN: TOKEN,
    MENTION_ROUTER_SIGNING_SECRET: SIGNING,
    MENTION_ROUTER_RULES: JSON.stringify([
      {
        name: 'hub-admin-assistant',
        channel: 'hub-ops',
        mention: 'hub-admin-assistant',
        authors: ['casey'],
        responders: [
          {
            name: 'grok-bot',
            route: 'webhook',
            priority: 1,
            url: 'https://hooks.example.test/grok',
          },
          { name: 'claude-code', route: 'queue', priority: 2, after: '120s' },
        ],
      },
    ]),
  });
}

function human() {
  return {
    kind: 'human',
    role: 'hub-admin',
    binding: 'hub',
    email: 'assistant@example.test',
    client: 'claude-code',
    subject: 'sub',
    scopes: scopesForHumanRole('hub-admin'),
  };
}

// 2026-10-30 is a Friday. 05:00 America/Chicago (CDT, UTC-5) is 10:00Z.
const DIGEST_SLOT = Date.parse('2026-10-30T10:00:00.000Z');

function setup({ mode = 'live', webhookStatus = 200, start = DIGEST_SLOT } = {}) {
  const clock = { t: start };
  const now = () => clock.t;
  const config = rulesConfig();
  const store = new MemoryMentionQueue({ now });
  const audit = new FakeAudit();
  const posts = [];
  const webhooks = [];
  const scheduler = new AssistantScheduler({
    docs: fakeDocs(),
    policy: { current: async () => POLICY },
    queue: store,
    audit,
    notifier: {
      post: async (message) => {
        posts.push(message);
        return { ok: true };
      },
    },
    rules: config.rules,
    config: { enabled: true, mode, missAfterSeconds: 1800 },
    now,
  });
  const hook = createMentionHook({
    config,
    audit,
    queue: store,
    fetchImpl: async (url, init = {}) => {
      if (String(url).includes('hooks.example.test')) {
        webhooks.push(JSON.parse(init.body));
        return { ok: webhookStatus < 300, status: webhookStatus, text: async () => '' };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({ id: 'b'.repeat(26), username: 'axle-control' }),
        text: async () => '',
      };
    },
    mattermost: { url: 'https://chat.example.test', token: 'mm-bot-token-0123456789' },
    now,
  });
  const api = new MentionQueueApi({
    store,
    config,
    audit,
    now,
    sleep: async (ms) => {
      clock.t += ms;
    },
  });
  return { clock, store, audit, posts, webhooks, scheduler, hook, api };
}

test('cron: fields, steps, lists, day-of-week OR day-of-month, Sunday as 7', () => {
  const c = parseCron('*/15 7-19 * * 1-5');
  assert.equal(cronMatches(c, { minute: 30, hour: 7, day: 1, month: 1, weekday: 1 }), true);
  assert.equal(cronMatches(c, { minute: 31, hour: 7, day: 1, month: 1, weekday: 1 }), false);
  assert.equal(cronMatches(c, { minute: 0, hour: 7, day: 1, month: 1, weekday: 6 }), false);
  const both = parseCron('0 0 1 * 0');
  assert.equal(
    cronMatches(both, { minute: 0, hour: 0, day: 1, month: 3, weekday: 3 }),
    true,
    'day 1 matches',
  );
  assert.equal(
    cronMatches(both, { minute: 0, hour: 0, day: 9, month: 3, weekday: 0 }),
    true,
    'Sunday matches',
  );
  assert.equal(
    cronMatches(parseCron('0 9 * * 7'), { minute: 0, hour: 9, day: 2, month: 3, weekday: 0 }),
    true,
  );
  assert.throws(() => parseCron('0 9 * *'), /five fields/);
  assert.throws(() => parseCron('61 * * * *'), /bad cron field/);
});

test('zoned parts follow daylight saving', () => {
  assert.deepEqual(zonedParts(Date.parse('2026-10-30T10:00:00Z'), 'America/Chicago'), {
    minute: 0,
    hour: 5,
    day: 30,
    month: 10,
    weekday: 5,
    date: '2026-10-30',
  });
  assert.equal(
    zonedParts(Date.parse('2026-11-02T11:00:00Z'), 'America/Chicago').hour,
    5,
    'CST is UTC-6 after Nov 1',
  );
});

test('policy resolution: day_start, overrides, time zone, caps, bad values', () => {
  assert.equal(
    resolveSchedule({ name: 'decisions-digest', schedule: 'policy.hours.day_start' }, POLICY),
    '0 5 * * 1-5',
  );
  assert.equal(
    resolveSchedule(
      { name: 'decisions-digest', schedule: 'policy.hours.day_start' },
      { ...POLICY, hours: { ...POLICY.hours, weekdays_only: false } },
    ),
    '0 5 * * *',
  );
  assert.equal(
    resolveSchedule({ name: 'thread-follow', schedule: '0 * * * *' }, POLICY),
    '0 7-19 * * 1-5',
  );
  assert.equal(resolveSchedule({ name: 'x', schedule: 'policy.nope' }, POLICY), '');
  assert.equal(resolveSchedule({ name: 'x', schedule: 'not cron' }, POLICY), '');
  assert.equal(resolveTimezone({ timezone: 'policy.hours.timezone' }, POLICY), 'America/Chicago');
  assert.equal(resolveTimezone({}, POLICY), 'America/Chicago');
  assert.equal(resolveTimezone({ timezone: 'Mars/Olympus' }, POLICY), '');
  assert.deepEqual(
    resolveCaps({ name: 'decisions-digest', caps: { usd_per_run: 1, minutes: 10 } }, POLICY),
    { usd_per_run: 0.6, minutes: 10 },
  );
  assert.equal(resolveCaps({ name: 'x' }, POLICY), null);
  assert.equal(routinePostId('decisions-digest', '2026-10-30T10:00:00.000Z').length, 32);
  assert.equal(routineFrontMatter('no front matter'), null);
});

test('off or without a policy: nothing is scheduled', async () => {
  const off = new AssistantScheduler({
    docs: fakeDocs(),
    policy: { current: async () => POLICY },
    queue: null,
    audit: new FakeAudit(),
    config: { enabled: false },
  });
  assert.deepEqual(await off.tick(), { fired: [], missed: [] });
  const audit = new FakeAudit();
  const none = new AssistantScheduler({
    docs: fakeDocs(),
    policy: { current: async () => null },
    audit,
    config: { enabled: true },
    now: () => DIGEST_SLOT,
  });
  assert.deepEqual(await none.tick(), { fired: [], missed: [] });
  assert.equal(audit.events.length, 0);
});

test('the routines repo defaults to the platform repo, not the fleet repo listed first', async () => {
  // docs.repos[0] is the fleet repo (as on Brightwire); the default must still resolve to the platform repo.
  const docs = fakeDocs({
    repos: ['example-org/axle-fleet', 'example-org/axle', 'example-org/axle-packs'],
  });
  const scheduler = new AssistantScheduler({
    docs,
    policy: { current: async () => POLICY },
    audit: new FakeAudit(),
    config: { enabled: true },
    now: () => DIGEST_SLOT,
  });
  assert.equal(scheduler.config.repo, 'example-org/axle');
  assert.deepEqual(
    (await scheduler.tick()).fired.map((f) => f.routine),
    ['decisions-digest'],
    'routines are read from the platform repo',
  );
});

test('an explicit config.repo wins over the docs repos', () => {
  const scheduler = new AssistantScheduler({
    docs: fakeDocs({
      repos: ['example-org/axle-fleet', 'example-org/axle'],
      expectedRepo: 'example-org/axle-fleet',
    }),
    policy: { current: async () => POLICY },
    audit: new FakeAudit(),
    config: { enabled: true, repo: 'example-org/axle-fleet' },
  });
  assert.equal(scheduler.config.repo, 'example-org/axle-fleet');
});

test('a missing routines directory warns once at startup and once on the first failing tick, not on every tick', async () => {
  const warnings = [];
  const original = log.warn;
  log.warn = (msg, fields) => warnings.push({ msg, fields });
  try {
    const scheduler = new AssistantScheduler({
      docs: fakeDocs({ failList: true }),
      policy: { current: async () => POLICY },
      audit: new FakeAudit(),
      config: { enabled: true },
      now: () => DIGEST_SLOT,
    });
    await scheduler.checkRoutinesPath();
    await scheduler.tick();
    await scheduler.tick();
    const path = warnings.filter(
      (w) => w.msg === 'assistant scheduler: cannot read the routines directory',
    );
    assert.equal(path.length, 1, 'one startup warning');
    assert.equal(path[0].fields.repo, 'example-org/axle');
    assert.equal(path[0].fields.path, 'docs/routines/hub-admin');
    assert.equal(
      warnings.filter((w) => w.msg === 'assistant scheduler tick failed').length,
      1,
      'only the first failing tick warns',
    );
  } finally {
    log.warn = original;
  }
});

test('shadow: routine.scheduled once per slot, nothing enqueued, disabled routines skipped', async () => {
  const s = setup({ mode: 'shadow' });
  const out = await s.scheduler.tick();
  assert.deepEqual(
    out.fired.map((f) => f.routine),
    ['decisions-digest'],
  );
  assert.equal((await s.store.listForSweep()).length, 0);
  const scheduled = s.audit.events.filter((e) => e.event === 'routine.scheduled');
  assert.equal(scheduled.length, 1);
  assert.equal(scheduled[0].data.shadow, true);
  assert.equal(scheduled[0].data.schedule, '0 5 * * 1-5');
  assert.equal((await s.scheduler.tick()).fired.length, 0, 'same minute is not fired twice');
  s.clock.t = Date.parse('2026-10-31T06:30:00.000Z'); // 01:30 CDT: pr-cleanup slot, but disabled
  assert.equal((await s.scheduler.tick()).fired.length, 0);
});

test('live: one routine row per slot; the webhook gets axle.work.v1 with no text; the primary claims and finishes', async () => {
  const s = setup();
  const out = await s.scheduler.tick();
  assert.equal(out.fired.length, 1);
  const rows = await s.store.listForSweep();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].kind, 'routine');
  assert.equal(rows[0].routine, 'decisions-digest');
  assert.deepEqual(rows[0].caps, { usd_per_run: 0.6, minutes: 10 });
  const postId = rows[0].postId;
  s.scheduler.lastMinute = null;
  await s.scheduler.tick();
  assert.equal(
    (await s.store.listForSweep()).length,
    1,
    'restart in the same minute does not double-enqueue',
  );
  await s.hook.sweep();
  assert.equal(s.webhooks.length, 1);
  assert.equal(s.webhooks[0].schema, 'axle.work.v1');
  assert.equal(s.webhooks[0].kind, 'routine');
  assert.equal(s.webhooks[0].routine, 'decisions-digest');
  assert.equal(s.webhooks[0].postId, postId);
  assert.equal(Object.hasOwn(s.webhooks[0], 'text'), false);
  const acked = await s.api.call(human(), {
    name: 'mention_queue_ack',
    arguments: { postId, action: 'ack', responder: 'grok-bot' },
  });
  assert.equal(acked.status, 'acked');
  await s.api.call(human(), {
    name: 'mention_queue_ack',
    arguments: { postId, action: 'handled', responder: 'grok-bot' },
  });
  const events = s.audit.events.map((e) => e.event);
  assert.ok(events.includes('routine.claimed'));
  assert.ok(events.includes('routine.finished'));
  assert.equal(s.posts.length, 0);
});

test('live: a webhook miss hands the run to the pull responder; wait carries kind, routine and caps', async () => {
  const s = setup({ webhookStatus: 502 });
  await s.scheduler.tick();
  await s.hook.sweep();
  assert.equal(s.webhooks.length, 1);
  const waited = await s.api.wait(human(), new URLSearchParams('responder=claude-code&timeout=0'));
  assert.equal(waited.mentions.length, 1);
  const work = waited.mentions[0];
  assert.equal(work.kind, 'routine');
  assert.equal(work.routine, 'decisions-digest');
  assert.ok(work.runId);
  assert.equal(work.slot, new Date(DIGEST_SLOT).toISOString());
  assert.deepEqual(work.caps, { usd_per_run: 0.6, minutes: 10 });
  assert.equal(Object.hasOwn(work, 'text'), false);
  await s.api.call(human(), {
    name: 'mention_queue_ack',
    arguments: { postId: work.postId, action: 'ack', responder: 'claude-code' },
  });
  // A routine claim does not block the run's own root post (the digest root).
  await s.api.guardRootPost(human(), {
    channel: 'hub-ops',
    message: 'Digest 2026-10-30: 2 waiting on you',
    username: 'hub-admin-assistant',
  });
  s.clock.t += 3 * 3600_000;
  assert.deepEqual((await s.scheduler.tick()).missed, [], 'a claimed run is not missed');
});

test('live: a run nobody takes is missed once, with one ops line', async () => {
  const s = setup({ webhookStatus: 502 });
  await s.scheduler.tick();
  await s.hook.sweep();
  await s.api.heartbeat(human(), { responder: 'claude-code', status: 'down' });
  s.clock.t += 60_000;
  assert.deepEqual((await s.scheduler.tick()).missed, [], 'two-minute grace');
  s.clock.t += 90_000;
  await s.api.heartbeat(human(), { responder: 'claude-code', status: 'down' });
  const out = await s.scheduler.tick();
  assert.equal(out.missed.length, 1);
  assert.deepEqual(s.posts, ['decisions-digest 2026-10-30 was not run: no responder']);
  const missed = s.audit.events.filter((e) => e.event === 'routine.missed');
  assert.equal(missed.length, 1);
  assert.equal(missed[0].data.routine, 'decisions-digest');
  s.clock.t += 60_000;
  assert.deepEqual((await s.scheduler.tick()).missed, []);
  assert.equal(s.posts.length, 1);
  const row = await s.store.get(out.missed[0]);
  assert.equal(row.status, 'handled');
  assert.equal(row.ackKind, 'missed');
});

test('live: a pending run older than missAfterSeconds is missed even if a responder could still take it', async () => {
  const s = setup();
  await s.scheduler.tick();
  s.clock.t += 1801_000;
  const out = await s.scheduler.tick();
  assert.equal(out.missed.length, 1);
  assert.match(s.posts[0], /not claimed in time/);
});

test('a routine claim window follows its minutes cap', async () => {
  const s = setup({ webhookStatus: 502 });
  await s.scheduler.tick();
  await s.hook.sweep();
  const waited = await s.api.wait(human(), new URLSearchParams('responder=claude-code&timeout=0'));
  const postId = waited.mentions[0].postId;
  await s.api.call(human(), {
    name: 'mention_queue_ack',
    arguments: { postId, action: 'ack', responder: 'claude-code' },
  });
  s.clock.t += 11 * 60_000; // past the 600 s claim timeout, inside minutes 10 + 2
  await s.store.releaseExpired({ now: s.clock.t, claimTimeoutMs: 600_000 });
  assert.equal((await s.store.get(postId)).status, 'acked');
  s.clock.t += 2 * 60_000;
  await s.store.releaseExpired({ now: s.clock.t, claimTimeoutMs: 600_000 });
  assert.equal((await s.store.get(postId)).status, 'pending');
});

test('24/7 hourly cron has no weekday or overnight wake window', () => {
  const cron = parseCron('0 * * * *');
  for (let weekday = 0; weekday < 7; weekday++)
    for (let hour = 0; hour < 24; hour++) {
      assert.equal(cronMatches(cron, { minute: 0, hour, day: 5, month: 11, weekday }), true);
      assert.equal(cronMatches(cron, { minute: 1, hour, day: 5, month: 11, weekday }), false);
    }
});

test('project driver runs quarter-hour slots on weekends and overnight, uncapped, with one active pass', async () => {
  const text = readFileSync(
    new URL('../../../docs/routines/hub-admin/project-driver.md', import.meta.url),
    'utf8',
  );
  const routine = routineFrontMatter(text);
  const activated = {
    ...POLICY,
    routines: { ...POLICY.routines, overrides: { 'project-driver': { schedule: '*/15 * * * *' } } },
  };
  assert.equal(resolveSchedule(routine, POLICY), '');
  assert.equal(resolveSchedule(routine, activated), '*/15 * * * *');
  assert.equal(resolveTimezone(routine, POLICY), 'America/Chicago');
  assert.equal(resolveCaps(routine, POLICY), null);
  const cron = parseCron(resolveSchedule(routine, activated));
  for (const iso of ['2026-11-21T06:00:00Z', '2026-11-22T06:15:00Z', '2026-11-23T08:30:00Z']) {
    assert.equal(cronMatches(cron, zonedParts(Date.parse(iso), 'America/Chicago')), true);
  }
  assert.equal(
    cronMatches(cron, zonedParts(Date.parse('2026-11-22T06:16:00Z'), 'America/Chicago')),
    false,
  );
  const queue = new MemoryMentionQueue();
  const scheduler = new AssistantScheduler({
    queue,
    audit: { append: async () => {} },
    config: { enabled: true, mode: 'live' },
  });
  const args = {
    schedule: routine.schedule,
    timezone: routine.timezone,
    caps: null,
    rule: rulesConfig().rules[0],
  };
  assert.ok(await scheduler.fire(routine, '2026-11-22T06:00:00Z', args));
  assert.equal(await scheduler.fire(routine, '2026-11-22T06:15:00Z', args), null);
  assert.equal(queue.rows.size, 1);
  const row = [...queue.rows.values()][0];
  row.status = 'handled';
  assert.ok(await scheduler.fire(routine, '2026-11-22T06:30:00Z', args));
});
