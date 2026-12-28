// Read-only Azure cloud power inventory tests (plan section 4.2): support matrix rows,
// installation-tag filtering, GET-only calls inside the subscription, and per-resource failures.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AzurePowerInventory, loadPowerMatrix, matrixRowFor } from '../src/cloud/azure-power.js';

const HOST = 'https://management.azure.com';
const SUB_ID = '00000000-0000-0000-0000-000000000001';
const OTHER_SUB = '11111111-1111-1111-1111-111111111111';
const INSTALLATION = 'example';
const TAG = 'axle-installation';

function json(status, body) {
  return { ok: status < 400, status, json: async () => body };
}

function resource(type, name, tags = { [TAG]: INSTALLATION }) {
  return {
    id: `/subscriptions/${SUB_ID}/resourceGroups/example-rg/providers/${type}/${name}`,
    name,
    type,
    tags,
  };
}

function makeFetch(calls, respond) {
  return async (url, init = {}) => {
    calls.push({ url: String(url), method: init.method || 'GET', headers: init.headers || {} });
    return respond(String(url), init);
  };
}

function inventory(calls, respond, extra = {}) {
  return new AzurePowerInventory({
    subscriptionId: SUB_ID,
    installation: INSTALLATION,
    tokenSource: async () => 'azure-mgmt-token',
    fetchImpl: makeFetch(calls, respond),
    ...extra,
  });
}

function assertInsideSubscription(calls) {
  for (const call of calls) {
    assert.equal(call.method, 'GET');
    assert.ok(
      call.url.startsWith(`${HOST}/subscriptions/${SUB_ID}/`),
      `URL left the subscription: ${call.url}`,
    );
  }
}

test('tagged cluster, PostgreSQL server, and NAT gateway keep matrix pause and live state', async () => {
  const calls = [];
  const cluster = resource('Microsoft.ContainerService/managedClusters', 'example-cluster');
  const server = resource('Microsoft.DBforPostgreSQL/flexibleServers', 'example-pg');
  const nat = resource('Microsoft.Network/natGateways', 'example-nat');
  const inv = inventory(calls, (url) => {
    if (url.includes('/resources?')) return json(200, { value: [nat, server, cluster] });
    if (url.includes('Microsoft.ContainerService/managedClusters')) {
      assert.match(url, /api-version=2024-09-01/);
      return json(200, { properties: { powerState: { code: 'Stopped' } } });
    }
    if (url.includes('Microsoft.DBforPostgreSQL/flexibleServers')) {
      assert.match(url, /api-version=2024-08-01/);
      return json(200, { properties: { state: 'Ready' } });
    }
    return json(500, { error: 'unexpected' });
  });

  const out = await inv.list();
  assert.equal(out.schema, 'cloud-power-inventory.v1');
  assert.equal(out.provider, 'azure');
  assert.equal(out.installation, INSTALLATION);
  assert.equal(out.resources.length, 3);
  assert.deepEqual(
    out.resources.map((row) => row.name),
    ['example-cluster', 'example-pg', 'example-nat'],
  );

  const listed = Object.fromEntries(out.resources.map((row) => [row.name, row]));
  assert.equal(listed['example-cluster'].supported, true);
  assert.equal(listed['example-cluster'].pause, 'stop');
  assert.equal(listed['example-cluster'].resume, 'start');
  assert.equal(listed['example-cluster'].state, 'Stopped');
  assert.equal(listed['example-pg'].supported, true);
  assert.equal(listed['example-pg'].pause, 'stop');
  assert.equal(listed['example-pg'].state, 'Ready');
  assert.equal(listed['example-nat'].supported, false);
  assert.equal(listed['example-nat'].pause, null);
  assert.equal(listed['example-nat'].state, null);
  assert.equal(listed['example-nat'].reason, 'no stop operation');
  assert.deepEqual(out.unavailable, []);
  assert.equal(calls.length, 3);
  assert.equal(calls[0].headers.authorization, 'Bearer azure-mgmt-token');
  const filter = new URL(calls[0].url).searchParams.get('$filter');
  assert.equal(filter, `tagName eq '${TAG}' and tagValue eq '${INSTALLATION}'`);
  assertInsideSubscription(calls);
});

test('a listed resource whose tag value differs is left out', async () => {
  const calls = [];
  const owned = resource('Microsoft.Network/natGateways', 'example-nat');
  const foreign = resource('Microsoft.Network/natGateways', 'other-nat', {
    [TAG]: 'someone-else',
  });
  const inv = inventory(calls, () => json(200, { value: [owned, foreign] }));
  const out = await inv.list();
  assert.deepEqual(
    out.resources.map((row) => row.name),
    ['example-nat'],
  );
  assertInsideSubscription(calls);
});

test('a resource type missing from the matrix is unsupported', async () => {
  const calls = [];
  const disk = resource('Microsoft.Compute/disks', 'example-disk');
  const inv = inventory(calls, () => json(200, { value: [disk] }));
  const out = await inv.list();
  assert.equal(out.resources.length, 1);
  assert.equal(out.resources[0].supported, false);
  assert.equal(out.resources[0].reason, 'not in the support matrix');
  assert.equal(out.resources[0].state, null);
  assert.equal(calls.length, 1);
});

test('every recorded fetch is GET inside the subscription', async () => {
  const calls = [];
  const cluster = resource('Microsoft.ContainerService/managedClusters', 'example-cluster');
  const mysql = resource('Microsoft.DBforMySQL/flexibleServers', 'example-mysql');
  const inv = inventory(calls, (url) => {
    if (url.includes('/resources?')) return json(200, { value: [mysql, cluster] });
    if (url.includes('managedClusters')) {
      return json(200, { properties: { powerState: { code: 'Running' } } });
    }
    assert.match(url, /api-version=2023-12-30/);
    return json(200, { properties: { state: 'Stopped' } });
  });
  const out = await inv.list();
  assert.equal(out.resources[1].state, 'Stopped');
  assert.ok(calls.length >= 1);
  assertInsideSubscription(calls);
});

test('armGet refuses another host or subscription, and a foreign nextLink is not followed', async () => {
  const calls = [];
  const inv = inventory(calls, (url) => {
    if (url.includes('/resources?')) {
      return json(200, {
        value: [resource('Microsoft.Network/natGateways', 'example-nat')],
        nextLink: 'https://evil.example.com/steal',
      });
    }
    return json(500, {});
  });

  await assert.rejects(
    () => inv.armGet(`https://evil.example.com/subscriptions/${SUB_ID}/resources`),
    /outside the subscription/,
  );
  await assert.rejects(
    () => inv.armGet(`${HOST}/subscriptions/${OTHER_SUB}/resources?api-version=2021-04-01`),
    /outside the subscription/,
  );
  assert.equal(calls.length, 0);

  const out = await inv.list();
  assert.deepEqual(
    out.resources.map((row) => row.name),
    ['example-nat'],
  );
  assert.equal(calls.length, 1);
  assert.equal(
    calls.some((call) => call.url.includes('evil.example.com')),
    false,
  );
  assertInsideSubscription(calls);
});

test('a failed state read is unknown and the other resources still return', async () => {
  const calls = [];
  const cluster = resource('Microsoft.ContainerService/managedClusters', 'example-cluster');
  const server = resource('Microsoft.DBforPostgreSQL/flexibleServers', 'example-pg');
  const inv = inventory(calls, (url) => {
    if (url.includes('/resources?')) return json(200, { value: [cluster, server] });
    if (url.includes('managedClusters')) return json(503, { error: 'unavailable' });
    return json(200, { properties: { state: 'Ready' } });
  });
  const out = await inv.list();
  const listed = Object.fromEntries(out.resources.map((row) => [row.name, row]));
  assert.equal(listed['example-cluster'].state, 'unknown');
  assert.equal(listed['example-cluster'].supported, true);
  assert.equal(listed['example-pg'].state, 'Ready');
  assert.equal(out.unavailable.length, 1);
  assert.equal(out.unavailable[0].id, cluster.id);
  assert.match(out.unavailable[0].reason, /503/);
  assertInsideSubscription(calls);
});

test('a quote in installation is rejected by the constructor', () => {
  assert.throws(
    () =>
      new AzurePowerInventory({
        subscriptionId: SUB_ID,
        installation: "example'id",
        tokenSource: async () => 'tok',
      }),
    /installation is invalid/,
  );
});

test('every matrix row has an https docs URL, and unsupported rows have a reason', () => {
  const matrix = loadPowerMatrix();
  assert.equal(matrix.schema, 'cloud-power-matrix.v1');
  assert.ok(matrix.rows.length > 0);
  for (const row of matrix.rows) {
    assert.equal(typeof row.docs, 'string');
    assert.ok(row.docs.length > 0);
    assert.ok(row.docs.startsWith('https://'));
    if (!row.supported) {
      assert.equal(typeof row.reason, 'string');
      assert.ok(row.reason.length > 0);
      assert.equal(row.pause, null);
      assert.equal(row.resume, null);
    }
  }
  const cluster = matrixRowFor(matrix, 'azure', 'microsoft.containerservice/managedclusters');
  assert.equal(cluster.resourceType, 'Microsoft.ContainerService/managedClusters');
  assert.equal(matrixRowFor(matrix, 'azure', 'Microsoft.Compute/disks'), null);
});

test('runner.installed is true only when runnerWorkflowId is set', async () => {
  const idle = await new AzurePowerInventory({
    subscriptionId: SUB_ID,
    installation: INSTALLATION,
    tokenSource: null,
    fetchImpl: async () => {
      throw new Error('must not be called');
    },
  }).list();
  assert.equal(idle.runner.installed, false);
  assert.deepEqual(idle.resources, []);
  assert.deepEqual(idle.unavailable, [
    { id: null, reason: 'azure power inventory identity is not configured' },
  ]);

  const armed = await new AzurePowerInventory({
    subscriptionId: SUB_ID,
    installation: INSTALLATION,
    tokenSource: null,
    runnerWorkflowId: 'example-runner',
    fetchImpl: async () => {
      throw new Error('must not be called');
    },
  }).list();
  assert.equal(armed.runner.installed, true);
});

test('a resource id with dot segments cannot leave the subscription', async () => {
  const calls = [];
  const inv = inventory(calls, () => json(200, {}));
  await assert.rejects(
    inv.armGet(`${HOST}/subscriptions/${SUB_ID}/../${OTHER_SUB}/resources?api-version=2021-04-01`),
    /outside the subscription/,
  );
  await assert.rejects(
    inv.armGet(`${HOST}/subscriptions/${SUB_ID}/%2e%2e/${OTHER_SUB}/resources`),
    /outside the subscription/,
  );
  assert.equal(calls.length, 0);
});

test('a failed list read is reported as unavailable and does not throw', async () => {
  const calls = [];
  const inv = inventory(calls, () => json(403, {}));
  const out = await inv.list();
  assert.deepEqual(out.resources, []);
  assert.equal(out.unavailable.length, 1);
  assert.equal(out.unavailable[0].id, null);
  assert.match(out.unavailable[0].reason, /403/);
});

test('a nextLink with an encoded slash in its query is followed', async () => {
  const calls = [];
  const next = `${HOST}/subscriptions/${SUB_ID}/resources?api-version=2021-04-01&$skiptoken=ab%2Fcd%3D`;
  const inv = inventory(calls, (url) => {
    if (url === next)
      return json(200, { value: [resource('Microsoft.Network/natGateways', 'nat-b')] });
    return json(200, {
      value: [resource('Microsoft.Network/natGateways', 'nat-a')],
      nextLink: next,
    });
  });
  const out = await inv.list();
  assert.deepEqual(
    out.resources.map((r) => r.name),
    ['nat-a', 'nat-b'],
  );
  assert.deepEqual(out.unavailable, []);
});
