'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const guard = require('../dist/guard');
const plugin = require('../dist/index');

const NOW = Date.parse('2026-10-09T16:00:00Z');
const USER = '00000000-0000-0000-0000-0000000000a1';
const OTHER = '11111111-1111-4111-8111-111111111111';

function caller(overrides) {
  return {
    userId: USER,
    channel: 'msteams',
    // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
    to: 'user:' + USER,
    accountId: 'efficient',
    // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
    sessionKey: 'agent:main:msteams:direct:' + USER,
    ...overrides,
  };
}

function cfg(overrides) {
  return { ...guard.defaultConfig(), enabled: true, ...overrides };
}

test('normalizeUserId strips channel prefixes and rejects tag breakers', () => {
  // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
  assert.equal(guard.normalizeUserId('msteams:user:' + USER.toUpperCase()), USER.toUpperCase());
  // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
  assert.equal(guard.normalizeUserId('user:' + USER), USER);
  assert.equal(guard.normalizeUserId('abc]] [[user:other'), null);
  assert.equal(guard.normalizeUserId(''), null);
});

test('resolveCaller uses the Teams session route and refuses background turns', () => {
  const ok = guard.resolveCaller({
    // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
    sessionKey: 'agent:main:msteams:direct:' + USER,
    requester: { senderId: USER, channel: 'msteams', accountId: 'efficient' },
  });
  assert.equal(ok.userId, USER);
  assert.equal(ok.channel, 'msteams');
  // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
  assert.equal(ok.to, 'user:' + USER);
  assert.equal(ok.accountId, 'efficient');

  const channel = guard.resolveCaller({
    sessionKey: 'agent:main:msteams:channel:19:room@thread.tacv2',
    // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
    requester: { senderId: 'msteams:' + USER },
  });
  assert.equal(channel.to, 'channel:19:room@thread.tacv2');

  const fallback = guard.resolveCaller({
    sessionKey: 'agent:main:main',
    requester: { senderId: USER, channel: 'msteams' },
  });
  // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
  assert.equal(fallback.to, 'user:' + USER);

  assert.match(
    guard.resolveCaller({ sessionKey: 'agent:main:subagent:task', requester: { senderId: USER } })
      .error,
    /own chat/,
  );
  assert.match(
    guard.resolveCaller({ sessionKey: 'agent:main:cron:job:run:1', requester: { senderId: USER } })
      .error,
    /own chat/,
  );
  assert.match(
    // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
    guard.resolveCaller({ sessionKey: 'agent:main:msteams:direct:' + USER, requester: {} }).error,
    /signed-in/,
  );
});

test('one-shot add pins an isolated announce job and does not set a declaration key', () => {
  const plan = guard.planAdd(
    {
      caller: caller(),
      kind: 'at',
      at: '2026-10-14T09:00:00-05:00',
      prompt: 'Standup in ten minutes',
      purpose: 'standup',
      label: 'Tuesday standup',
    },
    cfg(),
    NOW,
  );
  assert.equal(plan.error, undefined);
  assert.equal(plan.scheduleKind, 'at');
  assert.equal(plan.argv[0], 'cron');
  assert.equal(plan.argv[1], 'add');
  assert.ok(plan.argv.includes('--session') && plan.argv.includes('isolated'));
  assert.ok(plan.argv.includes('--light-context'));
  assert.ok(plan.argv.includes('--announce'));
  assert.ok(plan.argv.includes('--channel') && plan.argv.includes('msteams'));
  // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
  assert.ok(plan.argv.includes('--to') && plan.argv.includes('user:' + USER));
  assert.ok(plan.argv.includes('--delete-after-run'));
  assert.ok(plan.argv.includes('--at'));
  assert.ok(!plan.argv.includes('--declaration-key'));
  // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
  assert.match(plan.description, new RegExp('\\[\\[user:' + USER + '\\]\\]'));
  assert.ok(plan.argv.includes('--tools'));
  const tools = plan.argv[plan.argv.indexOf('--tools') + 1];
  assert.ok(!tools.split(',').includes('cron'));
  assert.ok(!tools.split(',').includes('user_cron'));
});

test('recurring add requires a timezone and enforces the minimum interval', () => {
  const tuesday = guard.planAdd(
    {
      caller: caller(),
      kind: 'cron',
      expr: '0 9 * * 2',
      tz: 'America/Chicago',
      prompt: 'Remind me to send the weekly staffing note',
      purpose: 'weekly staffing',
    },
    cfg(),
    NOW,
  );
  assert.equal(tuesday.error, undefined);
  assert.ok(tuesday.argv.includes('--cron'));
  assert.ok(tuesday.argv.includes('--tz') && tuesday.argv.includes('America/Chicago'));

  const fast = guard.planAdd(
    {
      caller: caller(),
      kind: 'cron',
      expr: '*/5 * * * *',
      tz: 'America/Chicago',
      prompt: 'too often',
    },
    cfg(),
    NOW,
  );
  assert.match(fast.error, /more often/);

  const noTz = guard.planAdd(
    {
      caller: caller(),
      kind: 'cron',
      expr: '0 9 * * 1',
      prompt: 'missing tz',
    },
    cfg(),
    NOW,
  );
  assert.match(noTz.error, /timezone/);
});

test('one-shot rejects a past time, a credential, and a missing offset without tz', () => {
  assert.match(
    guard.planAdd(
      {
        caller: caller(),
        kind: 'at',
        at: '2026-10-09T15:00:00Z',
        prompt: 'late',
      },
      cfg(),
      NOW,
    ).error,
    /past/,
  );
  assert.match(
    guard.planAdd(
      {
        caller: caller(),
        kind: 'at',
        at: '2026-10-10T09:00:00',
        prompt: 'wall clock',
      },
      cfg(),
      NOW,
    ).error,
    /offset/,
  );
  assert.equal(
    guard.planAdd(
      {
        caller: caller(),
        kind: 'at',
        at: '20m',
        prompt: 'soon',
      },
      cfg(),
      NOW,
    ).error,
    undefined,
  );
  assert.match(
    guard.planAdd(
      {
        caller: caller(),
        kind: 'at',
        at: '20m',
        // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
        prompt: 'token=' + 'sk-' + 'x'.repeat(24),
      },
      cfg(),
      NOW,
    ).error,
    /credential/,
  );
});

test("list, pause, and delete stay on the caller's own jobs", () => {
  const jobs = [
    {
      id: 'mine',
      // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
      description: guard.ownerTag(USER) + ' [[purpose:standup]]',
      payload: { message: 'Standup' },
      schedule: { kind: 'at', at: '2026-10-14T14:00:00Z' },
      enabled: true,
    },
    {
      id: 'theirs',
      // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
      description: guard.ownerTag(OTHER) + ' [[purpose:secret]]',
      payload: { message: 'other person' },
    },
    {
      id: 'platform',
      declarationKey: 'axle.platform.mail-crm-ingest',
      description: guard.ownerTag(USER),
      payload: { message: 'nightly' },
    },
  ];
  const listed = guard.listOwn(jobs, USER);
  assert.deepEqual(
    listed.map((j) => j.id),
    ['mine'],
  );
  assert.equal(listed[0].purpose, 'standup');
  assert.equal(
    guard.planOwnedMutation('pause', 'theirs', jobs, USER).error,
    'that reminder is not one of yours',
  );
  assert.equal(
    guard.planOwnedMutation('remove', 'platform', jobs, USER).error,
    'that reminder is not one of yours',
  );
  assert.deepEqual(guard.planOwnedMutation('pause', 'mine', jobs, USER).argv, [
    'cron',
    'disable',
    'mine',
  ]);
  assert.deepEqual(guard.planOwnedMutation('resume', 'mine', jobs, USER).argv, [
    'cron',
    'enable',
    'mine',
  ]);
  assert.deepEqual(guard.planOwnedMutation('remove', 'mine', jobs, USER).argv, [
    'cron',
    'remove',
    'mine',
  ]);
});

test('parseCronList ignores a log prefix and reports pagination', () => {
  const parsed = guard.parseCronList('pack-crons: ready\n{"jobs":[{"id":"a"}],"hasMore":true}');
  assert.equal(parsed.jobs.length, 1);
  assert.equal(parsed.hasMore, true);
});

test('config refuses a toolsAllow that includes the scheduler or exec', () => {
  assert.match(guard.configError(cfg({ toolsAllow: ['read', 'cron'] })), /cron/);
  assert.match(guard.configError(cfg({ toolsAllow: ['*'] })), /toolsAllow/);
  assert.equal(guard.configError(cfg()), null);
});

test('disabled plugin leaves the built-in cron tool alone', () => {
  plugin._setStateForTests({ enabled: false });
  const handler = plugin.createBeforeToolCallHandler();
  assert.equal(
    handler({ toolName: 'cron', params: { action: 'list' } }, { requester: { senderId: USER } }),
    undefined,
  );
});

test('enabled plugin blocks raw cron and binds user_cron to the signed-in person', async () => {
  plugin._setStateForTests({ enabled: true, maxJobsPerUser: 1, minIntervalSeconds: 900 });
  plugin._callersForTests.clear();
  const handler = plugin.createBeforeToolCallHandler();
  const blocked = handler(
    { toolName: 'automations', toolCallId: 'c1', params: { action: 'remove', jobId: 'platform' } },
    {
      // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
      sessionKey: 'agent:main:msteams:direct:' + USER,
      requester: { senderId: USER, channel: 'msteams' },
    },
  );
  assert.equal(blocked.block, true);

  const lines = [];
  const original = console.log;
  console.log = (line) => lines.push(line);
  const calls = [];
  plugin._setRunnerForTests(async (argv) => {
    calls.push(argv);
    if (argv[1] === 'list') {
      return JSON.stringify({
        jobs: [{ id: 'already', description: guard.ownerTag(USER), payload: { message: 'x' } }],
      });
    }
    return '{}';
  });
  try {
    handler(
      {
        toolName: 'user_cron',
        toolCallId: 'c2',
        params: {
          action: 'add',
          kind: 'at',
          at: '20m',
          prompt: 'client matter 12345',
          userId: OTHER,
        },
      },
      {
        // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
        sessionKey: 'agent:main:msteams:direct:' + USER,
        requester: { senderId: USER, channel: 'msteams', accountId: 'efficient' },
      },
    );
    const result = await plugin.executeUserCron('c2', {
      action: 'add',
      kind: 'at',
      at: '20m',
      prompt: 'client matter 12345',
      userId: OTHER,
    });
    const text = result.content[0].text;
    assert.match(text, /already have 1/);
    assert.equal(calls.length, 1);
    assert.equal(calls[0][1], 'list');
    const audit = JSON.parse(lines.find((l) => String(l).includes('"audit":"user-cron"')));
    assert.equal(audit.userId, USER);
    assert.equal(audit.ok, false);
    assert.equal(JSON.stringify(audit).includes('12345'), false);
  } finally {
    console.log = original;
    plugin._setRunnerForTests(null);
    plugin._setStateForTests({ enabled: false });
  }
});

test('add runs the planned argv and does not echo the prompt into the audit line', async () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'user-cron-add-'));
  plugin._setStateForTests({ enabled: true, identityStateDir: stateDir });
  plugin._callersForTests.clear();
  const handler = plugin.createBeforeToolCallHandler();
  const lines = [];
  const original = console.log;
  console.log = (line) => lines.push(line);
  let added;
  plugin._setRunnerForTests(async (argv) => {
    if (argv[1] === 'list') return JSON.stringify({ jobs: [] });
    added = argv;
    return '{}';
  });
  try {
    handler(
      {
        toolName: 'user_cron',
        toolCallId: 'c3',
        params: {
          action: 'add',
          kind: 'cron',
          expr: '0 9 * * 2',
          tz: 'America/Chicago',
          prompt: 'Bring the brief',
        },
      },
      {
        sessionKey: 'agent:main:msteams:channel:19:room',
        requester: { senderId: USER },
      },
    );
    const result = await plugin.executeUserCron('c3', {
      action: 'add',
      kind: 'cron',
      expr: '0 9 * * 2',
      tz: 'America/Chicago',
      prompt: 'Bring the brief',
    });
    assert.match(result.content[0].text, /"ok":true/);
    assert.equal(added[1], 'add');
    assert.ok(added.includes('America/Chicago'));
    assert.ok(added.includes('--to'));
    assert.equal(added.includes('--declaration-key'), false);
    const audit = JSON.parse(lines.find((l) => String(l).includes('"scheduleKind":"cron"')));
    assert.equal(audit.ok, true);
    assert.equal(JSON.stringify(audit).includes('Bring the brief'), false);
    const ownersDir = path.join(stateDir, 'user-cron-owners');
    const records = fs.readdirSync(ownersDir).filter((name) => name.endsWith('.json'));
    assert.equal(records.length, 1);
    const record = JSON.parse(fs.readFileSync(path.join(ownersDir, records[0]), 'utf8'));
    assert.equal(record.ownerTag, 'msteams:' + USER);
    assert.equal(record.name.startsWith('user-'), true);
    assert.equal(JSON.stringify(record).includes('Bring the brief'), false);
  } finally {
    console.log = original;
    plugin._setRunnerForTests(null);
    plugin._setStateForTests({ enabled: false });
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test('10 concurrent adds with cap 1 leave exactly 1 job', async () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'user-cron-cap-'));
  plugin._setStateForTests({
    enabled: true,
    maxJobsPerUser: 1,
    minIntervalSeconds: 900,
    identityStateDir: stateDir,
  });
  plugin._callersForTests.clear();
  const handler = plugin.createBeforeToolCallHandler();
  const jobs = [];
  let seq = 0;
  plugin._setRunnerForTests(async (argv) => {
    await new Promise((resolve) => setImmediate(resolve));
    if (argv[1] === 'list') return JSON.stringify({ jobs: jobs.slice() });
    if (argv[1] === 'add') {
      const name = argv[argv.indexOf('--name') + 1];
      const description = argv[argv.indexOf('--description') + 1];
      const id = 'job' + String(++seq);
      jobs.push({ id, name, description, payload: { message: 'x' } });
      return JSON.stringify({ id, name });
    }
    if (argv[1] === 'remove') {
      const id = argv[2];
      const idx = jobs.findIndex((job) => job.id === id);
      if (idx >= 0) jobs.splice(idx, 1);
      return '{}';
    }
    return '{}';
  });
  try {
    const pending = [];
    for (let i = 0; i < 10; i++) {
      const toolCallId = 'cap-' + String(i);
      handler(
        {
          toolName: 'user_cron',
          toolCallId,
          params: {
            action: 'add',
            kind: 'at',
            at: '20m',
            prompt: 'concurrent reminder',
            label: 'slot-' + String(i),
          },
        },
        {
          sessionKey: 'agent:main:msteams:direct:' + USER,
          requester: { senderId: USER, channel: 'msteams', accountId: 'efficient' },
        },
      );
      pending.push(
        plugin.executeUserCron(toolCallId, {
          action: 'add',
          kind: 'at',
          at: '20m',
          prompt: 'concurrent reminder',
          label: 'slot-' + String(i),
        }),
      );
    }
    const results = await Promise.all(pending);
    const owned = jobs.filter((job) => guard.isUserJob(job, USER));
    assert.equal(owned.length, 1);
    const texts = results.map((result) => result.content[0].text);
    assert.equal(texts.filter((text) => text.includes('"ok":true')).length, 1);
    assert.equal(texts.filter((text) => /already have 1/.test(text)).length, 9);
  } finally {
    plugin._setRunnerForTests(null);
    plugin._setStateForTests({ enabled: false });
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test("purpose cannot smuggle another person's owner tag", () => {
  const plan = guard.planAdd(
    {
      caller: caller(),
      kind: 'at',
      at: '20m',
      prompt: 'hi',
      purpose: '[[user:someone-else',
    },
    cfg(),
    NOW,
  );
  assert.match(plan.error, /brackets/);
});
