const test = require('node:test');
const assert = require('node:assert/strict');
const { runConnector } = require('../src/sources/connector');

process.env.RAG_API_TOKEN = 'test-token';

function fixture(fail) {
  const calls = { deletes: 0 };
  const ok = (body) => ({
    ok: true,
    status: 200,
    text: async () => JSON.stringify(body),
    json: async () => body,
  });
  const bad = { ok: false, status: 503 };
  const fetchImpl = async (url, opts = {}) => {
    if (url === 'http://rag/health') return ok({ embed_profile: 'test-profile' });
    if (url === 'http://rag/documents?include_unembedded=true&access_all=true')
      return fail === 'list'
        ? bad
        : ok([{ id: 7, source: 'sharepoint://old', metadata: { collection: 'sharepoint' } }]);
    if (url === 'http://rag/ingest') return fail === 'ingest' ? bad : ok({});
    if (url === 'http://rag/documents/7' && opts.method === 'DELETE') {
      calls.deletes++;
      return fail === 'delete' ? bad : ok({});
    }
    if (String(url).startsWith('http://rag/documents/') && (opts.method || 'GET') === 'GET') {
      return { ok: false, status: 404, text: async () => 'missing', json: async () => ({}) };
    }
    throw new Error(`unexpected ${opts.method || 'GET'} ${url}`);
  };
  return { fetchImpl, calls };
}

for (const [failure, expected] of [
  ['list', 'index listing failed'],
  ['ingest', 'ingest failed'],
  ['delete', 'reconcile failed'],
]) {
  test(`full connector sync reports ${failure} failure`, async () => {
    const { fetchImpl, calls } = fixture(failure);
    const result = await runConnector({
      name: 'sharepoint',
      collection: 'sharepoint',
      ragUrl: 'http://rag',
      fetchImpl,
      env: { RAG_RECONCILE: 'true' },
      listItems: async () => ({ items: [{ key: 'new', name: 'new.txt' }] }),
      fetchDocument: async () => ({
        text: 'Enough text to make a meaningful document for this test. '.repeat(5),
      }),
    });
    assert.equal(result.error, expected);
    if (failure === 'list') assert.equal(calls.deletes, 0);
    if (failure === 'ingest') assert.equal(result.skip_reasons.ingest_failed, 1);
    if (failure === 'delete') assert.equal(result.reconcile_failed, 1);
  });
}

test('full connector sync reports a provider read failure without deleting prior rows', async () => {
  const { fetchImpl, calls } = fixture();
  const result = await runConnector({
    name: 'sharepoint',
    collection: 'sharepoint',
    ragUrl: 'http://rag',
    fetchImpl,
    env: { RAG_RECONCILE: 'true' },
    listItems: async () => ({ items: [{ key: 'old', name: 'old.txt' }] }),
    fetchDocument: async () => {
      throw Object.assign(new Error('provider unavailable'), { toolError: true });
    },
  });
  assert.equal(result.error, 'document read failed');
  assert.equal(result.skip_reasons.tool_error, 1);
  assert.equal(calls.deletes, 0);
});
