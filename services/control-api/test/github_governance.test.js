// #2325: Pulse GitHub governance dashboard + owner-gated auto-merge policy proposal tests.
// Uses synthetic fixtures only (example-org/example-app, example.test) — zero real tenant/hostname strings.

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { buildRouter, requireHumanRoute } from '../src/app.js';
import {
  applyGovernancePolicyProposal,
  commitChecksToState,
  computeRepoGovernanceMetrics,
  extractGovernancePolicy,
  GithubGovernanceService,
  rollupGovernanceMetrics,
} from '../src/github-governance.js';
import { Tenants, validateTenantInput } from '../src/tenants.js';
import { FakeAudit } from './fakes.js';

const REPO_ROOT = resolve(fileURLToPath(new URL('../../..', import.meta.url)));

const NOW = Date.parse('2026-12-18T12:00:00Z');
const H = (hoursAgo) => new Date(NOW - hoursAgo * 3600_000).toISOString();

const OWNER = {
  kind: 'human',
  role: 'hub-admin',
  binding: 'hub',
  coreApproval: true,
  subject: 'kc-owner-1',
  email: 'owner@example.test',
};

const OTHER_ADMIN = {
  kind: 'human',
  role: 'hub-admin',
  binding: 'hub',
  coreApproval: true,
  subject: 'kc-admin-2',
  email: 'delegate@example.test',
};

const VIEWER = {
  kind: 'human',
  role: 'pulse-viewer',
  binding: 'hub',
  coreApproval: false,
  subject: 'kc-viewer-1',
  email: 'viewer@example.test',
};

const SPOKE_ADMIN = {
  kind: 'human',
  role: 'spoke-admin',
  binding: 'tenant:acme',
  coreApproval: false,
  subject: 'kc-spoke-1',
  email: 'spoke@example.test',
};

const SAMPLE_POLICY_YAML = [
  '# Standing maintainer policy.',
  'version: 2',
  'decisionRights:',
  '  ownerOnly:',
  '    - id: merge-red-held',
  '      summary: The owner still merges a change to a maintainer policy file.',
  'mergeClasses:',
  '  precedence: [red, yellow, green]',
  '  beforeMainRuleset:',
  '    green: owner',
  '    yellow: owner',
  '    red: axle-maintainer-app',
  '  classes:',
  '    - id: green',
  '      mergeAfterRuleset: maintainer',
  '      gate: required-checks-and-cross-review',
  '    - id: yellow',
  '      mergeAfterRuleset: maintainer',
  '      gate: software-factory-four-locks',
  '    - id: red',
  '      mergeAfterRuleset: axle-maintainer-app',
  '      ownerOnlyMerges:',
  '        - a change to a maintainer policy file',
  '      includes:',
  '        - ".github/"',
  '',
].join('\n');

test('#2325: computeRepoGovernanceMetrics and rollup compute label counts, CI health, velocity, and bot attribution', () => {
  const repoA = computeRepoGovernanceMetrics({
    repo: 'example-org/example-platform',
    now: () => NOW,
    defaultBranchHealth: 'passing',
    openIssues: [
      { number: 1, state: 'open', labels: ['needs-triage'], createdAt: H(10), updatedAt: H(2) },
      {
        number: 2,
        state: 'open',
        labels: ['accepted', 'agent:running'],
        createdAt: H(20),
        updatedAt: H(8),
      },
      {
        number: 3,
        state: 'open',
        labels: ['awaiting:maintainer'],
        createdAt: H(12),
        updatedAt: H(1),
      },
      {
        number: 99,
        state: 'open',
        pullRequest: true,
        labels: ['tier:green'],
        createdAt: H(1),
        updatedAt: H(1),
      },
    ],
    closedIssues: [
      { number: 4, state: 'closed', labels: ['accepted'], createdAt: H(48), closedAt: H(6) },
    ],
    openPulls: [
      {
        number: 10,
        state: 'open',
        labels: ['tier:green', 'src:factory'],
        createdAt: H(5),
        updatedAt: H(1),
        checksState: 'passing',
      },
      {
        number: 11,
        state: 'open',
        labels: ['tier:yellow', 'agent:running'],
        createdAt: H(30),
        updatedAt: H(10),
        checksState: 'failing',
      },
      {
        number: 12,
        state: 'open',
        labels: ['tier:red', 'awaiting:maintainer'],
        createdAt: H(16),
        updatedAt: H(3),
        checksState: 'passing',
      },
    ],
    mergedPulls: [
      {
        number: 20,
        title: 'fix: trim whitespace',
        url: 'https://github.com/example-org/example-platform/pull/20',
        author: 'bot-factory[bot]',
        labels: ['src:factory', 'tier:green'],
        createdAt: H(10),
        mergedAt: H(6),
      },
      {
        number: 21,
        title: 'feat: dashboard tile',
        url: 'https://github.com/example-org/example-platform/pull/21',
        author: 'hub-bot[bot]',
        labels: ['src:hub', 'tier:yellow'],
        createdAt: H(30),
        mergedAt: H(20),
      },
      {
        number: 22,
        title: 'chore: owner release',
        url: 'https://github.com/example-org/example-platform/pull/22',
        author: 'owner-user',
        labels: ['src:human', 'tier:red'],
        createdAt: H(40),
        mergedAt: H(38),
      },
    ],
  });

  assert.equal(repoA.openIssues.total, 3);
  assert.equal(repoA.openIssues.byLabel['needs-triage'], 1);
  assert.equal(repoA.openIssues.byLabel.accepted, 1);
  assert.equal(repoA.openIssues.byLabel['agent:running'], 1);
  assert.equal(repoA.openIssues.byLabel['awaiting:maintainer'], 1);

  assert.equal(repoA.openPulls.total, 3);
  assert.equal(repoA.openPulls.byLabel['tier:green'], 1);
  assert.equal(repoA.openPulls.byLabel['tier:yellow'], 1);
  assert.equal(repoA.openPulls.byLabel['tier:red'], 1);

  assert.equal(repoA.ciHealth.defaultBranch, 'passing');
  assert.equal(repoA.ciHealth.failingCheckPrs, 1);
  assert.equal(repoA.ciHealth.stalledAgentClaims, 2);
  assert.equal(repoA.ciHealth.blockedOnOwnerReview, 1);

  assert.equal(repoA.velocity.prsMerged24h, 2);
  assert.equal(repoA.velocity.prsMerged7d, 3);
  assert.equal(repoA.velocity.medianTimeToMergeHours, 4);
  assert.equal(repoA.velocity.issuesOpened7d, 3);
  assert.equal(repoA.velocity.issuesClosed7d, 1);

  assert.equal(repoA.recentMerges[0].sourceLabel, 'src:factory');
  assert.equal(repoA.recentMerges[1].sourceLabel, 'src:hub');
  assert.equal(repoA.recentMerges[2].sourceLabel, 'src:human');

  const rollup = rollupGovernanceMetrics([repoA]);
  assert.equal(rollup.repoCount, 1);
  assert.equal(rollup.openIssues.total, 3);
  assert.equal(rollup.openPulls.total, 3);
  assert.equal(rollup.velocity.prsMerged7d, 3);
});

test('#2325: policy extraction and proposal fail closed on red/buildout/coding-agent loosening and preserve YAML comments', () => {
  const current = extractGovernancePolicy(SAMPLE_POLICY_YAML);
  assert.equal(current.tiers.green, 'auto_when_green');
  assert.equal(current.tiers.yellow, 'maintainer_four_locks');
  assert.equal(current.tiers.red, 'owner_only');
  assert.equal(current.lanes.codingAgents, 'draft_only');
  assert.equal(current.locked.redTier, true);
  assert.ok(current.ownerOnlyMerges.length >= 1);

  // Refuses buildout preset or red auto-merge or codingAgents loosening (403).
  assert.throws(
    () => applyGovernancePolicyProposal(SAMPLE_POLICY_YAML, { preset: 'buildout' }),
    (e) => e.status === 403,
  );
  assert.throws(
    () =>
      applyGovernancePolicyProposal(SAMPLE_POLICY_YAML, {
        tiers: { green: 'owner_only', yellow: 'owner_only', red: 'auto_when_green' },
      }),
    (e) => e.status === 403,
  );
  assert.throws(
    () =>
      applyGovernancePolicyProposal(SAMPLE_POLICY_YAML, {
        lanes: { codingAgents: 'auto_merge' },
      }),
    (e) => e.status === 403,
  );

  // Strict preset locks green/yellow to owner_only and hubAdminBot to disabled, preserving comments.
  const strictEdit = applyGovernancePolicyProposal(SAMPLE_POLICY_YAML, {
    preset: 'strict',
    mergePacingMinutes: 10,
  });
  assert.ok(strictEdit.yaml.includes('# Standing maintainer policy.'));
  assert.equal(strictEdit.after.tiers.green, 'owner_only');
  assert.equal(strictEdit.after.tiers.yellow, 'owner_only');
  assert.equal(strictEdit.after.tiers.red, 'owner_only');
  assert.equal(strictEdit.after.lanes.hubAdminBot, 'disabled');
  assert.equal(strictEdit.after.mergePacingMinutes, 10);
});

test('#2325: GithubGovernanceService is default-off, gates spokes opt-in, and fails closed for non-owner policy mutations', async () => {
  const audit = new FakeAudit();
  const openedPrs = [];
  const github = {
    async getFile(repo, path) {
      if (repo === 'example-org/example-platform' && path === '.github/maintainer-policy.yml') {
        return { text: SAMPLE_POLICY_YAML };
      }
      return null;
    },
    async listIssues() {
      return [];
    },
    async listPullRequests() {
      return [];
    },
    async openPullRequest(input) {
      openedPrs.push(input);
      return {
        number: 77,
        url: `https://github.com/${input.repo}/pull/77`,
        branch: input.branch,
        draft: true,
      };
    },
  };

  // 1. Default-off service returns enabled: false and refuses mutations (403).
  const disabledSvc = new GithubGovernanceService({ enabled: false, github, audit });
  const offDash = await disabledSvc.getHubDashboard(OWNER);
  assert.equal(offDash.enabled, false);
  await assert.rejects(
    () => disabledSvc.proposePolicyPr(OWNER, { preset: 'strict' }),
    (e) => e.status === 403,
  );
  await assert.rejects(
    () => disabledSvc.getSpokeDashboard({ kind: 'tenant', slug: 'acme' }, 'acme'),
    (e) => e.status === 403,
  );

  // 2. Enabled service with ownerEmails + spokeOptInSlugs.
  const svc = new GithubGovernanceService({
    enabled: true,
    trackedRepos: ['example-org/example-platform'],
    policyRepo: 'example-org/example-platform',
    ownerEmails: ['owner@example.test'],
    spokeOptInSlugs: ['acme'],
    github,
    audit,
    now: () => NOW,
  });

  // Non-opted-in spoke fails closed (403); opted-in spoke gets read-only dashboard (canMutatePolicy: false).
  await assert.rejects(
    () => svc.getSpokeDashboard({ kind: 'tenant', slug: 'other' }, 'other'),
    (e) => e.status === 403,
  );
  const spokeDash = await svc.getSpokeDashboard({ kind: 'tenant', slug: 'acme' }, 'acme');
  assert.equal(spokeDash.enabled, true);
  assert.equal(spokeDash.canMutatePolicy, false);

  // Non-owner callers fail closed (401/403) on policy mutations.
  for (const caller of [
    null,
    VIEWER,
    SPOKE_ADMIN,
    OTHER_ADMIN,
    { kind: 'hub' },
    { kind: 'hub-agent', slug: 'hub', persona: 'main' },
    { kind: 'assistant', tier: 'restricted', binding: 'hub' },
    { kind: 'tenant', slug: 'acme' },
  ]) {
    await assert.rejects(
      () => svc.proposePolicyPr(caller, { preset: 'strict' }),
      (e) => e.status === 401 || e.status === 403,
    );
  }
  assert.equal(openedPrs.length, 0);

  // Owner opens a draft PR (never live toggle) and appends audit event.
  const res = await svc.proposePolicyPr(OWNER, {
    preset: 'strict',
    mergePacingMinutes: 12,
    reason: 'Tighten merge controls',
  });
  assert.equal(res.pr.draft, true);
  assert.equal(res.pr.number, 77);
  assert.equal(openedPrs.length, 1);
  assert.equal(openedPrs[0].draft, true);
  assert.ok(audit.events.some((e) => e.event === 'github_governance.pr_opened'));

  // Router + requireHumanRoute check: only hub-admin human admitted on hub routes; spoke tenant cannot hit hub route.
  const router = buildRouter({ githubGovernance: svc });
  assert.ok(router.match('GET', '/api/hub/github/governance')?.route);
  assert.ok(router.match('POST', '/api/hub/github/governance/propose-pr')?.route);
  assert.ok(router.match('GET', '/api/tenants/:slug/github/governance')?.route);
  requireHumanRoute(OWNER, 'GET', '/api/hub/github/governance', {});
  requireHumanRoute(OWNER, 'POST', '/api/hub/github/governance/propose-pr', {});
  assert.throws(
    () => requireHumanRoute(SPOKE_ADMIN, 'POST', '/api/hub/github/governance/propose-pr', {}),
    (e) => e.status === 403,
  );
});

test('#2325: generated .github/maintainer-policy.yml strictly passes ci/maintainer_policy_lint.py', () => {
  const realPolicyYaml = readFileSync(join(REPO_ROOT, '.github/maintainer-policy.yml'), 'utf8');
  const edited = applyGovernancePolicyProposal(realPolicyYaml, {
    preset: 'strict',
    mergePacingMinutes: 10,
  });

  // Must not introduce unknown top-level githubGovernance key or invalid mergeAfterRuleset: owner.
  assert.equal(edited.yaml.includes('githubGovernance:'), false);
  assert.equal(/mergeAfterRuleset:\s*owner/.test(edited.yaml), false);

  // Round-trip extraction reads back the proposed controls cleanly.
  const parsed = extractGovernancePolicy(edited.yaml);
  assert.equal(parsed.tiers.green, 'owner_only');
  assert.equal(parsed.tiers.yellow, 'owner_only');
  assert.equal(parsed.tiers.red, 'owner_only');
  assert.equal(parsed.lanes.maintenanceSpoke, 'triage_only');
  assert.equal(parsed.lanes.hubAdminBot, 'disabled');
  assert.equal(parsed.lanes.codingAgents, 'draft_only');
  assert.equal(parsed.mergePacingMinutes, 10);

  // Validate against ci/maintainer_policy_lint.py in an isolated temp root.
  const work = mkdtempSync(join(tmpdir(), 'axle-policy-lint-'));
  try {
    mkdirSync(join(work, '.github'), { recursive: true });
    mkdirSync(join(work, 'docs/maintainers'), { recursive: true });
    mkdirSync(join(work, 'docs/skills/hub-admin/testbed-verification'), { recursive: true });
    writeFileSync(join(work, '.github/maintainer-policy.yml'), edited.yaml, 'utf8');
    copyFileSync(
      join(REPO_ROOT, 'docs/maintainers/policy.md'),
      join(work, 'docs/maintainers/policy.md'),
    );
    copyFileSync(
      join(REPO_ROOT, 'docs/maintainers/multi-maintainer.md'),
      join(work, 'docs/maintainers/multi-maintainer.md'),
    );
    copyFileSync(join(REPO_ROOT, '.github/labels.yml'), join(work, '.github/labels.yml'));
    copyFileSync(
      join(REPO_ROOT, 'docs/maintainers/testbed-hub-verification-plan.md'),
      join(work, 'docs/maintainers/testbed-hub-verification-plan.md'),
    );
    copyFileSync(
      join(REPO_ROOT, 'docs/maintainers/README.md'),
      join(work, 'docs/maintainers/README.md'),
    );
    copyFileSync(join(REPO_ROOT, 'docs/README.md'), join(work, 'docs/README.md'));
    copyFileSync(
      join(REPO_ROOT, 'docs/maintainers/coordination-protocol.md'),
      join(work, 'docs/maintainers/coordination-protocol.md'),
    );
    copyFileSync(
      join(REPO_ROOT, 'docs/skills/hub-admin/testbed-verification/SKILL.md'),
      join(work, 'docs/skills/hub-admin/testbed-verification/SKILL.md'),
    );
    const pythonBin = ['python3', '/usr/bin/python3'].find((bin) => {
      try {
        execFileSync(bin, ['-c', 'import yaml, jsonschema'], { stdio: 'ignore' });
        return true;
      } catch {
        return false;
      }
    });
    if (!pythonBin) {
      // Minimal Node image build containers omit python3; full CI runs with python3 + pyyaml + jsonschema.
      return;
    }
    const out = execFileSync(
      pythonBin,
      [join(REPO_ROOT, 'ci/maintainer_policy_lint.py'), '--root', work],
      { encoding: 'utf8' },
    );
    assert.match(out, /maintainer policy ok/);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

test('#2325: _isOwner fails closed when ownerEmails is empty or coreApproval is missing/false', async () => {
  const github = {
    async getFile() {
      return { text: SAMPLE_POLICY_YAML };
    },
    async openPullRequest() {
      throw new Error('must not be called');
    },
  };

  // Empty ownerEmails must fail closed even for a hub-admin with coreApproval: true.
  const noOwnersSvc = new GithubGovernanceService({
    enabled: true,
    trackedRepos: ['example-org/example-platform'],
    policyRepo: 'example-org/example-platform',
    ownerEmails: [],
    github,
  });
  const dash = await noOwnersSvc.getHubDashboard(OWNER);
  assert.equal(dash.canMutatePolicy, false);
  await assert.rejects(
    () => noOwnersSvc.proposePolicyPr(OWNER, { preset: 'strict' }),
    (e) => e.status === 403,
  );

  // Undefined or false coreApproval must fail closed even when email matches ownerEmails.
  const svc = new GithubGovernanceService({
    enabled: true,
    trackedRepos: ['example-org/example-platform'],
    policyRepo: 'example-org/example-platform',
    ownerEmails: ['owner@example.test'],
    github,
  });
  const { coreApproval: _omit, ...ownerWithoutCoreApproval } = OWNER;
  for (const caller of [ownerWithoutCoreApproval, { ...OWNER, coreApproval: false }]) {
    const d = await svc.getHubDashboard(caller);
    assert.equal(d.canMutatePolicy, false);
    await assert.rejects(
      () => svc.proposePolicyPr(caller, { preset: 'strict' }),
      (e) => e.status === 403,
    );
  }
});

test('#2325: getSpokeDashboard strictly scopes to spoke repos with zero hub metadata or policy leakage', async () => {
  const queriedRepos = [];
  const github = {
    async getFile() {
      throw new Error('hub policy must never be read for spoke dashboard');
    },
    async listIssues(repo) {
      queriedRepos.push(repo);
      if (repo === 'example-org/acme-content') {
        return [
          { number: 1, state: 'open', labels: ['needs-triage'], createdAt: H(2), updatedAt: H(1) },
        ];
      }
      return [
        { number: 99, state: 'open', labels: ['accepted'], createdAt: H(2), updatedAt: H(1) },
      ];
    },
    async listPullRequests(repo) {
      if (repo === 'example-org/acme-content') {
        return [];
      }
      return [
        {
          number: 500,
          title: 'secret hub PR',
          author: 'hub-author',
          merged: true,
          mergedAt: H(1),
          createdAt: H(2),
          labels: ['src:hub'],
        },
      ];
    },
  };

  const svc = new GithubGovernanceService({
    enabled: true,
    trackedRepos: ['example-org/hub-core', 'example-org/other-spoke'],
    spokeRepos: {
      acme: ['example-org/acme-content'],
      beta: ['example-org/beta-content'],
    },
    policyRepo: 'example-org/hub-core',
    ownerEmails: ['owner@example.test'],
    spokeOptInSlugs: ['acme'],
    github,
    now: () => NOW,
  });

  const spokeDash = await svc.getSpokeDashboard({ kind: 'tenant', slug: 'acme' }, 'acme');
  assert.equal(spokeDash.enabled, true);
  assert.equal(spokeDash.canMutatePolicy, false);
  assert.deepEqual(spokeDash.trackedRepos, ['example-org/acme-content']);
  assert.equal(spokeDash.repos.length, 1);
  assert.equal(spokeDash.repos[0].repo, 'example-org/acme-content');
  assert.equal(spokeDash.policy, null);
  assert.deepEqual(spokeDash.presets, []);
  assert.equal(queriedRepos.includes('example-org/hub-core'), false);
  assert.equal(queriedRepos.includes('example-org/beta-content'), false);

  // Requesting a hub repo or another spoke's repo via repos filter returns empty, never cross-tenant data.
  const filtered = await svc.getSpokeDashboard({ kind: 'tenant', slug: 'acme' }, 'acme', {
    repos: 'example-org/hub-core,example-org/beta-content',
  });
  assert.deepEqual(filtered.repos, []);
  assert.equal(filtered.rollup.openIssues.total, 0);
});

test('#2325: dashboard reads real default-branch and PR commitChecks and fails closed on malformed policy YAML', async () => {
  assert.equal(commitChecksToState({ failed: 1, pending: 0, total: 2 }), 'failing');
  assert.equal(commitChecksToState({ failed: 0, pending: 1, total: 2 }), 'pending');
  assert.equal(commitChecksToState({ failed: 0, pending: 0, total: 2 }), 'passing');
  assert.equal(commitChecksToState({ failed: 0, pending: 0, total: 0 }), 'unknown');

  // Malformed or empty YAML must fail closed to owner_only / triage_only.
  const bad = extractGovernancePolicy('version: [unclosed');
  assert.equal(bad.parseError, true);
  assert.equal(bad.tiers.green, 'owner_only');
  assert.equal(bad.tiers.yellow, 'owner_only');
  assert.equal(bad.tiers.red, 'owner_only');
  assert.equal(bad.lanes.maintenanceSpoke, 'triage_only');

  const empty = extractGovernancePolicy('');
  assert.equal(empty.tiers.green, 'owner_only');
  assert.equal(empty.tiers.yellow, 'owner_only');

  const github = {
    async defaultBranch() {
      return 'main';
    },
    async headSha() {
      return 'sha-main-1';
    },
    async commitChecks(_repo, sha) {
      if (sha === 'sha-main-1') return { failed: 0, pending: 0, total: 3 };
      if (sha === 'sha-pr-fail') return { failed: 1, pending: 0, total: 2 };
      return { failed: 0, pending: 0, total: 0 };
    },
    async listIssues() {
      return [];
    },
    async listPullRequests(_repo, { state }) {
      if (state === 'open') {
        return [
          {
            number: 101,
            state: 'open',
            headSha: 'sha-pr-fail',
            labels: ['tier:yellow'],
            createdAt: H(3),
            updatedAt: H(1),
          },
          {
            number: 102,
            state: 'open',
            headSha: 'sha-pr-empty',
            labels: ['tier:green'],
            createdAt: H(2),
            updatedAt: H(1),
          },
        ];
      }
      return [];
    },
    async getFile() {
      return { text: 'version: [broken' };
    },
  };

  const svc = new GithubGovernanceService({
    enabled: true,
    trackedRepos: ['example-org/example-platform'],
    policyRepo: 'example-org/example-platform',
    ownerEmails: ['owner@example.test'],
    github,
    now: () => NOW,
  });

  const dash = await svc.getHubDashboard(OWNER);
  assert.equal(dash.repos[0].ciHealth.defaultBranch, 'passing');
  assert.equal(dash.repos[0].ciHealth.failingCheckPrs, 1);
  assert.equal(dash.policy.tiers.green, 'owner_only');
  assert.equal(dash.policy.tiers.yellow, 'owner_only');
  assert.ok(dash.unavailable.policy);
});

test('#2165: validateTenantInput and Tenants.upsert preserve existing pulse_url when omitted', async () => {
  const omitted = validateTenantInput({ slug: 'acme', profile: 'standard' });
  assert.equal(omitted.pulseUrl, null);
  assert.equal(omitted.pulseEnabled, null);

  const calls = [];
  const tenants = new Tenants({
    async query(sql, params) {
      calls.push({ sql, params });
      return { rows: [] };
    },
  });

  await tenants.upsert(omitted, 'api');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].params[10], null);
  assert.equal(calls[0].params[11], null);
  assert.match(calls[0].sql, /WHEN \$11 IS NULL THEN tenants\.pulse_url/);
  assert.match(calls[0].sql, /COALESCE\(EXCLUDED\.pulse_enabled, tenants\.pulse_enabled\)/);

  const disabled = validateTenantInput({
    slug: 'acme',
    profile: 'standard',
    pulseEnabled: false,
  });
  await tenants.upsert(disabled, 'api');
  assert.equal(calls[1].params[10], '');
  assert.equal(calls[1].params[11], false);
});
