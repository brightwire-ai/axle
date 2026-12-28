import assert from 'node:assert/strict';
import test from 'node:test';
import { listComments } from '../planka.js';

const creds = { slug: 'test', apiUrl: 'https://planka.example/api', apiKey: 'test-key' };

test('full comment history follows beforeId to a positively empty final page', async () => {
  const original = globalThis.fetch;
  const seen: string[] = [];
  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
  globalThis.fetch = (async (input: any) => {
    const url = new URL(input);
    seen.push(url.searchParams.get('beforeId') || 'first');
    const items = !url.searchParams.has('beforeId')
      ? [{ id: '20' }, { id: '10' }]
      : url.searchParams.get('beforeId') === '10'
        ? [{ id: '5' }]
        : [];
    return new Response(
      JSON.stringify({ items, included: { users: [{ id: '1', username: 'casey' }] } }),
    );
  }) as typeof fetch;
  try {
    const out = await listComments(creds, '1', undefined, true);
    assert.equal(out.complete, true);
    assert.deepEqual(seen, ['first', '10', '5']);
    assert.equal(out.items.length, 3);
    assert.equal(out.included.users.length, 1);
  } finally {
    globalThis.fetch = original;
  }
});
test('repeated history pages refuse completion', async () => {
  const original = globalThis.fetch;
  globalThis.fetch = (async () =>
    new Response(JSON.stringify({ items: [{ id: '10' }] }))) as typeof fetch;
  try {
    await assert.rejects(listComments(creds, '1', undefined, true), /did not advance/);
  } finally {
    globalThis.fetch = original;
  }
});
