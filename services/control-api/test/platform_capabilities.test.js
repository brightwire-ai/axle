import assert from 'node:assert/strict';
import test from 'node:test';
import { buildRouter, HUMAN_ROUTES, requireHumanRoute } from '../src/app.js';
import {
  applyCapabilitiesProposal,
  PlatformCapabilitiesService,
} from '../src/platform-capabilities.js';
import { FakeAudit } from './fakes.js';

const OWNER = {
  kind: 'human',
  role: 'hub-admin',
  binding: 'hub',
  coreApproval: true,
  email: 'owner@example.test',
  subject: 'sub-owner',
  client: 'pulse',
  scopes: ['fleet:read'],
};

const NON_CORE_ADMIN = {
  kind: 'human',
  role: 'hub-admin',
  binding: 'hub',
  coreApproval: false,
  email: 'operator@example.test',
  subject: 'sub-op',
  client: 'pulse',
  scopes: ['fleet:read'],
};

const SPOKE_ADMIN = {
  kind: 'human',
  role: 'spoke-admin',
  binding: 'tenant:acme',
  coreApproval: false,
  email: 'spoke@example.test',
  subject: 'sub-spoke',
  client: 'pulse',
  scopes: ['secrets:write-value'],
};

const SAMPLE_HUB_VALUES = `# Fleet hub values — keep header comment
domain: example.test

controlApi:
  image: registry.example.com/axle/control-api@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa # pinned
  reviewer:
    # Preserve reviewer comment
    enabled: true
    requireIndependentVerification: true
    reviewAllSources: false # inline reviewer comment

# Partner telemetry section comment
partnerTelemetry:
  enabled: false # inline telemetry comment

spokeHandoffs:
  enabled: false
  routes:
    - from: acme
      to: [beta]

agentProfiles:
  enabled: false
  gitPushEnabled: false
  allowedRepos: []
`;

function makeLiveConfig() {
  return {
    partnerTelemetry: { enabled: false },
    reviews: {
      reviewAllSources: false,
      requireIndependentVerification: true,
      llmKey: `fixture-llm-key-${'a'.repeat(16)}`,
    },
    githubPlatformExtensions: {
      enabled: true,
      allowSubIssueLink: false,
    },
    antigravityBridge: {
      enabled: false,
      maintenanceSpokeSlug: 'internal-secret-spoke',
      allowedRepos: ['example-org/example-platform'],
      webhookUrl: 'https://internal.example.test/hook?token=supersecret',
      webhookSecret: 'webhook-hmac-secret-value',
    },
    agentProfiles: {
      enabled: true,
      gitPushEnabled: false,
      allowedRepos: ['example-org/example-platform'],
      clients: [{ clientId: 'axle-coder-claude', lane: 'coding-agent', tool: 'claude-code' }],
    },
    spokeHandoffs: {
      enabled: false,
      routes: JSON.stringify([{ from: 'private-spoke-a', to: ['private-spoke-b'] }]),
    },
    githubGovernance: {
      enabled: false,
      trackedRepos: [],
      policyRepo: '',
      policyPath: '.github/maintainer-policy.yml',
      ownerEmails: [],
      spokeOptInSlugs: ['private-spoke-a'],
      stalledHours: 4,
    },
  };
}

test('#2506: GET /api/hub/github/capabilities returns live state and never leaks secrets or tenant-private identifiers', async () => {
  const service = new PlatformCapabilitiesService({
    config: makeLiveConfig(),
    fleetRepo: 'example-org/example-fleet',
    github: {
      async getFile() {
        return { text: SAMPLE_HUB_VALUES };
      },
      async openPullRequest() {
        return { number: 1, url: 'https://github.com/example-org/example-fleet/pull/1' };
      },
    },
  });

  const data = await service.getCapabilities(OWNER);
  assert.equal(data.fleetConfigured, true);
  assert.equal(data.fleetRepo, 'example-org/example-fleet');
  assert.equal(data.valuesPath, 'hub/values.yaml');
  assert.deepEqual(data.capabilities, {
    partnerTelemetry: { enabled: false },
    reviewAllSources: { enabled: false, requireIndependentVerification: true },
    githubPlatformExtensions: { enabled: true, subIssuesLinkEnabled: false },
    antigravityDispatch: {
      enabled: false,
      allowedRepos: ['example-org/example-platform'],
      transport: 'webhook',
      webhookConfigured: true,
    },
    agentProfiles: {
      enabled: true,
      gitPushEnabled: false,
      allowedRepos: ['example-org/example-platform'],
      clientCount: 1,
    },
    spokeHandoffs: { enabled: false, routeCount: 1 },
    githubGovernance: {
      enabled: false,
      trackedRepos: [],
      policyRepo: '',
      policyPath: '.github/maintainer-policy.yml',
      ownerEmails: [],
      stalledHours: 4,
    },
    publishRunner: {
      enabled: false,
      runnerLabel: '',
      systemNamespace: 'arc-systems',
      runnerNamespace: 'arc-runners',
      cloudProvider: 'gcp',
    },
  });

  const serialized = JSON.stringify(data);
  for (const forbidden of [
    'fixture-llm-key-',
    'webhook-hmac-secret',
    'internal.example.test',
    'private-spoke-a',
    'private-spoke-b',
    'internal-secret-spoke',
    'axle-coder-claude',
  ]) {
    assert.ok(!serialized.includes(forbidden), `response must not leak ${forbidden}`);
  }
});

test('#2506: GET and POST fail closed (401/403) for unauthenticated, non-coreApproval, spokes, and non-human principals', async () => {
  const service = new PlatformCapabilitiesService({
    config: makeLiveConfig(),
    fleetRepo: 'example-org/example-fleet',
    github: {
      async getFile() {
        return { text: SAMPLE_HUB_VALUES };
      },
      async openPullRequest() {
        throw new Error('must not be called for unauthorized callers');
      },
    },
  });

  await assert.rejects(
    () => service.getCapabilities(null),
    (e) => e.status === 401,
  );
  await assert.rejects(
    () => service.proposePr(null, {}),
    (e) => e.status === 401,
  );

  const deniedPrincipals = [
    NON_CORE_ADMIN,
    { ...OWNER, coreApproval: undefined },
    SPOKE_ADMIN,
    { ...OWNER, binding: 'tenant:acme' },
    { ...OWNER, role: 'operator' },
    { kind: 'hub' },
    { kind: 'hub-agent', persona: 'main', scopes: ['fleet:read'] },
    { kind: 'tenant', slug: 'acme' },
    { kind: 'assistant', tier: 'restricted', binding: 'hub' },
    { kind: 'observer', binding: 'hub' },
  ];

  for (const principal of deniedPrincipals) {
    await assert.rejects(
      () => service.getCapabilities(principal),
      (e) => e.status === 403,
      `GET must 403 for ${JSON.stringify(principal)}`,
    );
    await assert.rejects(
      () =>
        service.proposePr(principal, {
          capabilities: { partnerTelemetry: { enabled: true } },
        }),
      (e) => e.status === 403,
      `POST must 403 for ${JSON.stringify(principal)}`,
    );
  }
});

test('#2506: requireHumanRoute gates both routes on hub-admin + coreApproval and keeps HUMAN_ROUTES unchanged', () => {
  for (const [method, path] of [
    ['GET', '/api/hub/github/capabilities'],
    ['POST', '/api/hub/github/capabilities/propose-pr'],
  ]) {
    assert.equal(HUMAN_ROUTES[`${method} ${path}`], undefined);
    assert.doesNotThrow(() => requireHumanRoute(OWNER, method, path));
    for (const denied of [
      NON_CORE_ADMIN,
      { ...OWNER, coreApproval: undefined },
      SPOKE_ADMIN,
      { ...OWNER, binding: 'tenant:acme' },
      { ...OWNER, role: 'operator' },
    ]) {
      assert.throws(
        () => requireHumanRoute(denied, method, path),
        (e) => e.status === 403,
        `requireHumanRoute must refuse ${method} ${path} for ${JSON.stringify(denied)}`,
      );
    }
  }
});

test('#2506: applyCapabilitiesProposal preserves YAML comments/formatting and rejects invalid or no-op payloads', () => {
  const edited = applyCapabilitiesProposal(SAMPLE_HUB_VALUES, {
    capabilities: {
      partnerTelemetry: { enabled: true },
      reviewAllSources: { enabled: true },
      githubPlatformExtensions: { enabled: true, subIssuesLinkEnabled: true },
      antigravityDispatch: {
        enabled: true,
        allowedRepos: ['example-org/example-platform'],
        transport: 'queue',
      },
      agentProfiles: { enabled: true },
      spokeHandoffs: { enabled: true },
      githubGovernance: {
        enabled: true,
        trackedRepos: ['example-org/example-platform'],
        policyRepo: 'example-org/example-platform',
        ownerEmails: ['Owner@Example.Test'],
      },
    },
  });

  // Comments and long image digest preserved intact.
  assert.match(edited.yaml, /# Fleet hub values — keep header comment/);
  assert.match(edited.yaml, /# Preserve reviewer comment/);
  assert.match(edited.yaml, /reviewAllSources: true # inline reviewer comment/);
  assert.match(edited.yaml, /# Partner telemetry section comment/);
  assert.match(edited.yaml, /enabled: true # inline telemetry comment/);
  assert.match(edited.yaml, /registry\.example\.com\/axle\/control-api@sha256:a{64} # pinned/);

  assert.equal(edited.after.partnerTelemetry.enabled, true);
  assert.equal(edited.after.reviewAllSources.enabled, true);
  assert.equal(edited.after.githubPlatformExtensions.enabled, true);
  assert.equal(edited.after.githubPlatformExtensions.subIssuesLinkEnabled, true);
  assert.deepEqual(edited.after.antigravityDispatch, {
    enabled: true,
    allowedRepos: ['example-org/example-platform'],
    transport: 'queue',
  });
  assert.equal(edited.after.agentProfiles.enabled, true);
  assert.equal(edited.after.spokeHandoffs.enabled, true);
  assert.deepEqual(edited.after.githubGovernance, {
    enabled: true,
    trackedRepos: ['example-org/example-platform'],
    policyRepo: 'example-org/example-platform',
    ownerEmails: ['owner@example.test'],
  });
  assert.ok(edited.changes.length >= 7);

  // Rejects no-op proposals.
  assert.throws(
    () =>
      applyCapabilitiesProposal(SAMPLE_HUB_VALUES, {
        capabilities: { partnerTelemetry: { enabled: false } },
      }),
    (e) => e.status === 400 && /match current/i.test(e.message),
  );

  // Rejects unknown capability keys and unknown nested fields.
  assert.throws(
    () =>
      applyCapabilitiesProposal(SAMPLE_HUB_VALUES, {
        capabilities: { unknownCap: { enabled: true } },
      }),
    (e) => e.status === 400,
  );
  assert.throws(
    () =>
      applyCapabilitiesProposal(SAMPLE_HUB_VALUES, {
        capabilities: { partnerTelemetry: { enabled: true, extra: 1 } },
      }),
    (e) => e.status === 400,
  );

  // Rejects subIssuesLinkEnabled when githubPlatformExtensions.enabled is false.
  assert.throws(
    () =>
      applyCapabilitiesProposal(SAMPLE_HUB_VALUES, {
        capabilities: { githubPlatformExtensions: { enabled: false, subIssuesLinkEnabled: true } },
      }),
    (e) => e.status === 400 && /subIssuesLinkEnabled/i.test(e.message),
  );

  // Rejects enabling antigravityDispatch without valid allowedRepos.
  assert.throws(
    () =>
      applyCapabilitiesProposal(SAMPLE_HUB_VALUES, {
        capabilities: { antigravityDispatch: { enabled: true, allowedRepos: [] } },
      }),
    (e) => e.status === 400 && /allowedRepos/i.test(e.message),
  );
  assert.throws(
    () =>
      applyCapabilitiesProposal(SAMPLE_HUB_VALUES, {
        capabilities: { antigravityDispatch: { enabled: true, allowedRepos: ['not-a-repo'] } },
      }),
    (e) => e.status === 400,
  );

  // Rejects enabling githubGovernance without valid trackedRepos and ownerEmails.
  assert.throws(
    () =>
      applyCapabilitiesProposal(SAMPLE_HUB_VALUES, {
        capabilities: {
          githubGovernance: {
            enabled: true,
            trackedRepos: [],
            ownerEmails: ['owner@example.test'],
          },
        },
      }),
    (e) => e.status === 400 && /trackedRepos/i.test(e.message),
  );
  assert.throws(
    () =>
      applyCapabilitiesProposal(SAMPLE_HUB_VALUES, {
        capabilities: {
          githubGovernance: {
            enabled: true,
            trackedRepos: ['example-org/example-platform'],
            ownerEmails: ['not-an-email'],
          },
        },
      }),
    (e) => e.status === 400 && /ownerEmails/i.test(e.message),
  );
});

test('#2506: POST /api/hub/github/capabilities/propose-pr opens a signed GitOps fleet PR via router and records audit', async () => {
  const openedPrs = [];
  const audit = new FakeAudit();
  const service = new PlatformCapabilitiesService({
    config: makeLiveConfig(),
    fleetRepo: 'example-org/example-fleet',
    fleetBase: 'main',
    github: {
      async getFile(repo, path, ref) {
        assert.equal(repo, 'example-org/example-fleet');
        assert.equal(path, 'hub/values.yaml');
        assert.equal(ref, 'main');
        return { text: SAMPLE_HUB_VALUES };
      },
      async openPullRequest(opts) {
        openedPrs.push(opts);
        return {
          number: 77,
          url: 'https://github.com/example-org/example-fleet/pull/77',
          branch: opts.branch,
          reused: false,
        };
      },
    },
    audit,
    hubSlug: 'hub',
    now: () => Date.parse('2026-12-19T23:00:00.000Z'),
  });

  const router = buildRouter({ platformCapabilities: service });
  const getHandler = router.match('GET', '/api/hub/github/capabilities').route.handlers[0];
  const postHandler = router.match('POST', '/api/hub/github/capabilities/propose-pr').route
    .handlers[0];

  const live = await getHandler({ principal: OWNER });
  assert.equal(live.capabilities.githubGovernance.enabled, false);

  const res = await postHandler({
    principal: OWNER,
    body: {
      capabilities: {
        githubGovernance: {
          enabled: true,
          trackedRepos: ['example-org/example-platform'],
          policyRepo: 'example-org/example-platform',
          ownerEmails: ['owner@example.test'],
        },
      },
      reason: 'Bootstrap GitHub Governance from HubPulse',
    },
  });

  assert.equal(res.pr.number, 77);
  assert.equal(res.pr.url, 'https://github.com/example-org/example-fleet/pull/77');
  assert.equal(openedPrs.length, 1);
  assert.equal(openedPrs[0].repo, 'example-org/example-fleet');
  assert.equal(openedPrs[0].base, 'main');
  assert.equal(openedPrs[0].author, undefined, 'omit explicit author so GitHub App signs commit');
  assert.match(openedPrs[0].commitMessage, /Signed-off-by: owner@example\.test/);
  assert.match(openedPrs[0].files['hub/values.yaml'], /# Fleet hub values — keep header comment/);
  assert.match(openedPrs[0].files['hub/values.yaml'], /githubGovernance:/);
  // Untouched sections remain untouched in YAML.
  assert.ok(!openedPrs[0].files['hub/values.yaml'].includes('githubPlatformExtensions:'));

  assert.equal(audit.events.length, 1);
  assert.equal(audit.events[0].event, 'platform_capabilities.pr_opened');
  assert.equal(audit.events[0].actor, 'human:owner@example.test via pulse');
});

test('#2607: applyCapabilitiesProposal toggles publishRunner and preserves existing extraNamespaces', () => {
  const baseYaml = `# keep comment
cloud:
  provider: azure
  azure:
    publishRunner: ""
platformSecrets:
  extraNamespaces:
    - hub
`;
  const enabled = applyCapabilitiesProposal(baseYaml, {
    capabilities: {
      publishRunner: {
        enabled: true,
        runnerLabel: 'axle-publish-runner',
        systemNamespace: 'arc-systems',
      },
    },
  });
  assert.ok(enabled.yaml.includes('# keep comment'));
  assert.match(enabled.yaml, /publishRunner: "?axle-publish-runner"?/);
  assert.ok(enabled.yaml.includes('- hub'));
  assert.ok(enabled.yaml.includes('- arc-systems'));
  assert.ok(enabled.yaml.includes('- arc-runners'));
  assert.equal(enabled.after.publishRunner.enabled, true);

  const disabled = applyCapabilitiesProposal(enabled.yaml, {
    capabilities: {
      publishRunner: { enabled: false, systemNamespace: 'arc-systems' },
    },
  });
  assert.ok(disabled.yaml.includes('publishRunner: ""'));
  assert.ok(disabled.yaml.includes('- hub'));
  assert.equal(disabled.yaml.includes('arc-systems'), false);
  assert.equal(disabled.yaml.includes('arc-runners'), false);

  const customRunnerNs = applyCapabilitiesProposal(baseYaml, {
    capabilities: {
      publishRunner: {
        enabled: true,
        runnerLabel: 'axle-publish-runner',
        systemNamespace: 'custom-arc-sys',
        runnerNamespace: 'custom-arc-run',
      },
    },
  });
  assert.ok(customRunnerNs.yaml.includes('- custom-arc-sys'));
  assert.ok(customRunnerNs.yaml.includes('- custom-arc-run'));

  assert.throws(
    () =>
      applyCapabilitiesProposal(baseYaml, {
        capabilities: {
          publishRunner: { enabled: true, runnerLabel: 'bad label!' },
        },
      }),
    (err) => err.status === 400,
  );
  assert.throws(
    () =>
      applyCapabilitiesProposal(baseYaml, {
        capabilities: {
          publishRunner: { enabled: true, systemNamespace: 'BAD_NS' },
        },
      }),
    (err) => err.status === 400,
  );
  assert.throws(
    () =>
      applyCapabilitiesProposal(baseYaml, {
        capabilities: {
          publishRunner: { enabled: true, runnerNamespace: 'BAD_NS' },
        },
      }),
    (err) => err.status === 400,
  );
});

test('proposePr includes arc-runners and hubProject.destinations guidance for publishRunner', async () => {
  const baseYaml = `cloud:
  provider: azure
  azure:
    publishRunner: ""
platformSecrets:
  extraNamespaces:
    - hub
`;
  const opened = [];
  const svc = new PlatformCapabilitiesService({
    fleetRepo: 'example-org/example-fleet',
    github: {
      async getFile() {
        return { text: baseYaml };
      },
      async openPullRequest(req) {
        opened.push(req);
        return { number: 42, url: 'https://github.com/example-org/example-fleet/pull/42' };
      },
    },
  });
  await svc.proposePr(
    {
      kind: 'human',
      role: 'hub-admin',
      binding: 'hub',
      coreApproval: true,
      email: 'owner@example.test',
    },
    {
      capabilities: {
        publishRunner: { enabled: true, runnerLabel: 'axle-publish-runner' },
      },
    },
  );
  assert.equal(opened.length, 1);
  assert.match(opened[0].body, /hubProject\.destinations/);
  assert.match(opened[0].body, /arc-runners/);
});
