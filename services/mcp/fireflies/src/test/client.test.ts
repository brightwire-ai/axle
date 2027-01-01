/** Fireflies GraphQL client: tenant bearer, read-only queries, caps, fail-closed errors. */

import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { getTranscript, listTranscripts, pingTenant } from '../fireflies.js';

const originalFetch = globalThis.fetch;
const creds = { slug: 'alpha', apiKey: 'key-alpha' };
const other = { slug: 'beta', apiKey: 'key-beta' };

type Call = { url: string; method: string; authorization: string; body: string };

afterEach(() => {
  globalThis.fetch = originalFetch;
});

function json(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function stub(handler: (call: Call) => Response | Promise<Response>) {
  const calls: Call[] = [];
  globalThis.fetch = (async (input, init) => {
    const headers = new Headers(init?.headers);
    const call = {
      url: String(input),
      method: String(init?.method ?? 'GET'),
      authorization: headers.get('authorization') ?? '',
      body: String(init?.body ?? ''),
    };
    calls.push(call);
    return handler(call);
  }) as typeof fetch;
  return calls;
}

function callAt(calls: Call[], index: number): Call {
  const call = calls[index];
  assert.ok(call, `expected upstream call ${index}`);
  return call;
}

test('listTranscripts posts GraphQL with the tenant bearer and caps limit at 50', async () => {
  const calls = stub(() => json({ data: { transcripts: [{ id: 'tr-1', title: 'Standup' }] } }));
  const rows = await listTranscripts(creds, {
    limit: 80,
    hostEmail: 'host@example.test',
    participants: ['a@example.test'],
  });
  assert.equal(rows[0]?.id, 'tr-1');

  const call = callAt(calls, 0);
  assert.equal(call.method, 'POST');
  assert.equal(call.authorization, 'Bearer key-alpha');
  assert.equal(call.url, 'https://api.fireflies.ai/graphql');
  assert.doesNotMatch(call.url, /key-alpha|key-beta/);
  const payload = JSON.parse(call.body) as {
    query: string;
    variables: { limit: number; hostEmail: string; participants: string[] };
  };
  assert.match(payload.query, /transcripts\(/);
  assert.equal(payload.variables.limit, 50);
  assert.equal(payload.variables.hostEmail, 'host@example.test');
  assert.deepEqual(payload.variables.participants, ['a@example.test']);
});

test('each tenant call sends only that tenant API key', async () => {
  const calls = stub(() => json({ data: { transcripts: [] } }));
  await listTranscripts(creds);
  await listTranscripts(other);
  assert.equal(callAt(calls, 0).authorization, 'Bearer key-alpha');
  assert.equal(callAt(calls, 1).authorization, 'Bearer key-beta');
});

test('getTranscript requests sentences by default and can omit them', async () => {
  const calls = stub(() => json({ data: { transcript: { id: 'tr-9', title: 'Review' } } }));
  const full = await getTranscript(creds, 'tr-9');
  const summary = await getTranscript(creds, 'tr-9', { includeSentences: false });
  assert.equal(full.id, 'tr-9');
  assert.equal(summary.id, 'tr-9');

  const fullQuery = (JSON.parse(callAt(calls, 0).body) as { query: string }).query;
  const summaryQuery = (JSON.parse(callAt(calls, 1).body) as { query: string }).query;
  assert.match(fullQuery, /sentences/);
  assert.doesNotMatch(summaryQuery, /sentences/);
  assert.equal(
    (JSON.parse(callAt(calls, 0).body) as { variables: { id: string } }).variables.id,
    'tr-9',
  );
});

test('GraphQL and HTTP errors fail closed without echoing the API key', async () => {
  stub(() => json({ errors: [{ message: 'nope' }] }));
  await assert.rejects(
    () => listTranscripts(creds),
    (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.match(err.message, /Fireflies GraphQL error \(alpha\)/);
      assert.doesNotMatch(err.message, /key-alpha|Bearer /);
      return true;
    },
  );

  stub(() => new Response('denied', { status: 401 }));
  await assert.rejects(
    () => getTranscript(creds, 'tr-9'),
    (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.match(err.message, /Fireflies HTTP 401 \(alpha\)/);
      assert.doesNotMatch(err.message, /key-alpha|Bearer /);
      return true;
    },
  );
});

test('pingTenant returns false when the tenant GraphQL call fails', async () => {
  stub(() => new Response('nope', { status: 401 }));
  assert.equal(await pingTenant(creds), false);
});
