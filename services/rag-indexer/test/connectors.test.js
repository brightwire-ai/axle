// Governed connector sources against a fake Control API (JWT mint), governed gateway (MCP over
// SSE/JSON) and rag-api. No network. Covers the MCP client (mint, cache, 401 refresh, SSE parse,
// tool errors), argument discovery, parsing of each server's output, change detection, skip
// reasons and the reconcile guard.
const test = require('node:test');
const assert = require('node:assert');
const { GovernedMcp, parseRpcBody } = require('../src/mcp');
const fireflies = require('../src/sources/fireflies');
const sharepoint = require('../src/sources/sharepoint');
const gdrive = require('../src/sources/gdrive');
const { CHUNKER_VERSION } = require('../src/chunk');

const ENV = {
  AXLE_GOVERNED_GATEWAY_URL: 'http://gw',
  AXLE_CONTROL_API_URL: 'http://capi',
  AXLE_TENANT_SLUG: 'alpha',
  CONTROL_API_TOKEN: 'ctok',
};

function world({ tools = {}, indexed = [], sse = true, mintExpired = false } = {}) {
  const calls = { mint: 0, rpc: [], ingest: [], deletes: [] };
  let tokenN = 0;
  const reply = (obj) =>
    sse
      ? {
          ok: true,
          status: 200,
          headers: { get: () => 'text/event-stream' },
          text: async () => `event: message\ndata: ${JSON.stringify(obj)}\n\n`,
        }
      : {
          ok: true,
          status: 200,
          headers: { get: () => 'application/json' },
          text: async () => JSON.stringify(obj),
        };
  const fetchImpl = async (url, opts = {}) => {
    const u = String(url);
    if (u === 'http://capi/api/tenants/alpha/mcp-token') {
      calls.mint++;
      tokenN++;
      const exp = mintExpired ? new Date(Date.now() - 1000) : new Date(Date.now() + 3600e3);
      return {
        ok: true,
        status: 200,
        json: async () => ({ token: `jwt${tokenN}`, expiresAt: exp.toISOString() }),
      };
    }
    if (u.startsWith('http://gw/mcp/')) {
      const server = u.slice('http://gw/mcp/'.length);
      const body = JSON.parse(opts.body);
      calls.rpc.push({
        server,
        method: body.method,
        params: body.params,
        auth: opts.headers.Authorization,
        purpose: opts.headers['X-Rag-Purpose'],
      });
      if (opts.headers.Authorization === 'Bearer jwt1' && tools.__reject_first)
        return { ok: false, status: 401, headers: { get: () => '' }, text: async () => 'expired' };
      const srv = tools[server] || {};
      if (body.method === 'tools/list')
        return reply({
          jsonrpc: '2.0',
          id: body.id,
          result: {
            tools: Object.entries(srv).map(([name, t]) => ({
              name,
              inputSchema: { type: 'object', properties: t.props || {} },
            })),
          },
        });
      const t = srv[body.params.name];
      if (!t)
        return reply({
          jsonrpc: '2.0',
          id: body.id,
          error: { code: -32602, message: `unknown tool ${body.params.name}` },
        });
      const out = t.call(body.params.arguments || {});
      // biome-ignore lint/complexity/useOptionalChain: rewrite can change short-circuit behavior
      const isError = out && out.isError;
      return reply({
        jsonrpc: '2.0',
        id: body.id,
        result: {
          content: [{ type: 'text', text: isError ? out.text : out }],
          isError: Boolean(isError),
        },
      });
    }
    const ok = (b) => ({
      ok: true,
      status: 200,
      json: async () => b,
      text: async () => JSON.stringify(b),
    });
    if (u === 'http://rag/health') return ok({ embed_profile: 'm/768/default' });
    if (u === 'http://rag/documents?include_unembedded=true&access_all=true') return ok(indexed);
    if (u === 'http://rag/ingest') {
      calls.ingest.push(JSON.parse(opts.body));
      return ok({});
    }
    if (u.startsWith('http://rag/documents/') && opts.method === 'DELETE') {
      calls.deletes.push(u.split('/').pop());
      return ok({});
    }
    if (u.startsWith('http://rag/documents/') && (opts.method || 'GET') === 'GET') {
      return {
        ok: false,
        status: 404,
        headers: { get: () => '' },
        text: async () => 'missing',
      };
    }
    if (u.endsWith('/acl') && opts.method === 'PATCH') {
      calls.acl = calls.acl || [];
      calls.acl.push({ url: u, body: JSON.parse(opts.body) });
      return ok({});
    }
    throw new Error(`unexpected ${opts.method || 'GET'} ${u}`);
  };
  return { fetchImpl, calls };
}

test('rpc parser handles SSE and JSON', () => {
  assert.deepStrictEqual(
    parseRpcBody(
      'event: message\ndata: {"jsonrpc":"2.0","id":1,"result":{"x":1}}\n\n',
      'text/event-stream',
    ).result,
    { x: 1 },
  );
  assert.deepStrictEqual(
    parseRpcBody('{"jsonrpc":"2.0","id":1,"result":{"y":2}}', 'application/json').result,
    { y: 2 },
  );
});

test('client mints once, caches, refreshes on 401 and surfaces tool errors', async () => {
  process.env.RAG_API_TOKEN = 'tok';
  const w = world({
    tools: {
      __reject_first: true,
      s: {
        ok_tool: { call: () => 'fine' },
        bad_tool: { call: () => ({ isError: true, text: 'denied by policy' }) },
      },
    },
  });
  const c = GovernedMcp.fromEnv(ENV, { fetchImpl: w.fetchImpl });
  assert.strictEqual(await c.callText('s', 'ok_tool', {}), 'fine');
  assert.strictEqual(w.calls.mint, 2, 'first JWT rejected, one refresh');
  assert.strictEqual(await c.callText('s', 'ok_tool', {}), 'fine');
  assert.strictEqual(w.calls.mint, 2, 'cached token reused');
  await assert.rejects(
    () => c.callText('s', 'bad_tool', {}),
    (e) => e.toolError && /denied by policy/.test(e.message),
  );
  await assert.rejects(() => c.callText('s', 'missing', {}), /unknown tool/);
  assert.throws(() => GovernedMcp.fromEnv({}), /AXLE_GOVERNED_GATEWAY_URL/);
});

// Meeting dates are relative to the current UTC day so the fixture never ages out of
// (or into) the connector's default 90-day window.
const ffDaysAgo = (days) => new Date(Date.now() - days * 86400000).toISOString().slice(0, 10);
const FF_LIST = [
  `• Weekly pipeline review — ${ffDaysAgo(3)} 19:15 102m — id:01AAA`,
  `• Old kickoff — ${ffDaysAgo(400)} 10:00 30m — id:01OLD`,
  'junk line',
  `• Customer call — ${ffDaysAgo(4)} 18:00 65m — id:01BBB`,
].join('\n');

test('fireflies: window, schema-discovered args, one document per meeting, no refetch', async () => {
  process.env.RAG_API_TOKEN = 'tok';
  const got = [];
  const tools = {
    fireflies: {
      fireflies_list_transcripts: {
        props: { limit: { type: 'integer' } },
        call: (a) => {
          assert.strictEqual(a.limit, 50);
          return FF_LIST;
        },
      },
      fireflies_get_transcript: {
        props: { transcriptId: { type: 'string' }, includeSentences: { type: 'boolean' } },
        call: (a) => {
          got.push(a);
          return (
            `Summary for ${a.transcriptId}. ` +
            'Discussed pipeline and renewals in detail. '.repeat(8)
          );
        },
      },
    },
  };
  let w = world({ tools });
  const r = await fireflies.run({ ragUrl: 'http://rag', env: ENV, fetchImpl: w.fetchImpl });
  assert.deepStrictEqual(
    { indexed: r.indexed, total: r.total, reconciled: r.reconciled },
    { indexed: 2, total: 2, reconciled: 0 },
  );
  assert.deepStrictEqual(got.map((a) => a.transcriptId).sort(), ['01AAA', '01BBB']);
  assert.ok(got.every((a) => a.includeSentences === true));
  const p = w.calls.ingest.find((x) => x.source === 'fireflies://01AAA');
  assert.strictEqual(p.metadata.collection, 'meetings');
  assert.strictEqual(p.title, 'Weekly pipeline review');
  assert.strictEqual(p.url, 'https://app.fireflies.ai/view/01AAA');
  assert.ok(p.chunks[0].text.startsWith('Weekly pipeline review'));
  const indexed = w.calls.ingest.map((x, i) => ({
    id: `d${i}`,
    source: x.source,
    embed_profile: 'm/768/default',
    metadata: x.metadata,
  }));
  got.length = 0;
  w = world({ tools, indexed });
  const again = await fireflies.run({ ragUrl: 'http://rag', env: ENV, fetchImpl: w.fetchImpl });
  assert.strictEqual(again.unchanged, 2);
  assert.strictEqual(got.length, 0, 'indexed transcripts are not fetched again');
  assert.deepStrictEqual(fireflies.parseList('• A — B — 2026-01-01 x id:Z9'), [
    { title: 'A — B', date: '2026-01-01', time: null, id: 'Z9' },
  ]);
});

const SP = {
  sites:
    '• Matters id=host,1,2 url=https://x.sharepoint.com/sites/matters\n• HR id=host,3,4 url=https://x.sharepoint.com/sites/hr',
  drives: '• Documents id=D1 type=documentLibrary url=https://x/Documents',
  root: [
    '• Contracts (folder) id=F1 children=2 url=https://x/Contracts',
    '• readme.md (file) id=I1 size=300 mime=text/markdown url=https://x/readme.md modified=2026-09-20T12:00:00Z',
    '• logo.png (file) id=I2 size=10 mime=image/png url=https://x/logo.png',
  ].join('\n'),
  contracts:
    '• msa.docx (file) id=I3 size=900 mime=application/vnd.openxmlformats url=https://x/msa.docx\n• huge.pdf (file) id=I4 size=999999999 mime=application/pdf url=https://x/huge.pdf',
};

test('sharepoint: site filter, BFS crawl, base64 download through the extractors, reconcile', async () => {
  process.env.RAG_API_TOKEN = 'tok';
  const fs = require('node:fs');
  const docx = fs.readFileSync(require('node:path').join(__dirname, 'fixtures', 'agreement.docx'));
  const tools = {
    sharepoint: {
      sharepoint_list_sites: { call: () => SP.sites.split('\n')[0] },
      sharepoint_list_drives: {
        call: (a) => {
          assert.strictEqual(a.site_id, 'host,1,2');
          return SP.drives;
        },
      },
      sharepoint_list_folder: { call: (a) => (a.item_id === 'F1' ? SP.contracts : SP.root) },
      sharepoint_download_file: {
        call: (a) =>
          a.item_id === 'I1'
            ? `contentType=text/markdown size=300\nencoding=utf-8\n---\n# Readme\n\n${'Matter intake steps for new clients. '.repeat(8)}`
            : `contentType=application/vnd.openxmlformats size=900\nencoding=base64\n---\n${docx.toString('base64')}\n[untrusted document content above]`,
      },
    },
  };
  const indexed = [
    { id: 'gone', source: 'sharepoint://D1/OLD', metadata: { collection: 'sharepoint' } },
  ];
  const w = world({ tools, indexed, sse: false });
  const r = await sharepoint.run({
    ragUrl: 'http://rag',
    env: { ...ENV, SHAREPOINT_SITES: 'https://x.sharepoint.com/sites/matters/' },
    fetchImpl: w.fetchImpl,
  });
  assert.deepStrictEqual(
    { indexed: r.indexed, total: r.total, reconciled: r.reconciled, skipped: r.skipped },
    { indexed: 2, total: 2, reconciled: 1, skipped: 0 },
  );
  const names = w.calls.ingest.map((p) => p.document_name).sort();
  assert.deepStrictEqual(names, [
    'Matters/Documents/Contracts/msa.docx',
    'Matters/Documents/readme.md',
  ]);
  const docxP = w.calls.ingest.find((p) => p.document_name.endsWith('msa.docx'));
  assert.strictEqual(docxP.source, 'sharepoint://D1/I3');
  assert.strictEqual(docxP.url, 'https://x/msa.docx');
  assert.match(docxP.chunks.map((c) => c.text).join('\n'), /SICHARGE D \| 5/);
  assert.strictEqual(
    w.calls.ingest.find((p) => p.source === 'sharepoint://D1/I1').metadata.modified_time,
    '2026-09-20T12:00:00Z',
  );
  assert.deepStrictEqual(w.calls.deletes, ['gone']);
  // Index reads are marked so the server can crawl every site, and each row carries its site for retrieval checks.
  assert.ok(w.calls.rpc.length > 0 && w.calls.rpc.every((c) => c.purpose === 'index'));
  assert.deepStrictEqual(docxP.acl, {
    visibility: 'restricted',
    source: 'sharepoint',
    site_id: 'host,1,2',
    site_url: 'https://x.sharepoint.com/sites/matters',
    drive_id: 'D1',
  });
});

test('MCP_PURPOSE overrides the index marker (empty disables it)', async () => {
  process.env.RAG_API_TOKEN = 'tok';
  const w = world({ tools: { s: { t: { call: () => 'fine' } } } });
  const c = GovernedMcp.fromEnv({ ...ENV, MCP_PURPOSE: '' }, { fetchImpl: w.fetchImpl });
  await c.callText('s', 't', {});
  assert.ok(w.calls.rpc.every((x) => x.purpose === undefined));
});

test('sharepoint: a failed folder listing makes the crawl partial and skips reconcile', async () => {
  process.env.RAG_API_TOKEN = 'tok';
  const tools = {
    sharepoint: {
      sharepoint_list_sites: { call: () => SP.sites.split('\n')[0] },
      sharepoint_list_drives: { call: () => SP.drives },
      sharepoint_list_folder: {
        call: (a) => (a.item_id === 'F1' ? { isError: true, text: 'Graph 503' } : SP.root),
      },
      sharepoint_download_file: {
        call: () =>
          `contentType=text/markdown size=3\nencoding=utf-8\n---\n# R\n\n${'text '.repeat(40)}`,
      },
    },
  };
  const w = world({
    tools,
    indexed: [
      { id: 'keep', source: 'sharepoint://D1/OLD', metadata: { collection: 'sharepoint' } },
    ],
  });
  const r = await sharepoint.run({ ragUrl: 'http://rag', env: ENV, fetchImpl: w.fetchImpl });
  assert.strictEqual(r.reconciled, 0);
  assert.strictEqual(r.partial, true);
  assert.strictEqual(r.error, 'listing partial');
  assert.deepStrictEqual(w.calls.deletes, []);
});

test('sharepoint: a site Graph no longer finds is skipped, keeps its rows, and does not block reconcile', async () => {
  process.env.RAG_API_TOKEN = 'tok';
  const notFound =
    'sharepoint_list_drives: Graph GET /sites/host%2C3%2C4/drives → HTTP 404: {"error":{"code":"itemNotFound","message":"Requested site could not be found"}}';
  const tools = {
    sharepoint: {
      sharepoint_list_sites: { call: () => SP.sites },
      sharepoint_list_drives: {
        call: (a) => (a.site_id === 'host,3,4' ? { isError: true, text: notFound } : SP.drives),
      },
      sharepoint_list_folder: {
        call: (a) =>
          a.item_id === 'F1'
            ? ''
            : '• readme.md (file) id=I1 size=300 mime=text/markdown url=https://x/readme.md',
      },
      sharepoint_download_file: {
        call: () =>
          `contentType=text/markdown size=300\nencoding=utf-8\n---\n# Readme\n\n${'Matter intake steps for new clients. '.repeat(8)}`,
      },
    },
  };
  const indexed = [
    {
      id: 'gone',
      source: 'sharepoint://D1/OLD',
      metadata: { collection: 'sharepoint', site_id: 'host,1,2' },
    },
    {
      id: 'hr-row',
      source: 'sharepoint://D9/X1',
      metadata: { collection: 'sharepoint', site_id: 'host,3,4' },
    },
  ];
  const w = world({ tools, indexed, sse: false });
  const r = await sharepoint.run({ ragUrl: 'http://rag', env: ENV, fetchImpl: w.fetchImpl });
  assert.strictEqual(r.partial, false);
  assert.strictEqual(r.error, undefined);
  assert.strictEqual(r.indexed, 1);
  // The listed site's orphan is removed; the missing site's row is kept (no access check can open it).
  assert.deepStrictEqual(w.calls.deletes, ['gone']);
});

test('sharepoint: any other drives error still makes the crawl partial', async () => {
  process.env.RAG_API_TOKEN = 'tok';
  const tools = {
    sharepoint: {
      sharepoint_list_sites: { call: () => SP.sites },
      sharepoint_list_drives: {
        call: (a) =>
          a.site_id === 'host,3,4'
            ? { isError: true, text: 'Graph GET → HTTP 403: accessDenied' }
            : SP.drives,
      },
      sharepoint_list_folder: { call: () => '' },
      sharepoint_download_file: { call: () => '' },
    },
  };
  const w = world({
    tools,
    indexed: [
      {
        id: 'keep',
        source: 'sharepoint://D1/OLD',
        metadata: { collection: 'sharepoint', site_id: 'host,1,2' },
      },
    ],
  });
  const r = await sharepoint.run({ ragUrl: 'http://rag', env: ENV, fetchImpl: w.fetchImpl });
  assert.strictEqual(r.partial, true);
  assert.strictEqual(r.error, 'listing partial');
  assert.deepStrictEqual(w.calls.deletes, []);
});

test('SharePoint reads retry temporary Graph failures but not permission denials', async () => {
  const delays = [];
  let calls = 0;
  const client = {
    callText: async () => {
      calls++;
      if (calls < 3) throw Object.assign(new Error('Graph GET → HTTP 503'), { toolError: true });
      return 'ok';
    },
  };
  assert.strictEqual(
    await sharepoint.readTool(client, 'sharepoint', 'sharepoint_download_file', {}, async (ms) =>
      delays.push(ms),
    ),
    'ok',
  );
  assert.deepStrictEqual(delays, [500, 1000]);
  assert.strictEqual(calls, 3);
  calls = 0;
  const denied = {
    callText: async () => {
      calls++;
      throw Object.assign(new Error('Graph GET → HTTP 403'), { toolError: true });
    },
  };
  await assert.rejects(
    sharepoint.readTool(denied, 'sharepoint', 'sharepoint_download_file', {}, async () => {}),
    /HTTP 403/,
  );
  assert.strictEqual(calls, 1);
  calls = 0;
  const unavailable = {
    callText: async () => {
      calls++;
      throw Object.assign(new Error('gateway unavailable'), { status: 503 });
    },
  };
  await assert.rejects(
    sharepoint.readTool(unavailable, 'sharepoint', 'sharepoint_list_sites', {}, async () => {}),
    /unavailable/,
  );
  assert.strictEqual(calls, 5);
});

test('SharePoint listing retries empty gateway replies and transport failures', async () => {
  const errors = [
    'sharepoint tools/call: empty reply',
    'fetch failed',
    'request timeout after 60000ms',
  ];
  const delays = [];
  let calls = 0;
  const client = {
    callText: async () => {
      const error = errors[calls++];
      if (error) throw new Error(error);
      return 'complete listing';
    },
  };
  assert.strictEqual(
    await sharepoint.readTool(client, 'sharepoint', 'sharepoint_list_folder', {}, async (ms) =>
      delays.push(ms),
    ),
    'complete listing',
  );
  assert.strictEqual(calls, 4);
  assert.deepStrictEqual(delays, [500, 1000, 2000]);

  calls = 0;
  const persistent = {
    callText: async () => {
      calls++;
      throw new Error('sharepoint tools/call: empty reply');
    },
  };
  await assert.rejects(
    sharepoint.readTool(persistent, 'sharepoint', 'sharepoint_list_folder', {}, async () => {}),
    /empty reply/,
  );
  assert.strictEqual(calls, 5);
});

test('a deliberately scoped nonreconciling SharePoint crawl reports partial coverage without failing', async () => {
  process.env.RAG_API_TOKEN = 'tok';
  const tools = {
    sharepoint: {
      sharepoint_list_sites: { call: () => SP.sites },
      sharepoint_list_drives: { call: () => SP.drives },
      sharepoint_list_folder: { call: () => SP.root },
      sharepoint_download_file: {
        call: () => `contentType=text/markdown size=3\nencoding=utf-8\n---\n${'text '.repeat(40)}`,
      },
    },
  };
  const w = world({ tools, indexed: [] });
  const r = await sharepoint.run({
    ragUrl: 'http://rag',
    env: {
      ...ENV,
      SHAREPOINT_SITES: 'https://x.sharepoint.com/sites/matters',
      RAG_RECONCILE: 'false',
    },
    fetchImpl: w.fetchImpl,
  });
  assert.strictEqual(r.partial, true);
  assert.strictEqual(r.error, undefined);
});

for (const [label, sites, drives, folders, selected] of [
  [
    'selected site is a subset',
    SP.sites,
    SP.drives,
    SP.root,
    'https://x.sharepoint.com/sites/matters',
  ],
  [
    'site list has a Graph cap',
    `${SP.sites.split('\n')[0]}\n---\ntruncated: Graph has more results than shown (read cap 500 items); list a site`,
    SP.drives,
    SP.root,
    '',
  ],
  [
    'drive list has a Graph cap',
    SP.sites.split('\n')[0],
    `${SP.drives}\n---\ntruncated: Graph has more results than shown (read cap 500 items); list a drive`,
    SP.root,
    '',
  ],
  [
    'folder list has a Graph cap',
    SP.sites.split('\n')[0],
    SP.drives,
    `${SP.root}\n---\ntruncated: Graph has more results than shown (read cap 500 items); list a subfolder`,
    '',
  ],
]) {
  test(`sharepoint: ${label} cannot reconcile unseen documents`, async () => {
    process.env.RAG_API_TOKEN = 'tok';
    const tools = {
      sharepoint: {
        sharepoint_list_sites: { call: () => sites },
        sharepoint_list_drives: { call: () => drives },
        sharepoint_list_folder: { call: (a) => (a.item_id === 'F1' ? SP.contracts : folders) },
        sharepoint_download_file: {
          call: () =>
            `contentType=text/markdown size=3\nencoding=utf-8\n---\n# R\n\n${'text '.repeat(40)}`,
        },
      },
    };
    const w = world({
      tools,
      indexed: [
        { id: 'keep', source: 'sharepoint://D1/OLD', metadata: { collection: 'sharepoint' } },
      ],
    });
    const r = await sharepoint.run({
      ragUrl: 'http://rag',
      env: { ...ENV, SHAREPOINT_SITES: selected },
      fetchImpl: w.fetchImpl,
    });
    assert.strictEqual(r.reconciled, 0);
    assert.strictEqual(r.error, 'listing partial');
    assert.deepStrictEqual(w.calls.deletes, []);
  });
}

test('sharepoint output parsers', () => {
  assert.deepStrictEqual(
    sharepoint.parseEntries(
      '• My file v2.pdf (file) id=A size=5 mime=application/pdf url=https://u modified=2026-09-20T12:00:00Z',
    )[0],
    {
      id: 'A',
      name: 'My file v2.pdf',
      kind: 'file',
      size: 5,
      mime: 'application/pdf',
      url: 'https://u',
      modifiedAt: '2026-09-20T12:00:00Z',
      children: null,
    },
  );
  assert.deepStrictEqual(
    sharepoint.parseEntries(
      '• id=decoy modified=decoy (file) id=REAL size=5 modified=2026-09-20T12:00:00Z',
    )[0],
    {
      id: 'REAL',
      name: 'id=decoy modified=decoy',
      kind: 'file',
      size: 5,
      mime: null,
      url: null,
      modifiedAt: '2026-09-20T12:00:00Z',
      children: null,
    },
  );
  assert.strictEqual(
    sharepoint.parseEntries('• id=decoy Site id=REAL url=https://u')[0].name,
    'id=decoy Site',
  );
  assert.throws(() => sharepoint.parseDownload('no header'), /unexpected download format/);
});

test('connector: old index rows skip only source versions safely older than index time', async () => {
  process.env.RAG_API_TOKEN = 'tok';
  const { runConnector } = require('../src/sources/connector');
  const indexed = [
    {
      id: 'I1',
      source: 'sharepoint://I1',
      embed_profile: 'm/768/default',
      updated_at: '2026-09-29T12:00:00Z',
      metadata: { collection: 'sharepoint', chunker: CHUNKER_VERSION, content_hash: 'old' },
    },
  ];
  const w = world({ indexed });
  const fetched = [];
  const run = (modifiedAt) =>
    runConnector({
      name: 'sharepoint',
      collection: 'sharepoint',
      ragUrl: 'http://rag',
      env: { ...ENV, RAG_RECONCILE: 'false' },
      fetchImpl: w.fetchImpl,
      listItems: async () => ({ items: [{ key: 'I1', name: 'Site/file.txt', modifiedAt }] }),
      fetchDocument: async () => {
        fetched.push(modifiedAt);
        return { text: 'A revised document with enough content to index. '.repeat(8) };
      },
    });
  assert.strictEqual((await run('2026-09-29T11:00:00Z')).unchanged, 1);
  assert.deepStrictEqual(fetched, []);
  for (const modifiedAt of ['2026-09-29T11:59:00Z', '2026-09-29T13:00:00Z', 'invalid'])
    assert.strictEqual((await run(modifiedAt)).indexed, 1);
  assert.deepStrictEqual(fetched, ['2026-09-29T11:59:00Z', '2026-09-29T13:00:00Z', 'invalid']);
});

test('gdrive: allowlisted folders, docs via get_doc, binaries skipped without a download tool, modifiedTime short-circuit', async () => {
  process.env.RAG_API_TOKEN = 'tok';
  const reads = [];
  const tools = {
    gdrive: {
      gdrive_status: { call: () => JSON.stringify({ configured: true, folderIds: ['ROOT'] }) },
      gdrive_list_folder: {
        call: (a) =>
          JSON.stringify(
            a.folderId === 'ROOT'
              ? {
                  items: [
                    {
                      id: 'G1',
                      name: 'Pricing',
                      mimeType: 'application/vnd.google-apps.document',
                      modifiedTime: '2026-09-20T00:00:00Z',
                      webViewLink: 'https://docs.google.com/document/d/G1',
                    },
                    {
                      id: 'P1',
                      name: 'deck.pdf',
                      mimeType: 'application/pdf',
                      modifiedTime: '2026-09-20T00:00:00Z',
                      webViewLink: 'https://drive/P1',
                    },
                    {
                      id: 'SUB',
                      name: 'Sub',
                      mimeType: 'application/vnd.google-apps.folder',
                      isFolder: true,
                    },
                  ],
                }
              : {
                  items: [
                    {
                      id: 'T1',
                      name: 'notes.md',
                      mimeType: 'text/markdown',
                      modifiedTime: '2026-09-21T00:00:00Z',
                      webViewLink: 'https://drive/T1',
                    },
                  ],
                },
          ),
      },
      gdrive_get_doc: {
        call: (a) => {
          reads.push(a.fileId);
          return JSON.stringify({
            id: a.fileId,
            text: `# ${a.fileId}\n\n${'Pricing tiers and discounts for renewals. '.repeat(6)}`,
            textSource: 'export',
          });
        },
      },
    },
  };
  let w = world({ tools });
  const r = await gdrive.run({ ragUrl: 'http://rag', env: ENV, fetchImpl: w.fetchImpl });
  assert.deepStrictEqual(
    { indexed: r.indexed, skipped: r.skipped, total: r.total },
    { indexed: 2, skipped: 1, total: 3 },
  );
  assert.strictEqual(r.skip_reasons.binary_not_exported, 1);
  const g1 = w.calls.ingest.find((p) => p.source === 'gdrive://G1');
  assert.strictEqual(g1.url, 'https://docs.google.com/document/d/G1');
  assert.strictEqual(g1.metadata.collection, 'drive');
  assert.strictEqual(g1.modified_at, '2026-09-20T00:00:00Z');
  const indexed = w.calls.ingest.map((p, i) => ({
    id: `d${i}`,
    source: p.source,
    embed_profile: 'm/768/default',
    metadata: p.metadata,
  }));
  reads.length = 0;
  w = world({ tools, indexed });
  const again = await gdrive.run({ ragUrl: 'http://rag', env: ENV, fetchImpl: w.fetchImpl });
  assert.strictEqual(again.unchanged, 2);
  assert.deepStrictEqual(reads, [], 'unchanged modifiedTime: no read');
  assert.strictEqual(indexed[0].metadata.chunker, CHUNKER_VERSION);
});

test('gdrive: not configured is a source failure', async () => {
  process.env.RAG_API_TOKEN = 'tok';
  const w = world({
    tools: {
      gdrive: {
        gdrive_status: {
          call: () => JSON.stringify({ configured: false, reason: 'int--gdrive--alpha--SA_KEY' }),
        },
      },
    },
  });
  await assert.rejects(
    () => gdrive.run({ ragUrl: 'http://rag', env: ENV, fetchImpl: w.fetchImpl }),
    /not configured/,
  );
});

test('gdrive: follows server pagination and reconciles only after every page', async () => {
  process.env.RAG_API_TOKEN = 'tok';
  const tools = {
    gdrive: {
      gdrive_status: { call: () => JSON.stringify({ configured: true, folderIds: ['ROOT'] }) },
      gdrive_list_folder: {
        props: { folderId: { type: 'string' }, pageToken: { type: 'string' } },
        call: (a) =>
          JSON.stringify(
            a.pageToken
              ? { files: [{ id: 'B', name: 'b.md' }] }
              : { files: [{ id: 'A', name: 'a.md' }], nextPageToken: 'page-2' },
          ),
      },
      gdrive_get_doc: {
        call: (a) =>
          JSON.stringify({
            text: `# ${a.fileId}\n\n${'Complete paginated Drive listing. '.repeat(8)}`,
          }),
      },
    },
  };
  const w = world({
    tools,
    indexed: [{ id: 'gone', source: 'gdrive://OLD', metadata: { collection: 'drive' } }],
  });
  const result = await gdrive.run({ ragUrl: 'http://rag', env: ENV, fetchImpl: w.fetchImpl });
  assert.deepStrictEqual(
    {
      indexed: result.indexed,
      total: result.total,
      reconciled: result.reconciled,
      truncated: result.truncated,
    },
    { indexed: 2, total: 2, reconciled: 1, truncated: false },
  );
  assert.deepStrictEqual(w.calls.ingest.map((x) => x.source).sort(), ['gdrive://A', 'gdrive://B']);
  assert.deepStrictEqual(w.calls.deletes, ['gone']);
});

for (const [label, listing, extraEnv] of [
  ['next page', { files: [{ id: 'T', name: 'note.md' }], nextPageToken: 'page2' }, {}],
  ['malformed response', { error: 'temporary failure' }, {}],
  [
    'file cap with queued folder',
    {
      files: [
        { id: 'SUB', name: 'Sub', isFolder: true },
        { id: 'T', name: 'note.md' },
      ],
    },
    { GDRIVE_MAX_FILES: '1' },
  ],
]) {
  test(`gdrive: ${label} cannot delete previously indexed documents`, async () => {
    process.env.RAG_API_TOKEN = 'tok';
    const w = world({
      indexed: [{ id: 'keep', source: 'gdrive://OLD', metadata: { collection: 'drive' } }],
      tools: {
        gdrive: {
          gdrive_status: { call: () => JSON.stringify({ configured: true, folderIds: ['ROOT'] }) },
          gdrive_list_folder: { call: () => JSON.stringify(listing) },
          gdrive_get_doc: {
            call: () =>
              JSON.stringify({
                text: 'A sufficiently long document about contract renewal. '.repeat(8),
              }),
          },
        },
      },
    });
    const result = await gdrive.run({
      ragUrl: 'http://rag',
      env: { ...ENV, ...extraEnv },
      fetchImpl: w.fetchImpl,
    });
    assert.strictEqual(result.reconciled, 0);
    assert.deepStrictEqual(w.calls.deletes, []);
  });
}

test('gdrive: office binaries use the download tool and configured parse sidecar', async () => {
  process.env.RAG_API_TOKEN = 'tok';
  require('../src/parse')._resetForTests();
  const w = world({
    tools: {
      gdrive: {
        gdrive_status: { call: () => JSON.stringify({ configured: true, folderIds: ['ROOT'] }) },
        gdrive_list_folder: {
          call: () => JSON.stringify({ files: [{ id: 'DECK', name: 'review.pptx' }] }),
        },
        gdrive_download_file: {
          call: () => JSON.stringify({ base64: Buffer.from('fixture bytes').toString('base64') }),
        },
      },
    },
  });
  let converted = false;
  const fetchImpl = async (url, opts) => {
    if (url === 'http://parse/healthz') return { ok: true, json: async () => ({ ok: true }) };
    if (url === 'http://parse/convert') {
      converted = true;
      assert.strictEqual(opts.headers['X-File-Name'], 'review.pptx');
      assert.strictEqual(opts.body.toString(), 'fixture bytes');
      return {
        ok: true,
        json: async () => ({
          // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
          markdown: '# Review\n\n' + 'Annual business results and next steps. '.repeat(8),
          method: 'docling',
        }),
      };
    }
    return w.fetchImpl(url, opts);
  };
  const result = await gdrive.run({
    ragUrl: 'http://rag',
    env: { ...ENV, PARSE_URL: 'http://parse' },
    fetchImpl,
  });
  assert.strictEqual(result.indexed, 1);
  assert.strictEqual(converted, true);
  assert.strictEqual(w.calls.ingest[0].metadata.format, 'pptx:docling');
  require('../src/parse')._resetForTests();
});

test('gdrive: an image over PARSE_MAX_IMAGE_BYTES is skipped as over_size without being downloaded', async () => {
  process.env.RAG_API_TOKEN = 'tok';
  const downloads = [];
  const tools = {
    gdrive: {
      gdrive_status: { call: () => JSON.stringify({ configured: true, folderIds: ['ROOT'] }) },
      gdrive_list_folder: {
        call: () =>
          JSON.stringify({
            items: [
              {
                id: 'IMG',
                name: 'poster.png',
                mimeType: 'image/png',
                size: '9000000',
                modifiedTime: '2026-09-20T00:00:00Z',
                webViewLink: 'https://drive/IMG',
              },
            ],
          }),
      },
      gdrive_get_doc: { call: () => JSON.stringify({ text: '' }) },
      gdrive_download_file: {
        call: (a) => {
          downloads.push(a.fileId);
          return JSON.stringify({ name: 'poster.png', base64: '' });
        },
      },
    },
  };
  const w = world({ tools });
  const r = await gdrive.run({
    ragUrl: 'http://rag',
    env: { ...ENV, PARSE_URL: 'http://127.0.0.1:8200', GDRIVE_INDEX_IMAGES: 'true' },
    fetchImpl: w.fetchImpl,
  });
  assert.strictEqual(r.skip_reasons.over_size, 1);
  assert.deepStrictEqual(downloads, [], 'no download for an oversized image');
});

test('gdrive: images are skipped as image_skipped by default, without a download', async () => {
  process.env.RAG_API_TOKEN = 'tok';
  const downloads = [];
  const tools = {
    gdrive: {
      gdrive_status: { call: () => JSON.stringify({ configured: true, folderIds: ['ROOT'] }) },
      gdrive_list_folder: {
        call: () =>
          JSON.stringify({
            items: [
              {
                id: 'IMG',
                name: 'motif.jpg',
                mimeType: 'image/jpeg',
                size: '200000',
                modifiedTime: '2026-09-20T00:00:00Z',
                webViewLink: 'https://drive/IMG',
              },
            ],
          }),
      },
      gdrive_get_doc: { call: () => JSON.stringify({ text: '' }) },
      gdrive_download_file: {
        call: (a) => {
          downloads.push(a.fileId);
          return JSON.stringify({ name: 'motif.jpg', base64: '' });
        },
      },
    },
  };
  const w = world({ tools });
  const r = await gdrive.run({
    ragUrl: 'http://rag',
    env: { ...ENV, PARSE_URL: 'http://127.0.0.1:8200' },
    fetchImpl: w.fetchImpl,
  });
  assert.strictEqual(r.skip_reasons.image_skipped, 1);
  assert.deepStrictEqual(downloads, []);
});

test('connector: credential-shaped file names are never indexed and are reconciled away', async () => {
  const { sensitiveNameRe } = require('../src/sources/connector');
  const re = sensitiveNameRe({});
  for (const n of [
    '01_Security_Credentials/1Password Emergency Kit A3-X.pdf',
    'keys/id_rsa',
    'deploy/.env',
    'app/.env.production',
    'tls/server.pem',
    'vault.kdbx',
    'gcp-sa-key.json',
    'Service Account prod.json',
    'GitHub recovery codes.txt',
  ])
    assert.ok(re.test(n), n);
  for (const n of [
    'Green AI Token Certificates.docx',
    'Password policy.pdf',
    'keynote.pptx',
    'monkey.png',
    'environment-overview.md',
    'budget.xlsx',
  ])
    assert.ok(!re.test(n), n);
  assert.strictEqual(sensitiveNameRe({ RAG_EXCLUDE_NAME_REGEX: 'off' }), null);
  assert.ok(
    sensitiveNameRe({ RAG_EXCLUDE_NAME_REGEX: 'confidential' }).test('Q3 CONFIDENTIAL.pdf'),
  );
});

test('connector: images are skipped for every source unless RAG_INDEX_IMAGES=true', async () => {
  process.env.RAG_API_TOKEN = 'tok';
  const { runConnector } = require('../src/sources/connector');
  const w = world({ tools: {} });
  const fetched = [];
  const run = (env) =>
    runConnector({
      name: 'sharepoint',
      collection: 'sharepoint',
      ragUrl: 'http://rag',
      env,
      fetchImpl: w.fetchImpl,
      listItems: async () => ({
        items: [
          {
            key: 'I1',
            name: 'site/diagram.PNG',
            title: 'diagram.PNG',
            modifiedAt: '2026-09-20T00:00:00Z',
            meta: {},
          },
        ],
      }),
      fetchDocument: async (item) => {
        fetched.push(item.key);
        return { text: '' };
      },
    });
  const r = await run({ ...ENV });
  assert.strictEqual(r.skip_reasons.image_skipped, 1);
  assert.deepStrictEqual(fetched, [], 'no download for a skipped image');
  await run({ ...ENV, RAG_INDEX_IMAGES: 'true' });
  assert.deepStrictEqual(fetched, ['I1'], 'opted in: fetched');
});

test('scoped connector run never reconciles other roots and skips oversized extracted text', async () => {
  process.env.RAG_API_TOKEN = 'tok';
  const { runConnector } = require('../src/sources/connector');
  const indexed = [
    { id: 'outside-id', source: 'sharepoint://outside', metadata: { collection: 'sharepoint' } },
  ];
  const w = world({ tools: {}, indexed });
  const result = await runConnector({
    name: 'sharepoint',
    collection: 'sharepoint',
    ragUrl: 'http://rag',
    env: { ...ENV, RAG_RECONCILE: 'false', RAG_MAX_EXTRACTED_CHARS: '1000' },
    fetchImpl: w.fetchImpl,
    listItems: async () => ({
      items: [{ key: 'large', name: 'A/big.txt', title: 'big.txt' }],
      truncated: false,
      partial: false,
    }),
    fetchDocument: async () => ({ text: 'x'.repeat(1001) }),
  });
  assert.strictEqual(result.skip_reasons.extracted_over_size, 1);
  assert.strictEqual(result.reconciled, 0);
  assert.deepStrictEqual(w.calls.ingest, []);
  assert.deepStrictEqual(w.calls.deletes, []);
});

test('connector: the image and credential checks use the full name, not an extension-less title', async () => {
  process.env.RAG_API_TOKEN = 'tok';
  const { runConnector } = require('../src/sources/connector');
  const w = world({ tools: {} });
  const fetched = [];
  const r = await runConnector({
    name: 'sharepoint',
    collection: 'sharepoint',
    ragUrl: 'http://rag',
    env: { ...ENV },
    fetchImpl: w.fetchImpl,
    listItems: async () => ({
      items: [
        {
          key: 'A',
          name: 'Site/Docs/BESS Virtual Hybrid.jpg',
          title: 'BESS Virtual Hybrid',
          modifiedAt: '2026-09-20T00:00:00Z',
          meta: {},
        },
        {
          key: 'B',
          name: 'Site/Docs/deploy/.env',
          title: '',
          modifiedAt: '2026-09-20T00:00:00Z',
          meta: {},
        },
        {
          key: 'C',
          name: 'Site/Docs/server.pem',
          title: 'server',
          modifiedAt: '2026-09-20T00:00:00Z',
          meta: {},
        },
      ],
    }),
    fetchDocument: async (item) => {
      fetched.push(item.key);
      return { text: '' };
    },
  });
  assert.strictEqual(r.skip_reasons.image_skipped, 1);
  assert.strictEqual(r.skip_reasons.sensitive_name, 2);
  assert.deepStrictEqual(fetched, []);
});

test('connector: reconcile still runs when every listed file is excluded by filters', async () => {
  process.env.RAG_API_TOKEN = 'tok';
  const { runConnector } = require('../src/sources/connector');
  const indexed = [
    {
      id: 'old-secret',
      source: 'sharepoint://SECRET',
      metadata: { collection: 'sharepoint' },
    },
  ];
  const w = world({ tools: {}, indexed });
  const r = await runConnector({
    name: 'sharepoint',
    collection: 'sharepoint',
    ragUrl: 'http://rag',
    env: { ...ENV },
    fetchImpl: w.fetchImpl,
    listItems: async () => ({
      items: [{ key: 'SECRET', name: 'Site/Docs/deploy/.env', title: 'env' }],
    }),
    fetchDocument: async () => {
      throw new Error('excluded files must not be fetched');
    },
  });
  assert.strictEqual(r.skip_reasons.sensitive_name, 1);
  assert.strictEqual(r.reconciled, 1);
  assert.deepStrictEqual(w.calls.deletes, ['old-secret']);

  const truncated = world({ tools: {}, indexed });
  const skipped = await runConnector({
    name: 'sharepoint',
    collection: 'sharepoint',
    ragUrl: 'http://rag',
    env: { ...ENV },
    fetchImpl: truncated.fetchImpl,
    listItems: async () => ({
      items: [{ key: 'SECRET', name: 'Site/Docs/deploy/.env', title: 'env' }],
      truncated: true,
    }),
    fetchDocument: async () => ({ text: '' }),
  });
  assert.strictEqual(skipped.reconciled, 0);
  assert.deepStrictEqual(truncated.calls.deletes, []);
});

test('connector: unchanged modified time still refreshes a changed ACL without re-embedding', async () => {
  process.env.RAG_API_TOKEN = 'tok';
  const { runConnector } = require('../src/sources/connector');
  const indexed = [
    {
      id: 'I1',
      source: 'sharepoint://I1',
      embed_profile: 'm/768/default',
      metadata: {
        collection: 'sharepoint',
        chunker: CHUNKER_VERSION,
        content_hash: 'h',
        modified_time: '2026-09-20T00:00:00Z',
        acl: {
          visibility: 'restricted',
          source: 'sharepoint',
          site_id: 'site-a',
        },
      },
    },
  ];
  const w = world({ tools: {}, indexed });
  const fetched = [];
  const r = await runConnector({
    name: 'sharepoint',
    collection: 'sharepoint',
    ragUrl: 'http://rag',
    env: { ...ENV, RAG_RECONCILE: 'false' },
    fetchImpl: w.fetchImpl,
    listItems: async () => ({
      items: [
        {
          key: 'I1',
          name: 'Site/file.txt',
          modifiedAt: '2026-09-20T00:00:00Z',
          acl: {
            visibility: 'restricted',
            source: 'sharepoint',
            site_id: 'site-b',
          },
        },
      ],
    }),
    fetchDocument: async (item) => {
      fetched.push(item.key);
      return { text: 'should not download when only the ACL changed. '.repeat(8) };
    },
  });
  assert.deepStrictEqual(fetched, []);
  assert.deepStrictEqual(w.calls.ingest, []);
  assert.strictEqual(w.calls.acl.length, 1);
  assert.strictEqual(w.calls.acl[0].body.acl.site_id, 'site-b');
  assert.strictEqual(r.indexed, 1);

  const failed = world({ tools: {}, indexed });
  const fetchImpl = async (url, opts = {}) => {
    if (String(url).endsWith('/acl') && opts.method === 'PATCH')
      return { ok: false, status: 503, text: async () => 'unavailable' };
    return failed.fetchImpl(url, opts);
  };
  const err = await runConnector({
    name: 'sharepoint',
    collection: 'sharepoint',
    ragUrl: 'http://rag',
    env: { ...ENV, RAG_RECONCILE: 'false' },
    fetchImpl,
    listItems: async () => ({
      items: [
        {
          key: 'I1',
          name: 'Site/file.txt',
          modifiedAt: '2026-09-20T00:00:00Z',
          acl: {
            visibility: 'restricted',
            source: 'sharepoint',
            site_id: 'site-b',
          },
        },
      ],
    }),
    fetchDocument: async () => {
      throw new Error('ACL-only update must not download');
    },
  });
  assert.strictEqual(err.skip_reasons.acl_update_failed, 1);
  assert.strictEqual(err.error, 'acl update failed');
});

test('connector: RAG_EXCLUDE_PATH_REGEX skips (and reconciles away) matching paths; RAG_MAX_DOC_CHUNKS skips giant documents', async () => {
  process.env.RAG_API_TOKEN = 'tok';
  const { runConnector, excludePathRe } = require('../src/sources/connector');
  assert.strictEqual(excludePathRe({}), null);
  const w = world({ tools: {} });
  const fetched = [];
  const r = await runConnector({
    name: 'sharepoint',
    collection: 'sharepoint',
    ragUrl: 'http://rag',
    fetchImpl: w.fetchImpl,
    env: {
      ...ENV,
      RAG_EXCLUDE_PATH_REGEX: '^Company/Documents/_Archive/',
      RAG_MAX_DOC_CHUNKS: '3',
    },
    listItems: async () => ({
      items: [
        {
          key: 'A',
          name: 'Company/Documents/_Archive/Books/stats.pdf',
          title: 'stats',
          modifiedAt: '2026-09-20T00:00:00Z',
          meta: {},
        },
        {
          key: 'B',
          name: 'Company/Documents/big.txt',
          title: 'big',
          modifiedAt: '2026-09-20T00:00:00Z',
          meta: {},
        },
      ],
    }),
    fetchDocument: async (item) => {
      fetched.push(item.key);
      return {
        // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
        text: Array.from({ length: 40 }, (_, i) => `Paragraph ${i}. ` + 'word '.repeat(400)).join(
          '\n\n',
        ),
      };
    },
  });
  assert.strictEqual(r.skip_reasons.excluded_path, 1);
  assert.strictEqual(r.skip_reasons.too_long, 1);
  assert.deepStrictEqual(fetched, ['B'], 'an excluded path is never downloaded');
  assert.strictEqual(r.indexed, 0);
});

test('mcp: an SSE data line with a U+2028 inside a JSON string still parses (a SharePoint file name)', () => {
  const { parseRpcBody } = require('../src/mcp');
  const body = JSON.stringify({
    jsonrpc: '2.0',
    id: 1,
    result: { content: [{ type: 'text', text: '• Clean\u2028Energy.pdf (file) id=X' }] },
  });
  const msg = parseRpcBody(`event: message\ndata: ${body}\n\n`, 'text/event-stream');
  // biome-ignore lint/complexity/useOptionalChain: rewrite can change short-circuit behavior
  assert.ok(msg && msg.result, 'the reply is not dropped');
  assert.ok(msg.result.content[0].text.includes('Clean\u2028Energy'));
});

for (const [kind, extension] of [
  ['spreadsheet', 'xlsx'],
  ['presentation', 'pptx'],
]) {
  test(`gdrive: native ${kind} without a filename extension is exported and parsed`, async () => {
    process.env.RAG_API_TOKEN = 'tok';
    const parser = require('../src/parse');
    parser._resetForTests();
    const w = world({
      tools: {
        gdrive: {
          gdrive_status: { call: () => JSON.stringify({ configured: true, folderIds: ['ROOT'] }) },
          gdrive_list_folder: {
            call: () =>
              JSON.stringify({
                files: [
                  {
                    id: 'NATIVE',
                    name: 'Quarterly review',
                    mimeType: `application/vnd.google-apps.${kind}`,
                  },
                ],
              }),
          },
          gdrive_get_doc: {
            call: () => {
              throw new Error('native Office exports must not use the text-only tool');
            },
          },
          gdrive_download_file: {
            call: () =>
              JSON.stringify({
                name: `Quarterly review.${extension}`,
                base64: Buffer.from('native export').toString('base64'),
              }),
          },
        },
      },
    });
    const fetchImpl = async (url, opts) => {
      if (url === 'http://parse/healthz') return { ok: true, json: async () => ({ ok: true }) };
      if (url === 'http://parse/convert') {
        assert.strictEqual(opts.headers['X-File-Name'], `Quarterly review.${extension}`);
        return {
          ok: true,
          json: async () => ({
            markdown: 'Quarterly revenue and operating cost review. '.repeat(8),
            method: 'docling',
          }),
        };
      }
      return w.fetchImpl(url, opts);
    };
    try {
      const result = await gdrive.run({
        ragUrl: 'http://rag',
        env: { ...ENV, PARSE_URL: 'http://parse' },
        fetchImpl,
      });
      assert.strictEqual(result.indexed, 1);
      assert.strictEqual(w.calls.ingest[0].source, 'gdrive://NATIVE');
      assert.strictEqual(w.calls.ingest[0].metadata.format, `${extension}:docling`);
    } finally {
      parser._resetForTests();
    }
  });
}

test('gdrive: download caps are expected skips, while permission errors remain source failures', async () => {
  process.env.RAG_API_TOKEN = 'tok';
  const downloads = [];
  const tools = {
    gdrive: {
      gdrive_status: { call: () => JSON.stringify({ configured: true, folderIds: ['ROOT'] }) },
      gdrive_list_folder: {
        call: () =>
          JSON.stringify({
            files: [
              { id: 'BIG', name: 'big.pdf', size: 60 * 1024 * 1024 },
              { id: 'CAP', name: 'cap.pdf' },
              { id: 'DENIED', name: 'denied.pdf' },
            ],
          }),
      },
      gdrive_download_file: {
        call: (a) => {
          downloads.push(a.fileId);
          return {
            isError: true,
            text:
              a.fileId === 'CAP'
                ? 'downloaded file size 30000000 exceeds GDRIVE_MAX_DOWNLOAD_BYTES (26214400)'
                : 'Drive GET HTTP 403',
          };
        },
      },
    },
  };
  const w = world({ tools });
  const result = await gdrive.run({ ragUrl: 'http://rag', env: ENV, fetchImpl: w.fetchImpl });
  assert.deepStrictEqual(downloads.sort(), ['CAP', 'DENIED']);
  assert.strictEqual(result.skip_reasons.over_size, 2);
  assert.strictEqual(result.skip_reasons.tool_error, 1);
  assert.strictEqual(result.error, 'document read failed');
});

test('gdrive: transient reads retry with a bound, authorization failures do not retry', async () => {
  const waits = [];
  let calls = 0;
  const client = {
    callText: async () => {
      if (++calls < 3) throw new Error('fetch failed');
      return 'ok';
    },
  };
  assert.strictEqual(
    await gdrive.readTool(client, 'gdrive', 'gdrive_download_file', {}, async (ms) =>
      waits.push(ms),
    ),
    'ok',
  );
  assert.deepStrictEqual(waits, [500, 1000]);
  calls = 0;
  await assert.rejects(
    gdrive.readTool(
      {
        callText: async () => {
          calls++;
          throw new Error('fetch failed');
        },
      },
      'gdrive',
      'gdrive_list_folder',
      {},
      async () => {},
    ),
    /fetch failed/,
  );
  assert.strictEqual(calls, 5);
  calls = 0;
  await assert.rejects(
    gdrive.readTool(
      {
        callText: async () => {
          calls++;
          throw Object.assign(new Error('HTTP 403'), { toolError: true });
        },
      },
      'gdrive',
      'gdrive_get_doc',
      {},
      async () => {},
    ),
    /403/,
  );
  assert.strictEqual(calls, 1);
});
