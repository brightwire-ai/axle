// siterender.js: request validation, URL composition for dev (in-cluster) and prod (public), the sidecar call and
// its error mapping, the audit record, and the HTTP route's tenant binding.

import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { buildRouter, createHandler } from '../src/app.js';
import { createAuthenticator, mintTenantToken } from '../src/auth.js';
import { renderRequest, SiteRender } from '../src/siterender.js';
import { FakeAudit } from './fakes.js';

test('renderRequest validates env, path and sizes', () => {
  assert.deepEqual(renderRequest({}), {
    env: 'dev',
    path: '/',
    width: 1280,
    height: 1600,
    fullPage: false,
  });
  assert.deepEqual(
    renderRequest({
      env: 'prod',
      path: '/learn/prompt-caching/',
      width: '390',
      height: '800',
      fullPage: 'true',
    }),
    { env: 'prod', path: '/learn/prompt-caching/', width: 390, height: 800, fullPage: true },
  );
  for (const bad of [
    { env: 'stage' },
    { path: 'learn' },
    { path: '/../etc' },
    { path: '//evil' },
    { path: '/a b' },
    { width: '10' },
    { width: '1.5' },
    { height: '9999' },
  ]) {
    assert.throws(
      () => renderRequest(bad),
      (e) => e.status === 400,
      JSON.stringify(bad),
    );
  }
});

function make({
  fetchImpl,
  prodUrl = 'https://www.acme.example',
  now = () => 1_700_000_000_000,
} = {}) {
  const audit = new FakeAudit();
  const sr = new SiteRender({
    fetch: fetchImpl,
    audit,
    now,
    sidecarUrlTemplate: 'http://gateway.{namespace}.svc.cluster.local:9090',
    devUrlTemplate: 'http://site-dev-nginx.{namespace}.svc.cluster.local:8080',
    namespaceOf: async (slug) => `spoke-${slug}`,
    prodUrlOf: async () => prodUrl,
  });
  return { sr, audit };
}

const okReply = (extra = {}) => ({
  ok: true,
  status: 200,
  json: async () => ({
    image: { mimeType: 'image/png', base64: 'UE5H' },
    width: 1280,
    height: 1600,
    fullPage: false,
    url: 'u',
    finalUrl: 'u',
    status: 200,
    title: 'T',
    consoleErrors: [],
    kind: 'cluster',
    ...extra,
  }),
});

test('dev renders go to the tenant sidecar with the in-cluster site URL; prod uses the public origin; audited', async () => {
  const seen = [];
  const { sr, audit } = make({
    fetchImpl: async (url, init) => {
      seen.push({ url, init });
      return okReply();
    },
  });
  const out = await sr.render(
    'acme',
    { env: 'dev', path: '/learn/' },
    { actor: 'human:casey@example.test' },
  );
  assert.equal(
    seen[0].url,
    'http://gateway.spoke-acme.svc.cluster.local:9090/render?url=http%3A%2F%2Fsite-dev-nginx.spoke-acme.svc.cluster.local%3A8080%2Flearn%2F&width=1280&height=1600&fullPage=false',
  );
  assert.equal(seen[0].init.method, 'GET');
  assert.equal(out.slug, 'acme');
  assert.equal(out.requested, 'http://site-dev-nginx.spoke-acme.svc.cluster.local:8080/learn/');
  assert.equal(out.image.base64, 'UE5H');
  assert.equal(out.renderedAt, '2023-11-14T22:13:20.000Z');
  assert.deepEqual(
    audit.events.map((e) => [e.event, e.actor, e.data.env, e.data.path, e.data.status]),
    [['site.rendered', 'human:casey@example.test', 'dev', '/learn/', 200]],
  );
  await sr.render('acme', { env: 'prod', path: '/', width: '390', fullPage: 'true' });
  assert.equal(
    seen[1].url,
    'http://gateway.spoke-acme.svc.cluster.local:9090/render?url=https%3A%2F%2Fwww.acme.example%2F&width=390&height=1600&fullPage=true',
  );
});

test('errors: unconfigured 503, unknown prod 409, sidecar refusals pass through, unreachable 502, no image 502', async () => {
  const off = new SiteRender({ sidecarUrlTemplate: '', devUrlTemplate: '' });
  assert.equal(off.enabled, false);
  await assert.rejects(
    () => off.render('acme', {}),
    (e) => e.status === 503,
  );
  const { sr: noProd } = make({ fetchImpl: async () => okReply(), prodUrl: null });
  await assert.rejects(
    () => noProd.render('acme', { env: 'prod' }),
    (e) => e.status === 409,
  );
  const { sr: refused } = make({
    fetchImpl: async () => ({
      ok: false,
      status: 400,
      json: async () => ({ error: "render url refused: only this namespace's services" }),
    }),
  });
  await assert.rejects(
    () => refused.render('acme', {}),
    (e) => e.status === 400 && /refused/.test(e.message),
  );
  const { sr: noBrowser } = make({
    fetchImpl: async () => ({
      ok: false,
      status: 503,
      json: async () => ({ error: 'browser not enabled on this gateway' }),
    }),
  });
  await assert.rejects(
    () => noBrowser.render('acme', {}),
    (e) => e.status === 503 && /browser not enabled/.test(e.message),
  );
  const { sr: weird } = make({
    fetchImpl: async () => ({
      ok: false,
      status: 418,
      json: async () => {
        throw new Error('x');
      },
    }),
  });
  await assert.rejects(
    () => weird.render('acme', {}),
    (e) => e.status === 502 && /status 418/.test(e.message),
  );
  const { sr: down } = make({
    fetchImpl: async () => {
      throw new Error('ECONNREFUSED');
    },
  });
  await assert.rejects(
    () => down.render('acme', {}),
    (e) => e.status === 502 && /unreachable/.test(e.message),
  );
  const { sr: empty } = make({
    fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({}) }),
  });
  await assert.rejects(
    () => empty.render('acme', {}),
    (e) => e.status === 502 && /no image/.test(e.message),
  );
});

test('route: a tenant token renders its own site, another tenant gets 403, unconfigured is 503, bad env is 400', async () => {
  const acme = mintTenantToken('acme');
  const other = mintTenantToken('other');
  const tenants = {
    mustExist: async (slug) => ({ slug }),
    list: async () => [],
    get: async (slug) => ({ slug }),
  };
  const lookupTenantToken = async (h) =>
    h === acme.hash
      ? { id: 't1', slug: 'acme' }
      : h === other.hash
        ? { id: 't2', slug: 'other' }
        : null;
  const serve = async (siterender, fn) => {
    const router = buildRouter({
      tenants,
      directives: {},
      telemetry: {},
      requests: {},
      tokens: {},
      audit: new FakeAudit(),
      breakglass: {},
      siterender,
    });
    const server = createServer(
      createHandler({
        router,
        authenticator: createAuthenticator({ hubToken: 'H'.repeat(48), lookupTenantToken }),
        readiness: async () => true,
      }),
    );
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    try {
      await fn(`http://127.0.0.1:${server.address().port}`);
    } finally {
      server.close();
    }
  };
  const get = (base, path, tok, extra = {}) =>
    fetch(base + path, { headers: { authorization: `Bearer ${tok.token}`, ...extra } });
  const seen = [];
  const { sr, audit } = make({
    fetchImpl: async (url) => {
      seen.push(url);
      return okReply();
    },
  });
  await serve(sr, async (base) => {
    let res = await get(base, '/api/tenants/acme/site-render?path=/learn/&width=390', acme);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.image.base64, 'UE5H');
    assert.match(seen[0], /width=390/);
    res = await get(base, '/api/tenants/acme/site-render?path=/&width=1280', acme, {
      'x-axle-persona': 'quinton-quality',
    });
    assert.equal(res.status, 200);
    assert.equal(audit.events.at(-1).actor, 'tenant:acme/quinton-quality');
    res = await get(base, '/api/tenants/acme/site-render', other);
    assert.equal(res.status, 403);
    res = await get(base, '/api/tenants/acme/site-render?env=stage', acme);
    assert.equal(res.status, 400);
  });
  await serve(new SiteRender({ sidecarUrlTemplate: '', devUrlTemplate: '' }), async (base) => {
    assert.equal((await get(base, '/api/tenants/acme/site-render', acme)).status, 503);
  });
});
