import assert from 'node:assert/strict';
import { test } from 'node:test';
import { applicationsForTenant, summarizeArgoApplication } from '../src/diagnostics.js';

test('summarizeArgoApplication records the destination namespace', () => {
  const summary = summarizeArgoApplication({
    metadata: { name: 'spoke-acme' },
    spec: {
      project: 'spokes',
      destination: { namespace: 'spoke-acme', name: 'in-cluster' },
      source: { repoURL: 'https://example.invalid', path: 'spokes/acme' },
    },
    status: { sync: { status: 'Synced' }, health: { status: 'Healthy' }, resources: [] },
  });
  assert.equal(summary.destination.namespace, 'spoke-acme');
  assert.equal(summary.destination.name, 'in-cluster');
});

test('applicationsForTenant prefers destination namespace and falls back to the spoke name', () => {
  const apps = [
    {
      name: 'spoke-acme',
      destination: { namespace: '' },
      sync: { status: 'Synced' },
      health: { status: 'Healthy' },
    },
    {
      name: 'spoke-acme-planka',
      destination: { namespace: 'spoke-acme' },
      sync: { status: 'Synced' },
      health: { status: 'Healthy' },
    },
    {
      name: 'keycloak',
      destination: { namespace: 'platform' },
      sync: { status: 'Synced' },
      health: { status: 'Healthy' },
    },
    {
      name: 'spoke-other',
      destination: { namespace: 'spoke-other' },
      sync: { status: 'OutOfSync' },
      health: { status: 'Degraded' },
    },
  ];
  const names = applicationsForTenant(apps, { namespace: 'spoke-acme', slug: 'acme' }).map(
    (a) => a.name,
  );
  assert.deepEqual(names, ['spoke-acme', 'spoke-acme-planka']);
});

test('summarizeArgoApplication exposes all spec.sources with untruncated chart revisions and summary images', () => {
  const summary = summarizeArgoApplication({
    metadata: { name: 'hub-agents' },
    spec: {
      project: 'axle-hub',
      destination: { namespace: 'hub', name: 'in-cluster' },
      sources: [
        {
          repoURL: 'us-central1-docker.pkg.dev/example-proj/axle-charts',
          chart: 'axle-spoke',
          targetRevision: '0.0.0-dev.20261130161619',
        },
        {
          repoURL: 'https://github.com/example-org/example-fleet.git',
          targetRevision: 'main',
          ref: 'fleet',
        },
      ],
    },
    status: {
      sync: {
        status: 'Synced',
        revisions: ['0.0.0-dev.20261130161619', '0123456789abcdef0123456789abcdef01234567'],
      },
      health: { status: 'Healthy' },
      summary: {
        images: [
          `us-central1-docker.pkg.dev/example-proj/axle-images/sidecar@sha256:${'a'.repeat(64)}`,
          `us-central1-docker.pkg.dev/example-proj/axle-images/pulse@sha256:${'b'.repeat(64)}`,
          `us-central1-docker.pkg.dev/example-proj/axle-images/pulse@sha256:${'b'.repeat(64)}`,
        ],
      },
      resources: [],
    },
  });

  assert.deepEqual(summary.sources, [
    {
      repoURL: 'us-central1-docker.pkg.dev/example-proj/axle-charts',
      chart: 'axle-spoke',
      targetRevision: '0.0.0-dev.20261130161619',
      syncRevision: '0.0.0-dev.20261130161619',
    },
    {
      repoURL: 'https://github.com/example-org/example-fleet.git',
      ref: 'fleet',
      targetRevision: 'main',
      syncRevision: '0123456789ab',
    },
  ]);
  assert.deepEqual(summary.images, [
    `us-central1-docker.pkg.dev/example-proj/axle-images/pulse@sha256:${'b'.repeat(64)}`,
    `us-central1-docker.pkg.dev/example-proj/axle-images/sidecar@sha256:${'a'.repeat(64)}`,
  ]);
});

test('summarizeArgoApplication caps images and handles single-source apps cleanly', () => {
  const manyImages = Array.from(
    { length: 60 },
    (_, i) => `registry.example/svc-${String(i).padStart(2, '0')}@sha256:${'1'.repeat(64)}`,
  );
  const summary = summarizeArgoApplication({
    metadata: { name: 'axle-platform' },
    spec: {
      project: 'axle-hub',
      destination: { namespace: 'platform' },
      source: {
        repoURL: 'acrcustomer.azurecr.io/axle/charts',
        chart: 'axle-platform',
        targetRevision: '1.2.3',
      },
    },
    status: {
      sync: { status: 'Synced', revision: '1.2.3' },
      health: { status: 'Healthy' },
      summary: { images: manyImages },
      resources: [],
    },
  });
  assert.deepEqual(summary.sources, [
    {
      repoURL: 'acrcustomer.azurecr.io/axle/charts',
      chart: 'axle-platform',
      targetRevision: '1.2.3',
      syncRevision: '1.2.3',
    },
  ]);
  assert.equal(summary.images.length, 50);
});
