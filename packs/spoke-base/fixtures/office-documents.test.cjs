const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const p = require('../plugins/office-documents/dist/index.js');
const args = {
  format: 'docx',
  name: 'Acceptance.docx',
  content:
    '# Acceptance\n### Matter summary\n- First action\n| Owner | Status |\n| Counsel | Draft |',
  site_id: 'site',
  drive_id: 'drive',
};

test('only explicitly enabled agents receive the tool', () => {
  assert.equal(p.createTool({ agentId: 'main' }, []), null);
  assert.equal(p.createTool({ agentId: 'reviewer' }, ['main']), null);
  assert.equal(p.createTool({}, ['main']), null);
  assert.equal(p.createTool({ agentId: 'main' }, ['main']).name, 'office_document_save');
});
test('rejects paths, image exfiltration, arbitrary arguments and oversized content before rendering', () => {
  for (const change of [
    { name: '../secret.docx' },
    { name: 'x.pptx' },
    { format: '__proto__' },
    { content: ' !image /private-input/a' },
    { content: '![x](/etc/passwd)' },
    { content: 'x'.repeat(96001) },
    { content: 'x\x00' },
    { command: 'id' },
    { content: '' },
  ]) {
    assert.throws(() => p.validate({ ...args, ...change }));
  }
});
for (const format of ['docx', 'pptx'])
  test(`real ${format} writer produces readable OOXML containing the supplied text`, async () => {
    const content =
      args.content + (format === 'pptx' ? '\n---\n# Second slide\n- Next action' : '');
    const bytes = await p.render(
      { ...args, format, name: `Acceptance.${format}`, content },
      path.resolve(__dirname, '../groups/office/skills'),
    );
    const script =
      "import sys,io,zipfile,xml.etree.ElementTree as E; z=zipfile.ZipFile(io.BytesIO(sys.stdin.buffer.read())); assert z.testzip() is None; texts=[]\nfor n in z.namelist():\n if n.endswith('.xml') or n.endswith('.rels'): texts.append(''.join(E.fromstring(z.read(n)).itertext()))\nassert any('Acceptance' in s for s in texts); assert any('Counsel' in s for s in texts)\nassert not any('/private-input' in s for s in texts)";
    execFileSync('/usr/bin/python3', ['-c', script], { input: bytes });
  });
test('uploads file bytes through the fixed governed endpoint, refuses overwrite, returns original MCP errors', async () => {
  const error = { isError: true, content: [{ type: 'text', text: 'write denied' }] };
  const result = await p.upload(args, Buffer.from('PKtest'), async (url, opts) => {
    assert.equal(url, 'http://127.0.0.1:8090/mcp/sharepoint');
    assert.equal(opts.redirect, 'error');
    const rpc = JSON.parse(opts.body);
    assert.equal(rpc.params.name, 'sharepoint_upload_file');
    assert.equal(rpc.params.arguments.conflict, 'fail');
    assert.equal(Buffer.from(rpc.params.arguments.content_base64, 'base64').toString(), 'PKtest');
    return new Response(JSON.stringify({ id: 'office-upload', result: error }), {
      headers: { 'content-type': 'application/json' },
    });
  });
  assert.deepEqual(result, error);
});
test('SSE upload result is returned; HTTP and RPC failures do not appear successful', async () => {
  const result = {
    content: [{ type: 'text', text: 'uploaded\nwebUrl=https://tenant.sharepoint.com/file' }],
  };
  assert.deepEqual(
    await p.upload(
      args,
      Buffer.from('PK'),
      async () =>
        new Response(
          `event: message\ndata: ${JSON.stringify({ id: 'office-upload', result })}\n\n`,
          { headers: { 'content-type': 'text/event-stream' } },
        ),
    ),
    result,
  );
  await assert.rejects(
    () => p.upload(args, Buffer.from('PK'), async () => new Response('', { status: 403 })),
    /HTTP 403/,
  );
  await assert.rejects(
    () =>
      p.upload(
        args,
        Buffer.from('PK'),
        async () => new Response(JSON.stringify({ error: { code: -1 } })),
      ),
    /failed/,
  );
});
test('redline is limited to the same explicit agent roster as document creation', () => {
  assert.equal(p.createRedlineTool({ agentId: 'main' }, []), null);
  assert.equal(p.createRedlineTool({ agentId: 'reviewer' }, ['main']), null);
  const tool = p.createRedlineTool({ agentId: 'main' }, ['main']);
  assert.equal(tool.name, 'office_document_redline');
  assert.equal(tool.parameters.additionalProperties, false);
  assert.deepEqual(tool.parameters.properties.save_as.enum, ['new', 'version']);
  for (const key of ['content_base64', 'path', 'file', 'bytes'])
    assert.equal(tool.parameters.properties[key], undefined);
});
test('redline arguments are exact phrases, not paths or scripts', () => {
  const base = {
    name: 'Memo redline.docx',
    author: 'Casey Example',
    edits: [{ op: 'replace', find: 'thirty days', text: 'fifteen days' }],
    site_id: 'site',
    drive_id: 'drive',
    item_id: 'item',
  };
  assert.doesNotThrow(() => p.validateRedline(base));
  for (const change of [
    { name: '../secret.docx' },
    { author: '<script>' },
    { edits: [] },
    { edits: [{ op: 'replace', find: 'a\nb', text: 'c' }] },
    { edits: [{ op: 'delete', find: 'a', text: 'b' }] },
    { item_id: '' },
    { command: 'id' },
  ]) {
    assert.throws(() => p.validateRedline({ ...base, ...change }));
  }
});
test('a unique phrase becomes Word tracked changes and an ambiguous phrase is not uploaded', async () => {
  const source = await p.render(
    { ...args, content: '# Memo\nPayment is due within thirty days.\nshall\nshall not\n' },
    path.resolve(__dirname, '../groups/office/skills'),
  );
  const saved = [];
  const root = path.resolve(__dirname, '../groups/office/skills');
  const tool = p.createRedlineTool({ agentId: 'main' }, ['main'], {
    download: async (request) => {
      assert.equal(request.item_id, 'item');
      return source;
    },
    redline: (bytes, spec) => p.redlineBytes(bytes, spec, root),
    upload: async (_request, body) => {
      saved.push(body);
      return { content: [{ type: 'text', text: 'webUrl=https://tenant.example/memo' }] };
    },
  });
  const request = {
    name: 'Memo redline.docx',
    author: 'Casey Example',
    site_id: 'site',
    drive_id: 'drive',
    item_id: 'item',
    parent_item_id: 'folder',
  };
  const ambiguous = await tool.execute('id', {
    ...request,
    edits: [{ op: 'delete', find: 'shall' }],
  });
  assert.equal(ambiguous.isError, true);
  assert.match(ambiguous.content[0].text, /matched 2/);
  assert.equal(saved.length, 0);
  const result = await tool.execute('id', {
    ...request,
    edits: [{ op: 'replace', find: 'thirty days', text: 'fifteen days' }],
  });
  assert.notEqual(result.isError, true);
  assert.match(result.content.map((part) => part.text).join('\n'), /"acceptMatchesEdits":true/);
  assert.match(result.content.map((part) => part.text).join('\n'), /webUrl=/);
  const script =
    "import sys,io,zipfile,xml.etree.ElementTree as E; z=zipfile.ZipFile(io.BytesIO(sys.stdin.buffer.read())); W='{http://schemas.openxmlformats.org/wordprocessingml/2006/main}'; root=E.fromstring(z.read('word/document.xml')); assert z.testzip() is None; deleted=''.join(n.text or '' for n in root.iter(W+'delText')); ins=''.join((n.text or '') for el in root.iter(W+'ins') for n in el.iter(W+'t')); assert deleted=='thirty days', deleted; assert ins=='fifteen days', ins; assert b'trackRevisions' in z.read('word/settings.xml')";
  execFileSync('/usr/bin/python3', ['-c', script], { input: saved[0] });
});
test('invalid content never reaches either writer or upload', async () => {
  let called = false;
  const tool = p.createTool({ agentId: 'main' }, ['main'], {
    render: async () => {
      called = true;
    },
  });
  assert.equal(
    (await tool.execute('id', { ...args, content: '!image /etc/passwd' })).isError,
    true,
  );
  assert.equal(called, false);
});
test('office_document_save still refuses to overwrite an existing item or accept a package', () => {
  assert.throws(() => p.validate({ ...args, item_id: 'item' }));
  assert.throws(() =>
    p.validate({ ...args, content_base64: Buffer.from('PK\x03\x04').toString('base64') }),
  );
  assert.throws(() => p.validate({ ...args, path: '/tmp/Acceptance.docx' }));
  assert.equal(
    p.createTool({ agentId: 'main' }, ['main']).parameters.properties.content_base64,
    undefined,
  );
});
test('revise is limited to the same explicit agent roster', () => {
  assert.equal(p.createReviseTool({ agentId: 'main' }, []), null);
  assert.equal(p.createReviseTool({ agentId: 'reviewer' }, ['main']), null);
  const tool = p.createReviseTool({ agentId: 'main' }, ['main']);
  assert.equal(tool.name, 'office_document_revise');
  assert.equal(tool.parameters.additionalProperties, false);
  for (const key of ['content_base64', 'path', 'file', 'bytes', 'name'])
    assert.equal(tool.parameters.properties[key], undefined);
});
test('revise rejects ZIP bytes and paths before a hub call', async () => {
  const base = {
    content: '# Memo\nPayment is due within thirty days.',
    site_id: 'site',
    drive_id: 'drive',
    item_id: 'item',
    comment: 'Casey Example',
  };
  assert.doesNotThrow(() => p.validateRevise(base));
  const zip = Buffer.from('PK\x03\x04not-a-real-zip');
  for (const change of [
    { content_base64: zip.toString('base64') },
    { path: '/tmp/memo.docx' },
    { file: '../memo.docx' },
    { bytes: zip.toString('base64') },
    { content: zip.toString('binary') },
    { content: zip.toString('base64') },
    { name: 'Memo.docx' },
    { brand_mode: 'preview' },
    { comment: '/tmp/memo.docx' },
  ]) {
    assert.throws(
      () => p.validateRevise({ ...base, ...change }),
      undefined,
      JSON.stringify(change),
    );
  }
  let called = false;
  const tool = p.createReviseTool({ agentId: 'main' }, ['main'], {
    branding: async () => ({ notice: 'Branding: standard styles.' }),
    replace: async () => {
      called = true;
    },
  });
  assert.equal((await tool.execute('id', { ...base, path: '/tmp/memo.docx' })).isError, true);
  assert.equal(called, false);
});
test('revise saves a generated docx as the next version through a fake hub replace', async () => {
  const calls = [];
  const fetchImpl = async (url, opts) => {
    assert.equal(url, 'http://127.0.0.1:8090/mcp/sharepoint');
    assert.equal(opts.redirect, 'error');
    const rpc = JSON.parse(opts.body);
    calls.push(rpc);
    return new Response(
      JSON.stringify({
        id: rpc.id,
        result: {
          content: [
            { type: 'text', text: 'replaced Memo.docx\nwebUrl=https://tenant.example/memo' },
          ],
        },
      }),
      { headers: { 'content-type': 'application/json' } },
    );
  };
  const root = path.resolve(__dirname, '../groups/office/skills');
  const tool = p.createReviseTool({ agentId: 'main' }, ['main'], {
    branding: async () => ({ profile: null, notice: 'Branding: standard styles.' }),
    render: (request, _root, branding) => p.render(request, root, branding),
    replace: (request, body) => p.replaceVersion(request, body, fetchImpl),
  });
  const result = await tool.execute('id', {
    content: '# Memo\nPayment is due within thirty days.',
    site_id: 'site',
    drive_id: 'drive',
    item_id: 'item',
    comment: 'Casey Example',
  });
  assert.notEqual(result.isError, true);
  assert.match(result.content.map((part) => part.text).join('\n'), /webUrl=/);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].params.name, 'sharepoint_replace_file');
  assert.equal(calls[0].id, 'office-replace');
  const sent = calls[0].params.arguments;
  assert.equal(sent.item_id, 'item');
  assert.equal(sent.comment, 'Casey Example');
  assert.equal(sent.name, undefined);
  assert.equal(sent.path, undefined);
  assert.equal(sent.conflict, undefined);
  const body = Buffer.from(sent.content_base64, 'base64');
  assert.equal(body.subarray(0, 2).toString(), 'PK');
  assert.equal(Object.hasOwn(sent, 'path'), false);
  const script =
    "import sys,io,zipfile,xml.etree.ElementTree as E; z=zipfile.ZipFile(io.BytesIO(sys.stdin.buffer.read())); assert z.testzip() is None; texts=[]\nfor n in z.namelist():\n if n.endswith('.xml'): texts.append(''.join(E.fromstring(z.read(n)).itertext()))\nassert any('thirty days' in s for s in texts)";
  execFileSync('/usr/bin/python3', ['-c', script], { input: body });
});
test('save_as version replaces the same item and the default redline still refuses to overwrite', async () => {
  const root = path.resolve(__dirname, '../groups/office/skills');
  const source = await p.render(
    { ...args, content: '# Memo\nPayment is due within thirty days.\nshall\nshall not\n' },
    root,
  );
  const calls = [];
  const fetchImpl = async (_url, opts) => {
    const rpc = JSON.parse(opts.body);
    calls.push({ rpc, body: opts.body });
    return new Response(
      JSON.stringify({
        id: rpc.id,
        result: { content: [{ type: 'text', text: 'webUrl=https://tenant.example/memo' }] },
      }),
      { headers: { 'content-type': 'application/json' } },
    );
  };
  const tool = p.createRedlineTool({ agentId: 'main' }, ['main'], {
    download: async (request) => {
      assert.equal(request.item_id, 'item');
      return source;
    },
    redline: (bytes, spec) => p.redlineBytes(bytes, spec, root),
    upload: (request, body) => p.upload(request, body, fetchImpl),
    replace: (request, body) => p.replaceVersion(request, body, fetchImpl),
  });
  const request = { author: 'Casey Example', site_id: 'site', drive_id: 'drive', item_id: 'item' };
  const ambiguous = await tool.execute('id', {
    ...request,
    save_as: 'version',
    edits: [{ op: 'delete', find: 'shall' }],
  });
  assert.equal(ambiguous.isError, true);
  assert.match(ambiguous.content[0].text, /matched 2/);
  assert.equal(calls.length, 0);
  assert.throws(() =>
    p.validateRedline({
      ...request,
      save_as: 'version',
      name: 'Memo redline.docx',
      edits: [{ op: 'replace', find: 'thirty days', text: 'fifteen days' }],
    }),
  );
  assert.throws(() =>
    p.validateRedline({
      ...request,
      save_as: 'version',
      path: '/tmp/memo.docx',
      edits: [{ op: 'replace', find: 'thirty days', text: 'fifteen days' }],
    }),
  );
  assert.throws(() =>
    p.validateRedline({
      ...request,
      save_as: 'version',
      content_base64: source.toString('base64'),
      edits: [{ op: 'replace', find: 'thirty days', text: 'fifteen days' }],
    }),
  );
  const versioned = await tool.execute('id', {
    ...request,
    save_as: 'version',
    edits: [{ op: 'replace', find: 'thirty days', text: 'fifteen days' }],
  });
  assert.notEqual(versioned.isError, true);
  assert.match(versioned.content.map((part) => part.text).join('\n'), /"acceptMatchesEdits":true/);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].rpc.params.name, 'sharepoint_replace_file');
  const sent = calls[0].rpc.params.arguments;
  assert.equal(sent.item_id, 'item');
  assert.equal(sent.comment, 'Casey Example');
  assert.equal(sent.name, undefined);
  assert.equal(Object.hasOwn(sent, 'path'), false);
  const replaced = Buffer.from(sent.content_base64, 'base64');
  const script =
    "import sys,io,zipfile,xml.etree.ElementTree as E; z=zipfile.ZipFile(io.BytesIO(sys.stdin.buffer.read())); W='{http://schemas.openxmlformats.org/wordprocessingml/2006/main}'; root=E.fromstring(z.read('word/document.xml')); assert z.testzip() is None; deleted=''.join(n.text or '' for n in root.iter(W+'delText')); ins=''.join((n.text or '') for el in root.iter(W+'ins') for n in el.iter(W+'t')); assert deleted=='thirty days', deleted; assert ins=='fifteen days', ins";
  execFileSync('/usr/bin/python3', ['-c', script], { input: replaced });
  const created = await tool.execute('id', {
    ...request,
    name: 'Memo redline.docx',
    edits: [{ op: 'replace', find: 'thirty days', text: 'fifteen days' }],
  });
  assert.notEqual(created.isError, true);
  assert.equal(calls[1].rpc.params.name, 'sharepoint_upload_file');
  assert.equal(calls[1].rpc.params.arguments.conflict, 'fail');
  assert.equal(calls[1].rpc.params.arguments.item_id, undefined);
});

// SP11: under OpenClaw's managed egress proxy, global fetch to the pod-local MCP route is sent to
// the tenant egress proxy, which refuses loopback with an HTML 403. The plugin must use the plugin
// SDK guarded fetch (the MCP client's own route) and explain failures with safe fields only.
test('governed route uses the plugin SDK guarded fetch with a loopback-origin policy, never global fetch', async () => {
  const seen = [];
  const sdk = {
    ssrfPolicyFromHttpBaseUrlAllowedOrigin: (url) => ({ allowedOrigin: new URL(url).origin }),
    fetchWithSsrFGuard: async (params) => {
      seen.push(params);
      return {
        response: new Response('{"id":"x","result":{}}', {
          headers: { 'content-type': 'application/json' },
        }),
        release: async () => {
          seen.push('released');
        },
      };
    },
  };
  const globalFetch = async () => {
    throw new Error('global fetch must not be used');
  };
  const res = await p.governedFetch(
    p.MCP_URL,
    { method: 'POST', redirect: 'error', body: '{}', signal: AbortSignal.timeout(1000) },
    { loadSdk: async () => sdk, fetch: globalFetch, managedProxyActive: () => true },
  );
  assert.equal(res.status, 200);
  assert.equal(seen[0].url, 'http://127.0.0.1:8090/mcp/sharepoint');
  assert.deepEqual(seen[0].policy, { allowedOrigin: 'http://127.0.0.1:8090' });
  assert.equal(seen[0].maxRedirects, 0);
  assert.equal(seen[0].init.redirect, undefined);
  assert.equal(seen[0].init.method, 'POST');
});
test('without the SDK: managed proxy active fails closed with a clear error; inactive uses plain fetch', async () => {
  let called = false;
  const plain = async () => {
    called = true;
    return new Response('{}');
  };
  await assert.rejects(
    () =>
      p.governedFetch(
        p.MCP_URL,
        { method: 'POST' },
        { loadSdk: async () => null, fetch: plain, managedProxyActive: () => true },
      ),
    /governed SharePoint route is unavailable.*nothing was saved/,
  );
  assert.equal(called, false);
  const res = await p.governedFetch(
    p.MCP_URL,
    { method: 'POST' },
    { loadSdk: async () => null, fetch: plain, managedProxyActive: () => false },
  );
  assert.equal(called, true);
  assert.equal(res.status, 200);
});
test('a proxy 403 (no gateway request id) is reported as a pre-gateway routing fault, not a permission problem', async () => {
  const html =
    '<!DOCTYPE html><html><body>ERROR: The requested URL could not be retrieved. access denied secret-ish token abc</body></html>';
  await assert.rejects(
    () =>
      p.upload(
        args,
        Buffer.from('PK'),
        async () => new Response(html, { status: 403, headers: { 'content-type': 'text/html' } }),
      ),
    (err) => {
      assert.match(err.message, /HTTP 403/);
      assert.match(
        err.message,
        /before it reached the governed SharePoint gateway, so nothing was saved/,
      );
      assert.match(err.message, /not a SharePoint permission problem/);
      assert.doesNotMatch(err.message, /DOCTYPE|token abc/);
      return true;
    },
  );
});
test('a governed gateway refusal keeps only type, code, message, reason and requestId', async () => {
  const body = JSON.stringify({
    jsonrpc: '2.0',
    id: 'office-upload',
    error: {
      code: -32002,
      message: 'forbidden by tool policy',
      data: {
        type: 'policy_denied',
        tenant: 'other',
        tool: 'sharepoint_upload_file',
        reason: 'write tier off',
        requestId: 'req-123',
        arguments: { content_base64: 'UEsDBBQ=' },
      },
    },
  });
  await assert.rejects(
    () =>
      p.upload(
        args,
        Buffer.from('PK'),
        async () =>
          new Response(body, {
            status: 403,
            headers: { 'content-type': 'application/json', 'x-axle-request-id': 'req-123' },
          }),
      ),
    (err) => {
      assert.match(
        err.message,
        /HTTP 403 \(type=policy_denied; code=-32002; message=forbidden by tool policy; reason=write tier off; requestId=req-123\)/,
      );
      assert.match(err.message, /governed gateway refused the request, so nothing was saved/);
      assert.doesNotMatch(err.message, /UEsDBBQ|tenant/);
      return true;
    },
  );
});
test('a JSON-RPC error inside a 200 surfaces its safe fields; a transport error is not retried and says to inspect', async () => {
  const body =
    'event: message\ndata: ' +
    JSON.stringify({
      id: 'office-upload',
      error: {
        code: -32013,
        message: 'Workspace access denied',
        data: { type: 'workspace_denied', reason: 'outside scope', requestId: 'r-9' },
      },
    }) +
    '\n\n';
  await assert.rejects(
    () =>
      p.upload(
        args,
        Buffer.from('PK'),
        async () => new Response(body, { headers: { 'content-type': 'text/event-stream' } }),
      ),
    /SharePoint upload failed \(type=workspace_denied; code=-32013; message=Workspace access denied; reason=outside scope; requestId=r-9\)/,
  );
  let calls = 0;
  await assert.rejects(
    () =>
      p.upload(args, Buffer.from('PK'), async () => {
        calls++;
        throw new TypeError('fetch failed');
      }),
    /could not complete \(fetch failed\); inspect the destination before retrying/,
  );
  assert.equal(calls, 1);
});
test('office_document_save returns the routing error text to the agent instead of a bare status', async () => {
  const tool = p.createTool({ agentId: 'main' }, ['main'], {
    branding: async () => ({ notice: 'standard styles' }),
    render: async () => Buffer.from('PK\x03\x04'),
    upload: (a, bytes) =>
      p.upload(
        a,
        bytes,
        async () =>
          new Response('<html>denied</html>', {
            status: 403,
            headers: { 'content-type': 'text/html' },
          }),
      ),
  });
  const out = await tool.execute('call', { ...args });
  assert.equal(out.isError, true);
  assert.match(out.content[0].text, /refused before it reached the governed SharePoint gateway/);
});

test('Word embeds a workspace diagram and refuses unsafe file inputs before upload', async () => {
  const fs = require('node:fs/promises');
  const workspace = await fs.mkdtemp(path.join(require('node:os').tmpdir(), 'office-diagrams-'));
  const root = path.resolve(__dirname, '../groups/office/skills');
  // A real one-pixel PNG; ZIP inspection proves it survives the writer handoff.
  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aP1sAAAAASUVORK5CYII=',
    'base64',
  );
  let uploads = 0;
  const tool = p.createTool({ agentId: 'engineering', workspaceDir: workspace }, ['engineering'], {
    branding: async () => ({ notice: 'Standard styles' }),
    render: (request, _root, branding, actualWorkspace) =>
      p.render(request, root, branding, actualWorkspace),
    upload: async (_request, bytes) => {
      uploads++;
      execFileSync(
        '/usr/bin/python3',
        [
          '-c',
          "import io,sys,zipfile; z=zipfile.ZipFile(io.BytesIO(sys.stdin.buffer.read())); media=[n for n in z.namelist() if n.startswith('word/media/') and n.endswith('.png')]; assert len(media)==1; assert z.read(media[0]).hex()=='" +
            png.toString('hex') +
            "'",
        ],
        { input: bytes },
      );
      return { content: [{ type: 'text', text: 'saved' }] };
    },
  });
  const save = (content) => tool.execute('id', { ...args, content });
  try {
    await fs.mkdir(path.join(workspace, 'diagrams'));
    await fs.writeFile(path.join(workspace, 'diagrams/valid.png'), png);
    assert.notEqual((await save('# Diagram\n!image diagrams/valid.png')).isError, true);
    assert.equal(uploads, 1);
    for (const content of [
      '!image diagrams/../valid.png',
      '!image /etc/passwd',
      '!image diagrams/missing.png',
      '!image diagrams/valid.svg',
      '![x](diagrams/valid.png)',
      'text !image diagrams/valid.png',
      '!IMAGE diagrams/valid.png',
    ]) {
      assert.equal((await save(content)).isError, true, content);
    }
    await fs.writeFile(path.join(workspace, 'diagrams/text.png'), 'not PNG');
    await fs.writeFile(
      path.join(workspace, 'diagrams/large.png'),
      Buffer.concat([png, Buffer.alloc(2 * 1024 * 1024)]),
    );
    await fs.writeFile(path.join(workspace, 'outside.png'), png);
    await fs.symlink(
      path.join(workspace, 'outside.png'),
      path.join(workspace, 'diagrams/link.png'),
    );
    await fs.link(
      path.join(workspace, 'outside.png'),
      path.join(workspace, 'diagrams/hardlink.png'),
    );
    await fs.mkdir(path.join(workspace, 'diagrams/directory.png'));
    for (const file of ['text', 'large', 'link', 'hardlink', 'directory'])
      assert.equal((await save(`!image diagrams/${file}.png`)).isError, true, file);
    assert.equal((await save(Array(9).fill('!image diagrams/valid.png').join('\n'))).isError, true);
    assert.throws(() =>
      p.validate({
        ...args,
        format: 'pptx',
        name: 'Deck.pptx',
        content: '!image diagrams/valid.png',
      }),
    );
    assert.throws(() =>
      p.validateRevise({
        content: '!image diagrams/valid.png',
        site_id: 'site',
        drive_id: 'drive',
        item_id: 'item',
      }),
    );
    await fs.rename(path.join(workspace, 'diagrams'), path.join(workspace, 'original'));
    await fs.symlink(path.join(workspace, 'original'), path.join(workspace, 'diagrams'));
    assert.equal((await save('!image diagrams/valid.png')).isError, true);
    assert.equal(uploads, 1);
  } finally {
    await fs.rm(workspace, { recursive: true, force: true });
  }
});
