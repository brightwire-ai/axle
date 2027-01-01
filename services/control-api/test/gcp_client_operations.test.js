// Control API cloud client operations: metadata-token caching, secret lifecycle,
// queued messages, and build triggers. Fake fetch and a synthetic project only.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { GcpClient } from '../src/gcp.js';

const PROJECT = 'example-project';
const META = 'http://169.254.169.254/computeMetadata/v1/instance/service-accounts/default/token';
const TOKEN = 'fixture-access-token';

function jsonResponse(status, body) {
  return { ok: status >= 200 && status < 300, status, json: async () => body };
}

function gcpWith(handler, tokenSource = async () => TOKEN) {
  const calls = [];
  const gcp = new GcpClient({
    project: PROJECT,
    tokenSource,
    fetchImpl: async (url, init = {}) => {
      calls.push({ url: String(url), init });
      return handler(url, init, calls);
    },
  });
  return { gcp, calls };
}

test('metadata token is reused until 60 seconds before expiry and then refreshed', async (t) => {
  let now = 1_700_000_000_000;
  t.mock.method(Date, 'now', () => now);
  let tokenCalls = 0;
  const calls = [];
  const gcp = new GcpClient({
    project: PROJECT,
    fetchImpl: async (url, init = {}) => {
      calls.push({ url: String(url), init });
      if (String(url) === META) {
        tokenCalls += 1;
        return jsonResponse(200, { access_token: `fixture-token-${tokenCalls}`, expires_in: 180 });
      }
      return jsonResponse(200, {});
    },
  });
  await gcp.secretExists('example-secret');
  now += 119_000;
  await gcp.secretExists('example-secret');
  assert.equal(tokenCalls, 1);
  now += 1_000;
  await gcp.secretExists('example-secret');
  assert.equal(tokenCalls, 2);
  assert.equal(calls.at(-1).init.headers.authorization, 'Bearer fixture-token-2');
});

test('a failed metadata request is not cached', async () => {
  let tokenCalls = 0;
  const gcp = new GcpClient({
    project: PROJECT,
    fetchImpl: async (url) => {
      if (String(url) === META) {
        tokenCalls += 1;
        if (tokenCalls === 1) return jsonResponse(503, {});
        return jsonResponse(200, { access_token: TOKEN, expires_in: 180 });
      }
      return jsonResponse(200, {});
    },
  });
  await assert.rejects(gcp.secretExists('example-secret'), /metadata token: 503/);
  assert.equal(await gcp.secretExists('example-secret'), true);
  assert.equal(tokenCalls, 2);
});

test('supplied headers cannot override the bearer token', async () => {
  const { gcp, calls } = gcpWith(async () => jsonResponse(200, {}));
  await gcp.authed('https://cloud.example.test/resource', {
    headers: { authorization: 'Bearer other-token', 'x-extra': '1' },
  });
  assert.equal(calls[0].init.headers.authorization, `Bearer ${TOKEN}`);
  assert.equal(calls[0].init.headers['x-extra'], '1');
});

test('secret lifecycle: missing, conflict, metadata-only reads, version counts, and Unicode add', async () => {
  const { gcp, calls } = gcpWith(async (url, init) => {
    const u = String(url);
    if (u.endsWith('/secrets/missing-secret') && (!init.method || init.method === 'GET'))
      return jsonResponse(404, {});
    if (u.includes('secretId=existing-secret')) return jsonResponse(409, {});
    if (u.includes('secretId=created-secret')) return jsonResponse(200, {});
    if (u.endsWith('/secrets/example-secret')) {
      return jsonResponse(200, {
        name: `projects/${PROJECT}/secrets/example-secret`,
        createTime: '2026-01-01T00:00:00Z',
        labels: { kind: 'example' },
        payload: { data: 'c2hvdWxkLW5vdC1yZXR1cm4=' },
      });
    }
    if (u.includes('/versions?') && u.includes('counted-secret'))
      return jsonResponse(200, { totalSize: 7, versions: [{}, {}] });
    if (u.includes('/versions?') && u.includes('listed-secret'))
      return jsonResponse(200, { totalSize: '9', versions: [{}, {}, {}] });
    if (u.includes('/versions?') && u.includes('missing-secret')) return jsonResponse(404, {});
    if (u.includes(':addVersion'))
      return jsonResponse(200, { name: `projects/${PROJECT}/secrets/example-secret/versions/3` });
    return jsonResponse(500, {});
  });

  assert.equal(await gcp.secretExists('missing-secret'), false);
  assert.equal(await gcp.getSecret('missing-secret'), null);
  assert.equal(await gcp.createSecret('existing-secret', { kind: 'example' }), false);
  assert.equal(await gcp.createSecret('created-secret', { kind: 'example' }), true);
  assert.deepEqual(
    JSON.parse(calls.find((c) => c.url.includes('secretId=created-secret')).init.body),
    {
      replication: { automatic: {} },
      labels: { kind: 'example' },
    },
  );
  const meta = await gcp.getSecret('example-secret');
  assert.deepEqual(meta, {
    name: 'example-secret',
    createTime: '2026-01-01T00:00:00Z',
    labels: { kind: 'example' },
  });
  assert.equal('payload' in meta, false);
  assert.equal(await gcp.countSecretVersions('counted-secret'), 7);
  assert.equal(await gcp.countSecretVersions('listed-secret'), 3);
  assert.equal(await gcp.countSecretVersions('missing-secret'), 0);
  const unicode = 'café-snow-☃';
  assert.equal(
    await gcp.addSecretVersion('example-secret', unicode),
    `projects/${PROJECT}/secrets/example-secret/versions/3`,
  );
  assert.deepEqual(JSON.parse(calls.find((c) => c.url.includes(':addVersion')).init.body), {
    payload: { data: Buffer.from(unicode, 'utf8').toString('base64') },
  });
});

test('pullMessages clamps counts, fills missing fields, and does not acknowledge', async () => {
  for (const [max, expected] of [
    [0, 50],
    [-3, 1],
    [5000, 1000],
    ['nope', 50],
    [undefined, 50],
    [25, 25],
  ]) {
    const { gcp, calls } = gcpWith(async () =>
      jsonResponse(200, {
        receivedMessages: [
          { ackId: 'ack-1', message: { data: 'ZGF0YQ==' } },
          {
            ackId: 'ack-2',
            message: {
              messageId: 'msg-2',
              publishTime: '2026-01-01T00:00:00Z',
              data: 'Qg==',
              attributes: { k: 'v' },
            },
          },
        ],
      }),
    );
    const messages =
      max === undefined
        ? await gcp.pullMessages('example-sub')
        : await gcp.pullMessages('example-sub', max);
    assert.equal(JSON.parse(calls[0].init.body).maxMessages, expected, String(max));
    assert.equal(
      calls.some((call) => call.url.includes(':acknowledge')),
      false,
    );
    assert.deepEqual(messages, [
      { ackId: 'ack-1', messageId: null, publishTime: null, data: 'ZGF0YQ==', attributes: {} },
      {
        ackId: 'ack-2',
        messageId: 'msg-2',
        publishTime: '2026-01-01T00:00:00Z',
        data: 'Qg==',
        attributes: { k: 'v' },
      },
    ]);
  }
});

test('acknowledge sends nothing for an empty list and posts given ids otherwise', async () => {
  const { gcp, calls } = gcpWith(async () => jsonResponse(200, {}));
  await gcp.acknowledge('example-sub', []);
  assert.equal(calls.length, 0);
  await gcp.acknowledge('example-sub', ['ack-1', 'ack-2']);
  assert.deepEqual(JSON.parse(calls[0].init.body), { ackIds: ['ack-1', 'ack-2'] });
});

test('build trigger lookup returns null for 404', async () => {
  const { gcp } = gcpWith(async (url) => {
    if (String(url).endsWith('/triggers/missing-trigger')) return jsonResponse(404, {});
    if (String(url).endsWith('/triggers/example-trigger'))
      return jsonResponse(200, { id: 'example-trigger' });
    return jsonResponse(500, {});
  });
  assert.equal(await gcp.getTrigger('missing-trigger'), null);
  assert.deepEqual(await gcp.getTrigger('example-trigger'), { id: 'example-trigger' });
});

test('running a trigger sends the branch and maps missing build metadata to null', async () => {
  const { gcp, calls } = gcpWith(async (url) => {
    if (String(url).includes('/triggers/filled-trigger:run')) {
      return jsonResponse(200, {
        metadata: { build: { id: 'build-1', logUrl: 'https://logs.example.test/build-1' } },
      });
    }
    if (String(url).includes(':run')) return jsonResponse(200, { metadata: {} });
    return jsonResponse(500, {});
  });
  assert.deepEqual(await gcp.runTrigger('example-trigger', 'main'), {
    buildId: null,
    logUrl: null,
  });
  assert.deepEqual(JSON.parse(calls[0].init.body), { source: { branchName: 'main' } });
  assert.deepEqual(await gcp.runTrigger('filled-trigger', 'release'), {
    buildId: 'build-1',
    logUrl: 'https://logs.example.test/build-1',
  });
});

test('cloud methods reject a server error', async () => {
  for (const run of [
    (gcp) => gcp.secretExists('example-secret'),
    (gcp) => gcp.createSecret('example-secret'),
    (gcp) => gcp.getSecret('example-secret'),
    (gcp) => gcp.countSecretVersions('example-secret'),
    (gcp) => gcp.addSecretVersion('example-secret', 'value'),
    (gcp) => gcp.pullMessages('example-sub'),
    (gcp) => gcp.acknowledge('example-sub', ['ack-1']),
    (gcp) => gcp.getTrigger('example-trigger'),
    (gcp) => gcp.runTrigger('example-trigger', 'main'),
  ]) {
    const { gcp } = gcpWith(async () => jsonResponse(500, {}));
    await assert.rejects(run(gcp));
  }
});

test('names with reserved characters are encoded as single path segments', async () => {
  const reserved = 'example/secret?x=1';
  const encoded = encodeURIComponent(reserved);
  const { gcp, calls } = gcpWith(async (url) => {
    const u = String(url);
    if (u.includes('/versions?')) return jsonResponse(200, { totalSize: 1 });
    if (u.includes(':addVersion')) return jsonResponse(200, { name: 'versions/1' });
    if (u.includes(':pull') || u.includes(':acknowledge') || u.includes('/triggers/'))
      return jsonResponse(200, {});
    return jsonResponse(200, { name: `projects/${PROJECT}/secrets/${reserved}` });
  });
  await gcp.secretExists(reserved);
  await gcp.getSecret(reserved);
  await gcp.countSecretVersions(reserved);
  await gcp.addSecretVersion(reserved, 'value');
  await gcp.pullMessages(reserved, 1);
  await gcp.acknowledge(reserved, ['ack-1']);
  await gcp.getTrigger(reserved);
  await gcp.runTrigger(reserved, 'main');
  await gcp.createSecret(reserved);
  for (const call of calls) {
    if (call.url.includes('secretId=')) {
      assert.equal(call.url.includes(`secretId=${encoded}`), true);
      continue;
    }
    assert.equal(call.url.includes(reserved), false, call.url);
    assert.equal(call.url.includes(encoded), true, call.url);
  }
});
