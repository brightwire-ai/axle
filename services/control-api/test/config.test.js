import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ConfigError, loadConfig } from '../src/config.js';

const base = {
  HUB_TOKEN: 'x'.repeat(40),
  DB_HOST: '10.0.0.1',
  DB_PASSWORD: 'pw',
  AUDIT_BUCKET_TEMPLATE: 'proj-{slug}-audit',
};

test('fails closed without HUB_TOKEN or with a short one', () => {
  assert.throws(() => loadConfig({ ...base, HUB_TOKEN: '' }), ConfigError);
  assert.throws(() => loadConfig({ ...base, HUB_TOKEN: 'short' }), ConfigError);
  assert.throws(() => loadConfig({ ...base, DB_PASSWORD: '' }), ConfigError);
});

test('CLOUD_POWER_WORKFLOW_ID is empty unless it is a workflow resource id', () => {
  assert.equal(loadConfig(base).cloudPower.workflowId, '');
  const id =
    '/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-example/providers/Microsoft.Logic/workflows/logic-example-hibernation';
  assert.equal(loadConfig({ ...base, CLOUD_POWER_WORKFLOW_ID: id }).cloudPower.workflowId, id);
  assert.throws(() => loadConfig({ ...base, CLOUD_POWER_WORKFLOW_ID: 'not-an-id' }), ConfigError);
});

test('assembles DATABASE_URL in-process with sslmode=require', () => {
  const cfg = loadConfig(base);
  assert.equal(cfg.db.url, 'postgresql://control_api:pw@10.0.0.1:5432/control_api?sslmode=require');
  assert.equal(cfg.auditBucketTemplate, 'proj-{slug}-audit');
  assert.equal(cfg.k8s.directivesConfigMap, 'axle-directives');
});

test('DB_SSL_CA switches the database to verify-full against that bundle', () => {
  const cfg = loadConfig({
    ...base,
    DB_HOST: 'psql-ax1-platform-0a1b2c3d.postgres.database.azure.com',
    DB_SSL_CA: '/etc/axle/db-ca/ca.crt',
  });
  assert.equal(cfg.db.sslCaPath, '/etc/axle/db-ca/ca.crt');
  assert.equal(
    cfg.db.url,
    'postgresql://control_api:pw@psql-ax1-platform-0a1b2c3d.postgres.database.azure.com:5432/control_api?sslmode=verify-full&sslrootcert=%2Fetc%2Faxle%2Fdb-ca%2Fca.crt',
  );
  assert.equal(loadConfig(base).db.sslCaPath, '');
});

test('audit bucket template must contain {slug}', () => {
  assert.throws(() => loadConfig({ ...base, AUDIT_BUCKET_TEMPLATE: 'fixed-bucket' }), ConfigError);
});

test('runner and reviewer configuration: defaults, lists, auto review only with a key', () => {
  const cfg = loadConfig(base);
  assert.equal(cfg.hub.tenantSlug, 'hub');
  assert.equal(cfg.hubPlanka.enabled, false);
  assert.equal(cfg.hubPlanka.allowWrites, false);
  assert.equal(cfg.hubPlanka.humanWrites, false);
  assert.equal(cfg.hubPlanka.bindings.bySubject.size, 0);
  assert.deepEqual(cfg.hubPlanka.projects, ['Axle platform', 'Hub operations']);
  assert.equal(cfg.hubMattermost.enabled, false);
  assert.equal(cfg.hubMattermost.allowWrites, false);
  assert.equal(cfg.hubMattermost.humanWrites, false);
  assert.equal(cfg.hubMattermost.channels, undefined);
  assert.equal(cfg.hubMattermost.assistantToken, '');
  const plankaOn = loadConfig({
    ...base,
    HUB_PLANKA_ENABLED: 'true',
    HUB_PLANKA_ALLOW_WRITES: 'true',
    HUB_PLANKA_PROJECTS: 'Hub operations',
    HUB_PLANKA_HUMAN_WRITES: 'true',
    HUB_PLANKA_HUMAN_BINDINGS: '[{"subject":"sub-casey","email":"Casey@Example.test"}]',
  });
  assert.equal(plankaOn.hubPlanka.enabled, true);
  assert.equal(plankaOn.hubPlanka.allowWrites, true);
  assert.equal(plankaOn.hubPlanka.humanWrites, true);
  assert.equal(
    plankaOn.hubPlanka.bindings.resolve({ subject: 'sub-casey', email: 'casey@example.test' }).ok,
    true,
  );
  assert.deepEqual(plankaOn.hubPlanka.projects, ['Hub operations']);
  const mmOn = loadConfig({
    ...base,
    HUB_MATTERMOST_ENABLED: 'true',
    HUB_MATTERMOST_ALLOW_WRITES: 'true',
    HUB_MATTERMOST_HUMAN_WRITES: 'true',
    HUB_MATTERMOST_CHANNELS: 'hub-ops,hub-gates',
  });
  assert.equal(mmOn.hubMattermost.enabled, true);
  assert.equal(mmOn.hubMattermost.allowWrites, true);
  assert.equal(mmOn.hubMattermost.humanWrites, true);
  assert.equal(
    mmOn.hubMattermost.channels,
    undefined,
    'a configured name list is not an access gate',
  );
  assert.equal(
    loadConfig({ ...base, HUB_MATTERMOST_ASSISTANT_TOKEN: '  assistant-pat-value  ' }).hubMattermost
      .assistantToken,
    'assistant-pat-value',
  );
  assert.deepEqual(cfg.hubMattermost.personaAccounts, []);
  const accounts = loadConfig({
    ...base,
    HUB_PERSONA_MM_ACCOUNTS: 'main, sonya-support',
    HUB_PERSONA_MM_TOKEN_MAIN: '  mm-carlos-token-0123456789  ',
  });
  assert.deepEqual(accounts.hubMattermost.personaAccounts, [
    { persona: 'main', token: 'mm-carlos-token-0123456789' },
  ]);
  assert.throws(() => loadConfig({ ...base, HUB_PERSONA_MM_ACCOUNTS: 'Main' }), ConfigError);
  assert.throws(
    () =>
      loadConfig({ ...base, HUB_PERSONA_MM_ACCOUNTS: 'main', HUB_PERSONA_MM_TOKEN_MAIN: 'short' }),
    ConfigError,
  );
  assert.throws(() => loadConfig({ ...base, HUB_PLANKA_HUMAN_BINDINGS: '{not json' }), ConfigError);
  assert.throws(
    () =>
      loadConfig({
        ...base,
        HUB_PLANKA_HUMAN_BINDINGS: '[{"subject":"a","email":"not-an-email"}]',
      }),
    ConfigError,
  );
  assert.equal(
    cfg.hubAgentTokenSecretTemplate,
    'platform--hub-agents--CONTROL_API_TOKEN_{PERSONA}',
  );
  assert.equal(cfg.runners.jobTemplatePath, '');
  assert.equal(cfg.runners.namespace, 'runners');
  assert.deepEqual(cfg.runners.allowedRepos, []);
  assert.equal(cfg.runners.timeoutSeconds, 1800);
  assert.equal(cfg.runners.bootstrapTtlSeconds, 900);
  assert.equal(cfg.runners.controlApiUrl, 'http://control-api.platform.svc.cluster.local:8080');
  assert.equal(cfg.runners.hubSlug, cfg.hub.tenantSlug);
  assert.equal(cfg.runners.hubSlug, 'hub');
  assert.equal(loadConfig({ ...base, HUB_TENANT_SLUG: 'spoke-a' }).runners.hubSlug, 'spoke-a');
  assert.equal(
    cfg.runners.llm.harness,
    '',
    'an unset coder engine is not Claude while llm tasks are off',
  );
  assert.equal(
    loadConfig({ ...base, RUNNER_LLM_ENABLED: 'true' }).runners.llm.harness,
    'claude',
    'llm tasks with no engine and no command use the runner default',
  );
  assert.equal(
    loadConfig({
      ...base,
      RUNNER_LLM_ENABLED: 'true',
      RUNNER_CODER_COMMAND: 'openclaw agent',
    }).runners.llm.harness,
    '',
    'a command with no engine is left for the command to select',
  );
  assert.equal(cfg.runners.llm.coderCommand, '');
  assert.equal(
    loadConfig({ ...base, RUNNER_CODER_COMMAND: 'claude -p --max-turns 10' }).runners.llm
      .coderCommand,
    'claude -p --max-turns 10',
  );
  assert.equal(
    loadConfig({ ...base, RUNNER_LLM_MODEL: 'litellm/gpt-5.6-sol' }).runners.llm.model,
    'litellm/gpt-5.6-sol',
  );
  assert.equal(
    loadConfig({ ...base, RUNNER_CODER_ENGINE: 'claude' }).runners.llm.harness,
    'claude',
  );
  assert.equal(
    loadConfig({ ...base, RUNNER_CODER_ENGINE: ' Cursor ' }).runners.llm.harness,
    'cursor',
  );
  assert.deepEqual(cfg.runners.author, {
    name: 'axle-runner[bot]',
    email: 'axle-runner@noreply.invalid',
  });
  const configured = loadConfig({
    ...base,
    RUNNER_AUTHOR_NAME: '  axle-runner[bot]  ',
    RUNNER_AUTHOR_EMAIL: '  1000+axle-runner[bot]@users.noreply.github.com  ',
  });
  assert.deepEqual(configured.runners.author, {
    name: 'axle-runner[bot]',
    email: '1000+axle-runner[bot]@users.noreply.github.com',
  });
  assert.throws(
    () => loadConfig({ ...base, RUNNER_AUTHOR_NAME: 'axle-runner\n[bot]' }),
    ConfigError,
  );
  assert.throws(() => loadConfig({ ...base, RUNNER_AUTHOR_NAME: '' }), ConfigError);
  assert.equal(cfg.github.appSlug, 'fleet-repo');
  assert.equal(
    loadConfig({ ...base, GITHUB_APP_SLUG: ' example-fleet-app ' }).github.appSlug,
    'example-fleet-app',
  );
  assert.equal(loadConfig({ ...base, GITHUB_APP_SLUG: '' }).github.appSlug, 'fleet-repo');
  assert.throws(() => loadConfig({ ...base, GITHUB_APP_SLUG: 'not a slug' }), ConfigError);
  assert.throws(() => loadConfig({ ...base, RUNNER_AUTHOR_EMAIL: 'not-an-email' }), ConfigError);
  assert.throws(
    () =>
      loadConfig({
        ...base,
        RUNNER_AUTHOR_EMAIL: 'runner@example.com\nSigned-off-by: other <o@example.invalid>',
      }),
    ConfigError,
  );
  assert.equal(cfg.runners.forceDraft, false, 'F10 stays off until RUNNER_FORCE_DRAFT=true');
  assert.equal(loadConfig({ ...base, RUNNER_FORCE_DRAFT: 'true' }).runners.forceDraft, true);
  assert.equal(loadConfig({ ...base, RUNNER_FORCE_DRAFT: 'false' }).runners.forceDraft, false);
  assert.equal(
    cfg.runners.policyFailClosed,
    false,
    'F9 stays off until RUNNER_POLICY_FAIL_CLOSED=true',
  );
  assert.equal(
    loadConfig({ ...base, RUNNER_POLICY_FAIL_CLOSED: 'true' }).runners.policyFailClosed,
    true,
  );
  assert.equal(
    loadConfig({ ...base, RUNNER_POLICY_FAIL_CLOSED: 'false' }).runners.policyFailClosed,
    false,
  );
  assert.equal(cfg.runners.childScope, false, 'F2 stays off until RUNNER_CHILD_SCOPE=true');
  assert.equal(loadConfig({ ...base, RUNNER_CHILD_SCOPE: 'true' }).runners.childScope, true);
  assert.equal(loadConfig({ ...base, RUNNER_CHILD_SCOPE: 'false' }).runners.childScope, false);
  assert.equal(cfg.runners.briefIsData, false, 'F3 stays off until RUNNER_BRIEF_IS_DATA=true');
  assert.equal(loadConfig({ ...base, RUNNER_BRIEF_IS_DATA: 'true' }).runners.briefIsData, true);
  assert.equal(loadConfig({ ...base, RUNNER_BRIEF_IS_DATA: 'false' }).runners.briefIsData, false);
  assert.equal(
    cfg.runners.egressAllowlist,
    false,
    'F4 egress stays off until RUNNER_EGRESS_ALLOWLIST=true',
  );
  assert.equal(
    loadConfig({ ...base, RUNNER_EGRESS_ALLOWLIST: 'true' }).runners.egressAllowlist,
    true,
  );
  assert.equal(
    loadConfig({ ...base, RUNNER_EGRESS_ALLOWLIST: 'false' }).runners.egressAllowlist,
    false,
  );
  assert.equal(
    cfg.runners.spendCeiling,
    false,
    'F4 ceiling stays off until RUNNER_SPEND_CEILING=true',
  );
  assert.equal(loadConfig({ ...base, RUNNER_SPEND_CEILING: 'true' }).runners.spendCeiling, true);
  assert.equal(loadConfig({ ...base, RUNNER_SPEND_CEILING: 'false' }).runners.spendCeiling, false);
  assert.equal(
    cfg.runners.packageMirrorOnly,
    false,
    'F5 package mirrors stay off until RUNNER_PACKAGE_MIRROR_ONLY=true',
  );
  assert.equal(
    loadConfig({ ...base, RUNNER_PACKAGE_MIRROR_ONLY: 'true' }).runners.packageMirrorOnly,
    true,
  );
  assert.equal(
    loadConfig({ ...base, RUNNER_PACKAGE_MIRROR_ONLY: 'false' }).runners.packageMirrorOnly,
    false,
  );
  assert.equal(cfg.runners.auditRecord, false, 'F6 stays off until RUNNER_AUDIT_RECORD=true');
  assert.equal(loadConfig({ ...base, RUNNER_AUDIT_RECORD: 'true' }).runners.auditRecord, true);
  assert.equal(loadConfig({ ...base, RUNNER_AUDIT_RECORD: 'false' }).runners.auditRecord, false);
  assert.equal(cfg.runners.coderVersion, '2.1.278');
  assert.deepEqual(cfg.reviews.routinePaths, [
    'docs/**',
    'spokes/*/values.yaml',
    'spokes/*/modules.yaml',
    'versions.yaml',
  ]);
  assert.equal(cfg.reviews.auto, false, 'no key -> no auto review');
  assert.equal(
    cfg.reviews.coreRequiresHuman,
    false,
    'F11 stays off until REVIEW_CORE_REQUIRES_HUMAN=true',
  );
  assert.equal(
    loadConfig({ ...base, REVIEW_CORE_REQUIRES_HUMAN: 'true' }).reviews.coreRequiresHuman,
    true,
  );
  assert.equal(
    loadConfig({ ...base, REVIEW_CORE_REQUIRES_HUMAN: 'false' }).reviews.coreRequiresHuman,
    false,
  );
  assert.equal(
    cfg.reviews.requireIndependentVerification,
    false,
    'F1 stays off until REVIEW_REQUIRE_VERIFIED=true',
  );
  assert.equal(
    loadConfig({ ...base, REVIEW_REQUIRE_VERIFIED: 'true' }).reviews.requireIndependentVerification,
    true,
  );
  assert.equal(
    loadConfig({ ...base, REVIEW_REQUIRE_VERIFIED: 'false' }).reviews
      .requireIndependentVerification,
    false,
  );
  assert.equal(
    cfg.reviews.selfDismissSuperseded,
    true,
    'REVIEWS_SELF_DISMISS_SUPERSEDED defaults to true',
  );
  assert.equal(
    loadConfig({ ...base, REVIEWS_SELF_DISMISS_SUPERSEDED: 'false' }).reviews.selfDismissSuperseded,
    false,
  );
  assert.equal(
    loadConfig({ ...base, REVIEWS_SELF_DISMISS_SUPERSEDED: 'true' }).reviews.selfDismissSuperseded,
    true,
  );
  assert.equal(
    loadConfig({ ...base, REVIEWS_SELF_DISMISS_SUPERSEDED: 'yes' }).reviews.selfDismissSuperseded,
    false,
    'unrecognized REVIEWS_SELF_DISMISS_SUPERSEDED values disable the feature',
  );
  assert.equal(cfg.reviews.model, 'reviewer');
  assert.equal(cfg.reviews.persona, 'governance');
  assert.equal(cfg.reviews.display, 'Gabriela \u2014 Governance');
  assert.equal(cfg.reviews.llmProxyUrl, 'http://llm-proxy.platform.svc.cluster.local:4000');
  const on = loadConfig({
    ...base,
    FLEET_REPO: 'org/fleet',
    RUNNER_JOB_TEMPLATE_PATH: '/config/runners/job.json',
    RUNNER_ALLOWED_REPOS: 'org/fleet, org/agent-packs,org/fleet',
    RUNNER_TIMEOUT_SECONDS: '600',
    RUNNER_BOOTSTRAP_TTL_SECONDS: '10',
    HUB_TENANT_SLUG: 'axle-hub',
    CONTROL_API_INTERNAL_URL: 'http://cp:8080',
    REVIEWER_LLM_KEY: 'sk-x',
    REVIEW_ROUTINE_PATHS: 'docs/**',
    REVIEWER_MODEL: 'gov',
    REVIEWER_PERSONA: 'gabriela',
    LLM_PROXY_URL: 'http://llm:4000/',
  });
  assert.equal(on.hub.tenantSlug, 'axle-hub');
  assert.deepEqual(on.runners.allowedRepos, ['org/fleet', 'org/agent-packs']);
  assert.equal(on.runners.timeoutSeconds, 600);
  assert.equal(on.runners.bootstrapTtlSeconds, 60, 'floor');
  assert.equal(on.runners.controlApiUrl, 'http://cp:8080');
  assert.equal(on.reviews.auto, true);
  assert.equal(on.reviews.llmKey, 'sk-x');
  assert.deepEqual(on.reviews.routinePaths, ['docs/**']);
  assert.equal(on.reviews.llmProxyUrl, 'http://llm:4000');
  assert.equal(
    loadConfig({ ...base, REVIEWER_LLM_KEY: 'sk-x', REVIEWER_AUTO: 'false' }).reviews.auto,
    false,
  );
  assert.deepEqual(
    loadConfig({ ...base, FLEET_REPO: 'org/fleet' }).runners.allowedRepos,
    ['org/fleet'],
    'defaults to the fleet repo',
  );
  assert.deepEqual(cfg.sweep.personaAliases, {});
  const aliased = loadConfig({
    ...base,
    SWEEP_PERSONA_ALIASES: '{"hub":{"carlos":"main","Carlos Hub Admin":"main"}}',
  });
  assert.equal(aliased.sweep.personaAliases.hub.carlos, 'main');
  assert.equal(aliased.sweep.personaAliases.hub['carlos hub admin'], 'main');
  assert.equal(
    aliased.sweep.personaAliases.hub['carlos-hub-admin'],
    'main',
    'a display name is also stored with spaces turned into dashes',
  );
  assert.throws(() => loadConfig({ ...base, SWEEP_PERSONA_ALIASES: '{nope' }), ConfigError);
  assert.throws(() => loadConfig({ ...base, SWEEP_PERSONA_ALIASES: '{"Bad":{}}' }), /bad slug/);
  assert.equal(
    cfg.sweep.issueFollow.enabled,
    false,
    'issue follow is off unless a deployment turns it on',
  );
  assert.equal(cfg.sweep.issueFollow.boardId, '');
  assert.equal(cfg.sweep.issueFollow.mode, 'inherit');
  const follow = loadConfig({
    ...base,
    ISSUE_FOLLOW_ENABLED: 'true',
    ISSUE_FOLLOW_BOARD_ID: '1912613691568686817',
    ISSUE_FOLLOW_MODE: 'act',
  });
  assert.equal(follow.sweep.issueFollow.enabled, true);
  assert.equal(follow.sweep.issueFollow.boardId, '1912613691568686817');
  assert.equal(follow.sweep.issueFollow.mode, 'act');
  assert.throws(() => loadConfig({ ...base, ISSUE_FOLLOW_MODE: 'comment' }), /ISSUE_FOLLOW_MODE/);
  assert.throws(
    () => loadConfig({ ...base, ISSUE_FOLLOW_ENABLED: 'true' }),
    /ISSUE_FOLLOW_BOARD_ID/,
  );
  assert.throws(
    () =>
      loadConfig({ ...base, ISSUE_FOLLOW_ENABLED: 'true', ISSUE_FOLLOW_BOARD_ID: 'not-a-board' }),
    /ISSUE_FOLLOW_BOARD_ID/,
  );
});

test('REPOS_RELEASE_ADOPT_IMPLICIT defaults on and fails closed on malformed values', () => {
  assert.equal(loadConfig(base).repos.releaseAdoptImplicit, true);
  assert.equal(
    loadConfig({ ...base, REPOS_RELEASE_ADOPT_IMPLICIT: 'false' }).repos.releaseAdoptImplicit,
    false,
  );
  assert.equal(
    loadConfig({ ...base, REPOS_RELEASE_ADOPT_IMPLICIT: 'true' }).repos.releaseAdoptImplicit,
    true,
  );
  assert.throws(
    () => loadConfig({ ...base, REPOS_RELEASE_ADOPT_IMPLICIT: 'maybe' }),
    /REPOS_RELEASE_ADOPT_IMPLICIT/,
  );
});

test('stale-draft sweeper: explicit opt-in and explicit STALE_DRAFT_REPOS (no fallback), mandatory holds preserved', () => {
  const dflt = loadConfig({
    ...base,
    DIGEST_REPOS: 'org/a,org/b',
    RUNNER_ALLOWED_REPOS: 'org/a,org/b,org/c',
    FLEET_REPO: 'org/fleet',
  }).staleDrafts;
  assert.equal(dflt.enabled, false, 'never enabled implicitly');
  assert.equal(dflt.dryRun, false);
  assert.equal(dflt.closeDays, 14);
  assert.deepEqual(dflt.exemptLabels, [
    'human-review',
    'admin-review',
    'needs-human',
    'needs-admin',
    'human-gated',
    'needs-casey',
    'hold',
    'on-hold',
    'keep-open',
    'do-not-close',
  ]);
  assert.deepEqual(
    dflt.repos,
    [],
    'unset STALE_DRAFT_REPOS never falls back to digest, runner, or fleet repos',
  );
  const custom = loadConfig({ ...base, STALE_DRAFT_EXEMPT_LABELS: 'keep-open,pause' }).staleDrafts;
  assert.deepEqual(custom.exemptLabels, [
    'human-review',
    'admin-review',
    'needs-human',
    'needs-admin',
    'human-gated',
    'needs-casey',
    'hold',
    'on-hold',
    'keep-open',
    'do-not-close',
    'pause',
  ]);
  const on = loadConfig({
    ...base,
    DIGEST_REPOS: 'org/a',
    STALE_DRAFT_ENABLED: 'true',
    STALE_DRAFT_DRY_RUN: 'true',
    STALE_DRAFT_REPOS: 'org/a',
  }).staleDrafts;
  assert.equal(on.enabled, true);
  assert.equal(on.dryRun, true);
  assert.deepEqual(on.repos, ['org/a']);
  const emptied = loadConfig({
    ...base,
    DIGEST_REPOS: 'org/a,org/b',
    STALE_DRAFT_ENABLED: 'true',
    STALE_DRAFT_REPOS: '',
  }).staleDrafts;
  assert.deepEqual(
    emptied.repos,
    [],
    'explicitly empty disables the sweep instead of falling back',
  );
  const explicit = loadConfig({
    ...base,
    DIGEST_REPOS: 'org/a,org/b',
    STALE_DRAFT_REPOS: 'org/c',
  }).staleDrafts;
  assert.deepEqual(explicit.repos, ['org/c']);
  assert.throws(
    () => loadConfig({ ...base, STALE_DRAFT_REPOS: 'org/*' }),
    ConfigError,
    'wildcards are rejected in STALE_DRAFT_REPOS',
  );
  assert.throws(
    () => loadConfig({ ...base, STALE_DRAFT_WARN_DAYS: '10', STALE_DRAFT_CLOSE_DAYS: '10' }),
    ConfigError,
  );
});

test('agent heartbeat is on for every tenant unless a slug opts out', () => {
  const cfg = loadConfig(base);
  assert.equal(cfg.agentHeartbeat.enabled, true);
  assert.equal(cfg.agentHeartbeat.intervalSeconds, 180);
  assert.equal(cfg.agentHeartbeat.failureThreshold, 2);
  assert.equal(cfg.agentHeartbeat.reminderSeconds, 1800);
  assert.equal(cfg.agentHeartbeat.agent, 'main');
  assert.equal(cfg.agentHeartbeat.channel, 'hub-ops');
  assert.deepEqual(cfg.agentHeartbeat.mentions, ['casey', 'hub-admin-assistant']);
  assert.equal(cfg.agentHeartbeat.wakeOnRecovery, false);
  assert.deepEqual(cfg.agentHeartbeat.tenants, {});
  const off = loadConfig({
    ...base,
    AGENT_HEARTBEAT_ENABLED: 'false',
    AGENT_HEARTBEAT_TENANTS: '{"acme":{"enabled":false,"agent":"coding-agent"}}',
  });
  assert.equal(off.agentHeartbeat.enabled, false);
  assert.deepEqual(off.agentHeartbeat.tenants.acme, { enabled: false, agent: 'coding-agent' });
  assert.throws(() => loadConfig({ ...base, AGENT_HEARTBEAT_TENANTS: '{"Bad":{}}' }), /bad slug/);
  assert.deepEqual(
    loadConfig({ ...base, AGENT_HEARTBEAT_MENTIONS: '' }).agentHeartbeat.mentions,
    [],
  );
  assert.deepEqual(
    loadConfig({ ...base, AGENT_HEARTBEAT_MENTIONS: '   ' }).agentHeartbeat.mentions,
    [],
  );
  assert.deepEqual(
    loadConfig({ ...base, AGENT_HEARTBEAT_MENTIONS: 'none' }).agentHeartbeat.mentions,
    [],
  );
  assert.deepEqual(
    loadConfig({ ...base, AGENT_HEARTBEAT_MENTIONS: 'NONE' }).agentHeartbeat.mentions,
    [],
  );
  assert.deepEqual(
    loadConfig({ ...base, AGENT_HEARTBEAT_MENTIONS: 'casey' }).agentHeartbeat.mentions,
    ['casey'],
  );
  assert.throws(
    () => loadConfig({ ...base, AGENT_HEARTBEAT_MENTIONS: 'Not A User' }),
    /not a username/,
  );
  assert.equal(
    loadConfig({ ...base, AGENT_HEARTBEAT_WAKE_ON_RECOVERY: 'true' }).agentHeartbeat.wakeOnRecovery,
    true,
  );
  assert.equal(
    loadConfig({ ...base, AGENT_HEARTBEAT_WAKE_ON_RECOVERY: 'false' }).agentHeartbeat
      .wakeOnRecovery,
    false,
  );
});

test('softwareFactory flags default false and require exact string "true" plus SF_ENABLED="true"', () => {
  const allFalse = {
    enabled: false,
    evidenceLog: false,
    evalGate: false,
    playbooks: false,
    signals: false,
    contracts: false,
    readyQueue: false,
    remediation: false,
  };

  assert.deepEqual(loadConfig(base).softwareFactory, allFalse);

  assert.deepEqual(loadConfig({ ...base, SF_ENABLED: 'true' }).softwareFactory, {
    ...allFalse,
    enabled: true,
  });

  assert.deepEqual(
    loadConfig({
      ...base,
      SF_EVIDENCE_LOG: 'true',
      SF_EVAL_GATE: 'true',
      SF_PLAYBOOKS: 'true',
      SF_SIGNALS: 'true',
      SF_CONTRACTS: 'true',
      SF_READY_QUEUE: 'true',
      SF_REMEDIATION: 'true',
    }).softwareFactory,
    allFalse,
    'phase keys stay false unless SF_ENABLED is also exact string "true"',
  );

  for (const nonTrue of ['1', 'TRUE', 'yes', 'on', 'true ', ' true', 'false', '']) {
    assert.deepEqual(
      loadConfig({
        ...base,
        SF_ENABLED: nonTrue,
        SF_EVIDENCE_LOG: nonTrue,
      }).softwareFactory,
      allFalse,
      `non-"true" value ${JSON.stringify(nonTrue)} must parse false`,
    );
    assert.deepEqual(
      loadConfig({
        ...base,
        SF_ENABLED: 'true',
        SF_EVIDENCE_LOG: nonTrue,
      }).softwareFactory,
      { ...allFalse, enabled: true },
      `phase key with non-"true" value ${JSON.stringify(nonTrue)} must parse false`,
    );
  }

  assert.deepEqual(
    loadConfig({
      ...base,
      SF_ENABLED: 'true',
      SF_EVIDENCE_LOG: 'true',
    }).softwareFactory,
    {
      ...allFalse,
      enabled: true,
      evidenceLog: true,
    },
  );

  for (const [envKey, prop] of [
    ['SF_EVAL_GATE', 'evalGate'],
    ['SF_PLAYBOOKS', 'playbooks'],
    ['SF_SIGNALS', 'signals'],
    ['SF_CONTRACTS', 'contracts'],
    ['SF_READY_QUEUE', 'readyQueue'],
    ['SF_REMEDIATION', 'remediation'],
  ]) {
    assert.deepEqual(
      loadConfig({
        ...base,
        SF_ENABLED: 'true',
        [envKey]: 'true',
      }).softwareFactory,
      {
        ...allFalse,
        enabled: true,
        [prop]: true,
      },
      `${envKey}=true with SF_ENABLED=true sets ${prop}`,
    );
    assert.deepEqual(
      loadConfig({
        ...base,
        [envKey]: 'true',
      }).softwareFactory,
      allFalse,
      `${envKey}=true without SF_ENABLED=true stays false`,
    );
  }
});

test('ASSISTANT_AUTO_MODE_LEGACY_FALLBACK defaults true; only the string false turns it off', () => {
  assert.equal(loadConfig(base).assistantAutoModeLegacyFallback, true);
  assert.equal(
    loadConfig({ ...base, ASSISTANT_AUTO_MODE_LEGACY_FALLBACK: 'true' })
      .assistantAutoModeLegacyFallback,
    true,
  );
  assert.equal(
    loadConfig({ ...base, ASSISTANT_AUTO_MODE_LEGACY_FALLBACK: 'false' })
      .assistantAutoModeLegacyFallback,
    false,
  );
});
