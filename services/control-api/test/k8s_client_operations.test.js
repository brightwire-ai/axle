// Control API Kubernetes client operations: token file reads, ConfigMap and Job
// requests, diagnostics paths, pod logs, and error mapping. Fake fetch and a
// temporary token file only.

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { HttpError } from '../src/http.js';
import { KubeClient, k8sErrorToHttp } from '../src/k8s.js';

const API = 'https://cluster.example.test';

function jsonResponse(status, body) {
  const text = body === undefined ? '' : typeof body === 'string' ? body : JSON.stringify(body);
  return { ok: status >= 200 && status < 300, status, text: async () => text };
}

async function withKube(handler, fn) {
  const dir = mkdtempSync(join(tmpdir(), 'kube-ops-'));
  const tokenPath = join(dir, 'token');
  writeFileSync(tokenPath, '  fixture-token-one  \n');
  const calls = [];
  const kube = new KubeClient({
    apiServer: API,
    tokenPath,
    caPath: '',
    fetchImpl: async (url, init = {}) => {
      calls.push({ url: String(url), init });
      return handler(url, init, calls);
    },
  });
  try {
    return await fn({ kube, calls, tokenPath });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('token file is trimmed, sent as a bearer token, and re-read after rewrite', async () => {
  await withKube(
    async () => jsonResponse(200, { ok: true }),
    async ({ kube, calls, tokenPath }) => {
      await kube.getConfigMap('ns-example', 'cfg-example');
      assert.equal(calls[0].init.headers.authorization, 'Bearer fixture-token-one');
      writeFileSync(tokenPath, 'fixture-token-two\n');
      await kube.getConfigMap('ns-example', 'cfg-example');
      assert.equal(calls[1].init.headers.authorization, 'Bearer fixture-token-two');
    },
  );
});

test('a missing token file rejects without sending a request', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'kube-ops-missing-'));
  try {
    let called = 0;
    const kube = new KubeClient({
      apiServer: API,
      tokenPath: join(dir, 'missing-token'),
      caPath: '',
      fetchImpl: async () => {
        called += 1;
        return jsonResponse(200, {});
      },
    });
    await assert.rejects(kube.listPods('ns-example'));
    assert.equal(called, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('ConfigMap, namespace, and Job methods send the expected method, path, and body', async () => {
  const cases = [
    [
      'getConfigMap',
      (k) => k.getConfigMap('ns-example', 'cfg-example'),
      'GET',
      '/api/v1/namespaces/ns-example/configmaps/cfg-example',
    ],
    [
      'patchConfigMap',
      (k) => k.patchConfigMap('ns-example', 'cfg-example', { data: { key: 'value' } }),
      'PATCH',
      '/api/v1/namespaces/ns-example/configmaps/cfg-example',
      { data: { key: 'value' } },
      'application/merge-patch+json',
    ],
    [
      'listTenantNamespaces default',
      (k) => k.listTenantNamespaces(),
      'GET',
      `/api/v1/namespaces?labelSelector=${encodeURIComponent('axle.dev/tenant')}`,
    ],
    [
      'listTenantNamespaces custom',
      (k) => k.listTenantNamespaces('example.dev/role'),
      'GET',
      `/api/v1/namespaces?labelSelector=${encodeURIComponent('example.dev/role')}`,
    ],
    [
      'createJob',
      (k) => k.createJob('ns-example', { metadata: { name: 'job-example' } }),
      'POST',
      '/apis/batch/v1/namespaces/ns-example/jobs',
      { metadata: { name: 'job-example' } },
    ],
    [
      'getJob',
      (k) => k.getJob('ns-example', 'job-example'),
      'GET',
      '/apis/batch/v1/namespaces/ns-example/jobs/job-example',
    ],
    [
      'listJobs',
      (k) => k.listJobs('ns-example'),
      'GET',
      '/apis/batch/v1/namespaces/ns-example/jobs',
    ],
    [
      'listJobs selector',
      (k) => k.listJobs('ns-example', 'app=example,tier=a/b'),
      'GET',
      `/apis/batch/v1/namespaces/ns-example/jobs?labelSelector=${encodeURIComponent('app=example,tier=a/b')}`,
    ],
    [
      'deleteJob',
      (k) => k.deleteJob('ns-example', 'job-example'),
      'DELETE',
      '/apis/batch/v1/namespaces/ns-example/jobs/job-example',
      { apiVersion: 'v1', kind: 'DeleteOptions', propagationPolicy: 'Background' },
    ],
  ];
  await withKube(
    async () => jsonResponse(200, { items: [] }),
    async ({ kube, calls }) => {
      for (const [name, run, method, path, body, contentType] of cases) {
        calls.length = 0;
        await run(kube);
        assert.equal(calls[0].init.method, method, name);
        assert.equal(calls[0].url, `${API}${path}`, name);
        if (contentType) assert.equal(calls[0].init.headers['content-type'], contentType, name);
        if (body) assert.deepEqual(JSON.parse(calls[0].init.body), body, name);
        else assert.equal(calls[0].init.body, undefined, name);
      }
    },
  );
});

test('deployment restart patches only the restart annotation', async () => {
  await withKube(
    async () => jsonResponse(200, {}),
    async ({ kube, calls }) => {
      await kube.patchDeploymentRestart('ns-example', 'deploy-example', '2026-01-01T00:00:00Z');
      assert.equal(calls[0].init.method, 'PATCH');
      assert.equal(
        calls[0].url,
        `${API}/apis/apps/v1/namespaces/ns-example/deployments/deploy-example`,
      );
      assert.deepEqual(JSON.parse(calls[0].init.body), {
        spec: {
          template: {
            metadata: {
              annotations: { 'kubectl.kubernetes.io/restartedAt': '2026-01-01T00:00:00Z' },
            },
          },
        },
      });
    },
  );
});

test('application sync defaults prune to false and adds refresh only when asked', async () => {
  await withKube(
    async () => jsonResponse(200, {}),
    async ({ kube, calls }) => {
      for (const [input, prune, refresh] of [
        [undefined, false, false],
        [{ prune: true }, true, false],
        [{ refresh: true }, false, true],
      ]) {
        calls.length = 0;
        await kube.patchArgoApplicationSync('ns-example', 'app-example', input);
        const body = JSON.parse(calls[0].init.body);
        assert.equal(body.operation.sync.prune, prune);
        assert.equal(body.spec, undefined);
        assert.deepEqual(
          body.metadata,
          refresh ? { annotations: { 'argocd.argoproj.io/refresh': 'hard' } } : undefined,
        );
      }
    },
  );
});

test('diagnostic reads use the expected namespace paths and limits', async () => {
  const cases = [
    [(k) => k.listPods('ns-example'), '/api/v1/namespaces/ns-example/pods'],
    [(k) => k.listEvents('ns-example'), '/api/v1/namespaces/ns-example/events'],
    [(k) => k.listEvents('ns-example', 25), '/api/v1/namespaces/ns-example/events?limit=25'],
    [
      (k) => k.listExternalSecrets('ns-example'),
      '/apis/external-secrets.io/v1/namespaces/ns-example/externalsecrets?limit=500',
    ],
    [
      (k) => k.listExternalSecrets('ns-example', 10),
      '/apis/external-secrets.io/v1/namespaces/ns-example/externalsecrets?limit=10',
    ],
    [
      (k) => k.listArgoApplications('ns-example'),
      '/apis/argoproj.io/v1alpha1/namespaces/ns-example/applications',
    ],
    [
      (k) => k.getArgoApplication('ns-example', 'app-example'),
      '/apis/argoproj.io/v1alpha1/namespaces/ns-example/applications/app-example',
    ],
    [
      (k) => k.getDeployment('ns-example', 'deploy-example'),
      '/apis/apps/v1/namespaces/ns-example/deployments/deploy-example',
    ],
  ];
  await withKube(
    async () => jsonResponse(200, { items: [] }),
    async ({ kube, calls }) => {
      for (const [run, path] of cases) {
        calls.length = 0;
        await run(kube);
        assert.equal(calls[0].init.method, 'GET');
        assert.equal(calls[0].url, `${API}${path}`);
      }
    },
  );
});

test('podLogs omits empty parameters, keeps zero and false, and returns plain text', async () => {
  await withKube(
    async () => jsonResponse(200, 'plain log line\n'),
    async ({ kube, calls }) => {
      const text = await kube.podLogs('ns-example', 'pod-example', {
        container: 'app',
        tailLines: 0,
        previous: false,
        sinceSeconds: undefined,
        limitBytes: null,
        timestamps: '',
      });
      assert.equal(text, 'plain log line\n');
      const url = new URL(calls[0].url);
      assert.equal(url.searchParams.get('container'), 'app');
      assert.equal(url.searchParams.get('tailLines'), '0');
      assert.equal(url.searchParams.get('previous'), 'false');
      assert.equal(url.searchParams.has('sinceSeconds'), false);
      assert.equal(url.searchParams.has('limitBytes'), false);
      assert.equal(url.searchParams.has('timestamps'), false);
    },
  );
});

test('an empty Kubernetes body returns an empty object', async () => {
  await withKube(
    async () => jsonResponse(200, ''),
    async ({ kube }) => {
      assert.deepEqual(await kube.getConfigMap('ns-example', 'cfg-example'), {});
    },
  );
  await withKube(
    async () => jsonResponse(200, 'not-json'),
    async ({ kube }) => {
      assert.deepEqual(await kube.getConfigMap('ns-example', 'cfg-example'), { raw: 'not-json' });
    },
  );
});

test('Kubernetes JSON errors use message, then reason, then a generic error', async () => {
  for (const [body, match] of [
    [{ message: 'upstream-detail' }, /upstream-detail/],
    [{ reason: 'NotFound' }, /NotFound/],
    [{}, /error/],
  ]) {
    await withKube(
      async () => jsonResponse(404, body),
      async ({ kube }) => {
        await assert.rejects(kube.getJob('ns-example', 'job-example'), (err) => {
          assert.equal(err.status, 404);
          assert.match(err.message, match);
          return true;
        });
      },
    );
  }
});

test('a non-JSON text-request error is truncated to 200 characters', async () => {
  await withKube(
    async () => jsonResponse(500, 'n'.repeat(250)),
    async ({ kube }) => {
      await assert.rejects(kube.podLogs('ns-example', 'pod-example'), (err) => {
        assert.equal(err.status, 500);
        assert.match(err.message, new RegExp(`: ${'n'.repeat(200)}$`));
        assert.equal(err.message.includes('n'.repeat(201)), false);
        return true;
      });
    },
  );
});

test('a network rejection is propagated', async () => {
  await withKube(
    async () => {
      throw new Error('network-down');
    },
    async ({ kube }) => {
      await assert.rejects(kube.listPods('ns-example'), /network-down/);
    },
  );
});

test('k8sErrorToHttp maps 404 to 409 and other failures to 502 without the upstream message', () => {
  for (const [status, http, message] of [
    [404, 409, 'directive channel not found in tenant namespace'],
    [403, 502, 'control api is not permitted to write the directive channel'],
    [500, 502, 'directive channel unavailable'],
  ]) {
    const mapped = k8sErrorToHttp(Object.assign(new Error('upstream-secret-detail'), { status }));
    assert.ok(mapped instanceof HttpError);
    assert.equal(mapped.status, http);
    assert.equal(mapped.message, message);
    assert.equal(mapped.message.includes('upstream-secret-detail'), false);
  }
});
