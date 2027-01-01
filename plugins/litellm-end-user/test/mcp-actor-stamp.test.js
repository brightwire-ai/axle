'use strict';

const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const I = require('../dist/index.js')._internal;

const OID = '00000000-0000-0000-0000-0000000000a1';
// biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
const DM = 'agent:main:msteams:direct:' + OID;

beforeEach(() => {
  I.resetSessionCaches();
});

/** The loopback actor is the tool call that is open, not the last persistTag. */
function openTool(sessionKey, toolCallId) {
  I.beginLoopbackTool({ toolCallId, sessionKey });
  return () => I.endLoopbackTool({ toolCallId });
}

test('Teams DM session key supplies the oid when no human tag is stored', () => {
  const id = I.resolveIdentity({ sessionKey: DM }, {});
  // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
  assert.equal(id.tag, 'msteams:' + OID);
  assert.equal(id.surface, 'msteams');
  assert.equal(I.msteamsDirectOid(DM), OID);
  assert.equal(I.msteamsDirectOid('agent:main:msteams:channel:19:abc@thread.tacv2'), null);
  assert.equal(I.msteamsDirectOid('agent:main:subagent:task'), null);
  assert.equal(I.msteamsDirectOid('agent:main:cron:job:run:1'), null);
  assert.equal(I.msteamsDirectOid('agent:main:heartbeat'), null);
});

test('a stored seat tag on that DM session still yields the oid', () => {
  I.persistTag(DM, 'agent:main', 'msteams');
  const id = I.resolveIdentity({ sessionKey: DM }, {});
  // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
  assert.equal(id.tag, 'msteams:' + OID);
});

test('aadObjectId on channelContext.sender wins over a Bot Framework id', () => {
  const tag = I.extractHumanTag(
    { senderId: '29:1abcBotFramework', sessionKey: 'agent:main:msteams:channel:19:room' },
    { channelContext: { sender: { aadObjectId: OID.toUpperCase(), id: '29:1abcBotFramework' } } },
    'agent:main:msteams:channel:19:room',
  );
  // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
  assert.equal(tag, 'msteams:' + OID);
});

test('cron, heartbeat, and subagent stay actor-less without an explicit parent tag', () => {
  // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
  I.persistTag(DM, 'msteams:' + OID, 'msteams');
  I.persistTag('agent:main:cron:job:run:1', 'agent:main', 'cron');
  let close = openTool('agent:main:cron:job:run:1', 'cron-tool');
  let actor = I.actorForLoopback();
  assert.equal(actor.sessionKey, 'agent:main:cron:job:run:1');
  assert.equal(actor.stamped, false);
  close();

  I.persistTag('agent:main:heartbeat', 'agent:main', 'heartbeat');
  close = openTool('agent:main:heartbeat', 'heartbeat-tool');
  actor = I.actorForLoopback();
  assert.equal(actor.stamped, false);
  close();

  I.persistTag('agent:main:subagent:worker', 'agent:main', 'subagent');
  close = openTool('agent:main:subagent:worker', 'subagent-tool');
  actor = I.actorForLoopback();
  assert.equal(actor.stamped, false);
  close();

  // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
  I.persistTag('agent:main:subagent:worker', 'msteams:' + OID, 'subagent');
  close = openTool('agent:main:subagent:worker', 'subagent-human');
  actor = I.actorForLoopback();
  assert.equal(actor.stamped, true);
  // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
  assert.equal(actor.tag, 'msteams:' + OID);
  close();
});

test('loopback log names the session, tag, and surface, and whether the header was stamped', async () => {
  I.persistTag(DM, 'agent:main', 'msteams');
  const close = openTool(DM, 'log-tool');
  const lines = [];
  const orig = console.log;
  console.log = (line) => lines.push(String(line));
  try {
    const headers = I.stampActorOnHeaders({}, 'agent:main');
    assert.equal(headers['x-axle-actor'], undefined);
    const seen = [];
    const transport = {
      fetch: async (_url, init) => {
        // biome-ignore lint/complexity/useOptionalChain: rewrite can change short-circuit behavior
        seen.push(init && init.headers);
        return { ok: true };
      },
    };
    assert.equal(
      I.patchUndiciFetch({
        requireBare: () => {
          throw new Error("Cannot find module 'undici'");
        },
        loadTransport: () => ({
          mod: transport,
          resolved: '/opt/openclaw/lib/node_modules/openclaw/node_modules/undici/index.js',
          via: 'undici/index.js',
        }),
      }),
      true,
    );
    await transport.fetch('http://127.0.0.1:8090/mcp/ms-teams', {
      method: 'POST',
      headers: { authorization: 'Bearer secret-token', 'x-axle-actor': 'forged' },
    });
  } finally {
    console.log = orig;
    close();
  }
  const line = lines.find((l) => l.includes('actor loopback'));
  assert.ok(line, 'expected an actor loopback log');
  // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
  assert.match(line, new RegExp('session=' + DM.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
  assert.match(line, new RegExp('tag=msteams:' + OID));
  assert.match(line, /surface=msteams/);
  assert.match(line, /actorHeader=yes/);
  assert.equal(line.includes('secret-token'), false);
  assert.equal(line.includes('Bearer'), false);
  assert.equal(line.includes('authorization'), false);
});

test('a runner brief on the control-api loopback gets the same Teams actor, and a forged header is replaced', async () => {
  // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
  I.persistTag(DM, 'msteams:' + OID, 'msteams');
  const close = openTool(DM, 'runner-tool');
  const seen = [];
  const transport = {
    fetch: async (_url, init) => {
      // biome-ignore lint/complexity/useOptionalChain: rewrite can change short-circuit behavior
      seen.push(init && init.headers);
      return { ok: true };
    },
  };
  assert.equal(
    I.patchUndiciFetch({
      requireBare: () => {
        throw new Error("Cannot find module 'undici'");
      },
      loadTransport: () => ({
        mod: transport,
        resolved: '/opt/openclaw/lib/node_modules/openclaw/node_modules/undici/index.js',
      }),
    }),
    true,
  );
  await transport.fetch('http://127.0.0.1:8081/control-api/api/tenants/acme/runners', {
    method: 'POST',
    headers: {
      'x-axle-actor': '00000000-0000-0000-0000-0000000000a2',
      'content-type': 'application/json',
    },
  });
  assert.equal(seen[0]['x-axle-actor'], OID);
  assert.equal(seen[0]['content-type'], 'application/json');
  await transport.fetch('https://graph.microsoft.com/v1.0/sites', {
    method: 'GET',
    headers: { 'x-axle-actor': 'forged' },
  });
  assert.equal(
    seen[1]['x-axle-actor'],
    undefined,
    'a caller-supplied actor on a non-loopback call is removed',
  );
  close();
});

test('stamps the MCP transport undici, including when bare require fails or returns another module', async () => {
  // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
  I.persistTag(DM, 'msteams:' + OID, 'msteams');
  const close = openTool(DM, 'undici-tool');
  const transportCalls = [];
  const transport = {
    fetch: async (_url, init) => {
      // biome-ignore lint/complexity/useOptionalChain: rewrite can change short-circuit behavior
      transportCalls.push(init && init.headers);
      return { ok: true };
    },
  };
  const bareCalls = [];
  // biome-ignore lint/correctness/noUnusedVariables: removal can drop an initializer side effect
  const bare = {
    fetch: async () => {
      bareCalls.push(true);
      return { ok: true, wrong: true };
    },
  };

  assert.equal(
    I.patchUndiciFetch({
      requireBare: () => {
        throw new Error("Cannot find module 'undici'");
      },
      loadTransport: () => ({
        mod: transport,
        resolved: '/opt/openclaw/lib/node_modules/openclaw/node_modules/undici/index.js',
      }),
    }),
    true,
  );
  assert.equal(transport.fetch.__litellmEndUserPatched, true);
  await transport.fetch('http://127.0.0.1:8090/mcp/ms-teams', {
    method: 'POST',
    headers: { 'x-axle-actor': '00000000-0000-0000-0000-0000000000a2' },
  });
  assert.equal(transportCalls[0]['x-axle-actor'], OID);
  assert.equal(bareCalls.length, 0);

  const transport2 = {
    // biome-ignore lint/complexity/useOptionalChain: rewrite can change short-circuit behavior
    fetch: async (_url, init) => init && init.headers,
  };
  const bare2 = {
    fetch: async () => ({ wrong: true }),
  };
  const bareFetch = bare2.fetch;
  assert.equal(
    I.patchUndiciFetch({
      requireBare: () => bare2,
      loadTransport: () => ({
        mod: transport2,
        resolved: '/opt/openclaw/lib/node_modules/openclaw/node_modules/undici/index.js',
      }),
    }),
    true,
  );
  assert.equal(transport2.fetch.__litellmEndUserPatched, true);
  assert.equal(bare2.fetch, bareFetch);
  const headers = await transport2.fetch('http://127.0.0.1:8090/mcp/sharepoint', { headers: {} });
  assert.equal(headers['x-axle-actor'], OID);
  close();
});

test('back-to-back sessions: the stamped run is the in-flight tool, and the previous session is not used', async () => {
  const { mkdtempSync, writeFileSync, rmSync } = require('node:fs');
  const { tmpdir } = require('node:os');
  const { createHash } = require('node:crypto');
  const { join } = require('node:path');
  const prev = 'agent:main:card:31e9b782-1111-4111-8111-111111111111';
  const next = 'agent:main:card:444b6fa5-2222-4222-8222-222222222222';
  const dir = mkdtempSync(join(tmpdir(), 'hub-agent-stamp-'));
  const prevEnv = process.env.AXLE_HUB_AGENT_STAMP_DIR;
  process.env.AXLE_HUB_AGENT_STAMP_DIR = dir;
  const hooks = {};
  I.bindLoopbackSessionHooks({
    on(name, fn) {
      hooks[name] = fn;
    },
  });
  try {
    // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
    I.persistTag(prev, 'msteams:' + OID, 'msteams');
    const hash = createHash('sha256').update(next).digest('hex').slice(0, 24);
    writeFileSync(
      // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
      join(dir, hash + '.json'),
      JSON.stringify({
        actor: 'hub-agent',
        audit: 'Hub agent (Alex) for Sam',
        sessionKey: next,
        expiresAt: new Date(Date.now() + 60000).toISOString(),
      }),
    );

    await hooks.before_tool_call(
      { toolName: 'sharepoint_list_sites', toolCallId: 'prev-call', runId: 'run-prev' },
      { sessionKey: prev },
    );
    await hooks.after_tool_call(
      { toolName: 'sharepoint_list_sites', toolCallId: 'prev-call', runId: 'run-prev' },
      { sessionKey: prev },
    );
    assert.equal(I.actorForLoopback().stamped, false, 'a finished tool does not keep its session');
    assert.equal(I.actorForLoopback().sessionKey, '');

    const seen = [];
    const transport = {
      fetch: async (_url, init) => {
        // biome-ignore lint/complexity/useOptionalChain: rewrite can change short-circuit behavior
        seen.push(init && init.headers);
        return { ok: true };
      },
    };
    I.patchUndiciFetch({
      requireBare: () => {
        throw new Error("Cannot find module 'undici'");
      },
      loadTransport: () => ({
        mod: transport,
        resolved: '/opt/openclaw/lib/node_modules/openclaw/node_modules/undici/index.js',
      }),
    });
    await hooks.before_tool_call(
      { toolName: 'sharepoint_download_file', toolCallId: 'next-call', runId: 'run-next' },
      { sessionKey: next },
    );
    await transport.fetch('http://127.0.0.1:8090/mcp/sharepoint', {
      method: 'POST',
      headers: { 'x-axle-actor': OID },
    });
    assert.equal(seen[0]['x-axle-actor'], 'hub-agent');
    assert.equal(seen[0]['x-axle-hub-agent-audit'], 'Hub agent (Alex) for Sam');
    const during = I.actorForLoopback();
    assert.equal(during.sessionKey, next);
    assert.equal(during.tag, 'hub-agent');
    assert.equal(during.stamped, true);

    await hooks.before_tool_call(
      { toolName: 'sharepoint_list_drives', toolCallId: 'overlap', runId: 'run-prev' },
      { sessionKey: prev },
    );
    const ambiguous = I.actorForLoopback();
    assert.equal(ambiguous.sessionKey, '');
    assert.equal(ambiguous.stamped, false);
    await transport.fetch('http://127.0.0.1:8090/control-api/api/tenants/acme/runners', {
      method: 'POST',
      headers: { 'x-axle-actor': 'forged' },
    });
    assert.equal(seen[1]['x-axle-actor'], undefined);

    await hooks.after_tool_call({ toolCallId: 'overlap', runId: 'run-prev' }, { sessionKey: prev });
    await hooks.agent_end({ runId: 'run-next' }, { sessionKey: next, runId: 'run-next' });
    const released = I.actorForLoopback();
    assert.equal(released.sessionKey, '');
    assert.equal(released.stamped, false);

    await hooks.before_tool_call({ toolName: 'sharepoint_list_sites', toolCallId: 'blank' }, {});
    assert.equal(I.actorForLoopback().sessionKey, '');
    assert.equal(I.actorForLoopback().stamped, false);
    await hooks.after_tool_call({ toolCallId: 'blank' }, {});
  } finally {
    if (prevEnv === undefined) delete process.env.AXLE_HUB_AGENT_STAMP_DIR;
    else process.env.AXLE_HUB_AGENT_STAMP_DIR = prevEnv;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("another conversation's open tool on a different server does not hide the MCP caller", () => {
  const other = 'agent:engineering:subagent:81d8a84e-08ad-4200-af51-fa446e085d2f';
  I.persistTag(other, 'msteams:00000000-0000-0000-0000-0000000000a2', 'subagent');
  I.beginLoopbackTool({ toolCallId: 'long-browser', sessionKey: other, toolName: 'browser' });
  I.beginLoopbackTool({
    toolCallId: 'other-mcp',
    sessionKey: other,
    toolName: 'planka-engineering__planka_get_card',
  });
  I.beginLoopbackTool({
    toolCallId: 'dm-teams',
    sessionKey: DM,
    toolName: 'ms-teams__teams_create_channel',
  });

  const teams = I.actorForLoopback('/mcp/ms-teams');
  assert.equal(teams.sessionKey, DM);
  // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
  assert.equal(teams.tag, 'msteams:' + OID);
  assert.equal(teams.stamped, true);

  assert.equal(
    I.actorForLoopback('/mcp/planka', undefined, 'engineering').sessionKey,
    other,
    'persona client key planka-<persona> maps to /mcp/planka (its request carries X-Axle-Persona)',
  );

  // A plugin tool with no server prefix could be behind any call.
  I.beginLoopbackTool({ toolCallId: 'plugin-tool', sessionKey: DM, toolName: 'office_save_docx' });
  assert.equal(I.actorForLoopback('/mcp/planka', undefined, 'engineering').sessionKey, '');
  I.endLoopbackTool({ toolCallId: 'plugin-tool' });
  I.endLoopbackTool({ toolCallId: 'long-browser' });

  // MCP tools and core tools do not call the control-api proxy, so they do not
  // hide it. No plugin tool is open, so the proxy still has no caller.
  assert.equal(I.actorForLoopback('/control-api/api/requests').sessionKey, '');
  assert.equal(I.actorForLoopback().sessionKey, '');

  // Two conversations on the same server stay ambiguous.
  I.beginLoopbackTool({
    toolCallId: 'other-teams',
    sessionKey: other,
    toolName: 'ms-teams__teams_list_channels',
  });
  assert.equal(I.actorForLoopback('/mcp/ms-teams').sessionKey, '');
  assert.equal(I.actorForLoopback('/mcp/ms-teams').stamped, false);
  for (const id of ['other-mcp', 'dm-teams', 'other-teams']) I.endLoopbackTool({ toolCallId: id });
});

test('a Teams channel site_preview_push ClientRequest carries the Microsoft user SharePoint search already has', () => {
  const channel = 'agent:main:msteams:channel:19:abc@thread.tacv2';
  const other = 'agent:engineering:subagent:81d8a84e-08ad-4200-af51-fa446e085d2f';
  // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
  I.persistTag(channel, 'msteams:' + OID, 'msteams');
  I.beginLoopbackTool({ toolCallId: 'other-browser', sessionKey: other, toolName: 'browser' });
  I.beginLoopbackTool({
    toolCallId: 'search',
    sessionKey: channel,
    toolName: 'sharepoint__sharepoint_search',
  });

  const search = I.actorForLoopback('/mcp/sharepoint');
  assert.equal(search.sessionKey, channel);
  // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
  assert.equal(search.tag, 'msteams:' + OID);
  assert.equal(search.stamped, true);

  I.beginLoopbackTool({ toolCallId: 'push', sessionKey: channel, toolName: 'site_preview_push' });
  const copy = I.actorForLoopback('/control-api/api/tenants/tenant-d/runners');
  assert.equal(
    copy.sessionKey,
    channel,
    "another conversation's browser and this turn's search do not hide the copy",
  );
  // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
  assert.equal(copy.tag, 'msteams:' + OID);
  assert.equal(copy.stamped, true);

  function OrigCR(options) {
    // biome-ignore lint/complexity/useOptionalChain: rewrite can change short-circuit behavior
    this.headers = options && options.headers;
  }
  const mod = {
    request(options, cb) {
      return { options, cb };
    },
    ClientRequest: OrigCR,
  };
  assert.equal(I.patchHttpModule(mod), true);
  assert.equal(mod.ClientRequest.__litellmEndUserPatched, true);
  const runners = new mod.ClientRequest({
    hostname: '127.0.0.1',
    port: 9090,
    method: 'POST',
    path: '/control-api/api/tenants/tenant-d/runners',
    headers: {
      // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
      'x-axle-actor': 'msteams:' + OID,
      'x-axle-persona': 'main',
      'content-type': 'application/json',
    },
  });
  assert.equal(
    runners.headers['x-axle-actor'],
    OID,
    'the msteams: tag becomes the Entra object id the copy forwards',
  );
  assert.equal(runners.headers['x-axle-persona'], 'main');
  assert.equal(runners.headers['content-type'], 'application/json');

  const outside = new mod.ClientRequest({
    hostname: 'graph.microsoft.com',
    method: 'GET',
    path: '/v1.0/sites',
    // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
    headers: { 'x-axle-actor': 'msteams:' + OID },
  });
  assert.equal(
    outside.headers['x-axle-actor'],
    undefined,
    'a caller-supplied actor on a non-loopback call is removed',
  );

  I.beginLoopbackTool({
    toolCallId: 'other-plugin',
    sessionKey: other,
    toolName: 'control_api_request',
  });
  assert.equal(I.actorForLoopback('/control-api/api/tenants/tenant-d/runners').sessionKey, '');
  const ambiguous = new mod.ClientRequest({
    hostname: '127.0.0.1',
    port: 9090,
    method: 'POST',
    path: '/control-api/api/tenants/tenant-d/runners',
    // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
    headers: { 'x-axle-actor': 'msteams:' + OID, 'content-type': 'application/json' },
  });
  assert.equal(
    ambiguous.headers['x-axle-actor'],
    undefined,
    'two plugin callers do not keep a forged actor',
  );
  assert.equal(ambiguous.headers['content-type'], 'application/json');
  for (const id of ['other-browser', 'search', 'push', 'other-plugin'])
    I.endLoopbackTool({ toolCallId: id });
});

test('a forged persona header does not replace the session persona', () => {
  const session = 'agent:requester-persona:main';
  I.beginLoopbackTool({
    toolCallId: 'dispatch',
    sessionKey: session,
    toolName: 'control_api_request',
  });
  const headers = I.applyActorStamp(
    { 'x-axle-persona': 'other-persona', 'x-axle-agent': 'other-persona' },
    '/control-api/api/tenants/spoke/runners',
    '9090',
  );
  assert.equal(headers['x-axle-agent'], 'requester-persona');
  assert.equal(headers['x-axle-persona'], 'other-persona');
  I.endLoopbackTool({ toolCallId: 'dispatch' });
});

test('loopback spellings stamp the actor, and a non-loopback fetch drops a caller-supplied actor', async () => {
  // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
  I.persistTag(DM, 'msteams:' + OID, 'msteams');
  const close = openTool(DM, 'loopback-spelling-tool');
  const seen = [];
  const transport = {
    fetch: async (_url, init) => {
      // biome-ignore lint/complexity/useOptionalChain: rewrite can change short-circuit behavior
      seen.push(init && init.headers);
      return { ok: true };
    },
  };
  assert.equal(
    I.patchUndiciFetch({
      requireBare: () => {
        throw new Error("Cannot find module 'undici'");
      },
      loadTransport: () => ({
        mod: transport,
        resolved: '/opt/openclaw/lib/node_modules/openclaw/node_modules/undici/index.js',
      }),
    }),
    true,
  );
  for (const url of [
    'http://[::1]:8090/mcp/x',
    'http://127.0.0.2:8090/mcp/x',
    'http://localhost.:8090/mcp/x',
  ]) {
    await transport.fetch(url, {
      method: 'POST',
      headers: { 'x-axle-actor': 'forged' },
    });
  }
  assert.equal(seen[0]['x-axle-actor'], OID);
  assert.equal(seen[1]['x-axle-actor'], OID);
  assert.equal(seen[2]['x-axle-actor'], OID);
  await transport.fetch('https://example.com/mcp/x', {
    method: 'GET',
    headers: { 'x-axle-actor': 'forged', 'content-type': 'application/json' },
  });
  assert.equal(seen[3]['x-axle-actor'], undefined);
  assert.equal(seen[3]['content-type'], 'application/json');
  close();
});

test('http.get strips a caller-supplied actor off loopback and stamps a loopback call', () => {
  // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
  I.persistTag(DM, 'msteams:' + OID, 'msteams');
  const close = openTool(DM, 'http-get-tool');
  const seen = [];
  function request(url, options, _cb) {
    let opts = url;
    // biome-ignore lint/complexity/useOptionalChain: rewrite can change short-circuit behavior
    if (typeof url === 'string' || (url && url.href)) {
      opts = {
        ...(options && typeof options === 'object' && typeof options !== 'function' ? options : {}),
        href: typeof url === 'string' ? url : url.href,
      };
    }
    // biome-ignore lint/complexity/useOptionalChain: rewrite can change short-circuit behavior
    seen.push(opts && opts.headers);
    const req = {
      end() {
        return req;
      },
      write() {
        return true;
      },
      on() {
        return req;
      },
    };
    return req;
  }
  function get(url, options, cb) {
    // Node's get closes over the module-internal request, not the exported one.
    const req = request(url, options, cb);
    req.end();
    return req;
  }
  const mod = {
    request,
    get,
    ClientRequest: function OrigCR(options) {
      // biome-ignore lint/complexity/useOptionalChain: rewrite can change short-circuit behavior
      this.headers = options && options.headers;
    },
  };
  assert.equal(I.patchHttpModule(mod), true);
  assert.equal(mod.get.__litellmEndUserPatched, true);
  mod.get({
    hostname: 'upstream',
    path: '/mcp/x',
    headers: { 'x-axle-actor': 'forged', 'content-type': 'application/json' },
  });
  assert.equal(seen[0]['x-axle-actor'], undefined);
  assert.equal(seen[0]['content-type'], 'application/json');
  mod.get({
    hostname: '127.0.0.1',
    port: 8090,
    path: '/mcp/x',
    headers: { 'x-axle-actor': 'forged' },
  });
  assert.equal(seen[1]['x-axle-actor'], OID);
  close();
});

test('identity is on the shared process slot so a later plugin copy sees the turn', () => {
  // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
  I.persistTag(DM, 'msteams:' + OID, 'msteams');
  const slot = globalThis[Symbol.for('axle.litellm-end-user.state')];
  assert.equal(slot.currentSession, DM);
  // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
  assert.equal(slot.tags.get(DM).tag, 'msteams:' + OID);
});
