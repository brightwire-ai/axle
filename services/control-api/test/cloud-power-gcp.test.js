// Read-only Google Cloud power inventory tests (issue #2240, plan section 4.2 & 5 unit 3):
// support matrix rows, axle-installation label filtering, GET-only calls inside the project,
// Autopilot cluster unsupported with reason, Cloud SQL & workstation supported with
// "runner not installed", per-API failures, and opt-in IAM role assertions.

import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { test } from 'node:test';
import { loadPowerMatrix, matrixRowFor } from '../src/cloud/azure-power.js';
import { GcpPowerInventory, RUNNER_NOT_INSTALLED } from '../src/cloud/gcp-power.js';

const PROJECT = 'example-project';
const OTHER_PROJECT = 'other-project';
const INSTALLATION = 'example-install';
const LABEL = 'axle-installation';

const GKE_HOST = 'https://container.googleapis.com';
const SQL_HOST = 'https://sqladmin.googleapis.com';
const COMPUTE_HOST = 'https://compute.googleapis.com';

function json(status, body) {
  return { ok: status < 400, status, json: async () => body };
}

function makeFetch(calls, respond) {
  return async (url, init = {}) => {
    calls.push({ url: String(url), method: init.method || 'GET', headers: init.headers || {} });
    return respond(String(url), init);
  };
}

function inventory(calls, respond, extra = {}) {
  return new GcpPowerInventory({
    projectId: PROJECT,
    installation: INSTALLATION,
    tokenSource: async () => 'gcp-metadata-token',
    fetchImpl: makeFetch(calls, respond),
    ...extra,
  });
}

function assertInsideProject(calls) {
  for (const call of calls) {
    assert.equal(call.method, 'GET');
    assert.ok(
      call.url.startsWith(`${GKE_HOST}/v1/projects/${PROJECT}/`) ||
        call.url.startsWith(`${SQL_HOST}/sql/v1beta4/projects/${PROJECT}/`) ||
        call.url.startsWith(`${COMPUTE_HOST}/compute/v1/projects/${PROJECT}/`),
      `URL left the project: ${call.url}`,
    );
  }
}

test('labelled Autopilot cluster is unsupported; Cloud SQL and workstation are supported with runner not installed', async () => {
  const calls = [];
  const inv = inventory(calls, (url) => {
    if (url.startsWith(`${GKE_HOST}/`)) {
      return json(200, {
        clusters: [
          {
            name: 'example-cluster',
            location: 'us-central1',
            selfLink: `${GKE_HOST}/v1/projects/${PROJECT}/locations/us-central1/clusters/example-cluster`,
            status: 'RUNNING',
            autopilot: { enabled: true },
            resourceLabels: { [LABEL]: INSTALLATION, 'axle-component': 'gke' },
          },
        ],
      });
    }
    if (url.startsWith(`${SQL_HOST}/`)) {
      return json(200, {
        items: [
          {
            name: 'example-pg',
            region: 'us-central1',
            selfLink: `${SQL_HOST}/sql/v1beta4/projects/${PROJECT}/instances/example-pg`,
            state: 'RUNNABLE',
            settings: {
              activationPolicy: 'ALWAYS',
              userLabels: { [LABEL]: INSTALLATION, 'axle-component': 'sql' },
            },
          },
        ],
      });
    }
    if (url.startsWith(`${COMPUTE_HOST}/`)) {
      return json(200, {
        items: {
          'zones/us-central1-a': {
            instances: [
              {
                name: 'example-workstation',
                zone: `${COMPUTE_HOST}/compute/v1/projects/${PROJECT}/zones/us-central1-a`,
                selfLink: `${COMPUTE_HOST}/compute/v1/projects/${PROJECT}/zones/us-central1-a/instances/example-workstation`,
                status: 'RUNNING',
                labels: { [LABEL]: INSTALLATION, 'axle-component': 'workstation' },
              },
            ],
          },
          'zones/us-central1-b': {
            warning: { code: 'NO_RESULTS_ON_PAGE', message: 'No results' },
          },
        },
      });
    }
    return json(500, { error: 'unexpected' });
  });

  const out = await inv.list();
  assert.equal(out.schema, 'cloud-power-inventory.v1');
  assert.equal(out.provider, 'gcp');
  assert.equal(out.installation, INSTALLATION);
  assert.equal(out.runner.installed, false);
  assert.deepEqual(out.unavailable, []);
  assert.equal(out.resources.length, 3);

  const byName = Object.fromEntries(out.resources.map((row) => [row.name, row]));

  assert.equal(byName['example-cluster'].type, 'container.googleapis.com/Cluster');
  assert.equal(byName['example-cluster'].supported, false);
  assert.equal(byName['example-cluster'].pause, null);
  assert.equal(byName['example-cluster'].resume, null);
  assert.equal(byName['example-cluster'].state, 'RUNNING');
  assert.match(byName['example-cluster'].reason, /no cluster stop/i);
  assert.match(byName['example-cluster'].reason, /scale to zero/i);
  assert.ok(byName['example-cluster'].docs.startsWith('https://cloud.google.com/'));

  assert.equal(byName['example-pg'].type, 'sqladmin.googleapis.com/Instance');
  assert.equal(byName['example-pg'].supported, true);
  assert.equal(byName['example-pg'].pause, 'stop');
  assert.equal(byName['example-pg'].resume, 'start');
  assert.equal(byName['example-pg'].state, 'RUNNABLE');
  assert.equal(byName['example-pg'].reason, RUNNER_NOT_INSTALLED);
  assert.ok(byName['example-pg'].docs.startsWith('https://cloud.google.com/'));

  assert.equal(byName['example-workstation'].type, 'compute.googleapis.com/Instance');
  assert.equal(byName['example-workstation'].supported, true);
  assert.equal(byName['example-workstation'].pause, 'stop');
  assert.equal(byName['example-workstation'].resume, 'start');
  assert.equal(byName['example-workstation'].state, 'RUNNING');
  assert.equal(byName['example-workstation'].reason, RUNNER_NOT_INSTALLED);
  assert.ok(byName['example-workstation'].docs.startsWith('https://cloud.google.com/'));

  assert.equal(calls.length, 3);
  for (const call of calls) {
    assert.equal(call.headers.authorization, 'Bearer gcp-metadata-token');
  }
  assertInsideProject(calls);
});

test('unlabelled and foreign-installation resources are excluded across all three APIs', async () => {
  const calls = [];
  const inv = inventory(calls, (url) => {
    if (url.startsWith(`${GKE_HOST}/`)) {
      return json(200, {
        clusters: [
          {
            name: 'owned-cluster',
            location: 'us-central1',
            status: 'RUNNING',
            autopilot: { enabled: true },
            resourceLabels: { [LABEL]: INSTALLATION },
          },
          {
            name: 'unlabelled-cluster',
            location: 'us-central1',
            status: 'RUNNING',
            autopilot: { enabled: true },
          },
          {
            name: 'foreign-cluster',
            location: 'us-central1',
            status: 'RUNNING',
            autopilot: { enabled: true },
            resourceLabels: { [LABEL]: 'other-install' },
          },
        ],
      });
    }
    if (url.startsWith(`${SQL_HOST}/`)) {
      return json(200, {
        items: [
          {
            name: 'owned-pg',
            state: 'RUNNABLE',
            settings: { userLabels: { [LABEL]: INSTALLATION } },
          },
          {
            name: 'unlabelled-pg',
            state: 'RUNNABLE',
            settings: {},
          },
          {
            name: 'foreign-pg',
            state: 'RUNNABLE',
            settings: { userLabels: { [LABEL]: 'other-install' } },
          },
        ],
      });
    }
    if (url.startsWith(`${COMPUTE_HOST}/`)) {
      return json(200, {
        items: {
          'zones/us-central1-a': {
            instances: [
              { name: 'owned-vm', status: 'RUNNING', labels: { [LABEL]: INSTALLATION } },
              { name: 'unlabelled-vm', status: 'RUNNING' },
              { name: 'foreign-vm', status: 'RUNNING', labels: { [LABEL]: 'other-install' } },
            ],
          },
        },
      });
    }
    return json(500, {});
  });

  const out = await inv.list();
  assert.deepEqual(
    out.resources.map((row) => row.name),
    ['owned-vm', 'owned-cluster', 'owned-pg'],
  );
  assertInsideProject(calls);
});

test('a failed API read is reported under unavailable while the other APIs still return', async () => {
  const calls = [];
  const inv = inventory(calls, (url) => {
    if (url.startsWith(`${GKE_HOST}/`)) return json(403, { error: 'denied' });
    if (url.startsWith(`${SQL_HOST}/`)) {
      return json(200, {
        items: [
          {
            name: 'example-pg',
            state: 'RUNNABLE',
            settings: { userLabels: { [LABEL]: INSTALLATION } },
          },
        ],
      });
    }
    if (url.startsWith(`${COMPUTE_HOST}/`)) {
      return json(200, {
        items: {
          'zones/us-central1-a': {
            instances: [
              {
                name: 'example-workstation',
                status: 'TERMINATED',
                labels: { [LABEL]: INSTALLATION },
              },
            ],
          },
        },
      });
    }
    return json(500, {});
  });

  const out = await inv.list();
  assert.deepEqual(
    out.resources.map((row) => row.name),
    ['example-workstation', 'example-pg'],
  );
  assert.equal(out.unavailable.length, 1);
  assert.equal(out.unavailable[0].id, null);
  assert.match(out.unavailable[0].reason, /container\.clusters\.list/);
  assert.match(out.unavailable[0].reason, /403/);
  assertInsideProject(calls);
});

test('pagination follows nextPageToken for Cloud SQL and Compute Engine', async () => {
  const calls = [];
  const inv = inventory(calls, (url) => {
    if (url.startsWith(`${GKE_HOST}/`)) return json(200, {});
    if (url.startsWith(`${SQL_HOST}/`)) {
      if (url.includes('pageToken=sql-p2')) {
        return json(200, {
          items: [
            {
              name: 'sql-b',
              state: 'STOPPED',
              settings: { userLabels: { [LABEL]: INSTALLATION } },
            },
          ],
        });
      }
      return json(200, {
        items: [
          {
            name: 'sql-a',
            state: 'RUNNABLE',
            settings: { userLabels: { [LABEL]: INSTALLATION } },
          },
        ],
        nextPageToken: 'sql-p2',
      });
    }
    if (url.startsWith(`${COMPUTE_HOST}/`)) {
      if (url.includes('pageToken=vm-p2')) {
        return json(200, {
          items: {
            'zones/us-central1-b': {
              instances: [
                { name: 'vm-b', status: 'TERMINATED', labels: { [LABEL]: INSTALLATION } },
              ],
            },
          },
        });
      }
      return json(200, {
        items: {
          'zones/us-central1-a': {
            instances: [{ name: 'vm-a', status: 'RUNNING', labels: { [LABEL]: INSTALLATION } }],
          },
        },
        nextPageToken: 'vm-p2',
      });
    }
    return json(500, {});
  });

  const out = await inv.list();
  assert.deepEqual(
    out.resources.map((row) => row.name),
    ['vm-a', 'vm-b', 'sql-a', 'sql-b'],
  );
  assert.deepEqual(out.unavailable, []);
  assertInsideProject(calls);
});

test('gcpGet refuses another host, another project, dot segments, and encoded slashes', async () => {
  const calls = [];
  const inv = inventory(calls, () => json(200, {}));
  const prefix = `${SQL_HOST}/sql/v1beta4/projects/${PROJECT}/`;
  await assert.rejects(
    () => inv.gcpGet(`https://evil.example.com/sql/v1beta4/projects/${PROJECT}/instances`, prefix),
    /outside the project/,
  );
  await assert.rejects(
    () => inv.gcpGet(`${SQL_HOST}/sql/v1beta4/projects/${OTHER_PROJECT}/instances`, prefix),
    /outside the project/,
  );
  await assert.rejects(
    () =>
      inv.gcpGet(
        `${SQL_HOST}/sql/v1beta4/projects/${PROJECT}/../${OTHER_PROJECT}/instances`,
        prefix,
      ),
    /outside the project/,
  );
  await assert.rejects(
    () =>
      inv.gcpGet(
        `${SQL_HOST}/sql/v1beta4/projects/${PROJECT}/%2e%2e/${OTHER_PROJECT}/instances`,
        prefix,
      ),
    /outside the project/,
  );
  assert.equal(calls.length, 0);
});

test('constructor validates projectId and installation, and missing tokenSource fails closed', async () => {
  assert.throws(
    () => new GcpPowerInventory({ projectId: '../bad', installation: INSTALLATION }),
    /projectId is invalid/,
  );
  assert.throws(
    () => new GcpPowerInventory({ projectId: PROJECT, installation: "bad'mark" }),
    /installation is invalid/,
  );

  const idle = await new GcpPowerInventory({
    projectId: PROJECT,
    installation: INSTALLATION,
    tokenSource: null,
    fetchImpl: async () => {
      throw new Error('must not be called');
    },
  }).list();
  assert.equal(idle.runner.installed, false);
  assert.deepEqual(idle.resources, []);
  assert.deepEqual(idle.unavailable, [
    { id: null, reason: 'gcp power inventory identity is not configured' },
  ]);
});

test('GCP matrix rows cover Autopilot, Cloud SQL, Compute Engine, and non-stoppable types with https docs', () => {
  const matrix = loadPowerMatrix();
  const gcpRows = matrix.rows.filter((row) => row.provider === 'gcp');
  assert.ok(gcpRows.length >= 9);
  for (const row of gcpRows) {
    assert.ok(row.docs.startsWith('https://cloud.google.com/'), `bad docs URL: ${row.docs}`);
    if (!row.supported) {
      assert.equal(typeof row.reason, 'string');
      assert.ok(row.reason.length > 0);
      assert.equal(row.pause, null);
      assert.equal(row.resume, null);
    }
  }
  const cluster = matrixRowFor(matrix, 'gcp', 'container.googleapis.com/Cluster');
  assert.equal(cluster.supported, false);
  assert.match(cluster.reason, /scale to zero/i);

  const sql = matrixRowFor(matrix, 'gcp', 'sqladmin.googleapis.com/Instance');
  assert.equal(sql.supported, true);
  assert.equal(sql.pause, 'stop');
  assert.equal(sql.resume, 'start');

  const vm = matrixRowFor(matrix, 'gcp', 'compute.googleapis.com/Instance');
  assert.equal(vm.supported, true);
  assert.equal(vm.pause, 'stop');
  assert.equal(vm.resume, 'start');

  const run = matrixRowFor(matrix, 'gcp', 'run.googleapis.com/Service');
  assert.equal(run.supported, false);
  assert.match(run.reason, /scales to zero/i);
});

test('GCP opt-in power reader IAM role is read/get/list only and defaults off', () => {
  const tf = readFileSync(
    new URL('../../../terraform/gcp/modules/identities/main.tf', import.meta.url),
    'utf8',
  );
  const start = tf.indexOf('resource "google_project_iam_custom_role" "control_api_power_reader"');
  const end = tf.indexOf('resource "google_project_iam_member" "control_api_power_reader"');
  assert.ok(start > 0 && end > start, 'control_api_power_reader custom role must exist');
  const block = tf.slice(start, end);
  const permissions = [...block.matchAll(/"([a-z]+\.[a-z]+\.[a-z]+)"/g)].map((m) => m[1]);
  assert.deepEqual(permissions, [
    'cloudsql.instances.get',
    'cloudsql.instances.list',
    'compute.instances.get',
    'compute.instances.list',
    'container.clusters.get',
    'container.clusters.list',
  ]);
  for (const perm of permissions) {
    assert.doesNotMatch(
      perm,
      /\.(create|update|patch|delete|stop|start|restart|reset|set|admin)\b/i,
      `mutating permission forbidden: ${perm}`,
    );
  }

  const moduleVars = readFileSync(
    new URL('../../../terraform/gcp/modules/identities/variables.tf', import.meta.url),
    'utf8',
  );
  assert.match(
    moduleVars,
    /variable "control_api_power_reader_enabled"[\s\S]*?default\s+=\s+false/,
  );

  // The installation's environment root is not part of the public snapshot.
  const rootVarsUrl = new URL(
    '../../../terraform/gcp/envs/example-env/variables.tf',
    import.meta.url,
  );
  if (existsSync(rootVarsUrl)) {
    const rootVars = readFileSync(
      new URL('../../../terraform/gcp/envs/example-env/variables.tf', import.meta.url),
      'utf8',
    );
    assert.match(
      rootVars,
      /variable "control_api_power_reader_enabled"[\s\S]*?default\s+=\s+false/,
    );

    const rootMain = readFileSync(
      new URL('../../../terraform/gcp/envs/example-env/main.tf', import.meta.url),
      'utf8',
    );
    assert.match(rootMain, /axle-installation\s*=\s*local\.installation/);
    assert.match(
      rootMain,
      /control_api_power_reader_enabled\s*=\s*var\.control_api_power_reader_enabled/,
    );
  }
});
