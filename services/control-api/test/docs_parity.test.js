import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import YAML from 'yaml';
import { buildRouter } from '../src/app.js';
import { assertCardOnlyDispatch } from '../src/card-dispatch.js';
import { addGithubHookRoutes } from '../src/github-hook.js';
import { addGithubSpokeRoutingRoutes } from '../src/github-spoke-routing.js';
import { auditDispatchDocs } from '../src/runner-dispatch-example-audit.js';
import {
  assertSitePreviewPushBody,
  isSitePreviewPushBody,
  RUNNER_BRIEF_MAX_BYTES,
} from '../src/runners.js';
import { assertSitePushBuilds } from '../src/site-push-check.js';

const here = dirname(fileURLToPath(import.meta.url));
const serviceRoot = resolve(here, '..');
const repoRoot = resolve(serviceRoot, '../..');

const openapiRaw = readFileSync(resolve(serviceRoot, 'openapi.yaml'), 'utf8');
const readmeRaw = readFileSync(resolve(serviceRoot, 'README.md'), 'utf8');
const serverRaw = readFileSync(resolve(serviceRoot, 'src/server.js'), 'utf8');
const deploymentRaw = readFileSync(
  resolve(repoRoot, 'charts/axle-hub/templates/control-api/deployment.yaml'),
  'utf8',
);

const ISSUE_2286_ROUTES = [
  ['GET', '/api/hub/plans/{id}'],
  ['POST', '/api/hub/plans/{id}/close'],
  ['POST', '/api/hub/plans/{id}/envelope'],
  ['POST', '/api/hub/plans/{id}/workflow-result'],
  ['GET', '/api/hub/plans/audit-backlog'],
  ['GET', '/api/hub/kit/skills'],
  ['GET', '/api/hub/kit/skills/{name}'],
  ['GET', '/api/hub/kit/actions/{id}'],
  ['POST', '/api/hub/releases/adopt'],
  ['POST', '/api/hub/releases/merge'],
  ['GET', '/api/releases/manifests'],
  ['POST', '/api/repos/{repo}/workflows/{workflow}/dispatch'],
  ['GET', '/api/repos/{repo}/workflows/{workflow}/runs'],
  ['POST', '/api/hub/identity/enroll/teams'],
  ['GET', '/api/hub/identity/enrollments'],
  ['GET', '/api/hub/assistant/status'],
  ['GET', '/api/hub/assistant/jwks'],
  ['POST', '/api/hub/merge-permissions/propose-pr'],
  ['GET', '/api/tenants/{slug}/directives/pull'],
  ['POST', '/api/tenants/{slug}/directives/{id}/code'],
  ['POST', '/api/tenants/{slug}/directives/{id}/complete'],
  ['POST', '/api/tenants/{slug}/directives/{id}/consume-code'],
  ['POST', '/api/tenants/{slug}/dispatch-grants'],
  ['GET', '/api/tenants/{slug}/requests/{id}/comments'],
  ['POST', '/api/tenants/{slug}/requests/{id}/comments'],
  ['GET', '/api/platform-repos/issues/{number}/events'],
];

const ISSUE_2287_ENV_VARS = [
  'ASSISTANT_KIT_ENABLED',
  'ASSISTANT_KIT_HUMAN_ESCALATION',
  'ASSISTANT_KIT_PLANS_ENABLED',
  'AZURE_COST_API_VERSION',
  'AZURE_COST_OTHER_SERVICES',
  'AZURE_COST_PLANE_TAG',
  'AZURE_COST_SCOPE',
  'AZURE_COST_TENANT_TAG',
  'CLOUD_COST_ALERT_DAILY_SPIKE_X',
  'CLOUD_COST_ALERT_DELTA_30D_PCT',
  'CLOUD_COST_ALERT_WOW_7D_PCT',
  'ENTRA_ALLOWED_TENANT_ID',
  'GITHUB_WEBHOOK_REPLAY_WINDOW_SECONDS',
  'KEYCLOAK_ADMIN_URL',
  'KEYCLOAK_DIRECTORY_CLIENT_ID',
  'KEYCLOAK_DIRECTORY_CLIENT_SECRET',
  'KEYCLOAK_DIRECTORY_MATTERMOST_BINDINGS',
  'KEYCLOAK_HUB_ADMINS_GROUP',
  'KEYCLOAK_HUB_REALM',
  'OBSERVER_TOKENS_ENABLED',
  'OIDC_ASSISTANT_CLIENTS',
  'PLANS_GITHUB_OIDC_AUDIENCE',
  'PLANS_INDEPENDENT_AUDIT_SINK_URL',
  'REPOS_WORKFLOW_ALLOWLIST',
  'RUNNER_MAX_ACTIVE_CODING',
  'TEAMS_ADMIN_INTAKE_ALLOW',
  'TEAMS_ADMIN_INTAKE_ENABLED',
  'TEAMS_ADMIN_INTAKE_RULE',
  'TEAMS_ADMIN_INTAKE_TENANT_ID',
];

function normalizePattern(pattern) {
  return pattern.replace(/:([A-Za-z0-9_]+)/g, '{$1}');
}

function collectRegisteredRoutes() {
  const stub = new Proxy({}, { get: () => () => {} });
  const router = buildRouter({
    db: stub,
    tenants: stub,
    tokens: stub,
    directives: stub,
    telemetry: stub,
    audit: stub,
    requests: stub,
    confirmations: stub,
    secrets: stub,
    secretsReveal: stub,
    runners: stub,
    reviews: stub,
    releases: stub,
    repos: stub,
    docs: stub,
    platformRepos: stub,
    diagnostics: stub,
    digest: stub,
    spend: stub,
    fleetSpend: stub,
    fleetStatus: stub,
    fleetProjects: stub,
    cloudCost: stub,
    llmProxy: stub,
    llmKeys: stub,
    llmKeyProvision: stub,
    budgetReconciler: stub,
    foundry: stub,
    breakglass: stub,
    lessons: stub,
    datasets: stub,
    conversations: stub,
    announcements: stub,
    siteRender: stub,
    siteReview: stub,
    sitePromote: stub,
    pulseRender: stub,
    renderService: stub,
    source: stub,
    specialists: stub,
    specialistAudit: stub,
    firecrawl: stub,
    firecrawlScheduler: stub,
    hubPlanka: stub,
    hubMattermost: stub,
    hubMemory: stub,
    hubRunners: stub,
    hubChatTools: stub,
    hubAdminPolicy: stub,
    hubAdminDirectory: stub,
    mentionQueue: stub,
    issueWatcher: stub,
    agentHeartbeat: stub,
    agentProfiles: stub,
    agentGitBroker: stub,
    assistantSessions: stub,
    assistantScheduler: stub,
    assistantTurns: stub,
    assistantRate: stub,
    hubAgentChat: stub,
    chatIdentities: stub,
    plans: stub,
    kitCatalog: stub,
    mergePermissions: stub,
    observerConsent: stub,
    remoteMcp: stub,
    remoteMcpOAuth: stub,
    releaseAutoUpdate: stub,
    spokeHandoffs: stub,
    automations: stub,
    maintainerHandoffs: stub,
    modelAuthStatus: stub,
    mercuryProbe: stub,
    graphPermissions: stub,
    teamsPackage: stub,
    workspaceBindings: stub,
    turnToken: stub,
    jwtSigner: stub,
    emailTurns: {
      bindings: new Map([
        [
          'example',
          {
            issuer: 'https://auth.example.com',
            client: 'email-forwarder',
            mailboxId: '00000000-0000-0000-0000-000000000000',
          },
        ],
      ]),
      consumerBound: true,
      enqueue: () => {},
    },
    config: {},
  });
  addGithubHookRoutes(router, stub);
  addGithubSpokeRoutingRoutes(router, stub);

  const routes = router.routes.map((r) => [r.method, normalizePattern(r.pattern)]);

  // Inbound POST hooks mounted in server.js createHandler({ hooks: { ... } })
  const hooksStart = serverRaw.indexOf('hooks: {');
  assert.notEqual(hooksStart, -1, 'server.js hooks block must exist');
  const hooksEnd = serverRaw.indexOf('readiness:', hooksStart);
  assert.notEqual(hooksEnd, -1, 'server.js readiness block must follow hooks');
  const hooksBlock = serverRaw.slice(hooksStart, hooksEnd);
  for (const m of hooksBlock.matchAll(/'(\/api\/[^']+)'\s*:/g)) {
    routes.push(['POST', normalizePattern(m[1])]);
  }
  // GitHub webhooks spread into hooks from buildGithubHooks
  routes.push(['POST', '/api/hooks/github']);
  routes.push(['POST', '/api/github/webhooks']);
  // Direct endpoints handled in createHandler
  routes.push(['GET', '/healthz']);
  routes.push(['GET', '/readyz']);
  routes.push(['GET', '/api/hub/assistant/jwks']);

  return routes;
}

function resolveRef(doc, ref) {
  assert.ok(ref.startsWith('#/'), `only local $ref supported, got ${ref}`);
  const parts = ref
    .slice(2)
    .split('/')
    .map((p) => p.replace(/~1/g, '/').replace(/~0/g, '~'));
  let cur = doc;
  for (const part of parts) {
    if (cur == null || typeof cur !== 'object' || !(part in cur)) return undefined;
    cur = cur[part];
  }
  return cur;
}

function collectRefs(node, out = []) {
  if (!node || typeof node !== 'object') return out;
  if (Array.isArray(node)) {
    for (const item of node) collectRefs(item, out);
    return out;
  }
  if (typeof node.$ref === 'string') out.push(node.$ref);
  for (const val of Object.values(node)) collectRefs(val, out);
  return out;
}

function extractDeploymentEnvVars(yamlText) {
  const start = yamlText.indexOf('\n          env:\n');
  assert.notEqual(start, -1, 'control-api deployment.yaml env: section must exist');
  const end = yamlText.indexOf('\n          volumeMounts:\n', start);
  assert.notEqual(end, -1, 'control-api deployment.yaml volumeMounts: section must follow env:');
  const envSection = yamlText.slice(start, end);
  const names = new Set();
  for (const m of envSection.matchAll(/^\s*-\s+name:\s+([A-Z][A-Z0-9_]+)\s*$/gm)) {
    if (m[1] === 'HOME') continue; // standard container runtime env for non-root /tmp
    names.add(m[1]);
  }
  return [...names].sort();
}

function extractReadmeConfigEnvVars(markdown) {
  const start = markdown.indexOf('## Configuration');
  assert.notEqual(start, -1, 'README.md must have a ## Configuration section');
  const next = markdown.indexOf('\n## ', start + 1);
  const section = next === -1 ? markdown.slice(start) : markdown.slice(start, next);
  return new Set([...section.matchAll(/`([A-Z][A-Z0-9_]+)`/g)].map((m) => m[1]));
}

test('openapi.yaml parses cleanly and every $ref resolves', () => {
  const spec = YAML.parse(openapiRaw);
  assert.ok(spec && typeof spec === 'object', 'openapi.yaml must parse to an object');
  assert.match(String(spec.openapi || ''), /^3\.1\./, 'openapi version must be 3.1.x');
  assert.ok(spec.paths && typeof spec.paths === 'object', 'openapi.yaml must define paths');

  const broken = collectRefs(spec).filter((ref) => resolveRef(spec, ref) === undefined);
  assert.deepEqual(broken, [], `unresolved $ref targets: ${broken.join(', ')}`);
});

test('openapi.yaml uses CardDispatch (no stale RunnerInput schema or $ref)', () => {
  const spec = YAML.parse(openapiRaw);
  assert.equal(
    spec.components?.schemas?.RunnerInput,
    undefined,
    'stale RunnerInput schema must be removed',
  );
  assert.doesNotMatch(openapiRaw, /\bRunnerInput\b/, 'no RunnerInput reference may remain');
  assert.ok(spec.components?.schemas?.CardDispatch, 'CardDispatch schema must exist');
  assert.ok(spec.components?.schemas?.SitePreviewPush, 'SitePreviewPush schema must exist');

  assert.equal(
    spec.paths['/api/runners']?.post?.requestBody?.content?.['application/json']?.schema?.$ref,
    '#/components/schemas/CardDispatch',
  );
  assert.equal(
    spec.paths['/api/hub/runners']?.post?.requestBody?.content?.['application/json']?.schema?.$ref,
    '#/components/schemas/CardDispatch',
  );
  const tenantSchema =
    spec.paths['/api/tenants/{slug}/runners']?.post?.requestBody?.content?.['application/json']
      ?.schema;
  assert.deepEqual(
    (tenantSchema?.oneOf || []).map((s) => s.$ref),
    ['#/components/schemas/CardDispatch', '#/components/schemas/SitePreviewPush'],
  );
});

test('openapi.yaml covers every route from #2286 and every registered route in app.js/server.js', () => {
  const spec = YAML.parse(openapiRaw);
  const paths = spec.paths || {};

  const missing2286 = ISSUE_2286_ROUTES.filter(([method, p]) => !paths[p]?.[method.toLowerCase()]);
  assert.deepEqual(
    missing2286,
    [],
    `missing #2286 routes in openapi.yaml: ${missing2286.map((r) => r.join(' ')).join(', ')}`,
  );

  const missingAll = [];
  for (const [method, p] of collectRegisteredRoutes()) {
    if (!paths[p]?.[method.toLowerCase()]) {
      missingAll.push(`${method} ${p}`);
    }
  }
  assert.deepEqual(
    missingAll,
    [],
    `registered routes missing from openapi.yaml (${missingAll.length}):\n${missingAll.join('\n')}`,
  );
});

test('README.md Configuration table documents all #2287 env vars and every deployment.yaml env var', () => {
  const documented = extractReadmeConfigEnvVars(readmeRaw);

  const missing2287 = ISSUE_2287_ENV_VARS.filter((v) => !documented.has(v));
  assert.deepEqual(
    missing2287,
    [],
    `missing #2287 env vars in README.md Configuration: ${missing2287.join(', ')}`,
  );

  const missingDeploy = extractDeploymentEnvVars(deploymentRaw).filter((v) => !documented.has(v));
  assert.deepEqual(
    missingDeploy,
    [],
    `deployment.yaml env vars missing from README.md Configuration (${missingDeploy.length}):\n${missingDeploy.join('\n')}`,
  );
});

const ACTIVE_DISPATCH_DOCS = [
  'README.md',
  'docs/operations/fleet-operations-guide.md',
  'docs/runbooks/axle-mcp-hub-runners.md',
  'docs/runbooks/hub-agents.md',
  'docs/runbooks/site-module.md',
  'docs/runbooks/spoke-wiki.md',
  'docs/runbooks/spoke-documents.md',
  'docs/architecture/control-api.md',
  'docs/architecture/models-and-litellm.md',
  'docs/architecture/secure-software-factory.md',
  'docs/architecture/axle-mcp.md',
  'docs/skills/hub-admin/delegating-coding-work/SKILL.md',
  'docs/skills/hub-admin/repo-edits/SKILL.md',
  'docs/skills/hub-admin/premium-model-use/SKILL.md',
  'services/control-api/README.md',
  'services/control-api/openapi.yaml',
];

const DISALLOWED_DOC_VERDICTS = new Set([
  'obsolete-inline',
  'card-with-extras',
  'preview-on-wrong-route',
  'invalid-card-ref',
  'unparseable',
  'body-limit-stated-as-brief',
]);

test('guide, runbooks, README, OpenAPI, and active operator docs match the live card-only dispatch parser', () => {
  const files = ACTIVE_DISPATCH_DOCS.map((rel) => ({
    path: rel,
    text: readFileSync(resolve(repoRoot, rel), 'utf8'),
  }));
  const { findings } = auditDispatchDocs(files);
  const bad = findings.filter((f) => DISALLOWED_DOC_VERDICTS.has(f.verdict));
  assert.deepEqual(
    bad.map((f) => `${f.path}:${f.line} [${f.verdict}] ${f.reason} (${f.excerpt})`),
    [],
    `runner dispatch documentation drift found:\n${bad
      .map((f) => `  ${f.path}:${f.line} [${f.verdict}] ${f.reason} | ${f.excerpt}`)
      .join('\n')}`,
  );
  // Confirm every active doc set still exercises real card-only and preview examples.
  assert.ok(
    findings.some(
      (f) => f.path === 'docs/operations/fleet-operations-guide.md' && f.verdict === 'card-only',
    ),
    'fleet-operations-guide.md must include parser-verified card-only dispatch examples',
  );
  assert.ok(
    findings.some(
      (f) =>
        f.path === 'docs/operations/fleet-operations-guide.md' && f.verdict === 'site-preview-push',
    ),
    'fleet-operations-guide.md must include a parser-verified site_preview_push example on the tenant route',
  );
  assert.ok(
    findings.some(
      (f) =>
        f.path === 'docs/operations/fleet-operations-guide.md' &&
        f.verdict === 'matches-brief-limit',
    ),
    `fleet-operations-guide.md must document the ${RUNNER_BRIEF_MAX_BYTES}-byte BRIEF limit`,
  );
});

test('openapi.yaml runner dispatch examples pass the live parsers', () => {
  const spec = YAML.parse(openapiRaw);

  const operatorExamples =
    spec.paths['/api/runners']?.post?.requestBody?.content?.['application/json']?.examples;
  assert.ok(
    operatorExamples && Object.keys(operatorExamples).length > 0,
    'POST /api/runners must define requestBody examples',
  );
  for (const [name, entry] of Object.entries(operatorExamples)) {
    assert.doesNotThrow(
      () => assertCardOnlyDispatch(entry.value),
      `POST /api/runners example ${name} must pass assertCardOnlyDispatch`,
    );
  }

  const tenantExamples =
    spec.paths['/api/tenants/{slug}/runners']?.post?.requestBody?.content?.['application/json']
      ?.examples;
  assert.ok(
    tenantExamples && Object.keys(tenantExamples).length > 0,
    'POST /api/tenants/{slug}/runners must define requestBody examples',
  );
  let sawCard = false;
  let sawPreview = false;
  for (const [name, entry] of Object.entries(tenantExamples)) {
    if (isSitePreviewPushBody(entry.value)) {
      sawPreview = true;
      assert.doesNotThrow(() => {
        assertSitePreviewPushBody(entry.value, { slug: 'example' });
        assertSitePushBuilds(entry.value.task.ops);
      }, `POST /api/tenants/{slug}/runners preview example ${name} must pass assertSitePreviewPushBody and assertSitePushBuilds`);
    } else {
      sawCard = true;
      assert.doesNotThrow(
        () => assertCardOnlyDispatch(entry.value),
        `POST /api/tenants/{slug}/runners card example ${name} must pass assertCardOnlyDispatch`,
      );
    }
  }
  assert.ok(sawCard, 'POST /api/tenants/{slug}/runners must include a card-only example');
  assert.ok(
    sawPreview,
    'POST /api/tenants/{slug}/runners must include a site_preview_push example',
  );

  // CardDispatch schema documents the 7500-byte BRIEF limit and 1-32 decimal digit cardId.
  const cardSchema = spec.components?.schemas?.CardDispatch;
  assert.equal(cardSchema?.properties?.cardId?.pattern, '^[0-9]{1,32}$');
  assert.match(String(cardSchema?.description || ''), /7,?500/);
});
