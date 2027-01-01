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
import { HubRunners } from '../src/hub-runners.js';
import {
  assertRunnersArguments,
  HUB_RUNNERS_CLIENTS,
  HUB_RUNNERS_TOOLS,
  hubRunnersInputSchema,
} from '../src/hub-runners-contract.js';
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
    outlookAgentMailbox: stub,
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

test('openapi.yaml uses CardDispatch, SitePreviewPush, and HubRunnersCall (no stale RunnerInput schema or $ref)', () => {
  const spec = YAML.parse(openapiRaw);
  assert.equal(
    spec.components?.schemas?.RunnerInput,
    undefined,
    'stale RunnerInput schema must be removed',
  );
  assert.doesNotMatch(openapiRaw, /\bRunnerInput\b/, 'no RunnerInput reference may remain');
  assert.ok(spec.components?.schemas?.CardDispatch, 'CardDispatch schema must exist');
  assert.ok(spec.components?.schemas?.SitePreviewPush, 'SitePreviewPush schema must exist');
  assert.ok(spec.components?.schemas?.HubRunnersCall, 'HubRunnersCall schema must exist');

  assert.equal(
    spec.paths['/api/runners']?.post?.requestBody?.content?.['application/json']?.schema?.$ref,
    '#/components/schemas/CardDispatch',
  );
  assert.equal(
    spec.paths['/api/hub/runners']?.post?.requestBody?.content?.['application/json']?.schema?.$ref,
    '#/components/schemas/HubRunnersCall',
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

function matchesSchema(doc, rawSchema, value) {
  const schema =
    rawSchema && typeof rawSchema.$ref === 'string' ? resolveRef(doc, rawSchema.$ref) : rawSchema;
  if (!schema || typeof schema !== 'object') return false;
  if ('const' in schema && value !== schema.const) return false;
  if (Array.isArray(schema.enum) && !schema.enum.includes(value)) return false;
  if (schema.type === 'object') {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
    if (Array.isArray(schema.required)) {
      for (const req of schema.required) {
        if (!Object.hasOwn(value, req) || value[req] === undefined) return false;
      }
    }
    const props = schema.properties || {};
    if (schema.additionalProperties === false) {
      for (const key of Object.keys(value)) {
        if (!Object.hasOwn(props, key)) return false;
      }
    }
    for (const [key, propSchema] of Object.entries(props)) {
      if (Object.hasOwn(value, key) && value[key] !== undefined) {
        if (!matchesSchema(doc, propSchema, value[key])) return false;
      }
    }
  } else if (schema.type === 'string') {
    if (typeof value !== 'string') return false;
    if (schema.maxLength != null && value.length > schema.maxLength) return false;
    if (schema.minLength != null && value.length < schema.minLength) return false;
    if (schema.pattern && !new RegExp(schema.pattern).test(value)) return false;
  } else if (schema.type === 'integer') {
    if (typeof value !== 'number' || !Number.isInteger(value)) return false;
    if (schema.minimum != null && value < schema.minimum) return false;
    if (schema.maximum != null && value > schema.maximum) return false;
  } else if (schema.type === 'boolean') {
    if (typeof value !== 'boolean') return false;
  } else {
    if (Array.isArray(schema.required)) {
      if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
      for (const req of schema.required) {
        if (!Object.hasOwn(value, req) || value[req] === undefined) return false;
      }
    }
    if (schema.properties && value && typeof value === 'object' && !Array.isArray(value)) {
      for (const [key, propSchema] of Object.entries(schema.properties)) {
        if (Object.hasOwn(value, key) && value[key] !== undefined) {
          if (!matchesSchema(doc, propSchema, value[key])) return false;
        }
      }
    }
  }
  if (schema.not && matchesSchema(doc, schema.not, value)) return false;
  if (Array.isArray(schema.oneOf)) {
    const matched = schema.oneOf.filter((branch) => matchesSchema(doc, branch, value)).length;
    if (matched !== 1) return false;
  }
  return true;
}

test('openapi.yaml POST /api/hub/runners schema and examples match HubRunners handler', async () => {
  const spec = YAML.parse(openapiRaw);
  const op = spec.paths['/api/hub/runners']?.post;
  assert.ok(op, 'POST /api/hub/runners must exist in openapi.yaml');
  assert.ok(op.responses?.['200'], 'POST /api/hub/runners must document HTTP 200 response');

  const content = op.requestBody?.content?.['application/json'];
  assert.equal(content?.schema?.$ref, '#/components/schemas/HubRunnersCall');
  const envelopeSchema = resolveRef(spec, content.schema.$ref);
  assert.ok(Array.isArray(envelopeSchema?.oneOf), 'HubRunnersCall must define oneOf variants');

  // Verify every tool in HUB_RUNNERS_TOOLS has an exact matching variant and argument schema.
  const variantsByTool = new Map();
  for (const variantRef of envelopeSchema.oneOf) {
    const variant =
      typeof variantRef?.$ref === 'string' ? resolveRef(spec, variantRef.$ref) : variantRef;
    assert.equal(variant?.type, 'object');
    assert.equal(variant?.additionalProperties, false);
    assert.deepEqual(Object.keys(variant.properties || {}).sort(), ['arguments', 'name']);
    const toolName = variant.properties?.name?.const;
    assert.equal(typeof toolName, 'string', 'each HubRunnersCall variant must pin name.const');
    assert.ok(!variantsByTool.has(toolName), `duplicate HubRunnersCall variant for ${toolName}`);
    variantsByTool.set(toolName, variant);
  }
  assert.deepEqual(
    [...variantsByTool.keys()].sort(),
    HUB_RUNNERS_TOOLS.map((t) => t.name).sort(),
    'HubRunnersCall variants must match HUB_RUNNERS_TOOLS exactly',
  );

  for (const tool of HUB_RUNNERS_TOOLS) {
    const variant = variantsByTool.get(tool.name);
    const expectedInput = hubRunnersInputSchema(tool);
    const expectedRequired = expectedInput.required?.length ? ['arguments', 'name'] : ['name'];
    assert.deepEqual([...(variant.required || [])].sort(), expectedRequired);

    const argRef = variant.properties.arguments;
    const argSchema = typeof argRef?.$ref === 'string' ? resolveRef(spec, argRef.$ref) : argRef;
    assert.equal(argSchema?.type, 'object');
    assert.equal(argSchema?.additionalProperties, false);
    assert.deepEqual(
      Object.keys(argSchema.properties || {}).sort(),
      Object.keys(expectedInput.properties || {}).sort(),
      `argument keys for ${tool.name} must match hub-runners-contract.js`,
    );
    assert.deepEqual(
      [...(argSchema.required || [])].sort(),
      [...(expectedInput.required || [])].sort(),
      `required argument keys for ${tool.name} must match hub-runners-contract.js`,
    );
    for (const [key, expectedProp] of Object.entries(expectedInput.properties || {})) {
      const actualProp = argSchema.properties[key];
      assert.equal(actualProp.type, expectedProp.type, `${tool.name}.${key}.type`);
      assert.equal(actualProp.pattern, expectedProp.pattern, `${tool.name}.${key}.pattern`);
      assert.equal(actualProp.maxLength, expectedProp.maxLength, `${tool.name}.${key}.maxLength`);
      assert.equal(actualProp.minimum, expectedProp.minimum, `${tool.name}.${key}.minimum`);
      assert.equal(actualProp.maximum, expectedProp.maximum, `${tool.name}.${key}.maximum`);
      assert.deepEqual(actualProp.enum, expectedProp.enum, `${tool.name}.${key}.enum`);
    }
  }

  // Exercise every OpenAPI example against both HubRunnersCall schema and the live HubRunners.call handler.
  const examples = content.examples;
  assert.ok(
    examples && Object.keys(examples).length > 0,
    'POST /api/hub/runners must define examples',
  );
  const principal = {
    kind: 'human',
    role: 'hub-admin',
    binding: 'hub',
    client: HUB_RUNNERS_CLIENTS[0],
    email: 'admin@example.com',
    subject: 'sub-example',
  };
  const fakeRow = (id, extra = {}) => ({
    id,
    slug: 'hub',
    status: 'queued',
    requester: `human:${principal.email} via ${principal.client}`,
    repo: 'example-org/axle',
    base: 'main',
    branch: 'card/123456-example',
    title: 'Example card',
    reason: 'dispatched from card 123456',
    review: true,
    pullRequest: true,
    card: 'https://boards.example.com/cards/123456',
    task: { kind: 'llm', draft: true },
    ...extra,
  });
  const fakeRunners = {
    enabled: true,
    dispatchCard: async (body, _principal, opts) =>
      fakeRow('00000000-0000-4000-8000-000000000001', {
        card: body.card,
        pullRequest: opts.pullRequest !== false,
        branch: opts.branch || 'card/123456-example',
      }),
    get: async (id) => fakeRow(id),
    list: async () => [fakeRow('00000000-0000-4000-8000-000000000001')],
  };
  const hub = new HubRunners({
    slug: 'hub',
    config: { enabled: true, allowWrites: true },
    audit: null,
    runners: fakeRunners,
  });

  const seenTools = new Set();
  let sawDraftCreate = false;
  let sawPreviewCreate = false;
  for (const [name, entry] of Object.entries(examples)) {
    const val = entry?.value;
    assert.ok(
      matchesSchema(spec, content.schema, val),
      `POST /api/hub/runners example ${name} must match HubRunnersCall schema`,
    );
    assert.doesNotThrow(
      () => assertRunnersArguments(val.name, val.arguments),
      `POST /api/hub/runners example ${name} must pass assertRunnersArguments`,
    );
    const out = await hub.call(principal, val);
    assert.ok(out && typeof out === 'object', `HubRunners.call must succeed for example ${name}`);
    seenTools.add(val.name);
    if (val.name === 'runners_create') {
      if (val.arguments?.pullRequest === false) sawPreviewCreate = true;
      else sawDraftCreate = true;
    }
  }
  assert.deepEqual(
    [...seenTools].sort(),
    HUB_RUNNERS_TOOLS.map((t) => t.name).sort(),
    'POST /api/hub/runners examples must cover every hub runners tool',
  );
  assert.ok(sawDraftCreate, 'POST /api/hub/runners examples must include a draft runners_create');
  assert.ok(
    sawPreviewCreate,
    'POST /api/hub/runners examples must include a preview-push runners_create',
  );

  // Valid envelopes beyond the explicit OpenAPI examples must pass both schema and handler.
  const validExtras = [
    { name: 'runners_list' },
    {
      name: 'runners_create',
      arguments: { card: 'https://boards.example.com/cards/123456', pullRequest: true },
    },
  ];
  for (const good of validExtras) {
    assert.equal(
      matchesSchema(spec, content.schema, good),
      true,
      `HubRunnersCall schema must accept ${JSON.stringify(good)}`,
    );
    assert.ok(await hub.call(principal, good));
  }

  // Invalid payloads must be rejected consistently by both HubRunnersCall schema and HubRunners.call.
  const invalidPayloads = [
    { payload: { card: 'https://boards.example.com/cards/123456' }, status: 400 },
    { payload: { cardId: '123456' }, status: 400 },
    { payload: { name: 'runners_create' }, status: 400 },
    { payload: { name: 'runners_get' }, status: 400 },
    { payload: { name: 'runners_create', arguments: { cardId: '123456' } }, status: 400 },
    {
      payload: {
        name: 'runners_create',
        arguments: { card: 'https://boards.example.com/cards/123456', pullRequest: false },
      },
      status: 400,
    },
    {
      payload: {
        name: 'runners_create',
        arguments: {
          card: 'https://boards.example.com/cards/123456',
          branch: 'site-preview/example',
        },
      },
      status: 400,
    },
    {
      payload: {
        name: 'runners_create',
        arguments: {
          card: 'https://boards.example.com/cards/123456',
          pullRequest: true,
          branch: 'site-preview/example',
        },
      },
      status: 400,
    },
    { payload: { name: 'runners_get', arguments: { id: 'not-a-uuid' } }, status: 400 },
    { payload: { name: 'runners_list', arguments: { limit: 51 } }, status: 400 },
    { payload: { name: 'runners_list', arguments: { status: 'unknown' } }, status: 400 },
    { payload: { name: 'runners_list', arguments: {}, extra: true }, status: 400 },
    { payload: { name: 'runners_unknown', arguments: {} }, status: 404 },
  ];
  for (const { payload, status } of invalidPayloads) {
    assert.equal(
      matchesSchema(spec, content.schema, payload),
      false,
      `HubRunnersCall schema must reject ${JSON.stringify(payload)}`,
    );
    await assert.rejects(
      () => hub.call(principal, payload),
      (err) => err?.status === status,
      `HubRunners.call must reject ${JSON.stringify(payload)} with HTTP ${status}`,
    );
  }
});
