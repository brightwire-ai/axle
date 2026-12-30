'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const plugin = require('../dist/index.js');

const REPO_ROOT = path.resolve(__dirname, '../../..');
const BASE_ARGS = {
  site_id: 'site-1',
  drive_id: 'drive-1',
  item_id: 'item-1',
};

test('only explicitly enabled agents receive office_document_accept with strict schema', () => {
  assert.equal(plugin.createAcceptTool({ agentId: 'main' }, []), null);
  assert.equal(plugin.createAcceptTool({ agentId: 'reviewer' }, ['main']), null);
  assert.equal(plugin.createAcceptTool({ agentId: 'engineering' }, ['main']), null);
  assert.equal(plugin.createAcceptTool({}, ['main']), null);

  const tool = plugin.createAcceptTool({ agentId: 'main' }, ['main']);
  assert.ok(tool);
  assert.equal(tool.name, 'office_document_accept');
  assert.equal(tool.parameters.additionalProperties, false);
  assert.deepEqual(tool.parameters.required, ['site_id', 'drive_id', 'item_id']);
  for (const forbidden of ['content_base64', 'path', 'file', 'bytes', 'conflict', 'overwrite']) {
    assert.equal(tool.parameters.properties[forbidden], undefined);
  }
});

test('register wires per-agent factory and refuses invalid config fail-closed', () => {
  const registered = [];
  plugin.register({
    pluginConfig: {
      allowedAgents: ['main'],
      mcpUrl: 'http://127.0.0.1:8091/mcp/sharepoint',
    },
    registerTool: (factory, opts) => registered.push([factory, opts]),
  });
  assert.equal(registered.length, 1);
  assert.equal(registered[0][1].name, 'office_document_accept');
  assert.equal(registered[0][0]({ agentId: 'main' }).name, 'office_document_accept');
  assert.equal(registered[0][0]({ agentId: 'reviewer' }), null);

  for (const badConfig of [
    { allowedAgents: ['Bad Agent'] },
    { allowedAgents: ['main'], mcpUrl: 'https://example.com/mcp/sharepoint' },
    { allowedAgents: ['main'], mcpUrl: 'http://localhost:8090/mcp/sharepoint' },
    { allowedAgents: ['main'], mcpUrl: 'http://127.0.0.1:8090/mcp/gdrive' },
    { allowedAgents: ['main'], mcpUrl: 'http://127.0.0.1:8090/mcp/sharepoint?x=1' },
    { allowedAgents: ['main'], mcpUrl: 'http://user:pass@127.0.0.1:8090/mcp/sharepoint' },
  ]) {
    assert.throws(
      () => plugin.register({ pluginConfig: badConfig, registerTool() {} }),
      undefined,
      JSON.stringify(badConfig),
    );
  }
});

test('validateAccept rejects paths, non-docx names, control chars, and extra arguments', () => {
  assert.deepEqual(plugin.validateAccept(BASE_ARGS), BASE_ARGS);
  assert.deepEqual(plugin.validateAccept({ ...BASE_ARGS, name: 'Contract - clean.DOCX' }), {
    ...BASE_ARGS,
    name: 'Contract - clean.DOCX',
  });

  for (const bad of [
    { ...BASE_ARGS, name: '../secret.docx' },
    { ...BASE_ARGS, name: 'sub/clean.docx' },
    { ...BASE_ARGS, name: 'sub\\clean.docx' },
    { ...BASE_ARGS, name: 'clean.txt' },
    { ...BASE_ARGS, name: '.docx' },
    { ...BASE_ARGS, name: 'bad\x00.docx' },
    { ...BASE_ARGS, name: `${'a'.repeat(201)}.docx` },
    { ...BASE_ARGS, site_id: '' },
    { ...BASE_ARGS, drive_id: '   ' },
    { ...BASE_ARGS, item_id: 'id\nwith-newline' },
    { ...BASE_ARGS, content_base64: 'UEsDBBQ=' },
    { ...BASE_ARGS, path: '/tmp/doc.docx' },
    { ...BASE_ARGS, conflict: 'replace' },
    { ...BASE_ARGS, command: 'id' },
  ]) {
    assert.throws(() => plugin.validateAccept(bad), undefined, JSON.stringify(bad));
  }
});

test('calls governed sharepoint_word_accept_tracked_changes over fixed loopback and preserves MCP errors', async () => {
  const seen = [];
  const mcpErr = { isError: true, content: [{ type: 'text', text: 'write denied' }] };
  const result = await plugin.acceptTrackedChanges(
    { ...BASE_ARGS, name: 'Agreement - clean.docx' },
    {
      fetch: async (url, opts) => {
        seen.push({ url, opts });
        const rpc = JSON.parse(opts.body);
        assert.equal(rpc.jsonrpc, '2.0');
        assert.equal(rpc.id, 'office-accept');
        assert.equal(rpc.method, 'tools/call');
        assert.equal(rpc.params.name, 'sharepoint_word_accept_tracked_changes');
        assert.deepEqual(rpc.params.arguments, {
          site_id: 'site-1',
          drive_id: 'drive-1',
          item_id: 'item-1',
          name: 'Agreement - clean.docx',
        });
        return new Response(
          JSON.stringify({ jsonrpc: '2.0', id: 'office-accept', result: mcpErr }),
          {
            headers: { 'content-type': 'application/json' },
          },
        );
      },
    },
  );
  assert.equal(seen.length, 1);
  assert.equal(seen[0].url, 'http://127.0.0.1:8090/mcp/sharepoint');
  assert.equal(seen[0].opts.redirect, 'error');
  assert.deepEqual(result, mcpErr);
});

test('handles SSE responses and omits optional name when absent', async () => {
  const expected = {
    content: [
      {
        type: 'text',
        text: 'accepted tracked changes into new copy\nurl=https://example.sharepoint.com/sites/ops/Memo%20-%20clean.docx\n{"remainingRevisions":0,"textVerified":true}',
      },
    ],
  };
  const result = await plugin.acceptTrackedChanges(BASE_ARGS, {
    fetch: async (_url, opts) => {
      const rpc = JSON.parse(opts.body);
      assert.equal(Object.hasOwn(rpc.params.arguments, 'name'), false);
      return new Response(
        `event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: 'office-accept', result: expected })}\n\n`,
        { headers: { 'content-type': 'text/event-stream' } },
      );
    },
  });
  assert.deepEqual(result, expected);
});

test('governedFetch uses OpenClaw plugin SDK SSRF guard with loopback policy, never global fetch', async () => {
  const seen = [];
  const sdk = {
    ssrfPolicyFromHttpBaseUrlAllowedOrigin: (url) => ({ allowedOrigin: new URL(url).origin }),
    fetchWithSsrFGuard: async (params) => {
      seen.push(params);
      return {
        response: new Response('{"id":"office-accept","result":{}}', {
          headers: { 'content-type': 'application/json' },
        }),
        release: async () => {
          seen.push('released');
        },
      };
    },
  };
  const globalFetch = async () => {
    throw new Error('global fetch must not be used when SDK is available');
  };
  const res = await plugin.governedFetch(
    plugin.MCP_URL,
    { method: 'POST', redirect: 'error', body: '{}', signal: AbortSignal.timeout(1000) },
    { loadSdk: async () => sdk, fetch: globalFetch, managedProxyActive: () => true },
  );
  assert.equal(res.status, 200);
  assert.equal(await res.text(), '{"id":"office-accept","result":{}}');
  assert.equal(seen[0].url, 'http://127.0.0.1:8090/mcp/sharepoint');
  assert.deepEqual(seen[0].policy, { allowedOrigin: 'http://127.0.0.1:8090' });
  assert.equal(seen[0].maxRedirects, 0);
  assert.equal(seen[0].init.redirect, undefined);
  assert.equal(seen[1], 'released');
});

test('without SDK: managed proxy active fails closed; inactive uses plain fetch', async () => {
  let called = false;
  const plain = async () => {
    called = true;
    return new Response('{}');
  };
  await assert.rejects(
    () =>
      plugin.governedFetch(
        plugin.MCP_URL,
        { method: 'POST' },
        { loadSdk: async () => null, fetch: plain, managedProxyActive: () => true },
      ),
    /governed SharePoint route is unavailable.*nothing was saved/,
  );
  assert.equal(called, false);

  const res = await plugin.governedFetch(
    plugin.MCP_URL,
    { method: 'POST' },
    { loadSdk: async () => null, fetch: plain, managedProxyActive: () => false },
  );
  assert.equal(called, true);
  assert.equal(res.status, 200);
});

test('classifies proxy 403, gateway refusal, SSE RPC error, and transport failure safely', async () => {
  const html = '<!DOCTYPE html><html><body>ERROR: access denied secret-token-xyz</body></html>';
  await assert.rejects(
    () =>
      plugin.acceptTrackedChanges(BASE_ARGS, {
        fetch: async () =>
          new Response(html, { status: 403, headers: { 'content-type': 'text/html' } }),
      }),
    (err) => {
      assert.match(err.message, /HTTP 403/);
      assert.match(
        err.message,
        /before it reached the governed SharePoint gateway, so nothing was saved/,
      );
      assert.match(err.message, /not a SharePoint permission problem/);
      assert.doesNotMatch(err.message, /DOCTYPE|secret-token-xyz/);
      return true;
    },
  );

  const gwBody = JSON.stringify({
    jsonrpc: '2.0',
    id: 'office-accept',
    error: {
      code: -32002,
      message: 'forbidden by tool policy',
      data: {
        type: 'policy_denied',
        tenant: 'other',
        tool: 'sharepoint_word_accept_tracked_changes',
        reason: 'write tier off',
        requestId: 'req-456',
        arguments: { secret: 'do-not-leak' },
      },
    },
  });
  await assert.rejects(
    () =>
      plugin.acceptTrackedChanges(BASE_ARGS, {
        fetch: async () =>
          new Response(gwBody, {
            status: 403,
            headers: { 'content-type': 'application/json', 'x-axle-request-id': 'req-456' },
          }),
      }),
    (err) => {
      assert.match(
        err.message,
        /HTTP 403 \(type=policy_denied; code=-32002; message=forbidden by tool policy; reason=write tier off; requestId=req-456\)/,
      );
      assert.match(err.message, /governed gateway refused the request, so nothing was saved/);
      assert.doesNotMatch(err.message, /do-not-leak|other/);
      return true;
    },
  );

  const sseErr =
    'event: message\ndata: ' +
    JSON.stringify({
      id: 'office-accept',
      error: {
        code: -32013,
        message: 'Workspace access denied',
        data: { type: 'workspace_denied', reason: 'outside scope', requestId: 'r-12' },
      },
    }) +
    '\n\n';
  await assert.rejects(
    () =>
      plugin.acceptTrackedChanges(BASE_ARGS, {
        fetch: async () =>
          new Response(sseErr, { headers: { 'content-type': 'text/event-stream' } }),
      }),
    /SharePoint accept failed \(type=workspace_denied; code=-32013; message=Workspace access denied; reason=outside scope; requestId=r-12\)/,
  );

  let calls = 0;
  await assert.rejects(
    () =>
      plugin.acceptTrackedChanges(BASE_ARGS, {
        fetch: async () => {
          calls++;
          throw new TypeError('fetch failed');
        },
      }),
    /could not complete \(fetch failed\); inspect the destination before retrying/,
  );
  assert.equal(calls, 1);
});

test('tool.execute surfaces validation and routing errors cleanly as isError', async () => {
  let called = false;
  const tool = plugin.createAcceptTool({ agentId: 'main' }, ['main'], {
    fetch: async () => {
      called = true;
      return new Response('<html>denied</html>', {
        status: 403,
        headers: { 'content-type': 'text/html' },
      });
    },
  });
  const invalid = await tool.execute('c1', { ...BASE_ARGS, path: '/etc/passwd' });
  assert.equal(invalid.isError, true);
  assert.equal(called, false);

  const routed = await tool.execute('c2', BASE_ARGS);
  assert.equal(routed.isError, true);
  assert.equal(called, true);
  assert.match(routed.content[0].text, /before it reached the governed SharePoint gateway/);
});

test('spoke-base default seat policy allows plugin loopback and sharepoint-main accept without widening SharePoint', async () => {
  const { parseJson5 } = await import(
    pathToFileURL(path.join(REPO_ROOT, 'services/sidecar/src/json5.js')).href
  );
  const { matchesAny } = await import(
    pathToFileURL(path.join(REPO_ROOT, 'services/control-api/src/globs.js')).href
  );

  const agentsPath = path.join(REPO_ROOT, 'packs/spoke-base/defaults/agents.local.json5');
  const agents = parseJson5(fs.readFileSync(agentsPath, 'utf8'));
  const allowed = (seat, tool) => {
    const tools = agents.entries[seat].tools;
    const allow = tools.allow || [];
    const deny = tools.deny || [];
    return matchesAny(tool, allow) && !matchesAny(tool, deny);
  };

  assert.equal(allowed('main', 'office_document_redline'), true);
  assert.equal(allowed('main', 'office_document_accept'), true);
  assert.equal(allowed('main', 'sharepoint__sharepoint_word_accept_tracked_changes'), true);
  assert.equal(allowed('main', 'sharepoint-main__sharepoint_word_accept_tracked_changes'), true);

  // Least-privilege: unrelated SharePoint tools remain blocked on main.
  for (const blocked of [
    'sharepoint__sharepoint_delete_item',
    'sharepoint-main__sharepoint_delete_item',
    'sharepoint-main__sharepoint_share_internal',
    'sharepoint__sharepoint_delete_site',
  ]) {
    assert.equal(allowed('main', blocked), false, `main must not allow ${blocked}`);
  }

  // Seats without office-documents do not receive accept tools.
  for (const seat of ['engineering', 'reviewer']) {
    for (const tool of [
      'office_document_accept',
      'sharepoint__sharepoint_word_accept_tracked_changes',
      'sharepoint-main__sharepoint_word_accept_tracked_changes',
    ]) {
      assert.equal(allowed(seat, tool), false, `${seat} must not allow ${tool}`);
    }
  }

  // pack.yaml main tools.allow and files[] hashes stay in sync.
  const manifest = fs.readFileSync(path.join(REPO_ROOT, 'packs/spoke-base/pack.yaml'), 'utf8');
  assert.match(manifest, /office_document_accept/);
  assert.match(manifest, /sharepoint__sharepoint_word_accept_tracked_changes/);
  assert.match(manifest, /sharepoint-main__sharepoint_word_accept_tracked_changes/);
  assert.doesNotMatch(manifest, /0\.4\.119[\s\S]{0,200}no tool permission changes/);

  for (const rel of ['defaults/agents.local.json5', 'skills/office-documents/SKILL.md']) {
    const escaped = rel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const m = manifest.match(new RegExp(`- path: ${escaped}\\n\\s+sha256: ([0-9a-f]{64})`));
    assert.ok(m, `pack.yaml missing hash for ${rel}`);
    const actual = crypto
      .createHash('sha256')
      .update(fs.readFileSync(path.join(REPO_ROOT, 'packs/spoke-base', rel)))
      .digest('hex');
    assert.equal(m[1], actual, `pack.yaml sha256 mismatch for ${rel}`);
  }
});

test('litellm-end-user stamps Teams actor on /mcp/sharepoint for plugin loopback, sharepoint-main, and sharepoint', () => {
  const endUser = require('../../litellm-end-user/dist/index.js');
  const I = endUser._internal;
  const oid = '11111111-2222-4333-8444-555555555555';
  const sessionKey = `agent:main:msteams:direct:${oid}`;
  const otherSession = 'agent:engineering:subagent:99999999-8888-4777-8666-555555555555';
  I.persistTag(sessionKey, `msteams:${oid}`, 'msteams');
  I.beginLoopbackTool({
    toolCallId: 'other-browser',
    sessionKey: otherSession,
    toolName: 'browser',
  });
  try {
    // 1. Plugin loopback tool: office_document_accept (no X-Axle-Persona header)
    I.beginLoopbackTool({
      toolCallId: 'accept-plugin',
      sessionKey,
      toolName: 'office_document_accept',
    });
    const pluginActor = I.actorForLoopback('/mcp/sharepoint', '8090', '');
    assert.equal(pluginActor.sessionKey, sessionKey);
    assert.equal(pluginActor.tag, `msteams:${oid}`);
    assert.equal(pluginActor.stamped, true);
    I.endLoopbackTool({ toolCallId: 'accept-plugin' });

    // 2. Persona-client MCP tool: sharepoint-main__sharepoint_word_accept_tracked_changes
    I.beginLoopbackTool({
      toolCallId: 'accept-persona',
      sessionKey,
      toolName: 'sharepoint-main__sharepoint_word_accept_tracked_changes',
    });
    const personaActor = I.actorForLoopback('/mcp/sharepoint', '8090', 'main');
    assert.equal(personaActor.sessionKey, sessionKey);
    assert.equal(personaActor.tag, `msteams:${oid}`);
    assert.equal(personaActor.stamped, true);
    I.endLoopbackTool({ toolCallId: 'accept-persona' });

    // 3. Direct overlay MCP tool: sharepoint__sharepoint_word_accept_tracked_changes
    I.beginLoopbackTool({
      toolCallId: 'accept-direct',
      sessionKey,
      toolName: 'sharepoint__sharepoint_word_accept_tracked_changes',
    });
    const directActor = I.actorForLoopback('/mcp/sharepoint', '8090', '');
    assert.equal(directActor.sessionKey, sessionKey);
    assert.equal(directActor.tag, `msteams:${oid}`);
    assert.equal(directActor.stamped, true);
    I.endLoopbackTool({ toolCallId: 'accept-direct' });
  } finally {
    for (const id of ['other-browser', 'accept-plugin', 'accept-persona', 'accept-direct']) {
      I.endLoopbackTool({ toolCallId: id });
    }
  }
});

test('office-only seat can redline a Word doc and accept tracked changes over real loopback HTTP', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'office-accept-spoke-'));
  const wordScripts = path.join(
    REPO_ROOT,
    'packs/spoke-base/groups/office/skills/word-docs/scripts',
  );
  let srv;
  try {
    // 1. Produce a real .docx and redline it with the packaged word-docs writers.
    const mdPath = path.join(tmpDir, 'source.md');
    const srcDocx = path.join(tmpDir, 'source.docx');
    const editsPath = path.join(tmpDir, 'edits.json');
    const redlinedDocx = path.join(tmpDir, 'redlined.docx');
    fs.writeFileSync(mdPath, '# Agreement\nPayment is due within thirty days.\n');
    execFileSync('python3', [path.join(wordScripts, 'write_docx.py'), srcDocx, mdPath]);
    fs.writeFileSync(
      editsPath,
      JSON.stringify({
        author: 'Reviewer',
        date: '2026-12-30T12:00:00Z',
        edits: [{ op: 'replace', find: 'thirty days', text: 'fifteen days' }],
      }),
    );
    const reportRaw = execFileSync('python3', [
      path.join(wordScripts, 'redline_docx.py'),
      srcDocx,
      editsPath,
      redlinedDocx,
    ]).toString('utf8');
    const report = JSON.parse(reportRaw);
    assert.equal(report.ok, true);
    assert.equal(report.verification.acceptMatchesEdits, true);

    // 2. Start a real local loopback /mcp/sharepoint endpoint and invoke office_document_accept.
    const received = [];
    srv = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        received.push({ method: req.method, url: req.url, body });
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: body.id,
            result: {
              content: [
                {
                  type: 'text',
                  text:
                    'accepted tracked changes into new copy\n' +
                    '• Agreement - clean.docx (file) id=clean-item url=https://example.sharepoint.com/sites/ops/Agreement%20-%20clean.docx\n' +
                    'source unchanged id=redlined-item\n' +
                    JSON.stringify({
                      ok: true,
                      sourceItemId: 'redlined-item',
                      newItemId: 'clean-item',
                      newName: 'Agreement - clean.docx',
                      remainingRevisions: 0,
                      textVerified: true,
                    }),
                },
              ],
            },
          }),
        );
      });
    });
    await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
    const { port } = srv.address();

    // Seat limited ONLY to the office plugin tools (no sharepoint__* MCP server configured).
    const officeOnlyAllow = [
      'office_document_save',
      'office_document_revise',
      'office_document_redline',
      'office_document_accept',
    ];
    assert.equal(officeOnlyAllow.includes('office_document_accept'), true);
    assert.equal(
      officeOnlyAllow.some((t) => t.startsWith('sharepoint')),
      false,
    );

    const tool = plugin.createAcceptTool({ agentId: 'main' }, ['main'], {
      mcpUrl: `http://127.0.0.1:${port}/mcp/sharepoint`,
      loadSdk: async () => null,
      managedProxyActive: () => false,
    });
    const out = await tool.execute('call-1', {
      site_id: 'site-1',
      drive_id: 'drive-1',
      item_id: 'redlined-item',
    });
    assert.notEqual(out.isError, true, JSON.stringify(out));
    assert.equal(received.length, 1);
    assert.equal(received[0].url, '/mcp/sharepoint');
    assert.equal(received[0].body.params.name, 'sharepoint_word_accept_tracked_changes');
    assert.deepEqual(received[0].body.params.arguments, {
      site_id: 'site-1',
      drive_id: 'drive-1',
      item_id: 'redlined-item',
    });
    assert.match(out.content[0].text, /"remainingRevisions":0/);
    assert.match(out.content[0].text, /"textVerified":true/);
    assert.match(out.content[0].text, /source unchanged id=redlined-item/);
  } finally {
    if (srv) await new Promise((resolve) => srv.close(resolve));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
