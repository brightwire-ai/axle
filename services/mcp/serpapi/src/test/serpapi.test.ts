/** SerpApi client (mocked fetch: key handling, retry, scrubbing) and formatters. */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  fmtAiMode,
  fmtImages,
  fmtLinks,
  fmtLocal,
  fmtMaps,
  fmtNews,
  fmtScholar,
  fmtShopping,
  scrub,
  serpapi,
} from '../serpapi.js';
import { createApp } from '../server.js';

const creds = { slug: 'alpha', apiKey: 'sk-alpha-secret' };
const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });

test("the tenant's key goes on the query string; params without a value are omitted", async () => {
  const seen: URL[] = [];
  const d = await serpapi(
    creds,
    { engine: 'google', q: 'hello', tbm: undefined, gl: '' },
    // biome-ignore lint/complexity/noCommaOperator: comma expression keeps the existing evaluation order
    async (u) => (seen.push(new URL(String(u))), json({ organic_results: [] })),
  );
  assert.deepEqual(d, { organic_results: [] });
  // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
  assert.equal(seen[0]!.searchParams.get('api_key'), 'sk-alpha-secret');
  // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
  assert.equal(seen[0]!.searchParams.get('q'), 'hello');
  // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
  assert.equal(seen[0]!.searchParams.has('tbm'), false);
  // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
  assert.equal(seen[0]!.searchParams.has('gl'), false);
});

test('429 retries with backoff then succeeds; 4xx errors are scrubbed of the key', async () => {
  let n = 0;
  const d = await serpapi(creds, { engine: 'google', q: 'x' }, async () =>
    ++n === 1 ? json({}, 429, { 'retry-after': '0' }) : json({ ok: 1 }),
  );
  assert.equal(n, 2);
  assert.deepEqual(d, { ok: 1 });
  await assert.rejects(
    () =>
      serpapi(
        creds,
        { q: 'x' },
        async () => new Response('bad request for api_key=sk-alpha-secret', { status: 400 }),
      ),
    (e: Error) =>
      /SerpApi HTTP 400/.test(e.message) &&
      !/sk-alpha-secret/.test(e.message) &&
      /REDACTED/.test(e.message),
  );
  assert.equal(
    scrub('https://serpapi.com/search.json?q=a&api_key=abc123&x=1'),
    'https://serpapi.com/search.json?q=a&api_key=[REDACTED]&x=1',
  );
});

test('4xx error text omits a tenant key echoed without an api_key prefix', async () => {
  await assert.rejects(
    () =>
      serpapi(
        creds,
        { q: 'x' },
        async () => new Response('bad request for sk-alpha-secret', { status: 400 }),
      ),
    (e: Error) => /SerpApi HTTP 400/.test(e.message) && !/sk-alpha-secret/.test(e.message),
  );
});

test('formatters render the legacy shapes and tolerate empty responses', () => {
  assert.equal(fmtLinks({}, 8), '(no results)');
  assert.match(
    fmtLinks({ organic_results: [{ title: 'T', link: 'L', snippet: 'S' }] }, 8),
    /• T\n {2}L\n {2}S/,
  );
  assert.match(
    fmtAiMode({ reconstructed_markdown: 'Answer', references: [{ title: 'R', link: 'http://r' }] }),
    /Answer\n\nSources:\n\[1\] R — http:\/\/r/,
  );
  assert.match(
    fmtShopping({ shopping_results: [{ title: 'P', price: '$1', source: 'S' }] }, 8),
    /• P — \$1/,
  );
  assert.match(
    fmtMaps({ place_results: { title: 'Place', address: 'A' }, local_results: [{ title: 'L1' }] }),
    /Place — A[\s\S]*• L1/,
  );
  assert.match(
    fmtNews({ news_results: [{ title: 'N', source: { name: 'Src' }, date: 'd', link: 'l' }] }, 8),
    /• N {2}\(Src\)/,
  );
  assert.match(
    fmtScholar(
      { organic_results: [{ title: 'Paper', inline_links: { cited_by: { total: 3 } } }] },
      8,
    ),
    /cited by: 3/,
  );
  assert.equal(fmtLocal({}), '(no results)');
  assert.equal(fmtImages({}, 8), '(no results)');
});

test("a configured tenant's web_search reaches SerpApi with that tenant's key and the response is formatted", async () => {
  const seen: URL[] = [];
  const { app } = createApp(
    { SERPAPI__ALPHA__SERPAPI_API_KEY: 'sk-alpha' } as NodeJS.ProcessEnv,
    async (u) =>
      (
        // biome-ignore lint/complexity/noCommaOperator: comma expression keeps the existing evaluation order
        seen.push(new URL(String(u))),
        json({ organic_results: [{ title: 'Hit', link: 'http://h', snippet: 's' }] })
      ),
  );
  const srv = app.listen(0, '127.0.0.1');
  await new Promise((r) => srv.once('listening', r));
  const port = (srv.address() as { port: number }).port;
  try {
    const r = await fetch(`http://127.0.0.1:${port}/mcp`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'x-axle-tenant': 'alpha',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'web_search', arguments: { query: 'hello', mode: 'links', num: 3 } },
      }),
    });
    assert.equal(r.status, 200);
    const text = await r.text();
    assert.match(text, /• Hit/);
    assert.doesNotMatch(text, /sk-alpha/);
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    assert.equal(seen[0]!.searchParams.get('api_key'), 'sk-alpha');
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    assert.equal(seen[0]!.searchParams.get('engine'), 'google');
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    assert.equal(seen[0]!.searchParams.get('num'), '3');
  } finally {
    srv.close();
  }
});
