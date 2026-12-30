const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const mod = require(path.join(__dirname, '..', 'dist', 'index.js'));
const toolCap = require(path.join(__dirname, '..', 'dist', 'builtins', 'tool_cap.js'));

function mockPluginApi(pluginConfig) {
  const hooks = [];
  return {
    api: {
      pluginConfig,
      runtime: {},
      registerTool() {},
      on(event, handler, opts) {
        hooks.push({ event, handler, opts });
      },
    },
    hooks,
  };
}

function writeIndex(filePath, doc) {
  fs.writeFileSync(filePath, `${JSON.stringify(doc, null, 2)}\n`, 'utf8');
}

const SAMPLE_CLAIMS = {
  version: 1,
  specialists: {
    outlook: { status: 'active', name: 'Mail & Calendar', exclusiveDomains: ['outlook'] },
    treasury: { status: 'active', name: 'Treasury', exclusiveDomains: ['bank'] },
  },
  claims: [
    {
      ownerId: 'outlook',
      domain: 'outlook',
      server: 'outlook',
      exclusivity: 'exclusive-write',
      readTools: ['outlook_list_messages', 'outlook_get_message', 'outlook_list_events'],
      writeTools: ['outlook_create_draft', 'outlook_update_draft'],
      deleteTools: [],
      deniedTools: ['outlook_send_mail', 'outlook_cancel_event'],
    },
    {
      ownerId: 'treasury',
      domain: 'bank',
      server: 'mercury',
      exclusivity: 'exclusive-all',
      readTools: ['mercury_list_accounts', 'mercury_list_transactions'],
      writeTools: [],
      deleteTools: [],
      deniedTools: [],
    },
  ],
};

describe('policy-engine specialist redirect hints (SC05)', () => {
  let tmpDir;
  let specialistsPath;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'axle-policy-redirect-'));
    specialistsPath = path.join(tmpDir, 'specialists.local.json5');
    writeIndex(specialistsPath, SAMPLE_CLAIMS);
    toolCap.resetAll();
    mod._setStateForTests({ enabled: true, adminPolicies: [] });
  });

  afterEach(() => {
    toolCap.resetAll();
    mod._setStateForTests({ enabled: true, adminPolicies: [] });
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('defaults off (zero behavior change when specialistRedirects is omitted or false)', () => {
    const { api, hooks } = mockPluginApi({
      enabled: true,
      adminPolicies: [],
      specialistsPath,
    });
    mod.register(api);
    const handler = hooks.find((h) => h.event === 'before_tool_call').handler;
    const res = handler(
      { toolName: 'outlook__outlook_create_draft', params: {} },
      { sessionId: 's1', agentId: 'main' },
    );
    assert.equal(res, undefined, 'must not redirect when specialistRedirects is default off');
  });

  it('redirects non-owner main and pack personas on exclusive-write writes and owner per-seat clients without consuming tool_cap', () => {
    const { api, hooks } = mockPluginApi({
      enabled: true,
      adminPolicies: [{ type: 'tool_cap', max_calls: 2 }],
      specialistRedirects: true,
      specialistsPath,
    });
    mod.register(api);
    const handler = hooks.find((h) => h.event === 'before_tool_call').handler;

    for (const [agentId, toolName] of [
      ['main', 'outlook__outlook_create_draft'],
      ['engineering', 'outlook/outlook_update_draft'],
      ['main', 'outlook__outlook_send_mail'],
      ['engineering', 'outlook-outlook__outlook_list_messages'],
    ]) {
      const res = handler({ toolName, params: {} }, { sessionId: 'cap-s', agentId });
      assert.equal(res?.block, true, `${agentId} calling ${toolName} must block with redirect`);
      assert.match(res.blockReason, /outlook/);
      assert.match(res.blockReason, /delegate_to_specialist\(specialist="outlook"/);
    }
    assert.equal(toolCap.getCount('cap-s'), 0, 'redirected calls must not consume tool_cap');
  });

  it('allows non-owner read tools on exclusive-write domains while blocking read tools on exclusive-all domains', () => {
    const { api, hooks } = mockPluginApi({
      enabled: true,
      adminPolicies: [],
      specialistRedirects: true,
      specialistsPath,
    });
    mod.register(api);
    const handler = hooks.find((h) => h.event === 'before_tool_call').handler;

    // exclusive-write read is allowed through to normal policy
    const readRes = handler(
      { toolName: 'outlook__outlook_list_messages', params: {} },
      { sessionId: 's2', agentId: 'main' },
    );
    assert.equal(readRes, undefined);

    // exclusive-all read is redirected to owning specialist
    const bankRes = handler(
      { toolName: 'mercury__mercury_list_accounts', params: {} },
      { sessionId: 's2', agentId: 'main' },
    );
    assert.equal(bankRes?.block, true);
    assert.match(bankRes.blockReason, /treasury/);
    assert.match(bankRes.blockReason, /delegate_to_specialist\(specialist="treasury"/);
  });

  it('never redirects the owning specialist on its own claimed tools', () => {
    const { api, hooks } = mockPluginApi({
      enabled: true,
      adminPolicies: [],
      specialistRedirects: true,
      specialistsPath,
    });
    mod.register(api);
    const handler = hooks.find((h) => h.event === 'before_tool_call').handler;

    assert.equal(
      handler(
        { toolName: 'outlook-outlook__outlook_create_draft', params: {} },
        { sessionId: 'agent:outlook:main', agentId: 'outlook' },
      ),
      undefined,
    );
    assert.equal(
      handler(
        { toolName: 'mercury-treasury__mercury_list_accounts', params: {} },
        { sessionId: 'agent:treasury:main', agentId: 'treasury' },
      ),
      undefined,
    );
  });

  it('blocks an entitled non-owner write with a redirect that names the owning seat and lets the read through', () => {
    writeIndex(specialistsPath, {
      version: 1,
      claims: [
        {
          ownerId: 'mail',
          domain: 'gmail',
          server: 'gmail',
          exclusivity: 'exclusive-write',
          readTools: ['gmail_search', 'gmail_get_thread'],
          writeTools: ['gmail_create_draft', 'gmail_update_draft'],
          deleteTools: ['gmail_delete_draft'],
          deniedTools: [],
        },
      ],
    });
    const next = new Date(Date.now() + 5000);
    fs.utimesSync(specialistsPath, next, next);
    const { api, hooks } = mockPluginApi({
      enabled: true,
      adminPolicies: [],
      specialistRedirects: true,
      specialistsPath,
    });
    mod.register(api);
    const handler = hooks.find((h) => h.event === 'before_tool_call').handler;

    const blocked = handler(
      { toolName: 'gmail__gmail_create_draft', params: {} },
      { sessionId: 'pack-s', agentId: 'engineering' },
    );
    assert.equal(blocked?.block, true, 'the write call must not proceed');
    assert.match(blocked.blockReason, /specialist "mail"/);
    assert.match(blocked.blockReason, /delegate_to_specialist\(specialist="mail"/);
    assert.equal(toolCap.getCount('pack-s'), 0);

    assert.equal(
      handler(
        { toolName: 'gmail__gmail_search', params: {} },
        { sessionId: 'pack-s', agentId: 'engineering' },
      ),
      undefined,
      'exclusive-write read stays allowed',
    );
    assert.equal(
      handler(
        { toolName: 'gmail__gmail_create_draft', params: {} },
        { sessionId: 'agent:mail:main', agentId: 'mail' },
      ),
      undefined,
      'the owning seat is not redirected',
    );
  });

  it('preserves normal policy denials and degrades cleanly when specialists file is missing, malformed, or claims are retired', () => {
    const { api, hooks } = mockPluginApi({
      enabled: true,
      adminPolicies: [{ type: 'approve_gate', tools: ['exec'], mode: 'ask' }],
      specialistRedirects: true,
      specialistsPath,
    });
    mod.register(api);
    const handler = hooks.find((h) => h.event === 'before_tool_call').handler;

    // Normal approve_gate still produces requireApproval unchanged
    const ask = handler(
      { toolName: 'exec', params: { command: 'ls' } },
      { sessionId: 's3', agentId: 'main' },
    );
    assert.ok(ask?.requireApproval, 'normal approve_gate unchanged');

    // Retiring claims stops redirecting live on next call
    writeIndex(specialistsPath, { version: 1, specialists: {} });
    const next = new Date(Date.now() + 2000);
    fs.utimesSync(specialistsPath, next, next);
    assert.equal(
      handler(
        { toolName: 'outlook__outlook_create_draft', params: {} },
        { sessionId: 's3', agentId: 'main' },
      ),
      undefined,
    );

    // Malformed index degrades safely without failing normal tools
    fs.writeFileSync(specialistsPath, '{ broken json', 'utf8');
    const next2 = new Date(Date.now() + 4000);
    fs.utimesSync(specialistsPath, next2, next2);
    assert.equal(
      handler({ toolName: 'read', params: {} }, { sessionId: 's3', agentId: 'main' }),
      undefined,
    );
  });

  it('redirects non-owner pageforge writes to specialist "pageforge" while allowing read tools', () => {
    writeIndex(specialistsPath, {
      version: 1,
      specialists: {
        pageforge: { status: 'active', name: 'PageForge', exclusiveDomains: ['pageforge'] },
      },
      claims: [
        {
          ownerId: 'pageforge',
          domain: 'pageforge',
          server: 'pageforge',
          exclusivity: 'exclusive-write',
          readTools: [
            'pageforge_list_folders',
            'pageforge_list_assets',
            'pageforge_resolve_url',
            'pageforge_diagram_read',
            'pageforge_mermaid_read',
            'pageforge_drawio_reference',
            'pageforge_drawio_search_shapes',
            'pageforge_drawio_validate',
          ],
          writeTools: [
            'pageforge_create_folder',
            'pageforge_move_asset',
            'pageforge_diagram_render',
            'pageforge_diagram_save',
            'pageforge_mermaid_render',
            'pageforge_mermaid_save',
          ],
          deleteTools: [],
          deniedTools: [],
        },
      ],
    });
    const next = new Date(Date.now() + 6000);
    fs.utimesSync(specialistsPath, next, next);
    const { api, hooks } = mockPluginApi({
      enabled: true,
      adminPolicies: [],
      specialistRedirects: true,
      specialistsPath,
    });
    mod.register(api);
    const handler = hooks.find((h) => h.event === 'before_tool_call').handler;

    const blocked = handler(
      { toolName: 'pageforge__pageforge_diagram_save', params: {} },
      { sessionId: 'pf-s', agentId: 'main' },
    );
    assert.equal(blocked?.block, true, 'non-owner pageforge write must redirect');
    assert.match(blocked.blockReason, /pageforge/);
    assert.match(blocked.blockReason, /delegate_to_specialist\(specialist="pageforge"/);

    assert.equal(
      handler(
        { toolName: 'pageforge__pageforge_diagram_read', params: {} },
        { sessionId: 'pf-s', agentId: 'main' },
      ),
      undefined,
      'non-owner pageforge read stays allowed',
    );
    assert.equal(
      handler(
        { toolName: 'pageforge-pageforge__pageforge_diagram_save', params: {} },
        { sessionId: 'agent:pageforge:main', agentId: 'pageforge' },
      ),
      undefined,
      'owning pageforge specialist is never redirected',
    );
  });
});
