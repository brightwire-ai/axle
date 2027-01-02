import assert from 'node:assert/strict';
import { test } from 'node:test';
import { allowedPath, ControlApiProxy, isLoopback } from '../src/controlproxy.js';

const SLUG = 'canary';
const RES = ['runners', 'reviews', 'requests', 'spend'];

test('allowedPath: only this tenant, only allowlisted resources, no traversal', () => {
  assert.ok(allowedPath('/api/tenants/canary/runners', SLUG, RES));
  assert.ok(allowedPath('/api/tenants/canary/reviews/abc-123/diff', SLUG, RES));
  assert.ok(allowedPath('/api/tenants/canary/requests', SLUG, RES));
  assert.ok(
    allowedPath('/api/tenants/canary/spend', SLUG, RES),
    'tenant window spend (plan C23) through the proxy',
  );
  assert.ok(allowedPath('/api/tenants/canary/pods/gateway/logs', SLUG, ['pods']));
  assert.ok(allowedPath('/api/tenants/canary/events', SLUG, ['events']));
  assert.ok(allowedPath('/api/tenants/canary/directives/abc', SLUG, ['directives']));
  assert.ok(allowedPath('/api/tenants/canary/applications', SLUG, ['applications']));
  assert.ok(!allowedPath('/api/tenants/other/spend', SLUG, RES), "another tenant's spend never");
  assert.ok(
    !allowedPath('/api/tenants/canary/spend', SLUG, ['runners']),
    'not without the allowlist entry',
  );
  assert.ok(!allowedPath('/api/tenants/other/runners', SLUG, RES), 'another tenant');
  assert.ok(!allowedPath('/api/tenants/canary/tokens', SLUG, RES), 'tokens never');
  assert.ok(!allowedPath('/api/tenants/canary/breakglass', SLUG, RES));
  assert.ok(!allowedPath('/api/runners', SLUG, RES), 'hub-wide routes never');
  assert.ok(!allowedPath('/api/tenants/canary/runners/../tokens', SLUG, RES));
  assert.ok(!allowedPath('/api/tenants/canary//runners', SLUG, RES));
  assert.ok(!allowedPath('/api/tenants/canary/runners x', SLUG, RES));
  assert.ok(allowedPath('/api/tenants/canary/site-review', SLUG, ['site-review']));
  assert.ok(allowedPath('/api/tenants/canary/site-review/inventory', SLUG, ['site-review']));
  assert.ok(allowedPath('/api/tenants/canary/site-review/history', SLUG, ['site-review']));
  assert.ok(allowedPath('/api/tenants/canary/site-review/compare', SLUG, ['site-review']));
  assert.ok(
    !allowedPath('/api/tenants/canary/site-review', SLUG, RES),
    'not without the allowlist entry',
  );
  assert.ok(
    !allowedPath('/api/tenants/other/site-review', SLUG, ['site-review']),
    'another tenant',
  );
  assert.ok(allowedPath('/api/tenants/canary/source', SLUG, ['source']));
  assert.ok(
    !allowedPath('/api/tenants/canary/source', SLUG, RES),
    'source is not implied by the older resource list',
  );
  assert.ok(!allowedPath('/api/tenants/other/source', SLUG, ['source']), 'another tenant');
  assert.ok(allowedPath('/api/tenants/canary/site-render', SLUG, ['site-render']));
  assert.ok(
    !allowedPath('/api/tenants/canary/site-render', SLUG, RES),
    'site-render is not implied by the older resource list',
  );
  assert.ok(
    !allowedPath('/api/tenants/other/site-render', SLUG, ['site-render']),
    'another tenant',
  );
  assert.ok(allowedPath('/api/tenants/canary/render/diagram', SLUG, ['render']));
  assert.ok(
    allowedPath('/api/tenants/canary/render/html', SLUG, ['render']),
    'the sub-path restriction is enforced in the proxy handler, not here',
  );
  assert.ok(
    !allowedPath('/api/tenants/canary/render/diagram', SLUG, RES),
    'render is not implied by the older resource list',
  );
  assert.ok(!allowedPath('/api/tenants/other/render/diagram', SLUG, ['render']), 'another tenant');
  assert.ok(
    allowedPath('/api/tenants/canary/hub-issue', SLUG, ['hub-issue']),
    'spoke issue filing on the platform repo',
  );
  assert.ok(
    !allowedPath('/api/tenants/canary/hub-issue', SLUG, RES),
    'hub-issue is not implied by the older resource list',
  );
  assert.ok(!allowedPath('/api/tenants/other/hub-issue', SLUG, ['hub-issue']), 'another tenant');
  assert.ok(
    allowedPath('/api/tenants/canary/hub-repo/file', SLUG, ['hub-repo']),
    'platform repo reads',
  );
  assert.ok(
    !allowedPath('/api/tenants/canary/hub-repo/file', SLUG, RES),
    'hub-repo is not implied by the older resource list',
  );
  assert.ok(!allowedPath('/api/tenants/other/hub-repo/file', SLUG, ['hub-repo']), 'another tenant');
});

test('isLoopback accepts v4/v6 loopback only', () => {
  assert.ok(isLoopback('127.0.0.1'));
  assert.ok(isLoopback('::1'));
  assert.ok(isLoopback('::ffff:127.0.0.1'));
  assert.ok(!isLoopback('10.0.0.5'));
  assert.ok(!isLoopback(''));
});

function fakeReq({ method = 'GET', remote = '127.0.0.1', headers = {} } = {}) {
  return { method, socket: { remoteAddress: remote }, headers };
}

test('proxy forwards with the token and the sanitised persona; never echoes the token', async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    return { status: 201, text: async () => JSON.stringify({ id: 'r1', status: 'queued' }) };
  };
  const p = new ControlApiProxy({
    baseUrl: 'http://control-api:8080/',
    token: 'axt_canary_secret',
    slug: SLUG,
    fetchImpl,
  });
  const url = new URL('http://localhost/control-api/api/tenants/canary/runners?x=1');
  const readBody = async () => JSON.stringify({ title: 'wiki' });
  const out = await p.handle(
    fakeReq({ method: 'POST', headers: { 'x-axle-persona': 'Main' } }),
    url,
    readBody,
  );
  assert.equal(out.status, 201);
  assert.deepEqual(out.body, { id: 'r1', status: 'queued' });
  assert.equal(calls[0].url, 'http://control-api:8080/api/tenants/canary/runners?x=1');
  assert.equal(calls[0].init.headers.authorization, 'Bearer axt_canary_secret');
  assert.equal(calls[0].init.headers['x-axle-persona'], 'main');
  assert.equal(calls[0].init.headers['x-axle-actor'], undefined);
  assert.equal(calls[0].init.body, JSON.stringify({ title: 'wiki' }));
  assert.equal(JSON.stringify(out).includes('axt_canary_secret'), false);
  assert.equal(p.stats.forwarded, 1);
});

test('proxy forwards a Teams actor guid and drops a forged one and any signature', async () => {
  const calls = [];
  // biome-ignore lint/correctness/noUnusedFunctionParameters: parameter is part of the existing signature
  const fetchImpl = async (url, init) => {
    calls.push(init.headers);
    return { status: 201, text: async () => '{}' };
  };
  const p = new ControlApiProxy({
    baseUrl: 'http://control-api:8080',
    token: 't',
    slug: SLUG,
    fetchImpl,
  });
  const url = new URL('http://localhost/control-api/api/tenants/canary/runners');
  const headers = {
    'x-axle-actor': '00000000-0000-0000-0000-0000000000A1',
    'x-axle-actor-signature': 'a1.forged',
  };
  assert.equal(
    (await p.handle(fakeReq({ method: 'POST', headers }), url, async () => '{}')).status,
    201,
  );
  assert.equal(calls[0]['x-axle-actor'], '00000000-0000-0000-0000-0000000000a1');
  assert.equal(calls[0]['x-axle-actor-signature'], undefined);
  assert.equal(
    (
      await p.handle(
        fakeReq({ method: 'POST', headers: { 'x-axle-actor': 'cynthia' } }),
        url,
        async () => '{}',
      )
    ).status,
    201,
  );
  assert.equal(calls[1]['x-axle-actor'], undefined);
  const audit = 'Hub agent (Carlos) for Casey';
  assert.equal(
    (
      await p.handle(
        fakeReq({
          method: 'POST',
          headers: { 'x-axle-actor': 'Hub-Agent', 'x-axle-hub-agent-audit': audit },
        }),
        url,
        async () => '{}',
      )
    ).status,
    201,
  );
  assert.equal(calls[2]['x-axle-actor'], 'hub-agent');
  assert.equal(calls[2]['x-axle-hub-agent-audit'], audit);
  assert.equal(
    (
      await p.handle(
        fakeReq({
          method: 'POST',
          headers: { 'x-axle-actor': 'hub-agent-evil', 'x-axle-hub-agent-audit': audit },
        }),
        url,
        async () => '{}',
      )
    ).status,
    201,
  );
  assert.equal(calls[3]['x-axle-actor'], undefined);
  assert.equal(calls[3]['x-axle-hub-agent-audit'], undefined);
  assert.equal(
    (
      await p.handle(
        fakeReq({
          method: 'POST',
          headers: { 'x-axle-actor': 'hub-agent', 'x-axle-hub-agent-audit': 'forged' },
        }),
        url,
        async () => '{}',
      )
    ).status,
    201,
  );
  assert.equal(calls[4]['x-axle-actor'], 'hub-agent');
  assert.equal(calls[4]['x-axle-hub-agent-audit'], undefined);
});

test('proxy refuses non-loopback, other tenants, other methods, oversized bodies; 502 on upstream failure', async () => {
  let fetched = 0;
  const p = new ControlApiProxy({
    baseUrl: 'http://control-api:8080',
    token: 't',
    slug: SLUG,
    fetchImpl: async () => {
      fetched++;
      throw new Error('boom Bearer t');
    },
  });
  const ok = new URL('http://localhost/control-api/api/tenants/canary/reviews');
  assert.equal((await p.handle(fakeReq({ remote: '10.1.2.3' }), ok, async () => '')).status, 403);
  assert.equal((await p.handle(fakeReq({ method: 'DELETE' }), ok, async () => '')).status, 405);
  assert.equal(
    (
      await p.handle(
        fakeReq(),
        new URL('http://localhost/control-api/api/tenants/other/reviews'),
        async () => '',
      )
    ).status,
    403,
  );
  assert.equal(
    (
      await p.handle(
        fakeReq(),
        new URL('http://localhost/control-api/api/tenants/canary/tokens'),
        async () => '',
      )
    ).status,
    403,
  );
  assert.equal((await p.handle(fakeReq({ method: 'POST' }), ok, async () => null)).status, 413);
  assert.equal(fetched, 0, 'nothing reached upstream');
  const out = await p.handle(fakeReq(), ok, async () => '');
  assert.equal(out.status, 502);
  assert.equal(out.body.error.includes('Bearer t'), false, 'token redacted from upstream error');
  assert.equal(p.stats.refused, 5);
});

test('site-review is GET only for this tenant, including the default allowlist', async () => {
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(url);
    return {
      status: 200,
      text: async () =>
        JSON.stringify({
          slug: SLUG,
          dev: { manifest: { failed: { reason: 'astro build exited 1' } } },
        }),
    };
  };
  const p = new ControlApiProxy({
    baseUrl: 'http://control-api:8080',
    token: 't',
    slug: SLUG,
    fetchImpl,
  });
  assert.ok(p.resources.includes('site-review'));
  const get = await p.handle(
    fakeReq(),
    new URL('http://localhost/control-api/api/tenants/canary/site-review/inventory'),
    async () => '',
  );
  assert.equal(get.status, 200);
  assert.equal(calls[0], 'http://control-api:8080/api/tenants/canary/site-review/inventory');
  const post = await p.handle(
    fakeReq({ method: 'POST' }),
    new URL('http://localhost/control-api/api/tenants/canary/site-review'),
    async () => '{}',
  );
  assert.equal(post.status, 403);
  assert.match(post.body.error, /read-only/);
  assert.equal(calls.length, 1, 'POST did not reach upstream');
  const other = await p.handle(
    fakeReq(),
    new URL('http://localhost/control-api/api/tenants/other/site-review'),
    async () => '',
  );
  assert.equal(other.status, 403);
});

test('site-promote is POST with a 40-character preview sha only (pull request, no merge); the default allowlist carries it', async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, body: init.body });
    return {
      status: 200,
      text: async () => JSON.stringify({ action: 'pr', merged: false, publish: 'not filed' }),
    };
  };
  const p = new ControlApiProxy({
    baseUrl: 'http://control-api:8080',
    token: 't',
    slug: SLUG,
    fetchImpl,
  });
  assert.ok(p.resources.includes('site-promote'));
  const url = new URL('http://localhost/control-api/api/tenants/canary/site-promote');
  const sha = '94450e34da6e6f26b39bd5b604297e10b6ba094a';
  const ok = await p.handle(fakeReq({ method: 'POST' }), url, async () => JSON.stringify({ sha }));
  assert.equal(ok.status, 200);
  assert.equal(calls[0].url, 'http://control-api:8080/api/tenants/canary/site-promote');
  assert.equal(JSON.parse(calls[0].body).sha, sha);
  for (const body of [
    '',
    '{}',
    JSON.stringify({ sha: '94450e34' }),
    JSON.stringify({ sha, merge: true }),
    'not json',
    JSON.stringify([sha]),
  ]) {
    const out = await p.handle(fakeReq({ method: 'POST' }), url, async () => body);
    assert.equal(out.status, 400, body);
    assert.match(out.body.error, /sha/);
  }
  const get = await p.handle(fakeReq(), url, async () => '');
  assert.equal(get.status, 405);
  assert.equal(calls.length, 1, 'only the sha body reached upstream');
});

test('source is GET only for this tenant, including the default allowlist', async () => {
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(url);
    return {
      status: 200,
      text: async () =>
        JSON.stringify({
          repo: 'your-org/content-repo',
          ref: 'main',
          sha: 'a'.repeat(40),
          path: 'site/pages/index.astro',
          content: 'page',
        }),
    };
  };
  const p = new ControlApiProxy({
    baseUrl: 'http://control-api:8080',
    token: 't',
    slug: SLUG,
    fetchImpl,
  });
  assert.ok(p.resources.includes('source'));
  const url = new URL(
    'http://localhost/control-api/api/tenants/canary/source?path=site%2Fpages%2Findex.astro',
  );
  const get = await p.handle(fakeReq(), url, async () => '');
  assert.equal(get.status, 200);
  assert.equal(get.body.content, 'page');
  assert.equal(
    calls[0],
    'http://control-api:8080/api/tenants/canary/source?path=site%2Fpages%2Findex.astro',
  );
  const post = await p.handle(
    fakeReq({ method: 'POST' }),
    new URL('http://localhost/control-api/api/tenants/canary/source'),
    async () => '{}',
  );
  assert.equal(post.status, 403);
  assert.match(post.body.error, /read-only/);
  assert.equal(calls.length, 1, 'POST did not reach upstream');
});

test('site-render is GET only for this tenant, including the default allowlist', async () => {
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(url);
    return {
      status: 200,
      text: async () =>
        JSON.stringify({ slug: SLUG, image: { mimeType: 'image/png', base64: 'UE5H' }, path: '/' }),
    };
  };
  const p = new ControlApiProxy({
    baseUrl: 'http://control-api:8080',
    token: 't',
    slug: SLUG,
    fetchImpl,
  });
  assert.ok(p.resources.includes('site-render'));
  const url = new URL(
    'http://localhost/control-api/api/tenants/canary/site-render?env=dev&path=%2F&width=1280',
  );
  const get = await p.handle(
    fakeReq({ headers: { 'x-axle-persona': 'quinton-quality' } }),
    url,
    async () => '',
  );
  assert.equal(get.status, 200);
  assert.equal(get.body.image.base64, 'UE5H');
  assert.equal(
    calls[0],
    'http://control-api:8080/api/tenants/canary/site-render?env=dev&path=%2F&width=1280',
  );
  const post = await p.handle(
    fakeReq({ method: 'POST' }),
    new URL('http://localhost/control-api/api/tenants/canary/site-render'),
    async () => '{}',
  );
  assert.equal(post.status, 403);
  assert.match(post.body.error, /read-only/);
  assert.equal(calls.length, 1, 'POST did not reach upstream');
  const other = await p.handle(
    fakeReq(),
    new URL('http://localhost/control-api/api/tenants/other/site-render'),
    async () => '',
  );
  assert.equal(other.status, 403);
  const omitted = new ControlApiProxy({
    baseUrl: 'http://control-api:8080',
    token: 't',
    slug: SLUG,
    resources: ['runners', 'reviews', 'requests', 'spend', 'site-review'],
    fetchImpl,
  });
  const refused = await omitted.handle(fakeReq(), url, async () => '');
  assert.equal(refused.status, 403);
  assert.match(refused.body.error, /not this tenant's/);
  assert.equal(
    calls.length,
    1,
    'an explicit list that omits site-render does not forward it; config.js appends it',
  );
});

test("hub-issue POST files one platform issue and GET reads this spoke's filings; the default allowlist carries it", async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, method: init.method, body: init.body });
    return {
      status: 201,
      text: async () =>
        JSON.stringify({ repo: 'brightwire-ai/axle', number: 1439, labels: ['from:canary'] }),
    };
  };
  const p = new ControlApiProxy({
    baseUrl: 'http://control-api:8080',
    token: 't',
    slug: SLUG,
    fetchImpl,
  });
  assert.ok(p.resources.includes('hub-issue'));
  const url = new URL('http://localhost/control-api/api/tenants/canary/hub-issue');
  const post = await p.handle(
    fakeReq({ method: 'POST', headers: { 'x-axle-persona': 'main' } }),
    url,
    async () => JSON.stringify({ title: 'Runner briefs stall', body: 'What happened.' }),
  );
  assert.equal(post.status, 201);
  assert.equal(calls[0].url, 'http://control-api:8080/api/tenants/canary/hub-issue');
  assert.equal(calls[0].method, 'POST');
  assert.deepEqual(JSON.parse(calls[0].body), {
    title: 'Runner briefs stall',
    body: 'What happened.',
  });
  const get = await p.handle(fakeReq(), url, async () => '');
  assert.equal(get.status, 201);
  assert.equal(calls[1].method, 'GET');
  const other = await p.handle(
    fakeReq(),
    new URL('http://localhost/control-api/api/tenants/other/hub-issue'),
    async () => '',
  );
  assert.equal(other.status, 403);
});

test('hub-repo GET reads the platform repo and POST is refused; the default allowlist carries it', async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, method: init.method });
    return {
      status: 200,
      text: async () =>
        JSON.stringify({ repo: 'brightwire-ai/axle', path: 'README.md', text: 'hi' }),
    };
  };
  const p = new ControlApiProxy({
    baseUrl: 'http://control-api:8080',
    token: 't',
    slug: SLUG,
    fetchImpl,
  });
  assert.ok(p.resources.includes('hub-repo'));
  assert.ok(p.resources.includes('web'));
  const url = new URL(
    'http://localhost/control-api/api/tenants/canary/hub-repo/file?path=README.md',
  );
  const get = await p.handle(fakeReq(), url, async () => '');
  assert.equal(get.status, 200);
  assert.equal(
    calls[0].url,
    'http://control-api:8080/api/tenants/canary/hub-repo/file?path=README.md',
  );
  assert.equal(calls[0].method, 'GET');
  const post = await p.handle(fakeReq({ method: 'POST' }), url, async () => '{}');
  assert.equal(post.status, 403);
  assert.match(post.body.error, /pushes, branch and ref writes/);
  assert.equal(calls.length, 1, 'POST did not reach upstream');
});

test('hub-repo forwards only comment and label writes', async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, method: init.method, body: init.body });
    return { status: 200, text: async () => JSON.stringify({ ok: true }) };
  };
  const p = new ControlApiProxy({
    baseUrl: 'http://control-api:8080',
    token: 't',
    slug: SLUG,
    fetchImpl,
  });
  const allow = [
    ['POST', '/api/tenants/canary/hub-repo/issues/2285/comments'],
    ['PATCH', '/api/tenants/canary/hub-repo/comments/9001'],
    ['DELETE', '/api/tenants/canary/hub-repo/comments/9001'],
    ['POST', '/api/tenants/canary/hub-repo/issues/2285/labels'],
  ];
  for (const [method, path] of allow) {
    const res = await p.handle(
      fakeReq({ method }),
      new URL(`http://localhost/control-api${path}`),
      async () => (method === 'PATCH' ? '{"body":"updated"}' : '{"add":["bug"]}'),
    );
    assert.equal(res.status, 200, `${method} ${path}`);
  }
  assert.equal(calls[0].body, '{"add":["bug"]}');
  assert.equal(calls[1].method, 'PATCH');
  assert.equal(calls[1].body, '{"body":"updated"}');
  assert.equal(calls[2].body, undefined);
  assert.deepEqual(
    calls.map((c) => c.method),
    ['POST', 'PATCH', 'DELETE', 'POST'],
  );
  const refused = [
    ['POST', '/api/tenants/canary/hub-repo/pulls/2285'],
    ['PATCH', '/api/tenants/canary/hub-repo/pulls/2285'],
    ['POST', '/api/tenants/canary/hub-repo/pulls/2285/merge'],
    ['POST', '/api/tenants/canary/hub-repo/pulls/2285/reviews'],
    ['POST', '/api/tenants/canary/hub-repo/git/refs'],
    ['DELETE', '/api/tenants/canary/hub-repo/file'],
    ['POST', '/api/tenants/canary/hub-repo/issues/2285/comments/extra'],
    ['PATCH', '/api/tenants/canary/hub-repo/issues/42'],
  ];
  for (const [method, path] of refused) {
    const res = await p.handle(
      fakeReq({ method }),
      new URL(`http://localhost/control-api${path}`),
      async () => '{}',
    );
    assert.equal(res.status, 403, `${method} ${path}`);
    assert.match(res.body.error, /stay refused/);
  }
  assert.equal(calls.length, allow.length, 'refused writes did not reach upstream');
  const other = await p.handle(
    fakeReq({ method: 'PATCH' }),
    new URL('http://localhost/control-api/api/tenants/canary/requests'),
    async () => '{}',
  );
  assert.equal(other.status, 405);
});

test('pulls resource is GET-only for read-only PR evidence lookup (#2606)', async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, method: init.method });
    return { status: 200, text: async () => '{"ok":true}' };
  };
  const p = new ControlApiProxy({
    baseUrl: 'http://control-api:8080',
    token: 't',
    slug: SLUG,
    fetchImpl,
  });
  assert.ok(p.resources.includes('pulls'), 'pulls is on the default allowlist');
  for (const path of [
    '/api/tenants/canary/pulls/42?repo=example-org/alpha-app',
    '/api/tenants/canary/pulls/42/diff?repo=example-org/alpha-app&page=1',
    '/api/tenants/canary/pulls/42/files?repo=example-org/alpha-app&patchOffset=0',
    '/api/tenants/canary/pulls/42/checks?repo=example-org/alpha-app',
  ]) {
    const res = await p.handle(
      fakeReq({ method: 'GET' }),
      new URL(`http://localhost/control-api${path}`),
      async () => '',
    );
    assert.equal(res.status, 200, path);
  }
  const postRes = await p.handle(
    fakeReq({ method: 'POST' }),
    new URL('http://localhost/control-api/api/tenants/canary/pulls/42'),
    async () => '{}',
  );
  assert.equal(postRes.status, 403);
  assert.equal(calls.length, 4);
});

test('specialists POST is forwarded for this tenant; the control API checks persona main', async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, method: init.method, persona: init.headers['x-axle-persona'] });
    return { status: 201, text: async () => JSON.stringify({ id: 'marketing', status: 'active' }) };
  };
  const p = new ControlApiProxy({
    baseUrl: 'http://control-api:8080',
    token: 't',
    slug: SLUG,
    fetchImpl,
  });
  assert.ok(p.resources.includes('specialists'));
  const post = await p.handle(
    fakeReq({ method: 'POST', headers: { 'x-axle-persona': 'main' } }),
    new URL('http://localhost/control-api/api/tenants/canary/specialists'),
    async () => '{"id":"marketing"}',
  );
  assert.equal(post.status, 201);
  assert.equal(calls[0].method, 'POST');
  assert.equal(calls[0].persona, 'main');
  assert.equal(calls[0].url, 'http://control-api:8080/api/tenants/canary/specialists');
});

test('render is POST-only render/diagram for this tenant; html and other render paths 403; GET 405; body cap unchanged', async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    return {
      status: 200,
      text: async () => JSON.stringify({ kind: 'diagram', format: 'png', artifact: 'UE5H' }),
    };
  };
  const p = new ControlApiProxy({
    baseUrl: 'http://control-api:8080',
    token: 't',
    slug: SLUG,
    fetchImpl,
  });
  assert.ok(p.resources.includes('render'), 'render is on the default allowlist');
  const post = await p.handle(
    fakeReq({ method: 'POST', headers: { 'x-axle-persona': 'main' } }),
    new URL('http://localhost/control-api/api/tenants/canary/render/diagram'),
    async () => '{"source":"flowchart LR\\n  A-->B"}',
  );
  assert.equal(post.status, 200);
  assert.equal(post.body.kind, 'diagram');
  // Joined so generic-api-key does not read `control-api:` plus this path as a token.
  assert.equal(calls[0].url, 'http://control-api:8080' + '/api/tenants/canary/render/diagram');
  assert.equal(calls[0].init.method, 'POST');
  assert.equal(calls[0].init.headers['x-axle-persona'], 'main');
  assert.equal(calls[0].init.body, '{"source":"flowchart LR\\n  A-->B"}');
  const get = await p.handle(
    fakeReq(),
    new URL('http://localhost/control-api/api/tenants/canary/render/diagram'),
    async () => '',
  );
  assert.equal(get.status, 405);
  assert.match(get.body.error, /POST only/);
  const html = await p.handle(
    fakeReq({ method: 'POST' }),
    new URL('http://localhost/control-api/api/tenants/canary/render/html'),
    async () => '{}',
  );
  assert.equal(html.status, 403, 'render/html never through the spoke proxy (decision D-B)');
  assert.match(html.body.error, /render\/diagram/);
  const other = await p.handle(
    fakeReq({ method: 'POST' }),
    new URL('http://localhost/control-api/api/tenants/canary/render/svg'),
    async () => '{}',
  );
  assert.equal(other.status, 403);
  const sub = await p.handle(
    fakeReq({ method: 'POST' }),
    new URL('http://localhost/control-api/api/tenants/canary/render/diagram/extra'),
    async () => '{}',
  );
  assert.equal(sub.status, 403, 'no deeper render path either');
  const otherSlug = await p.handle(
    fakeReq({ method: 'POST' }),
    new URL('http://localhost/control-api/api/tenants/other/render/diagram'),
    async () => '{}',
  );
  assert.equal(otherSlug.status, 403, 'another tenant');
  assert.equal(calls.length, 1, 'only the POST diagram reached upstream');
  assert.equal(
    (
      await p.handle(
        fakeReq({ method: 'POST' }),
        new URL('http://localhost/control-api/api/tenants/canary/render/diagram'),
        async () => null,
      )
    ).status,
    413,
    'body cap unchanged',
  );
  assert.equal(calls.length, 1, 'the oversized body did not reach upstream either');
});

test('proxy disabled without a token', async () => {
  const p = new ControlApiProxy({ baseUrl: 'http://x', token: '', slug: SLUG });
  assert.equal(p.enabled, false);
  assert.equal(
    (
      await p.handle(
        fakeReq(),
        new URL('http://localhost/control-api/api/tenants/canary/runners'),
        async () => '',
      )
    ).status,
    503,
  );
});

const CARD_BODY = JSON.stringify({ card: 'https://boards.example.test/cards/15' });

function recordingProxy({ issueStatus = 201, dispatchGrants, resources } = {}) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, headers: init.headers, body: init.body });
    const issuing = String(url).endsWith('/dispatch-grants');
    return {
      status: issuing ? issueStatus : 201,
      ok: issuing ? issueStatus >= 200 && issueStatus < 300 : true,
      text: async () => (issuing ? JSON.stringify({ ok: true }) : JSON.stringify({ id: 'r1' })),
    };
  };
  const proxy = new ControlApiProxy({
    baseUrl: 'http://control-api:8080',
    token: 't',
    slug: SLUG,
    fetchImpl,
    ...(dispatchGrants === undefined ? {} : { dispatchGrants }),
    ...(resources === undefined ? {} : { resources }),
  });
  return { proxy, calls };
}

test('a persona header alone does not mint a dispatch grant', async () => {
  const { proxy, calls } = recordingProxy();
  const out = await proxy.handle(
    fakeReq({
      method: 'POST',
      headers: { 'x-axle-persona': 'other-persona', 'x-axle-dispatch-grant': 'client-supplied' },
    }),
    new URL('http://localhost/control-api/api/tenants/canary/runners'),
    async () => CARD_BODY,
  );
  assert.equal(out.status, 201);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'http://control-api:8080/api/tenants/canary/runners');
  assert.equal(calls[0].headers['x-axle-persona'], 'other-persona');
  assert.equal(calls[0].headers['x-axle-agent'], undefined);
  assert.equal(calls[0].headers['x-axle-dispatch-grant'], undefined);
});

test('the session persona is issued before the card dispatch is forwarded', async () => {
  const { proxy, calls } = recordingProxy();
  const out = await proxy.handle(
    fakeReq({
      method: 'POST',
      headers: { 'x-axle-persona': 'other-persona', 'x-axle-agent': 'Requester-Persona' },
    }),
    new URL('http://localhost/control-api/api/tenants/canary/runners'),
    async () => CARD_BODY,
  );
  assert.equal(out.status, 201);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].url, 'http://control-api:8080/api/tenants/canary/dispatch-grants');
  assert.equal(calls[0].headers['x-axle-agent'], 'requester-persona');
  assert.equal(calls[0].headers['x-axle-persona'], undefined);
  assert.deepEqual(JSON.parse(calls[0].body), { cardId: '15' });
  assert.equal(calls[1].url, 'http://control-api:8080/api/tenants/canary/runners');
  assert.equal(calls[1].headers['x-axle-agent'], 'requester-persona');
  assert.equal(calls[1].headers['x-axle-persona'], 'other-persona');
  assert.equal(calls[1].body, CARD_BODY);

  const refused = recordingProxy({ issueStatus: 403 });
  const denied = await refused.proxy.handle(
    fakeReq({ method: 'POST', headers: { 'x-axle-agent': 'requester-persona' } }),
    new URL('http://localhost/control-api/api/tenants/canary/runners'),
    async () => CARD_BODY,
  );
  assert.equal(denied.status, 403);
  assert.equal(refused.calls.length, 1);
  assert.equal(refused.calls[0].url.endsWith('/dispatch-grants'), true);
});

test('malformed or incomplete x-axle-dispatch-* headers are rejected with 400 instead of dropped', async () => {
  const { proxy, calls } = recordingProxy();
  const cases = [
    { 'x-axle-dispatch-acknowledged': 'maybe' },
    { 'x-axle-dispatch-runner-id': 'bad runner id' },
    { 'x-axle-dispatch-transport': 'timeout' },
    { 'x-axle-dispatch-acknowledged': 'true', 'x-axle-dispatch-runner-id': 'has space' },
    { 'x-axle-dispatch-acknowledged': 'false', 'x-axle-dispatch-transport': 'bad/transport!' },
    { 'x-axle-dispatch-id': 'bad id' },
  ];
  for (const extra of cases) {
    const out = await proxy.handle(
      fakeReq({ method: 'POST', headers: extra }),
      new URL('http://localhost/control-api/api/tenants/canary/runners'),
      async () => CARD_BODY,
    );
    assert.equal(out.status, 400, JSON.stringify(extra));
  }
  assert.equal(calls.length, 0, 'no malformed reconciliation request is forwarded');

  // A lone valid x-axle-dispatch-id correlation header is forwarded without fabricating acknowledged.
  const corr = await proxy.handle(
    fakeReq({ method: 'POST', headers: { 'x-axle-dispatch-id': 'disp-123' } }),
    new URL('http://localhost/control-api/api/tenants/canary/runners'),
    async () => CARD_BODY,
  );
  assert.equal(corr.status, 201);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].headers['x-axle-dispatch-id'], 'disp-123');
  assert.equal(calls[0].headers['x-axle-dispatch-acknowledged'], undefined);

  // Valid reconciliation headers are forwarded verbatim.
  const ok = await proxy.handle(
    fakeReq({
      method: 'POST',
      headers: {
        'x-axle-dispatch-acknowledged': 'TRUE',
        'x-axle-dispatch-runner-id': 'runner-abc',
        'x-axle-dispatch-transport': 'response',
        'x-axle-dispatch-id': 'disp-456',
      },
    }),
    new URL('http://localhost/control-api/api/tenants/canary/runners'),
    async () => CARD_BODY,
  );
  assert.equal(ok.status, 201);
  assert.equal(calls[1].headers['x-axle-dispatch-acknowledged'], 'true');
  assert.equal(calls[1].headers['x-axle-dispatch-runner-id'], 'runner-abc');
  assert.equal(calls[1].headers['x-axle-dispatch-transport'], 'response');
  assert.equal(calls[1].headers['x-axle-dispatch-id'], 'disp-456');
});

test('a card dispatch forwards a plugin turn binding and drops a malformed one', async () => {
  const turn =
    'v1;via=channel;persona=main;turn=t1;msg=m1;exp=1800000000000;session=agent:main:msteams:thread-1';
  const { proxy, calls } = recordingProxy();
  const out = await proxy.handle(
    fakeReq({
      method: 'POST',
      headers: { 'x-axle-agent': 'main', 'x-axle-turn': turn },
    }),
    new URL('http://localhost/control-api/api/tenants/canary/runners'),
    async () => CARD_BODY,
  );
  assert.equal(out.status, 201);
  const runners = calls.find((c) => c.url.endsWith('/runners'));
  assert.equal(runners.headers['x-axle-turn'], turn);

  const bad = recordingProxy();
  await bad.proxy.handle(
    fakeReq({
      method: 'POST',
      headers: { 'x-axle-agent': 'main', 'x-axle-turn': 'v1;session=agent:main:msteams:thread 1' },
    }),
    new URL('http://localhost/control-api/api/tenants/canary/runners'),
    async () => CARD_BODY,
  );
  const forwarded = bad.calls.find((c) => c.url.endsWith('/runners'));
  assert.equal(forwarded.headers['x-axle-turn'], undefined);
});

test('with dispatch grants off (exec profile) a stamped agent header mints nothing', async () => {
  // An exec'd process in the gateway container can reach this port without the plugin and set
  // any x-axle-agent. With grants off the post is forwarded unadmitted, so the Control API's
  // persona-only read finds no grant and refuses (fails closed).
  const { proxy, calls } = recordingProxy({ dispatchGrants: false });
  const out = await proxy.handle(
    fakeReq({ method: 'POST', headers: { 'x-axle-agent': 'other-persona' } }),
    new URL('http://localhost/control-api/api/tenants/canary/runners'),
    async () => CARD_BODY,
  );
  assert.equal(out.status, 201);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'http://control-api:8080/api/tenants/canary/runners');
  assert.equal(
    calls.some((c) => String(c.url).endsWith('/dispatch-grants')),
    false,
  );
});

test('dispatch-grants is never forwarded, even when a fleet allowlists it', async () => {
  const { proxy, calls } = recordingProxy({ resources: ['runners', 'dispatch-grants'] });
  const out = await proxy.handle(
    fakeReq({ method: 'POST', headers: { 'x-axle-agent': 'requester-persona' } }),
    new URL('http://localhost/control-api/api/tenants/canary/dispatch-grants'),
    async () => JSON.stringify({ cardId: '15' }),
  );
  assert.equal(out.status, 403);
  assert.equal(calls.length, 0);
});

test('builds forwards refusals, artefacts, check routes, and GET acceptance while failing closed on POST accept and unknown subpaths', async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    return {
      status: init.method === 'POST' ? 201 : 200,
      text: async () => JSON.stringify({ ok: true }),
    };
  };
  const p = new ControlApiProxy({
    baseUrl: 'http://control-api:8080',
    token: 't',
    slug: SLUG,
    fetchImpl,
  });
  assert.ok(p.resources.includes('builds'), 'builds is on the default allowlist');

  // Allowed F14 refusals (POST + GET with query)
  const postRefusal = await p.handle(
    fakeReq({ method: 'POST', headers: { 'x-axle-persona': 'main' } }),
    new URL('http://localhost/control-api/api/tenants/canary/builds/refusals'),
    async () =>
      JSON.stringify({
        missingCapability: 'stateful-db',
        summary: 'Needs persistent database',
      }),
  );
  assert.equal(postRefusal.status, 201);

  const getRefusals = await p.handle(
    fakeReq(),
    new URL('http://localhost/control-api/api/tenants/canary/builds/refusals?limit=20'),
    async () => '',
  );
  assert.equal(getRefusals.status, 200);

  // Allowed F13 artefacts (POST, GET list, GET one, POST check-all, POST one check)
  assert.equal(
    (
      await p.handle(
        fakeReq({ method: 'POST' }),
        new URL('http://localhost/control-api/api/tenants/canary/builds/artefacts'),
        async () => JSON.stringify({ target: 'dashboard', slug: 'ops' }),
      )
    ).status,
    201,
  );
  assert.equal(
    (
      await p.handle(
        fakeReq(),
        new URL('http://localhost/control-api/api/tenants/canary/builds/artefacts'),
        async () => '',
      )
    ).status,
    200,
  );
  assert.equal(
    (
      await p.handle(
        fakeReq(),
        new URL('http://localhost/control-api/api/tenants/canary/builds/artefacts/art-123'),
        async () => '',
      )
    ).status,
    200,
  );
  assert.equal(
    (
      await p.handle(
        fakeReq({ method: 'POST' }),
        new URL('http://localhost/control-api/api/tenants/canary/builds/artefacts/check-all'),
        async () => '{}',
      )
    ).status,
    201,
  );
  assert.equal(
    (
      await p.handle(
        fakeReq({ method: 'POST' }),
        new URL('http://localhost/control-api/api/tenants/canary/builds/artefacts/art-123/check'),
        async () => '{}',
      )
    ).status,
    201,
  );

  // Allowed L303 read-only acceptance status
  assert.equal(
    (
      await p.handle(
        fakeReq(),
        new URL(
          'http://localhost/control-api/api/tenants/canary/builds/build-abc/acceptance?currentCommitSha=abc123',
        ),
        async () => '',
      )
    ).status,
    200,
  );
  assert.equal(calls.length, 8);

  // Refused: human acceptance POST must never pass through the spoke proxy
  const spoofAccept = await p.handle(
    fakeReq({ method: 'POST' }),
    new URL('http://localhost/control-api/api/tenants/canary/builds/build-abc/accept'),
    async () => JSON.stringify({ commitSha: '0123456789abcdef0123456789abcdef01234567' }),
  );
  assert.equal(spoofAccept.status, 403);
  assert.match(spoofAccept.body.error, /human acceptance|builds/i);

  // Refused: POST to read-only acceptance, GET to POST-only check routes, DELETE, bare builds, unknown subpaths, other tenant
  assert.equal(
    (
      await p.handle(
        fakeReq({ method: 'POST' }),
        new URL('http://localhost/control-api/api/tenants/canary/builds/build-abc/acceptance'),
        async () => '{}',
      )
    ).status,
    405,
  );
  assert.equal(
    (
      await p.handle(
        fakeReq(),
        new URL('http://localhost/control-api/api/tenants/canary/builds/artefacts/check-all'),
        async () => '',
      )
    ).status,
    405,
  );
  assert.equal(
    (
      await p.handle(
        fakeReq(),
        new URL('http://localhost/control-api/api/tenants/canary/builds/artefacts/art-123/check'),
        async () => '',
      )
    ).status,
    405,
  );
  assert.equal(
    (
      await p.handle(
        fakeReq({ method: 'POST' }),
        new URL('http://localhost/control-api/api/tenants/canary/builds/artefacts/art-123'),
        async () => '{}',
      )
    ).status,
    405,
  );
  assert.equal(
    (
      await p.handle(
        fakeReq({ method: 'DELETE' }),
        new URL('http://localhost/control-api/api/tenants/canary/builds/artefacts/art-123'),
        async () => '',
      )
    ).status,
    405,
  );
  assert.equal(
    (
      await p.handle(
        fakeReq(),
        new URL('http://localhost/control-api/api/tenants/canary/builds'),
        async () => '',
      )
    ).status,
    403,
  );
  assert.equal(
    (
      await p.handle(
        fakeReq({ method: 'POST' }),
        new URL('http://localhost/control-api/api/tenants/canary/builds/refusals/extra'),
        async () => '{}',
      )
    ).status,
    403,
  );
  assert.equal(
    (
      await p.handle(
        fakeReq({ method: 'POST' }),
        new URL('http://localhost/control-api/api/tenants/other/builds/refusals'),
        async () => '{}',
      )
    ).status,
    403,
  );
  assert.equal(calls.length, 8, 'none of the refused builds requests reached upstream');
});

test('dashboards forwards only GET render and preview and fails closed on writes and other paths', async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, method: init.method });
    return { status: 200, text: async () => JSON.stringify({ ok: true }) };
  };
  const p = new ControlApiProxy({
    baseUrl: 'http://control-api:8080',
    token: 't',
    slug: SLUG,
    fetchImpl,
  });
  assert.ok(p.resources.includes('dashboards'), 'dashboards is on the default allowlist');

  const render = await p.handle(
    fakeReq({ headers: { 'x-axle-persona': 'main' } }),
    new URL('http://localhost/control-api/api/tenants/canary/dashboards/render?id=ops'),
    async () => '',
  );
  assert.equal(render.status, 200);
  const preview = await p.handle(
    fakeReq(),
    new URL('http://localhost/control-api/api/tenants/canary/dashboards/preview'),
    async () => '',
  );
  assert.equal(preview.status, 200);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].method, 'GET');
  assert.equal(calls[0].url, 'http://control-api:8080/api/tenants/canary/dashboards/render?id=ops');
  assert.equal(calls[1].url, 'http://control-api:8080/api/tenants/canary/dashboards/preview');

  const postRender = await p.handle(
    fakeReq({ method: 'POST' }),
    new URL('http://localhost/control-api/api/tenants/canary/dashboards/render'),
    async () => '{}',
  );
  assert.equal(postRender.status, 405);
  assert.match(postRender.body.error, /GET only/);
  const postPreview = await p.handle(
    fakeReq({ method: 'POST' }),
    new URL('http://localhost/control-api/api/tenants/canary/dashboards/preview'),
    async () => '{}',
  );
  assert.equal(postPreview.status, 405);

  const bare = await p.handle(
    fakeReq(),
    new URL('http://localhost/control-api/api/tenants/canary/dashboards'),
    async () => '',
  );
  assert.equal(bare.status, 403);
  const unknown = await p.handle(
    fakeReq(),
    new URL('http://localhost/control-api/api/tenants/canary/dashboards/publish'),
    async () => '',
  );
  assert.equal(unknown.status, 403);
  assert.match(unknown.body.error, /dashboards\/render/);
  const otherTenant = await p.handle(
    fakeReq(),
    new URL('http://localhost/control-api/api/tenants/other/dashboards/render'),
    async () => '',
  );
  assert.equal(otherTenant.status, 403);
  assert.equal(calls.length, 2, 'refused dashboard requests never reached upstream');

  const optedOut = new ControlApiProxy({
    baseUrl: 'http://control-api:8080',
    token: 't',
    slug: SLUG,
    resources: ['runners', 'builds'],
    fetchImpl,
  });
  const missing = await optedOut.handle(
    fakeReq(),
    new URL('http://localhost/control-api/api/tenants/canary/dashboards/render'),
    async () => '',
  );
  assert.equal(missing.status, 403);
  assert.equal(
    calls.length,
    2,
    'an explicit resources list without dashboards does not forward it',
  );
});

test('datasets forwards read and preview-build routes and fails closed on publish, merge, writes, and cross-tenant', async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, method: init.method, body: init.body });
    return { status: 200, text: async () => JSON.stringify({ ok: true, previewOnly: true }) };
  };
  const p = new ControlApiProxy({
    baseUrl: 'http://control-api:8080',
    token: 't',
    slug: SLUG,
    fetchImpl,
  });
  assert.ok(p.resources.includes('datasets'), 'datasets is on the default allowlist');

  const list = await p.handle(
    fakeReq({ headers: { 'x-axle-persona': 'main' } }),
    new URL('http://localhost/control-api/api/tenants/canary/datasets'),
    async () => '',
  );
  assert.equal(list.status, 200);

  const item = await p.handle(
    fakeReq({ headers: { 'x-axle-persona': 'main' } }),
    new URL('http://localhost/control-api/api/tenants/canary/datasets/marketing-metrics'),
    async () => '',
  );
  assert.equal(item.status, 200);

  const previewGet = await p.handle(
    fakeReq({ headers: { 'x-axle-persona': 'main' } }),
    new URL(
      'http://localhost/control-api/api/tenants/canary/datasets/preview?name=marketing-metrics&pr=12',
    ),
    async () => '',
  );
  assert.equal(previewGet.status, 200);

  const previewPost = await p.handle(
    fakeReq({ method: 'POST', headers: { 'x-axle-persona': 'main' } }),
    new URL('http://localhost/control-api/api/tenants/canary/datasets/preview'),
    async () =>
      JSON.stringify({
        name: 'marketing-metrics',
        audience: { scope: 'groups', groups: ['marketing'] },
        publicSafe: false,
      }),
  );
  assert.equal(previewPost.status, 200);
  assert.equal(calls.length, 4);
  assert.equal(calls[0].method, 'GET');
  assert.equal(calls[0].url, 'http://control-api:8080/api/tenants/canary/datasets');
  assert.equal(
    calls[1].url,
    'http://control-api:8080/api/tenants/canary/datasets/marketing-metrics',
  );
  assert.equal(
    calls[2].url,
    'http://control-api:8080/api/tenants/canary/datasets/preview?name=marketing-metrics&pr=12',
  );
  assert.equal(calls[3].method, 'POST');
  assert.equal(calls[3].url, 'http://control-api:8080/api/tenants/canary/datasets/preview');

  // Direct writes, publish, merge, query, and cross-tenant calls fail closed without reaching upstream.
  const postList = await p.handle(
    fakeReq({ method: 'POST' }),
    new URL('http://localhost/control-api/api/tenants/canary/datasets'),
    async () => '{}',
  );
  assert.equal(postList.status, 405);

  const postItem = await p.handle(
    fakeReq({ method: 'POST' }),
    new URL('http://localhost/control-api/api/tenants/canary/datasets/marketing-metrics'),
    async () => '{}',
  );
  assert.equal(postItem.status, 405);

  const deleteItem = await p.handle(
    fakeReq({ method: 'DELETE' }),
    new URL('http://localhost/control-api/api/tenants/canary/datasets/marketing-metrics'),
    async () => '',
  );
  assert.equal(deleteItem.status, 405);

  for (const blocked of [
    ['GET', '/control-api/api/tenants/canary/datasets/publish'],
    ['POST', '/control-api/api/tenants/canary/datasets/publish'],
    ['POST', '/control-api/api/tenants/canary/datasets/merge'],
    ['POST', '/control-api/api/tenants/canary/datasets/promote'],
    ['POST', '/control-api/api/tenants/canary/datasets/marketing-metrics/publish'],
    ['POST', '/control-api/api/tenants/canary/datasets/marketing-metrics/query'],
    ['GET', '/control-api/api/tenants/other/datasets'],
    ['GET', '/control-api/api/tenants/other/datasets/marketing-metrics'],
    ['POST', '/control-api/api/tenants/other/datasets/preview'],
  ]) {
    const res = await p.handle(
      fakeReq({ method: blocked[0] }),
      new URL(`http://localhost${blocked[1]}`),
      async () => '{}',
    );
    assert.equal(res.status, 403, `${blocked[0]} ${blocked[1]} must fail closed with 403`);
  }
  assert.equal(calls.length, 4, 'refused dataset requests never reached upstream');

  const optedOut = new ControlApiProxy({
    baseUrl: 'http://control-api:8080',
    token: 't',
    slug: SLUG,
    resources: ['runners', 'builds'],
    fetchImpl,
  });
  const missing = await optedOut.handle(
    fakeReq(),
    new URL('http://localhost/control-api/api/tenants/canary/datasets'),
    async () => '',
  );
  assert.equal(missing.status, 403);
  assert.equal(calls.length, 4, 'an explicit resources list without datasets does not forward it');
});

test('Phase 5B: legacy hub-repo and hub-issue forward by default with deprecation counter and metadata-only log', async () => {
  const calls = [];
  const logs = [];
  const logger = {
    warn: (msg, fields) => logs.push({ level: 'warn', msg, fields }),
  };
  const fetchImpl = async (url, init) => {
    calls.push({ url, method: init.method, body: init.body });
    return { status: 200, text: async () => JSON.stringify({ ok: true }) };
  };
  const p = new ControlApiProxy({
    baseUrl: 'http://control-api:8080',
    token: 'axt_canary_secret',
    slug: SLUG,
    fetchImpl,
    logger,
  });
  assert.equal(p.disableLegacyGithub, false);
  assert.equal(p.stats.legacyGithubForwarded, 0);

  // Non-GitHub route does not increment legacyGithubForwarded or emit deprecation log.
  const runnerRes = await p.handle(
    fakeReq({ headers: { 'x-axle-persona': 'main' } }),
    new URL('http://localhost/control-api/api/tenants/canary/runners'),
    async () => '',
  );
  assert.equal(runnerRes.status, 200);
  assert.equal(p.stats.legacyGithubForwarded, 0);
  assert.equal(logs.length, 0);

  // Legacy hub-repo GET forwards, increments counter, and emits metadata-only warning.
  const fileRes = await p.handle(
    fakeReq({ headers: { 'x-axle-persona': 'Engineering' } }),
    new URL(
      'http://localhost/control-api/api/tenants/canary/hub-repo/file?path=README.md&secret=nope',
    ),
    async () => '',
  );
  assert.equal(fileRes.status, 200);
  assert.equal(p.stats.legacyGithubForwarded, 1);

  // Legacy hub-issue POST forwards, increments counter, and does not log body or token.
  const issueRes = await p.handle(
    fakeReq({ method: 'POST', headers: { 'x-axle-persona': 'main' } }),
    new URL('http://localhost/control-api/api/tenants/canary/hub-issue'),
    async () => JSON.stringify({ title: 'Issue', body: 'PRIVATE_BODY_DO_NOT_LOG' }),
  );
  assert.equal(issueRes.status, 200);
  assert.equal(p.stats.legacyGithubForwarded, 2);

  // Refused hub-repo write stays 403 and does not increment legacyGithubForwarded.
  const refusedMerge = await p.handle(
    fakeReq({ method: 'POST', headers: { 'x-axle-persona': 'main' } }),
    new URL('http://localhost/control-api/api/tenants/canary/hub-repo/pulls/1/merge'),
    async () => '{}',
  );
  assert.equal(refusedMerge.status, 403);
  assert.equal(p.stats.legacyGithubForwarded, 2);

  assert.equal(logs.length, 2);
  assert.deepEqual(logs[0].fields, {
    type: 'controlproxy.deprecated_github_route',
    slug: 'canary',
    resource: 'hub-repo',
    method: 'GET',
    persona: 'engineering',
  });
  assert.deepEqual(logs[1].fields, {
    type: 'controlproxy.deprecated_github_route',
    slug: 'canary',
    resource: 'hub-issue',
    method: 'POST',
    persona: 'main',
  });
  const serialized = JSON.stringify(logs);
  assert.equal(serialized.includes('PRIVATE_BODY_DO_NOT_LOG'), false);
  assert.equal(serialized.includes('axt_canary_secret'), false);
  assert.equal(serialized.includes('secret=nope'), false);
});

test('Phase 5B: disableLegacyGithub=true returns 410 for hub-repo and hub-issue without calling upstream while keeping other routes working', async () => {
  const calls = [];
  const logs = [];
  const logger = {
    warn: (msg, fields) => logs.push({ level: 'warn', msg, fields }),
  };
  const fetchImpl = async (url, init) => {
    calls.push({ url, method: init.method });
    return { status: 200, text: async () => JSON.stringify({ ok: true }) };
  };
  const p = new ControlApiProxy({
    baseUrl: 'http://control-api:8080',
    token: 't',
    slug: SLUG,
    disableLegacyGithub: true,
    fetchImpl,
    logger,
  });

  for (const [method, reqPath] of [
    ['GET', '/api/tenants/canary/hub-repo/file?path=README.md'],
    ['POST', '/api/tenants/canary/hub-repo/issues/12/comments'],
    ['GET', '/api/tenants/canary/hub-issue'],
    ['POST', '/api/tenants/canary/hub-issue'],
  ]) {
    const out = await p.handle(
      fakeReq({ method, headers: { 'x-axle-persona': 'main' } }),
      new URL(`http://localhost/control-api${reqPath}`),
      async () => JSON.stringify({ body: 'hello' }),
    );
    assert.equal(out.status, 410, `expected 410 for ${method} ${reqPath}`);
    assert.match(out.body.error, /github_\*/);
    assert.equal(out.body.path, reqPath.split('?')[0]);
  }
  assert.equal(calls.length, 0, 'disabled legacy GitHub routes must not touch Control API');
  assert.equal(p.stats.refused, 4);
  assert.equal(p.stats.legacyGithubForwarded, 0);
  assert.equal(logs.length, 0);

  // Non-GitHub routes continue to work normally.
  const ok = await p.handle(
    fakeReq({ headers: { 'x-axle-persona': 'main' } }),
    new URL('http://localhost/control-api/api/tenants/canary/runners'),
    async () => '',
  );
  assert.equal(ok.status, 200);
  assert.equal(calls.length, 1);
  assert.equal(p.stats.forwarded, 1);
});

test('pageforge and render/drawio allow PUT/PATCH (pageforge only) and 2 MiB bodies while keeping other routes capped at 128 KiB', async () => {
  const calls = [];
  const limitsSeen = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, method: init.method, headers: init.headers, body: init.body });
    return { status: 200, text: async () => JSON.stringify({ ok: true }) };
  };
  const p = new ControlApiProxy({
    baseUrl: 'http://control-api:8080',
    token: 't',
    slug: SLUG,
    fetchImpl,
  });

  const makeReadBody = (payload) => async (_req, maxBytes) => {
    limitsSeen.push(maxBytes);
    if (Buffer.byteLength(payload) > maxBytes) return null;
    return payload;
  };

  const largeXmlPayload = JSON.stringify({ xml: `<mxfile>${'a'.repeat(200 * 1024)}</mxfile>` });
  const oversizedPayload = JSON.stringify({
    xml: `<mxfile>${'a'.repeat(2 * 1024 * 1024 + 80 * 1024)}</mxfile>`,
  });

  // PUT on pageforge diagram with >128 KiB body forwards PUT, content-type, and full body.
  const putRes = await p.handle(
    fakeReq({ method: 'PUT', headers: { 'x-axle-persona': 'pageforge' } }),
    new URL('http://localhost/control-api/api/tenants/canary/pageforge/diagrams/diag-1'),
    makeReadBody(largeXmlPayload),
  );
  assert.equal(putRes.status, 200);
  assert.equal(calls[0].method, 'PUT');
  assert.equal(calls[0].headers['content-type'], 'application/json');
  assert.equal(calls[0].body, largeXmlPayload);

  // PATCH on pageforge folder forwards PATCH + body.
  const patchRes = await p.handle(
    fakeReq({ method: 'PATCH', headers: { 'x-axle-persona': 'pageforge' } }),
    new URL('http://localhost/control-api/api/tenants/canary/pageforge/folders/arch'),
    makeReadBody('{"name":"Architecture v2"}'),
  );
  assert.equal(patchRes.status, 200);
  assert.equal(calls[1].method, 'PATCH');
  assert.equal(calls[1].body, '{"name":"Architecture v2"}');

  // DELETE on pageforge stays refused (405).
  const delRes = await p.handle(
    fakeReq({ method: 'DELETE' }),
    new URL('http://localhost/control-api/api/tenants/canary/pageforge/diagrams/diag-1'),
    makeReadBody(''),
  );
  assert.equal(delRes.status, 405);

  // POST on render/drawio accepts >128 KiB and refuses >2 MiB+64 KiB with 413.
  const drawioOk = await p.handle(
    fakeReq({ method: 'POST' }),
    new URL('http://localhost/control-api/api/tenants/canary/render/drawio'),
    makeReadBody(largeXmlPayload),
  );
  assert.equal(drawioOk.status, 200);
  assert.equal(calls[2].body, largeXmlPayload);

  const drawioTooBig = await p.handle(
    fakeReq({ method: 'POST' }),
    new URL('http://localhost/control-api/api/tenants/canary/render/drawio'),
    makeReadBody(oversizedPayload),
  );
  assert.equal(drawioTooBig.status, 413);

  // Non-pageforge routes keep strict limits: PUT on runners is 405, >128 KiB on runners is 413.
  const runnersPut = await p.handle(
    fakeReq({ method: 'PUT' }),
    new URL('http://localhost/control-api/api/tenants/canary/runners'),
    makeReadBody('{}'),
  );
  assert.equal(runnersPut.status, 405);

  const runnersTooBig = await p.handle(
    fakeReq({ method: 'POST' }),
    new URL('http://localhost/control-api/api/tenants/canary/runners'),
    makeReadBody(largeXmlPayload),
  );
  assert.equal(runnersTooBig.status, 413);
  assert.equal(calls.length, 3);
});
