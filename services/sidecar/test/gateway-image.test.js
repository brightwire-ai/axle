// Telemetry and diagnostic report the gateway image config digest and the runtime
// digest separately. A pod read failure leaves null fields and still posts telemetry.

import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { loadConfig } from '../src/config.js';
import { Gateway, GatewayRpc } from '../src/gateway.js';
import { observeGatewayImage, parseSha256Digest } from '../src/gateway-image.js';
import { createHandlers } from '../src/handlers.js';
import { KubeClient } from '../src/k8s.js';
import { buildTelemetryBody, TelemetryLoop } from '../src/telemetry-loop.js';
import { FakeGateway } from './fake_gateway.js';

const SPEC = 'sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const RUNTIME = 'sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
const CONFIGURED = `registry.example.test/axle/gateway@${SPEC}`;

const okFetch = async () => ({ ok: true, status: 200, json: async () => ({ ok: true }) });

function stubPod({ specDigest = SPEC, runtimeDigest = RUNTIME } = {}) {
  return {
    spec: {
      containers: [{ name: 'gateway', image: `registry.example.test/axle/gateway@${specDigest}` }],
    },
    status: {
      containerStatuses: [
        { name: 'gateway', imageID: `registry.example.test/axle/gateway@${runtimeDigest}` },
      ],
    },
  };
}

test('parseSha256Digest reads repo@sha256 and bare digest forms', () => {
  assert.equal(parseSha256Digest(`registry.example.test/axle/gateway@${SPEC}`), SPEC);
  assert.equal(parseSha256Digest(SPEC), SPEC);
  assert.equal(parseSha256Digest('registry.example.test/axle/gateway:dev'), null);
});

test('loadConfig reads AXLE_GATEWAY_IMAGE_REF', () => {
  const cfg = loadConfig({
    AXLE_TENANT_SLUG: 'example',
    AXLE_CONTROL_API_URL: 'http://control-api.example.test:8080',
    AXLE_GATEWAY_IMAGE_REF: CONFIGURED,
  });
  assert.equal(cfg.gatewayImageRef, CONFIGURED);
});

test('KubeClient.getPod GETs the named pod', async () => {
  const calls = [];
  const kube = new KubeClient({
    apiServer: 'https://kubernetes.example.test',
    tokenPath: '/dev/null',
    namespace: 'spoke-example',
    fetchImpl: async (url, opts) => {
      calls.push({ url, method: opts.method });
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify(stubPod()),
      };
    },
  });
  kube.token = () => 'test-token';
  const pod = await kube.getPod('gateway-0');
  assert.equal(calls[0].method, 'GET');
  assert.equal(
    calls[0].url,
    'https://kubernetes.example.test/api/v1/namespaces/spoke-example/pods/gateway-0',
  );
  assert.equal(pod.spec.containers[0].name, 'gateway');
});

test('matches is false when spec and runtime digests differ', async () => {
  const image = await observeGatewayImage({
    kube: { getPod: async () => stubPod() },
    podName: 'gateway-0',
    configuredRef: CONFIGURED,
  });
  assert.deepEqual(image, {
    configuredRef: CONFIGURED,
    specDigest: SPEC,
    runtimeDigest: RUNTIME,
    matches: false,
  });
});

test('matches is true when spec and runtime digests agree', async () => {
  const image = await observeGatewayImage({
    kube: { getPod: async () => stubPod({ runtimeDigest: SPEC }) },
    podName: 'gateway-0',
    configuredRef: CONFIGURED,
  });
  assert.equal(image.matches, true);
  assert.equal(image.specDigest, SPEC);
  assert.equal(image.runtimeDigest, SPEC);
});

test('pod read failure returns null digests and a short error class', async () => {
  const err = new Error('kubernetes GET /pods/gateway-0 -> 404: missing');
  err.status = 404;
  const image = await observeGatewayImage({
    kube: {
      getPod: async () => {
        throw err;
      },
    },
    podName: 'gateway-0',
    configuredRef: CONFIGURED,
  });
  assert.equal(image.configuredRef, CONFIGURED);
  assert.equal(image.specDigest, null);
  assert.equal(image.runtimeDigest, null);
  assert.equal(image.matches, null);
  assert.equal(image.error, 'not-found');
});

test('telemetry and diagnostic include gatewayImage from a stubbed pod read', async () => {
  const dir = await fs.mkdtemp(join(tmpdir(), 'axle-gw-image-'));
  try {
    await fs.writeFile(join(dir, 'pack.yaml'), 'name: test\nversion: 0.1.0\n');
    const gwDouble = new FakeGateway({ serverVersion: '2026.10.35' });
    const rpc = new GatewayRpc({
      url: 'http://127.0.0.1:3737',
      token: 'gw-token',
      WebSocketImpl: gwDouble.socketClass(),
      timeoutMs: 2000,
    });
    const gateway = new Gateway({
      url: 'http://127.0.0.1:3737',
      fetchImpl: okFetch,
      rpc,
    });
    const cfg = loadConfig({
      AXLE_TENANT_SLUG: 'example',
      AXLE_CONTROL_API_URL: 'http://control-api.example.test:8080',
      AXLE_GATEWAY_IMAGE_REF: CONFIGURED,
      AXLE_BOOT_SYNC_DIR: dir,
    });
    const kube = { getPod: async () => stubPod({ runtimeDigest: SPEC }) };
    const handlers = createHandlers({
      config: {
        ...cfg,
        stateDir: dir,
        layers: { base: dir, policy: dir, skills: dir, plugins: dir, pack: join(dir, 'pack.yaml') },
        pod: { name: 'gateway-0' },
        packVersion: '0.0.0',
      },
      gateway,
      kube,
      state: { paused: false },
      backup: null,
    });
    const diag = await handlers['run-diagnostic']({ params: {} });
    assert.equal(diag.openclawVersion, '2026.10.35');
    assert.deepEqual(diag.gatewayImage, {
      configuredRef: CONFIGURED,
      specDigest: SPEC,
      runtimeDigest: SPEC,
      matches: true,
    });

    const tel = buildTelemetryBody({
      cfg: { ...cfg, pod: { name: 'gateway-0' }, packVersion: '0.0.0' },
      health: { health: 'ok' },
      runtime: {
        observedVersion: '2026.10.35',
        chartVersion: '2026.10.35',
        source: 'gateway-rpc',
      },
      drift: false,
      hashes: {},
      files: {},
      baselineMismatch: [],
      expectedMismatch: [],
      state: { paused: false, lastRestart: null },
      backup: null,
      mcpJwt: null,
      directives: { current: null, lastPollOk: true, lastPollError: null },
      modelAuthLane: null,
      modelAuthReporter: null,
      gatewayImage: diag.gatewayImage,
    });
    assert.equal(tel.openclawVersion, '2026.10.35');
    assert.deepEqual(tel.gatewayImage, diag.gatewayImage);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('telemetry still posts when the pod read fails', async () => {
  const posted = [];
  const loop = new TelemetryLoop({
    collect: async () => {
      const gatewayImage = await observeGatewayImage({
        kube: {
          getPod: async () => {
            throw Object.assign(new Error('boom'), { status: 500 });
          },
        },
        podName: 'gateway-0',
        configuredRef: CONFIGURED,
      });
      return buildTelemetryBody({
        cfg: { packVersion: '0.0.0', pod: { name: 'gateway-0' }, gatewayImageRef: CONFIGURED },
        health: { health: 'ok' },
        runtime: {
          observedVersion: '2026.10.35',
          chartVersion: '2026.10.35',
          source: 'gateway-rpc',
        },
        drift: false,
        hashes: {},
        files: {},
        baselineMismatch: [],
        expectedMismatch: [],
        state: { paused: false, lastRestart: null },
        backup: null,
        mcpJwt: null,
        directives: { current: null, lastPollOk: true, lastPollError: null },
        modelAuthLane: null,
        modelAuthReporter: null,
        gatewayImage,
      });
    },
    post: async (body) => {
      posted.push(body);
      return true;
    },
    intervalMs: 60_000,
  });
  const body = await loop.runOnce();
  loop.stop();
  assert.equal(posted.length, 1);
  assert.equal(body.gatewayImage.specDigest, null);
  assert.equal(body.gatewayImage.runtimeDigest, null);
  assert.equal(body.gatewayImage.matches, null);
  assert.equal(body.gatewayImage.error, 'read-failed');
  assert.equal(posted[0].openclawVersion, '2026.10.35');
});
