import assert from 'node:assert/strict';
import { test } from 'node:test';
import { RateLimiter } from '../ratelimit.js';
import { parseRoute, upstreamUrl } from '../routing.js';

test("routes /mcp/<server> and sub-paths to the server's upstream /mcp", () => {
  const r = parseRoute('/mcp/planka');
  assert.deepEqual(r, { server: 'planka', rest: '', query: '' });
  assert.equal(
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    upstreamUrl('http://mcp-planka.platform.svc:8080/', r!),
    'http://mcp-planka.platform.svc:8080/mcp',
  );
  const s = parseRoute('/mcp/outlook/session?x=1');
  assert.deepEqual(s, { server: 'outlook', rest: '/session', query: '?x=1' });
  assert.equal(
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    upstreamUrl('http://mcp-outlook.platform.svc:8080', s!),
    'http://mcp-outlook.platform.svc:8080/mcp/session?x=1',
  );
});

test('rejects paths outside /mcp, bad server names, and traversal', () => {
  assert.equal(parseRoute('/'), null);
  assert.equal(parseRoute('/healthz/x'), null);
  assert.equal(parseRoute('/mcp/'), null);
  assert.equal(parseRoute('/mcp/Planka'), null);
  assert.equal(parseRoute('/mcp/pl%20anka'), null);
  assert.equal(parseRoute('/mcp/planka/../outlook'), null);
  assert.equal(parseRoute('/mcp/planka//x'), null);
});

test('rate limiter admits up to the per-minute budget then refills over time', () => {
  let t = 0;
  const rl = new RateLimiter(() => t);
  assert.ok(rl.take('a', 3));
  assert.ok(rl.take('a', 3));
  assert.ok(rl.take('a', 3));
  assert.equal(rl.take('a', 3), false);
  assert.ok(rl.take('b', 3), 'tenants are independent');
  t += 20_000; // one third of a minute -> one token
  assert.ok(rl.take('a', 3));
  assert.equal(rl.take('a', 3), false);
  assert.equal(rl.take('c', 0), false, 'zero budget denies');
});
