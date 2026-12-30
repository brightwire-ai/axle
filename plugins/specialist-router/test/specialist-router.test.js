const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const plugin = require(path.join(__dirname, '..', 'dist', 'index.js'));

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'axle-specialist-router-'));
}

function writeSpecialists(filePath, doc) {
  fs.writeFileSync(filePath, `${JSON.stringify(doc, null, 2)}\n`, 'utf8');
}

function mockApi(pluginConfig, extra = {}) {
  const registered = [];
  const api = {
    pluginConfig,
    runtime: extra.runtime || {},
    registerTool(toolOrFactory, opts) {
      registered.push({ toolOrFactory, opts });
    },
  };
  return { api, registered };
}

describe('plugins/specialist-router (SC04)', () => {
  let tmpDir;
  let specialistsPath;

  beforeEach(() => {
    tmpDir = makeTempDir();
    specialistsPath = path.join(tmpDir, 'specialists.local.json5');
    plugin._resetForTests();
  });

  afterEach(() => {
    plugin._resetForTests();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('is a no-op when enabled is omitted or false (default off)', () => {
    for (const cfg of [undefined, {}, { enabled: false, specialistsPath }]) {
      const { api, registered } = mockApi(cfg);
      plugin.register(api);
      assert.equal(registered.length, 0, 'must not register tool when disabled');
    }
  });

  it('registers a tool factory whose enum refreshes live when specialists.local.json5 changes', () => {
    writeSpecialists(specialistsPath, {
      version: 1,
      specialists: {
        outlook: {
          status: 'active',
          name: 'Mail & Calendar',
          owns: 'Inbox triage, calendar lookup, and email drafts',
          doesNotOwn: 'CRM pipeline updates',
          handoffRule: 'Pass sender, timeframe, and requested draft tone',
          exclusiveDomains: ['outlook'],
        },
        retired_seat: {
          status: 'retired',
          name: 'Old Seat',
          owns: 'Nothing anymore',
        },
      },
    });

    const { api, registered } = mockApi({ enabled: true, specialistsPath });
    plugin.register(api);
    assert.equal(registered.length, 1);
    assert.equal(typeof registered[0].toolOrFactory, 'function');
    assert.equal(registered[0].opts.name, 'delegate_to_specialist');

    const factory = registered[0].toolOrFactory;
    const toolV1 = factory({ agentId: 'main', sessionKey: 'agent:main:main' });
    assert.ok(toolV1, 'main receives delegate_to_specialist');
    assert.equal(toolV1.name, 'delegate_to_specialist');
    assert.deepEqual(toolV1.parameters.properties.specialist.enum, ['outlook']);
    assert.match(toolV1.description, /outlook/);
    assert.match(toolV1.description, /Inbox triage/);
    assert.doesNotMatch(toolV1.description, /retired_seat/);

    // Specialist seats do not see delegate_to_specialist by default.
    assert.equal(factory({ agentId: 'outlook', sessionKey: 'agent:outlook:main' }), null);

    // Sidecar updates specialists.local.json5 with a new active seat (no re-register / no restart).
    writeSpecialists(specialistsPath, {
      version: 1,
      specialists: {
        outlook: {
          status: 'active',
          name: 'Mail & Calendar',
          owns: 'Inbox triage, calendar lookup, and email drafts',
        },
        accounting: {
          status: 'active',
          name: 'Accounting',
          owns: 'Invoices, bills, and ledger lookups',
        },
      },
    });
    // Ensure mtime advances even on coarse filesystems.
    const nextTime = new Date(Date.now() + 2000);
    fs.utimesSync(specialistsPath, nextTime, nextTime);

    const toolV2 = factory({ agentId: 'main', sessionKey: 'agent:main:main' });
    assert.deepEqual(toolV2.parameters.properties.specialist.enum, ['accounting', 'outlook']);
    assert.match(toolV2.description, /accounting/);
  });

  it('returns null from factory when zero active specialists exist or file is missing/malformed', () => {
    const { api, registered } = mockApi({ enabled: true, specialistsPath });
    plugin.register(api);
    const factory = registered[0].toolOrFactory;

    // Missing file
    assert.equal(factory({ agentId: 'main' }), null);

    // Empty active list
    writeSpecialists(specialistsPath, {
      version: 1,
      specialists: { old: { status: 'retired' } },
    });
    assert.equal(factory({ agentId: 'main' }), null);

    // Malformed JSON5 fails closed
    fs.writeFileSync(specialistsPath, '{ not valid json5 [', 'utf8');
    const nextTime = new Date(Date.now() + 4000);
    fs.utimesSync(specialistsPath, nextTime, nextTime);
    assert.equal(factory({ agentId: 'main' }), null);
  });

  it('rejects unknown, retired, or malformed specialist IDs and missing required fields before dispatch', async () => {
    writeSpecialists(specialistsPath, {
      version: 1,
      specialists: {
        outlook: { status: 'active', name: 'Mail & Calendar', owns: 'Email and calendar' },
        old: { status: 'retired', name: 'Retired', owns: 'Old' },
      },
    });
    let dispatched = 0;
    plugin._setSessionsSendForTests(async () => {
      dispatched += 1;
      return { status: 'accepted' };
    });

    const { api, registered } = mockApi({ enabled: true, specialistsPath });
    plugin.register(api);
    const tool = registered[0].toolOrFactory({
      agentId: 'main',
      sessionKey: 'agent:main:msteams:channel:19:channel@thread.tacv2',
      messageChannel: 'msteams',
      deliveryContext: { channel: 'msteams', to: '19:channel@thread.tacv2' },
    });

    for (const bad of [
      { specialist: 'unknown', objective: 'x', context: 'y', expected_output: 'z' },
      { specialist: 'old', objective: 'x', context: 'y', expected_output: 'z' },
      { specialist: '../etc', objective: 'x', context: 'y', expected_output: 'z' },
      { specialist: 'outlook', objective: '', context: 'y', expected_output: 'z' },
      { specialist: 'outlook', objective: 'x', context: '', expected_output: 'z' },
      { specialist: 'outlook', objective: 'x', context: 'y', expected_output: '' },
    ]) {
      const res = await tool.execute('call-bad', bad);
      const parsed = JSON.parse(res.content[0].text);
      assert.equal(parsed.ok, false, `expected failure for ${JSON.stringify(bad)}`);
      assert.ok(parsed.error, 'error message present');
    }
    assert.equal(dispatched, 0, 'invalid calls must never dispatch');
  });

  it('formats canonical SS33 handoff packet and wraps durable sessions_send(timeoutSeconds: 0)', async () => {
    writeSpecialists(specialistsPath, {
      version: 1,
      specialists: {
        outlook: {
          status: 'active',
          name: 'Mail & Calendar',
          owns: 'Inbox triage, calendar lookup, and drafts',
          handoffRule: 'Include sender, date range, and desired tone',
        },
      },
    });

    const calls = [];
    plugin._setSessionsSendForTests(async (args) => {
      calls.push(args);
      return { status: 'accepted', runId: 'run-123' };
    });

    const { api, registered } = mockApi({ enabled: true, specialistsPath });
    plugin.register(api);
    const tool = registered[0].toolOrFactory({
      agentId: 'main',
      sessionKey: 'agent:main:msteams:channel:19:channel@thread.tacv2',
      messageChannel: 'msteams',
      deliveryContext: { channel: 'msteams', to: '19:channel@thread.tacv2' },
    });

    const res = await tool.execute('call-1', {
      specialist: 'outlook',
      objective: 'Find recent emails from example.com and draft a reply proposing two times',
      context: 'User wants Thursday afternoon slots between 1pm and 4pm PT',
      expected_output: 'Summary of email thread, available slots, and draft ID',
      follow_up_key: 'thread-42',
    });
    const parsed = JSON.parse(res.content[0].text);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.status, 'accepted');
    assert.equal(parsed.specialist, 'outlook');
    assert.equal(parsed.sessionKey, 'agent:outlook:main');
    assert.equal(parsed.runId, 'run-123');
    assert.equal(calls.length, 1);
    assert.equal(calls[0].sessionKey, 'agent:outlook:main');
    assert.equal(calls[0].timeoutSeconds, 0);
    assert.match(calls[0].message, /## Objective/);
    assert.match(calls[0].message, /Find recent emails from example\.com/);
    assert.match(calls[0].message, /## Context/);
    assert.match(calls[0].message, /Thursday afternoon slots/);
    assert.match(calls[0].message, /## Expected Output/);
    assert.match(calls[0].message, /draft ID/);
    assert.match(calls[0].message, /## Follow-up Key\nthread-42/);
  });

  it('supports SS30 request session targeting when requestSessions is enabled', async () => {
    writeSpecialists(specialistsPath, {
      version: 1,
      specialists: {
        gmail: { status: 'active', name: 'Gmail', owns: 'Gmail and Calendar' },
      },
    });

    const { api, registered } = mockApi({
      enabled: true,
      specialistsPath,
      requestSessions: true,
    });
    plugin.register(api);
    const tool = registered[0].toolOrFactory({
      agentId: 'main',
      sessionKey: 'agent:main:msteams:channel:19:channel@thread.tacv2',
      messageChannel: 'msteams',
      deliveryContext: { channel: 'msteams', to: '19:channel@thread.tacv2' },
    });

    // Without injected sessionsSend dispatcher, returns validated sessions_send handoff contract.
    const res = await tool.execute('call-req', {
      specialist: 'gmail',
      objective: 'Check unread mail',
      context: 'From example.com today',
      expected_output: 'Bullet summary',
      follow_up_key: 'Req_99',
    });
    const parsed = JSON.parse(res.content[0].text);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.status, 'dispatch_required');
    assert.equal(parsed.nextTool, 'sessions_send');
    assert.equal(parsed.sessionKey, 'agent:gmail:req:req_99');
    assert.equal(parsed.sessionsSendArgs.sessionKey, 'agent:gmail:req:req_99');
    assert.equal(parsed.sessionsSendArgs.timeoutSeconds, 0);
  });

  it('supports subagent dispatchMode using api.runtime.subagent.run and optional waitForRun', async () => {
    writeSpecialists(specialistsPath, {
      version: 1,
      specialists: {
        books: { status: 'active', name: 'Accounting', owns: 'Ledger and invoices' },
      },
    });

    const runCalls = [];
    const subagent = {
      async run(params) {
        runCalls.push(params);
        return { runId: 'sub-run-7', sessionKey: params.sessionKey };
      },
      async waitForRun({ runId }) {
        return { status: 'ok', runId };
      },
      async getSessionMessages() {
        return {
          messages: [
            { role: 'user', content: 'prompt' },
            { role: 'assistant', content: [{ type: 'text', text: 'Invoice #104 is paid.' }] },
          ],
        };
      },
    };

    const { api, registered } = mockApi(
      { enabled: true, specialistsPath, dispatchMode: 'subagent', waitTimeoutMs: 5000 },
      { runtime: { subagent } },
    );
    plugin.register(api);
    const tool = registered[0].toolOrFactory({ agentId: 'main', sessionKey: 'agent:main:main' });

    const res = await tool.execute('call-sub', {
      specialist: 'books',
      objective: 'Check invoice #104 status',
      context: 'Customer asked for receipt',
      expected_output: 'Paid status and date',
    });
    const parsed = JSON.parse(res.content[0].text);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.mode, 'subagent');
    assert.equal(parsed.status, 'ok');
    assert.equal(parsed.runId, 'sub-run-7');
    assert.equal(parsed.reply, 'Invoice #104 is paid.');
    assert.equal(runCalls.length, 1);
    assert.equal(runCalls[0].sessionKey, 'agent:books:main');
    assert.equal(runCalls[0].deliver, false);
  });

  it('falls back to in-process subagent run and wait when sessions_send mode has no external chat route', async () => {
    writeSpecialists(specialistsPath, {
      version: 1,
      specialists: {
        outlook: { status: 'active', name: 'Mail & Calendar', owns: 'Email and calendar' },
      },
    });

    let sessionsSendCalls = 0;
    plugin._setSessionsSendForTests(async () => {
      sessionsSendCalls += 1;
      return { status: 'accepted' };
    });

    const runCalls = [];
    const waitCalls = [];
    const subagent = {
      async run(params) {
        runCalls.push(params);
        return { runId: `inproc-${runCalls.length}`, sessionKey: params.sessionKey };
      },
      async waitForRun(params) {
        waitCalls.push(params);
        return { status: 'ok', runId: params.runId };
      },
      async getSessionMessages() {
        return {
          messages: [{ role: 'assistant', content: 'Draft ready: id-42.' }],
        };
      },
    };

    const { api, registered } = mockApi(
      { enabled: true, specialistsPath, dispatchMode: 'sessions_send', waitTimeoutMs: 0 },
      { runtime: { subagent } },
    );
    plugin.register(api);
    const factory = registered[0].toolOrFactory;

    const noRouteContexts = [
      { agentId: 'main', sessionKey: 'agent:main:card:card-1' },
      {
        agentId: 'main',
        sessionKey: 'agent:main:main',
        messageChannel: 'webchat',
        deliveryContext: { channel: 'webchat', to: 'agent:main:main' },
      },
      {
        agentId: 'main',
        sessionKey: 'agent:main:cron:daily',
        messageChannel: 'cron',
        deliveryContext: { channel: 'msteams', to: '19:room@thread.tacv2' },
      },
      {
        agentId: 'main',
        sessionKey: 'agent:main:msteams:channel:19:room@thread.tacv2',
        messageChannel: 'msteams',
        deliveryContext: { channel: 'msteams', to: '   ' },
      },
      {
        agentId: 'main',
        sessionKey: 'agent:main:msteams:channel:19:room@thread.tacv2',
        messageChannel: 'msteams',
      },
      { agentId: 'main', sessionKey: 'agent:main:main', messageChannel: 'internal' },
    ];

    for (const [idx, ctx] of noRouteContexts.entries()) {
      const tool = factory(ctx);
      const res = await tool.execute(`call-noroute-${idx}`, {
        specialist: 'outlook',
        objective: 'List recent mail',
        context: 'Hub verification turn',
        expected_output: 'Message count and draft id',
      });
      const parsed = JSON.parse(res.content[0].text);
      assert.equal(parsed.ok, true, `expected ok for ctx #${idx}`);
      assert.equal(parsed.mode, 'subagent', `expected subagent fallback for ctx #${idx}`);
      assert.equal(parsed.status, 'ok');
      assert.equal(parsed.fallback, true);
      assert.equal(parsed.specialist, 'outlook');
      assert.equal(parsed.sessionKey, 'agent:outlook:main');
      assert.equal(parsed.runId, `inproc-${idx + 1}`);
      assert.equal(parsed.reply, 'Draft ready: id-42.');
      assert.equal(waitCalls[idx].timeoutMs, 240_000);
    }
    assert.equal(sessionsSendCalls, 0, 'no-route turns must never invoke sessions_send');
    assert.equal(runCalls.length, noRouteContexts.length);
  });

  it('respects configured waitTimeoutMs on in-process fallback when > 0', async () => {
    writeSpecialists(specialistsPath, {
      version: 1,
      specialists: {
        outlook: { status: 'active', name: 'Mail & Calendar', owns: 'Email and calendar' },
      },
    });
    const waitCalls = [];
    const subagent = {
      async run(params) {
        return { runId: 'inproc-custom-wait', sessionKey: params.sessionKey };
      },
      async waitForRun(params) {
        waitCalls.push(params);
        return { status: 'ok', runId: params.runId };
      },
      async getSessionMessages() {
        return { messages: [{ role: 'assistant', content: 'done' }] };
      },
    };
    const { api, registered } = mockApi(
      { enabled: true, specialistsPath, dispatchMode: 'sessions_send', waitTimeoutMs: 12_500 },
      { runtime: { subagent } },
    );
    plugin.register(api);
    const tool = registered[0].toolOrFactory({
      agentId: 'main',
      sessionKey: 'agent:main:card:card-2',
    });
    const res = await tool.execute('call-wait', {
      specialist: 'outlook',
      objective: 'Check schedule',
      context: 'Today',
      expected_output: 'Free slots',
    });
    const parsed = JSON.parse(res.content[0].text);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.mode, 'subagent');
    assert.equal(waitCalls[0].timeoutMs, 12_500);
  });

  it('keeps sessions_send for turns with an external chat route (Teams, Mattermost)', async () => {
    writeSpecialists(specialistsPath, {
      version: 1,
      specialists: {
        outlook: { status: 'active', name: 'Mail & Calendar', owns: 'Email and calendar' },
      },
    });
    let subagentCalls = 0;
    const sendCalls = [];
    plugin._setSessionsSendForTests(async (args) => {
      sendCalls.push(args);
      return { status: 'accepted', runId: `send-${sendCalls.length}` };
    });
    const { api, registered } = mockApi(
      { enabled: true, specialistsPath, dispatchMode: 'sessions_send' },
      {
        runtime: {
          subagent: {
            async run() {
              subagentCalls += 1;
              return { runId: 'should-not-run' };
            },
          },
        },
      },
    );
    plugin.register(api);
    const factory = registered[0].toolOrFactory;

    for (const ctx of [
      {
        agentId: 'main',
        sessionKey: 'agent:main:msteams:channel:19:abc@thread.tacv2',
        messageChannel: 'msteams',
        deliveryContext: { channel: 'msteams', to: '19:abc@thread.tacv2', accountId: 'default' },
      },
      {
        agentId: 'main',
        sessionKey: 'agent:main:mattermost:channel:chan1',
        messageChannel: 'mattermost',
        deliveryContext: { channel: 'mattermost', to: 'channel:chan1' },
      },
      {
        agentId: 'main',
        deliveryContext: { channel: 'msteams', to: '19:def@thread.tacv2' },
      },
    ]) {
      const res = await factory(ctx).execute('call-ext', {
        specialist: 'outlook',
        objective: 'Check mail',
        context: 'User asked in chat',
        expected_output: 'Summary',
      });
      const parsed = JSON.parse(res.content[0].text);
      assert.equal(parsed.ok, true);
      assert.equal(parsed.mode, 'sessions_send');
      assert.equal(parsed.status, 'accepted');
      assert.equal(parsed.timeoutSeconds, 0);
    }
    assert.equal(sendCalls.length, 3);
    assert.equal(subagentCalls, 0);
  });

  it('fails closed on unsupported dispatchMode, wait timeout/error, and missing waitForRun or runId', async () => {
    writeSpecialists(specialistsPath, {
      version: 1,
      specialists: {
        outlook: { status: 'active', name: 'Mail & Calendar', owns: 'Email and calendar' },
      },
    });
    const req = {
      specialist: 'outlook',
      objective: 'Check mail',
      context: 'Verification',
      expected_output: 'Summary',
    };
    const noRouteCtx = { agentId: 'main', sessionKey: 'agent:main:card:c1' };
    const extCtx = {
      agentId: 'main',
      messageChannel: 'msteams',
      deliveryContext: { channel: 'msteams', to: '19:abc@thread.tacv2' },
    };

    // Unsupported dispatchMode fails closed even with an external route.
    let dispatched = 0;
    plugin._setSessionsSendForTests(async () => {
      dispatched += 1;
      return { status: 'accepted' };
    });
    {
      const { api, registered } = mockApi(
        { enabled: true, specialistsPath, dispatchMode: 'bogus_mode' },
        {
          runtime: {
            subagent: {
              async run() {
                dispatched += 1;
                return { runId: 'r1' };
              },
            },
          },
        },
      );
      plugin.register(api);
      const res = await registered[0].toolOrFactory(extCtx).execute('c-badmode', req);
      const parsed = JSON.parse(res.content[0].text);
      assert.equal(parsed.ok, false);
      assert.match(parsed.error, /dispatchMode/);
      assert.equal(dispatched, 0);
    }

    // Timeout and error statuses fail closed (ok: false).
    for (const outcome of [
      { status: 'timeout' },
      { status: 'error', error: 'specialist crashed' },
      { status: 'pending' },
    ]) {
      const { api, registered } = mockApi(
        { enabled: true, specialistsPath, dispatchMode: 'sessions_send' },
        {
          runtime: {
            subagent: {
              async run(p) {
                return { runId: 'r-fail', sessionKey: p.sessionKey };
              },
              async waitForRun() {
                return outcome;
              },
            },
          },
        },
      );
      plugin.register(api);
      const res = await registered[0].toolOrFactory(noRouteCtx).execute('c-wait-fail', req);
      const parsed = JSON.parse(res.content[0].text);
      assert.equal(parsed.ok, false, `expected ok:false for status ${outcome.status}`);
      assert.equal(parsed.status, outcome.status);
      assert.equal(parsed.mode, 'subagent');
      assert.equal(parsed.fallback, true);
      assert.ok(parsed.error);
    }

    // Missing waitForRun fails closed on fallback.
    {
      const { api, registered } = mockApi(
        { enabled: true, specialistsPath, dispatchMode: 'sessions_send' },
        {
          runtime: {
            subagent: {
              async run() {
                return { runId: 'should-not-run' };
              },
            },
          },
        },
      );
      plugin.register(api);
      const res = await registered[0].toolOrFactory(noRouteCtx).execute('c-nowait', req);
      const parsed = JSON.parse(res.content[0].text);
      assert.equal(parsed.ok, false);
      assert.match(parsed.error, /waitForRun/);
    }

    // Missing runId fails closed on fallback.
    {
      const { api, registered } = mockApi(
        { enabled: true, specialistsPath, dispatchMode: 'sessions_send' },
        {
          runtime: {
            subagent: {
              async run() {
                return {};
              },
              async waitForRun() {
                return { status: 'ok' };
              },
            },
          },
        },
      );
      plugin.register(api);
      const res = await registered[0].toolOrFactory(noRouteCtx).execute('c-norunid', req);
      const parsed = JSON.parse(res.content[0].text);
      assert.equal(parsed.ok, false);
      assert.match(parsed.error, /runId/);
    }

    // Missing subagent runtime fails closed on fallback.
    {
      const { api, registered } = mockApi(
        { enabled: true, specialistsPath, dispatchMode: 'sessions_send' },
        { runtime: {} },
      );
      plugin.register(api);
      const res = await registered[0].toolOrFactory(noRouteCtx).execute('c-noruntime', req);
      const parsed = JSON.parse(res.content[0].text);
      assert.equal(parsed.ok, false);
      assert.match(parsed.error, /unavailable/);
    }

    // Timeout in explicit subagent mode also fails closed.
    {
      const { api, registered } = mockApi(
        { enabled: true, specialistsPath, dispatchMode: 'subagent', waitTimeoutMs: 500 },
        {
          runtime: {
            subagent: {
              async run(p) {
                return { runId: 'r-sub-to', sessionKey: p.sessionKey };
              },
              async waitForRun() {
                return { status: 'timeout' };
              },
            },
          },
        },
      );
      plugin.register(api);
      const res = await registered[0].toolOrFactory(extCtx).execute('c-sub-to', req);
      const parsed = JSON.parse(res.content[0].text);
      assert.equal(parsed.ok, false);
      assert.equal(parsed.status, 'timeout');
      assert.match(parsed.error, /timed out/);
    }
  });

  it('leads description with active specialist IDs inside OpenClaw Tool Search 180/64-char truncation caps (177/61 visible)', () => {
    // OpenClaw truncates to maxChars - 3 plus "...".
    writeSpecialists(specialistsPath, {
      version: 1,
      specialists: {
        outlook: { status: 'active', name: 'Mail & Calendar', owns: 'Inbox triage and drafts' },
        accounting: { status: 'active', name: 'Accounting', owns: 'Invoices and ledger reads' },
        website: { status: 'active', name: 'Website', owns: 'Site previews and copy edits' },
      },
    });
    const { api, registered } = mockApi({ enabled: true, specialistsPath });
    plugin.register(api);
    const tool = registered[0].toolOrFactory({ agentId: 'main', sessionKey: 'agent:main:main' });
    const head177 = tool.description.slice(0, 177);
    const head61 = tool.description.slice(0, 61);
    for (const id of ['accounting', 'outlook', 'website']) {
      assert.ok(head177.includes(id), `expected "${id}" in first 177 chars: ${head177}`);
      assert.ok(head61.includes(id), `expected "${id}" in first 61 chars: ${head61}`);
    }

    // 12-seat worst-case roster (long ids): all 12 fit inside the 177-char visible budget.
    const twelve = {};
    for (let i = 1; i <= 12; i++) {
      twelve[`specialist-${i}`] = {
        status: 'active',
        name: `Specialist ${i}`,
        owns: `Owns domain ${i}`,
      };
    }
    writeSpecialists(specialistsPath, { version: 1, specialists: twelve });
    const nextTime = new Date(Date.now() + 2000);
    fs.utimesSync(specialistsPath, nextTime, nextTime);
    const tool12 = registered[0].toolOrFactory({ agentId: 'main', sessionKey: 'agent:main:main' });
    const head12_177 = tool12.description.slice(0, 177);
    const head12_61 = tool12.description.slice(0, 61);
    for (let i = 1; i <= 12; i++) {
      assert.ok(
        head12_177.includes(`specialist-${i}`),
        `expected "specialist-${i}" in first 177 chars: ${head12_177}`,
      );
    }
    for (const id of ['specialist-1', 'specialist-10', 'specialist-11']) {
      assert.ok(head12_61.includes(id), `expected "${id}" in first 61 chars: ${head12_61}`);
    }
  });
});
