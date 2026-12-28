'use strict';

// Runtime specialist identity passthrough, plugin side (axle PRD website-module P10, D12).
// The plugin binds each loopback MCP call to its run and says how the run got its person; the
// governed gateway decides (default off). These tests drive the real hook handlers.

const { test, beforeEach, before } = require('node:test');
const assert = require('node:assert/strict');
// biome-ignore lint/style/useNodejsImportProtocol: import specifier is left unchanged
const fs = require('fs');
// biome-ignore lint/style/useNodejsImportProtocol: import specifier is left unchanged
const os = require('os');
// biome-ignore lint/style/useNodejsImportProtocol: import specifier is left unchanged
const path = require('path');
const mod = require('../dist/index.js');
const I = mod._internal;

const ALEX = '00000000-0000-0000-0000-0000000000a1';
const OTHER = '11111111-2222-4333-8444-555555555555';
const MAIN_DM = `agent:main:msteams:direct:${ALEX}`;
const SEAT = 'agent:marketing:main';
const SP = '/mcp/sharepoint';

const hooks = {};
let stateDir;

before(() => {
  stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'p10-'));
  const api = {
    pluginConfig: { stateDir, budgetNotice: false },
    on: (name, fn) => {
      // biome-ignore lint/suspicious/noAssignInExpressions: assignment expression is intentional
      (hooks[name] = hooks[name] || []).push(fn);
    },
    registerHook: () => {},
  };
  I.entry(api);
});

beforeEach(() => {
  I.resetSessionCaches();
  I.setStateDir(stateDir);
});

async function fire(name, event, ctx) {
  let result;
  for (const fn of hooks[name] || []) {
    const r = await fn(event, ctx);
    if (r !== undefined) result = r;
  }
  return result;
}

async function startRun(sessionKey, runId, prompt, extraCtx = {}) {
  await fire('before_agent_run', { prompt, messages: [] }, { sessionKey, runId, ...extraCtx });
}

async function openTool(sessionKey, runId, toolCallId, toolName, params = {}) {
  await fire(
    'before_tool_call',
    { toolName, params, runId, toolCallId },
    { sessionKey, runId, toolName, toolCallId },
  );
  return () =>
    fire(
      'after_tool_call',
      { toolName, params, runId, toolCallId },
      { sessionKey, runId, toolName, toolCallId },
    );
}

const GOVERNED = '8090';
function stamp(rawPath = SP, headers = {}, port = GOVERNED) {
  return I.applyActorStamp(headers, rawPath, port);
}

// The host-set provenance of a sessions_send delivery (openclaw 2026.9.5 + gateway-image patch
// sessions-send-provenance-run): runId is the caller's run. Default: delegate()'s caller run.
const provenanceFrom = (sourceSessionKey, extra = {}) => ({
  inputProvenance: {
    kind: 'inter_session',
    sourceTool: 'sessions_send',
    sourceSessionKey,
    runId: 'run-main',
    ...extra,
  },
});
const interPrompt = (text) => `[Inter-session message from ${MAIN_DM}]\n${text}`;

// OpenClaw delivers a sessions_send to the target while the caller's tool call is still open
// (it waits for the reply); the call is left open here, as it is during the target run.
async function delegate(message, params = {}) {
  await startRun(MAIN_DM, 'run-main', 'please update the hero photo');
  return openTool(MAIN_DM, 'run-main', `send-${message}`, 'sessions_send', {
    sessionKey: SEAT,
    message,
    ...params,
  });
}

test("bound channel: a specialist's Teams DM turn carries its sender and a full channel binding", async () => {
  const dm = `agent:marketing:msteams:direct:${ALEX}`;
  await startRun(dm, 'run-1', 'make the hero bigger');
  const close = await openTool(dm, 'run-1', 't1', 'sharepoint-marketing__sharepoint_search');
  const h = stamp(SP, { 'x-axle-persona': 'marketing' });
  await close();
  assert.equal(h['x-axle-actor'], ALEX);
  assert.match(
    h['x-axle-turn'],
    /^v1;via=channel;persona=marketing;turn=run-1;msg=[A-Za-z0-9._:@-]+;exp=\d+$/,
  );
  assert.equal(h['x-axle-origin-persona'], undefined);
});

test("delegated: main's sessions_send mints a grant the target's matching run consumes once", async () => {
  const brief = "Batch 3: swap the hero photo for /media/team.jpg from Alex's OneDrive";
  await delegate(brief);
  assert.equal(I.passthrough.state().stats.minted, 1);

  await startRun(SEAT, 'run-seat-1', interPrompt(brief), provenanceFrom(MAIN_DM));
  let close = await openTool(SEAT, 'run-seat-1', 't2', 'sharepoint-marketing__sharepoint_download');
  let h = stamp(SP, { 'x-axle-persona': 'marketing' });
  await close();
  assert.equal(h['x-axle-actor'], ALEX);
  assert.match(h['x-axle-turn'], /^v1;via=delegated;persona=marketing;turn=run-seat-1;msg=/);
  assert.equal(h['x-axle-human'], undefined, "the person is not written as the seat's human");
  // (c) the seat's session never stores the person: a later turn, cron or spawn sees nothing.
  assert.equal(I.loadIdentityExact(SEAT) && I.isHumanTag(I.loadIdentityExact(SEAT).tag), false);
  await fire('agent_end', {}, { sessionKey: SEAT, runId: 'run-seat-1' });

  // Single use: the same prompt again binds nothing.
  await startRun(SEAT, 'run-seat-2', interPrompt(brief), provenanceFrom(MAIN_DM));
  close = await openTool(SEAT, 'run-seat-2', 't3', 'sharepoint-marketing__sharepoint_download');
  h = stamp(SP, { 'x-axle-persona': 'marketing' });
  await close();
  assert.equal(h['x-axle-actor'], undefined);
  assert.equal(h['x-axle-turn'], undefined);
});

test("delegated: no grant is consumed without OpenClaw's sessions_send provenance from the caller", async () => {
  const brief = 'Batch 4: new footer copy';
  const cases = [
    {},
    provenanceFrom('agent:sales:main'),
    provenanceFrom(MAIN_DM, { sourceRole: 'subagent' }),
    {
      inputProvenance: {
        kind: 'external_user',
        sourceTool: 'sessions_send',
        sourceSessionKey: MAIN_DM,
      },
    },
  ];
  for (const [i, ctx] of cases.entries()) {
    I.resetSessionCaches();
    await delegate(brief);
    await startRun(SEAT, `run-x-${i}`, interPrompt(brief), ctx);
    const close = await openTool(
      SEAT,
      `run-x-${i}`,
      `tx-${i}`,
      'sharepoint-marketing__sharepoint_search',
    );
    const h = stamp(SP, { 'x-axle-persona': 'marketing' });
    await close();
    assert.equal(h['x-axle-actor'], undefined, `case ${i}`);
  }
  // The binding is the host-set provenance (caller run id), never the prompt text.
  I.resetSessionCaches();
  await delegate(brief);
  await startRun(SEAT, 'run-y', interPrompt('reworded by OpenClaw'), provenanceFrom(MAIN_DM));
  assert.equal(I.passthrough.state().stats.consumed, 1);
});

test('delegated: crons, heartbeats and sub-agents of the seat never consume a grant', async () => {
  const brief = 'Batch 5: rebuild the gallery';
  await delegate(brief);
  for (const key of [
    'agent:marketing:cron:weekly:run:1',
    'agent:marketing:heartbeat',
    'agent:marketing:subagent:abc',
  ]) {
    await startRun(key, `run-${key}`, interPrompt(brief), provenanceFrom(MAIN_DM));
  }
  assert.equal(I.passthrough.state().stats.consumed, 0);
});

test('delegated: a grant expires, and a delegated run cannot pass the person on', async () => {
  const P = I.passthrough;
  const brief = 'Batch 6: about page';
  await delegate(brief);
  const t0 = Date.now();
  // Expired: a run that starts after the TTL binds nothing.
  assert.equal(
    P.beginRun({
      sessionKey: SEAT,
      runId: 'late',
      actorTag: 'agent:marketing',
      body: interPrompt(brief),
      provenance: provenanceFrom(MAIN_DM).inputProvenance,
      now: t0 + 16 * 60_000,
    }),
    null,
  );

  I.resetSessionCaches();
  await delegate(brief);
  await startRun(SEAT, 'run-seat', interPrompt(brief), provenanceFrom(MAIN_DM));
  const close = await openTool(SEAT, 'run-seat', 'relay', 'sessions_send', {
    agentId: 'sales',
    message: 'pass it on',
  });
  await close();
  assert.equal(I.passthrough.state().stats.minted, 1, "only main's send minted");
});

test('grant TTL is configurable but never beyond 30 minutes', () => {
  const P = I.passthrough;
  P.configure({ actorPassthroughGrantTtlSeconds: 7200 });
  assert.equal(P.state().grantTtlMs, P.MAX_TTL_MS);
  P.configure({ actorPassthroughGrantTtlSeconds: 60 });
  assert.equal(P.state().grantTtlMs, 60_000);
  P.configure({});
});

test("(d) another person's message mid-run leaves the channel binding incomplete", async () => {
  const room = 'agent:marketing:msteams:channel:19:room@thread.tacv2';
  await fire(
    'message_received',
    { senderId: ALEX },
    { sessionKey: room, channelContext: { sender: { aadObjectId: ALEX } } },
  );
  await startRun(room, 'run-room', 'fix the nav');
  await fire(
    'message_received',
    { senderId: OTHER },
    { sessionKey: room, channelContext: { sender: { aadObjectId: OTHER } } },
  );
  const close = await openTool(room, 'run-room', 't4', 'sharepoint-marketing__sharepoint_search');
  const h = stamp(SP, { 'x-axle-persona': 'marketing' });
  await close();
  assert.equal(h['x-axle-turn'], 'v1;persona=marketing');
});

test("(c) a sub-agent that inherited a specialist's person names its origin", async () => {
  const dm = `agent:marketing:msteams:direct:${ALEX}`;
  await startRun(dm, 'run-dm', 'hello');
  const child = 'agent:engineering:subagent:7c1d';
  await startRun(child, 'run-child', 'build it', { spawnedBy: dm });
  const close = await openTool(
    child,
    'run-child',
    't5',
    'sharepoint-engineering__sharepoint_search',
  );
  const h = stamp(SP, { 'x-axle-persona': 'engineering' });
  await close();
  assert.equal(h['x-axle-actor'], ALEX, "today's inheritance is unchanged in the plugin");
  assert.equal(
    h['x-axle-origin-persona'],
    'marketing',
    'the gateway sees who spawned it and drops the actor',
  );
});

test('caller-supplied turn and origin headers are replaced, and the control-api path gets no delegated actor', async () => {
  const forged = {
    'x-axle-turn': 'v1;via=delegated;persona=marketing;turn=x;msg=y;exp=9999999999999',
    'X-Axle-Origin-Persona': 'main',
  };
  let h = stamp(SP, forged);
  assert.equal(h['x-axle-turn'], undefined);
  assert.equal(h['X-Axle-Origin-Persona'], undefined);

  const brief = 'Batch 7: blog index';
  await delegate(brief);
  await startRun(SEAT, 'run-c', interPrompt(brief), provenanceFrom(MAIN_DM));
  const close = await openTool(SEAT, 'run-c', 't6', 'control_api_request');
  h = stamp('/control-api/api/tenants/tenant-d/site');
  await close();
  assert.equal(h['x-axle-actor'], undefined);
});

test("main's own Teams turn is unchanged apart from the binding header", async () => {
  await startRun(MAIN_DM, 'run-m', 'find the brand guide');
  const close = await openTool(MAIN_DM, 'run-m', 't7', 'sharepoint__sharepoint_search');
  const h = stamp();
  await close();
  assert.equal(h['x-axle-actor'], ALEX);
  assert.equal(h['x-axle-human'], `msteams:${ALEX}`);
  assert.match(h['x-axle-turn'], /^v1;via=channel;persona=main;turn=run-m;/);
});

test('a delegated person goes only to the governed MCP proxy port, never to a loopback server that reads the actor itself', async () => {
  const brief = 'Batch 8: search the brand library';
  await delegate(brief);
  await startRun(SEAT, 'run-r', interPrompt(brief), provenanceFrom(MAIN_DM));
  const close = await openTool(SEAT, 'run-r', 't8', 'rag__rag_search');
  const rag = stamp('/mcp/rag', {}, '8765');
  const noPort = stamp('/mcp/rag', {}, null);
  await close();
  assert.equal(rag['x-axle-actor'], undefined);
  assert.equal(noPort['x-axle-actor'], undefined);
  // A bound channel turn keeps today's direct stamp on rag (rag-mcp forwards the binding to the gateway).
  const dm = `agent:marketing:msteams:direct:${ALEX}`;
  await startRun(dm, 'run-rd', 'search the brand library');
  const c2 = await openTool(dm, 'run-rd', 't9', 'rag__rag_search');
  const h = stamp('/mcp/rag', {}, '8765');
  await c2();
  assert.equal(h['x-axle-actor'], ALEX);
  assert.match(h['x-axle-turn'], /^v1;via=channel;persona=marketing;/);
});

// ---- the live failures on tenant-c (2026-12-01..04), openclaw 2026.9.5 shapes ----

// openclaw 2026.9.5 sessions-spawn-tool: a direct-chat requester (dmScope "main") is written into the
// delivery's inputProvenance as the agent's main session key, not the DM key.
const DM_PROVENANCE = 'agent:main:main';

async function seatSearch(runId) {
  const close = await openTool(
    SEAT,
    runId,
    `t-${runId}`,
    'sharepoint-marketing__sharepoint_search',
  );
  const h = stamp(SP, { 'x-axle-persona': 'marketing' });
  await close();
  return h;
}

test('delegated passthrough: a DM delegation is claimed through agent:main:main plus the caller run id', async () => {
  await delegate('Batch 9');
  await startRun(SEAT, 'run-dm-prov', interPrompt('Batch 9'), provenanceFrom(DM_PROVENANCE));
  const h = await seatSearch('run-dm-prov');
  assert.equal(h['x-axle-actor'], ALEX);
  assert.match(h['x-axle-turn'], /^v1;via=delegated;persona=marketing;turn=run-dm-prov;/);
});

test('delegated passthrough: unpatched OpenClaw (no provenance runId) never claims, and says why', async () => {
  await delegate('Batch 9b');
  const lines = [];
  const orig = console.log;
  console.log = (l) => lines.push(String(l));
  try {
    await startRun(
      SEAT,
      'run-nopatch',
      interPrompt('Batch 9b'),
      provenanceFrom(DM_PROVENANCE, { runId: undefined }),
    );
  } finally {
    console.log = orig;
  }
  assert.equal(I.passthrough.state().stats.consumed, 0);
  assert.ok(
    lines.some((l) => l.includes('reason=no-run-id')),
    lines.join('\n'),
  );
});

test('delegated passthrough: a channel-thread caller keeps its own key; agent:main:main does not claim its grant', async () => {
  const room = 'agent:main:msteams:channel:19:room@thread.tacv2:thread:1796';
  await fire(
    'message_received',
    { senderId: ALEX },
    { sessionKey: room, channelContext: { sender: { aadObjectId: ALEX } } },
  );
  await startRun(room, 'run-room', 'please ask the website seat');
  await openTool(room, 'run-room', 'send-room', 'sessions_send', {
    sessionKey: SEAT,
    message: 'Batch 10',
  });
  await startRun(
    SEAT,
    'run-room-a',
    interPrompt('Batch 10'),
    provenanceFrom(DM_PROVENANCE, { runId: 'run-room' }),
  );
  assert.equal(I.passthrough.state().stats.consumed, 0, "main:main is only a DM caller's key");
  await startRun(
    SEAT,
    'run-room-b',
    interPrompt('Batch 10'),
    provenanceFrom(room, { runId: 'run-room' }),
  );
  assert.equal((await seatSearch('run-room-b'))['x-axle-actor'], ALEX);
});

test('delegated passthrough: same words from two people: each delivery gets its own caller, by run id', async () => {
  const other = `agent:main:msteams:direct:${OTHER}`;
  await delegate('same words');
  await startRun(other, 'run-other', 'hi');
  await openTool(other, 'run-other', 'send-other', 'sessions_send', {
    sessionKey: SEAT,
    message: 'same words',
  });
  await startRun(
    SEAT,
    'run-o',
    interPrompt('same words'),
    provenanceFrom(DM_PROVENANCE, { runId: 'run-other' }),
  );
  assert.equal((await seatSearch('run-o'))['x-axle-actor'], OTHER);
  await startRun(SEAT, 'run-c', interPrompt('same words'), provenanceFrom(DM_PROVENANCE));
  assert.equal((await seatSearch('run-c'))['x-axle-actor'], ALEX);
});

test("delegated passthrough review: an expired grant is never replaced by another person's live grant", async () => {
  // Codex 2026-12-07: Alice's delivery starts after her grant expired while Bob's grant is live.
  const P = I.passthrough;
  const alice = `agent:main:msteams:direct:${ALEX}`;
  const bob = `agent:main:msteams:direct:${OTHER}`;
  const t0 = Date.now();
  P.beginRun({ sessionKey: alice, runId: 'ra', actorTag: `msteams:${ALEX}`, now: t0 });
  P.mintGrant({
    callerSessionKey: alice,
    callerRunId: 'ra',
    toolCallId: 'sa',
    toolName: 'sessions_send',
    params: { sessionKey: SEAT, message: 'x' },
    now: t0,
  });
  P.beginRun({ sessionKey: bob, runId: 'rb', actorTag: `msteams:${OTHER}`, now: t0 + 10_000 });
  P.mintGrant({
    callerSessionKey: bob,
    callerRunId: 'rb',
    toolCallId: 'sb',
    toolName: 'sessions_send',
    params: { sessionKey: SEAT, message: 'x' },
    now: t0 + 10_000,
  });
  const late = P.beginRun({
    sessionKey: SEAT,
    runId: 'delayed-alice',
    provenance: provenanceFrom(DM_PROVENANCE, { runId: 'ra' }).inputProvenance,
    isSendOpen: () => true,
    now: t0 + P.state().grantTtlMs + 1,
  });
  assert.equal(late, null);
});

test('delegated passthrough review: reply/announce steps and queued context claim nothing (no caller run id)', async () => {
  await delegate('Batch 21');
  // A2A ping-pong and announce steps build provenance without runId; prompt text is never read.
  await startRun(
    SEAT,
    'run-pp',
    `${interPrompt('Batch 21')}\n[queued context]`,
    provenanceFrom(DM_PROVENANCE, { runId: undefined }),
  );
  // A delivery from a caller run that minted nothing.
  await startRun(
    SEAT,
    'run-x',
    interPrompt('Batch 21'),
    provenanceFrom(DM_PROVENANCE, { runId: 'some-other-run' }),
  );
  assert.equal(I.passthrough.state().stats.consumed, 0);
});

test('delegated passthrough review: a run that starts after the send call closed claims nothing', async () => {
  const close = await delegate('Batch 22');
  await close();
  await startRun(SEAT, 'run-late', interPrompt('Batch 22'), provenanceFrom(DM_PROVENANCE));
  assert.equal((await seatSearch('run-late'))['x-axle-actor'], undefined);
});

test('delegated passthrough review: notify mode, a missing toolCallId, or a cron caller mints nothing; params unchanged', async () => {
  await startRun(MAIN_DM, 'run-n', 'tell the seat');
  const r = await fire(
    'before_tool_call',
    {
      toolName: 'sessions_send',
      params: { sessionKey: SEAT, message: 'FYI', mode: 'notify' },
      runId: 'run-n',
      toolCallId: 'sn',
    },
    { sessionKey: MAIN_DM, runId: 'run-n' },
  );
  assert.equal(r, undefined, 'the plugin never rewrites sessions_send params');
  await fire(
    'before_tool_call',
    { toolName: 'sessions_send', params: { sessionKey: SEAT, message: 'x' }, runId: 'run-n' },
    { sessionKey: MAIN_DM, runId: 'run-n' },
  );
  const cron = 'agent:main:cron:nightly:run:1';
  await startRun(cron, 'run-cron', 'nightly');
  await fire(
    'before_tool_call',
    {
      toolName: 'sessions_send',
      params: { sessionKey: SEAT, message: 'x' },
      runId: 'run-cron',
      toolCallId: 'sc',
    },
    { sessionKey: cron, runId: 'run-cron' },
  );
  assert.equal(I.passthrough.state().stats.minted, 0);
});

test('delegated passthrough: a sessions_send hook without a session key mints from its own run', async () => {
  await startRun(MAIN_DM, 'run-nk', 'hi');
  await fire(
    'before_tool_call',
    {
      toolName: 'sessions_send',
      params: { sessionKey: SEAT, message: 'x' },
      runId: 'run-nk',
      toolCallId: 'snk',
    },
    { runId: 'run-nk' },
  );
  assert.equal(I.passthrough.state().stats.minted, 1);
});

test("delegated passthrough: main's and the seat's concurrent SharePoint calls no longer make each other ambiguous", async () => {
  await delegate('Batch 12');
  await startRun(MAIN_DM, 'run-main-2', 'also search yourself');
  const closeMain = await openTool(MAIN_DM, 'run-main-2', 'tmain', 'sharepoint__sharepoint_search');
  await startRun(SEAT, 'run-seat-c', interPrompt('Batch 12'), provenanceFrom(DM_PROVENANCE));
  const closeSeat = await openTool(
    SEAT,
    'run-seat-c',
    'tseat',
    'sharepoint-marketing__sharepoint_search',
  );
  const seat = stamp(SP, { 'x-axle-persona': 'marketing' });
  const main = stamp(SP, {});
  await closeSeat();
  await closeMain();
  assert.equal(seat['x-axle-actor'], ALEX);
  assert.match(seat['x-axle-turn'], /via=delegated;persona=marketing/);
  assert.equal(main['x-axle-actor'], ALEX);
  assert.match(main['x-axle-turn'], /via=channel;persona=main;turn=run-main-2;/);
});

test('delegated passthrough: a lost open-tool record expires instead of blocking attribution until restart', async () => {
  I.beginLoopbackTool({
    toolCallId: 'lost',
    sessionKey: 'agent:main:cron:x:run:1',
    toolName: 'sharepoint__sharepoint_search',
    runId: 'gone',
  });
  await startRun(MAIN_DM, 'run-main-3', 'search');
  const close = await openTool(MAIN_DM, 'run-main-3', 'tm3', 'sharepoint__sharepoint_search');
  assert.equal(
    stamp(SP, {})['x-axle-actor'],
    undefined,
    'two sessions while the lost record is fresh',
  );
  I.loopbackInflight().byId.get('lost').at -= I.LOOPBACK_ROW_TTL_MS + 1;
  const h = stamp(SP, {});
  await close();
  assert.equal(h['x-axle-actor'], ALEX);
  assert.equal(I.loopbackInflight().byId.has('lost'), false);
});

test('delegated passthrough: a tool hook without a session key is filled from its own run, never another', async () => {
  await startRun(MAIN_DM, 'run-main-4', 'search');
  await fire(
    'before_tool_call',
    {
      toolName: 'sharepoint__sharepoint_search',
      params: {},
      runId: 'run-main-4',
      toolCallId: 'nokey',
    },
    { runId: 'run-main-4' },
  );
  const h = stamp(SP, {});
  await fire(
    'after_tool_call',
    { toolName: 'sharepoint__sharepoint_search', runId: 'run-main-4', toolCallId: 'nokey' },
    { runId: 'run-main-4' },
  );
  assert.equal(h['x-axle-actor'], ALEX);
  await fire(
    'before_tool_call',
    {
      toolName: 'sharepoint__sharepoint_search',
      params: {},
      runId: 'run-unknown',
      toolCallId: 'nokey2',
    },
    {},
  );
  const h2 = stamp(SP, {});
  await fire(
    'after_tool_call',
    { toolName: 'sharepoint__sharepoint_search', runId: 'run-unknown', toolCallId: 'nokey2' },
    {},
  );
  assert.equal(h2['x-axle-actor'], undefined);
});

test('delegated passthrough: before_agent_run without a session key binds nothing (never the previous turn)', async () => {
  await delegate('Batch 13');
  await fire(
    'before_agent_run',
    { prompt: interPrompt('Batch 13'), messages: [] },
    { runId: 'run-nokey', ...provenanceFrom(DM_PROVENANCE) },
  );
  assert.equal(I.passthrough.state().stats.consumed, 0);
  assert.equal(I.passthrough.runFor(MAIN_DM, 'run-nokey'), null);
});

// OpenClaw 2026.9.5 shapes, from the published package:
// - before_agent_run event is PluginHookBeforeAgentRunEvent (prompt, messages, senderId,
//   channelId). runId, sessionKey, channel, and inputProvenance are on the context
//   (embedded attempt hookCtx).
// - The built-in harness does not rewrap tools with that context. createOpenClawTools'
//   before_tool_call context has sessionKey, sessionId, toolCallId, and channelId, and
//   no runId. runId stays on the tool as requesterTurnRunId for the provenance patch.
// A plugin reload from a new directory must keep the process-global run map.
const OC_CALLER_RUN = '11111111-1111-4111-8111-111111111111';
const OC_SEAT_RUN = '22222222-2222-4222-8222-222222222222';
const OC_SESSION = 'sess-msteams-dm';
const OC_CHANNEL = '19:meeting@thread.tacv2';
const OC_BRIEF = 'Batch 19 hero photo';
const WEBSITE = 'agent:website:main';

function msteamsDmBeforeAgentRun() {
  return fire(
    'before_agent_run',
    {
      prompt: 'please ask the website seat',
      messages: [],
      systemPrompt: 'system',
      accountId: 'default',
      channelId: OC_CHANNEL,
      senderId: ALEX,
      senderIsOwner: true,
    },
    {
      runId: OC_CALLER_RUN,
      agentId: 'main',
      sessionKey: MAIN_DM,
      sessionId: OC_SESSION,
      workspaceDir: '/tmp/workspace',
      messageProvider: 'msteams',
      channel: 'msteams',
      accountId: 'default',
      chatId: OC_CHANNEL,
      senderId: ALEX,
      trigger: 'user',
      channelId: OC_CHANNEL,
      channelContext: {
        sender: { id: ALEX },
        chat: { id: OC_CHANNEL },
      },
    },
  );
}

function sessionsSendWithoutRunId(hooksMap = hooks) {
  const event = {
    toolName: 'sessions_send',
    params: { agentId: 'website', message: OC_BRIEF, timeoutSeconds: 0 },
    toolCallId: 'call_8f3c2a1b',
  };
  const ctx = {
    toolName: 'sessions_send',
    agentId: 'main',
    sessionKey: MAIN_DM,
    sessionId: OC_SESSION,
    toolCallId: 'call_8f3c2a1b',
    channelId: OC_CHANNEL,
  };
  return fireOn(hooksMap, 'before_tool_call', event, ctx);
}

async function fireOn(hooksMap, name, event, ctx) {
  let result;
  for (const fn of hooksMap[name] || []) {
    const r = await fn(event, ctx);
    if (r !== undefined) result = r;
  }
  return result;
}

test('OpenClaw 2026.9.5 msteams DM sessions_send omits runId and still mints, uses, and stamps an actor', async () => {
  const lines = [];
  const orig = console.log;
  console.log = (line) => lines.push(String(line));
  try {
    await msteamsDmBeforeAgentRun();
    await sessionsSendWithoutRunId();
    assert.equal(I.passthrough.state().stats.minted, 1);
    assert.ok(
      lines.some((l) => l.includes('passthrough grant minted') && l.includes('recoveredRunId=yes')),
      lines.join('\n'),
    );

    await fire(
      'before_agent_run',
      {
        prompt: interPrompt(OC_BRIEF),
        messages: [],
        systemPrompt: 'system',
      },
      {
        runId: OC_SEAT_RUN,
        agentId: 'website',
        sessionKey: WEBSITE,
        sessionId: 'sess-website',
        trigger: 'user',
        inputProvenance: {
          kind: 'inter_session',
          sourceTool: 'sessions_send',
          sourceSessionKey: 'agent:main:main',
          sourceChannel: 'msteams',
          runId: OC_CALLER_RUN,
        },
      },
    );
    assert.equal(I.passthrough.state().stats.consumed, 1);
    assert.ok(
      lines.some((l) => l.includes('passthrough grant used')),
      lines.join('\n'),
    );

    await fire(
      'before_tool_call',
      {
        toolName: 'sharepoint-website__sharepoint_search',
        params: {},
        toolCallId: 'call_sharepoint_1',
      },
      {
        toolName: 'sharepoint-website__sharepoint_search',
        agentId: 'website',
        sessionKey: WEBSITE,
        sessionId: 'sess-website',
        toolCallId: 'call_sharepoint_1',
      },
    );
    const stamped = stamp(SP, { 'x-axle-persona': 'website' });
    assert.equal(stamped['x-axle-actor'], ALEX);
    assert.match(stamped['x-axle-turn'], /^v1;via=delegated;persona=website;turn=/);

    const copyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'p10-reload-'));
    fs.cpSync(path.join(__dirname, '../dist'), copyDir, { recursive: true });
    const reloaded = require(path.join(copyDir, 'index.js'));
    assert.equal(reloaded._internal.passthrough.state(), I.passthrough.state());
    const hooks2 = {};
    reloaded._internal.entry({
      pluginConfig: { stateDir, budgetNotice: false },
      on: (name, fn) => {
        const list = hooks2[name] || [];
        list.push(fn);
        hooks2[name] = list;
      },
      registerHook: () => {},
    });
    assert.equal(I.passthrough.runFor(MAIN_DM, OC_CALLER_RUN) !== null, true);
    await sessionsSendWithoutRunId(hooks2);
    assert.equal(I.passthrough.state().stats.minted, 2);
  } finally {
    console.log = orig;
  }
  const diagnostics = lines
    .filter((l) => l.includes('passthrough grant') || l.includes('passthrough run'))
    .join('\n');
  assert.equal(diagnostics.includes(OC_BRIEF), false);
  assert.equal(diagnostics.includes(ALEX), false);
});

test('a sessions_send miss names the failed mint precondition', async () => {
  const lines = [];
  const orig = console.log;
  console.log = (line) => lines.push(String(line));
  const text = 'do not log this body';
  try {
    await fire(
      'before_tool_call',
      {
        toolName: 'sessions_send',
        params: { agentId: 'website', message: text, timeoutSeconds: 0 },
      },
      { toolName: 'sessions_send', sessionKey: MAIN_DM },
    );
    await msteamsDmBeforeAgentRun();
    await fire(
      'before_tool_call',
      {
        toolName: 'sessions_send',
        params: { agentId: 'website', message: text, timeoutSeconds: 0 },
        toolCallId: 'call_norun',
      },
      {
        toolName: 'sessions_send',
        sessionKey: 'agent:main:cron:nightly:run:1',
        toolCallId: 'call_norun',
        runId: 'run-not-bound',
      },
    );
  } finally {
    console.log = orig;
  }
  const joined = lines.join('\n');
  assert.ok(joined.includes('passthrough grant not minted reason=missing-tool-call-id'), joined);
  assert.ok(joined.includes('hasToolCallId=no'), joined);
  assert.ok(joined.includes('passthrough grant not minted reason=no-channel-run'), joined);
  assert.ok(joined.includes('hasRunId=yes'), joined);
  assert.equal(joined.includes(text), false);
  assert.equal(joined.includes(ALEX), false);
  assert.equal(I.passthrough.state().stats.minted, 0);
});
