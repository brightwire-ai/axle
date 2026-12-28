import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { buildRouter, createHandler } from '../src/app.js';
import {
  createAuthenticator,
  mintHubAgentToken,
  mintObserverToken,
  sha256Hex,
} from '../src/auth.js';
import { parseGithubPlatformExtensionsConfig } from '../src/config.js';
import { GitHubClient } from '../src/github.js';
import { GitHubExtensions } from '../src/github-extensions.js';
import { Repos } from '../src/repos.js';
import { OBSERVER_ROLE, scopesForRole } from '../src/scopes.js';
import { FakeAudit } from './fakes.js';

const ORG = 'example-org';
const ALLOW = ['example-repo', 'docs-repo'];
const SHA = 'a'.repeat(40);
const HUB_TOKEN = 'hub-secret-token-for-github-extensions-tests';
const AUDIT_LINE = 'Hub agent (Carlos) for Casey';
const SYNTHETIC_GH_TOKEN = `${'ghp'}_${'x'.repeat(36)}`;
const SYNTHETIC_ANT_KEY = `${'sk-ant'}-${'a'.repeat(24)}`;

const SYNTHETIC_JWT = (sub, sig) =>
  [
    Buffer.from('{"alg":"RS256"}').toString('base64url'),
    Buffer.from(JSON.stringify({ sub })).toString('base64url'),
    sig,
  ].join('.');

const HUB_ADMIN_JWT = SYNTHETIC_JWT('admin', 'sig-hub-admin');
const SPOKE_ADMIN_JWT = SYNTHETIC_JWT('spoke', 'sig-spoke-admin');
const CODING_AGENT_JWT = SYNTHETIC_JWT('coder', 'sig-coder');
const AUDITOR_JWT = SYNTHETIC_JWT('auditor', 'sig-auditor');

function makeGitHubClientWithResponses(responder) {
  const now = 1_700_000_000_000;
  const client = new GitHubClient({
    appId: '1',
    installationId: '2',
    privateKeyPem: 'unused',
    now: () => now,
    fetchImpl: async (url, init = {}) => {
      const path = String(url).replace('https://api.github.com', '');
      const body = init.body ? JSON.parse(init.body) : null;
      return responder(init.method || 'GET', path, body);
    },
  });
  client.installation = { token: 'ghs_cached_test', exp: now + 120_000 };
  return client;
}

function makeHttpHarness({
  extensionsEnabled = true,
  allowSubIssueLink = true,
  githubResponder,
} = {}) {
  const audit = new FakeAudit();
  const tenantToken = ['axt', 'acme', '0'.repeat(32)].join('_');
  const hubAgentWrite = mintHubAgentToken('deployment');
  const hubAgentReadOnly = mintHubAgentToken('reader');
  const observerWithRead = mintObserverToken();
  const observerNoRead = mintObserverToken();
  const observerWithWriteTestbed = mintObserverToken();

  const tokenRows = new Map([
    [sha256Hex(tenantToken), { id: 'tok-tenant', slug: 'acme', kind: 'tenant' }],
    [
      hubAgentWrite.hash,
      {
        id: 'tok-agent-rw',
        slug: 'hub',
        kind: 'hub-agent',
        role: 'deployment',
        persona: 'main',
        scopes: scopesForRole('deployment'),
      },
    ],
    [
      hubAgentReadOnly.hash,
      {
        id: 'tok-agent-ro',
        slug: 'hub',
        kind: 'hub-agent',
        role: 'reader',
        persona: 'reader',
        scopes: ['repos:read'],
      },
    ],
    [
      observerWithRead.hash,
      {
        id: 'obs-ro',
        slug: 'hub',
        kind: 'observer',
        role: OBSERVER_ROLE,
        label: 'Obs RO',
        scopes: ['fleet:read', 'repos:read'],
        binding: 'hub',
        expires_at: new Date(Date.now() + 86_400_000).toISOString(),
      },
    ],
    [
      observerNoRead.hash,
      {
        id: 'obs-unpriv',
        slug: 'hub',
        kind: 'observer',
        role: OBSERVER_ROLE,
        label: 'Obs Unpriv',
        scopes: ['fleet:read'],
        binding: 'hub',
        expires_at: new Date(Date.now() + 86_400_000).toISOString(),
      },
    ],
    [
      observerWithWriteTestbed.hash,
      {
        id: 'obs-testbed-rw',
        slug: 'hub',
        kind: 'observer',
        role: OBSERVER_ROLE,
        label: 'Obs Testbed RW',
        scopes: ['repos:read', 'repos:write'],
        binding: 'hub',
        expires_at: new Date(Date.now() + 86_400_000).toISOString(),
      },
    ],
  ]);

  const oidc = {
    verify: async (tok) => {
      if (tok === HUB_ADMIN_JWT) {
        return {
          kind: 'human',
          email: 'admin@example.test',
          client: 'pulse',
          role: 'hub-admin',
          binding: 'hub',
          scopes: ['fleet:read', 'repos:read'],
        };
      }
      if (tok === SPOKE_ADMIN_JWT) {
        return {
          kind: 'human',
          email: 'spoke@example.test',
          client: 'pulse',
          role: 'spoke-admin',
          binding: 'tenant:acme',
          slug: 'acme',
          scopes: ['secrets:write-value'],
        };
      }
      if (tok === CODING_AGENT_JWT) {
        return {
          kind: 'coding-agent',
          lane: 'coding-agent',
          role: 'coding-agent',
          agentTool: 'antigravity',
          branchPrefix: 'agent/antigravity/',
          binding: 'hub',
          client: 'axle-coder-agy',
          scopes: ['agent-profile:read', 'agent-git:push', 'repos:read', 'docs:read'],
        };
      }
      if (tok === AUDITOR_JWT) {
        return {
          kind: 'auditor',
          lane: 'auditor',
          role: 'independent-auditor',
          agentTool: 'grok-bot',
          branchPrefix: '',
          binding: 'hub',
          client: 'axle-auditor-grok',
          scopes: [
            'agent-profile:read',
            'repos:read',
            'docs:read',
            'diagnostics:read',
            'tenants:read',
          ],
        };
      }
      throw Object.assign(new Error('invalid token'), { status: 401 });
    },
  };

  const github = makeGitHubClientWithResponses(
    githubResponder ||
      (async () =>
        new Response(JSON.stringify({}), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })),
  );
  const repos = new Repos({
    github,
    audit,
    config: { org: ORG, allowlist: ALLOW },
  });
  const githubExtensions = new GitHubExtensions({
    github,
    repos,
    audit,
    config: {
      enabled: extensionsEnabled,
      allowSubIssueLink,
    },
  });

  const authenticator = createAuthenticator({
    hubToken: HUB_TOKEN,
    lookupTenantToken: async (h) => tokenRows.get(h) || null,
    oidc,
    observerTokensEnabled: true,
  });

  const router = buildRouter({
    tenants: { list: async () => [], get: async () => null },
    tokens: {},
    audit,
    repos,
    githubExtensions,
    observerTokensEnabled: true,
    observerDeploymentTier: 'testbed',
    observerAllowRepoWrites: true,
  });
  const handler = createHandler({ router, authenticator });

  return {
    handler,
    audit,
    githubExtensions,
    tokens: {
      hub: HUB_TOKEN,
      hubAdmin: HUB_ADMIN_JWT,
      spokeAdmin: SPOKE_ADMIN_JWT,
      tenant: tenantToken,
      codingAgent: CODING_AGENT_JWT,
      auditor: AUDITOR_JWT,
      hubAgentWrite: hubAgentWrite.token,
      hubAgentReadOnly: hubAgentReadOnly.token,
      observerWithRead: observerWithRead.token,
      observerNoRead: observerNoRead.token,
      observerWithWriteTestbed: observerWithWriteTestbed.token,
    },
  };
}

async function withServer(handler, fn) {
  const srv = createServer(handler);
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${srv.address().port}`;
  try {
    return await fn(async (method, path, { token, body, headers = {} } = {}) => {
      const reqHeaders = { accept: 'application/json', ...headers };
      if (token) reqHeaders.authorization = `Bearer ${token}`;
      if (body !== undefined) reqHeaders['content-type'] = 'application/json';
      const res = await fetch(`${base}${path}`, {
        method,
        headers: reqHeaders,
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
      const text = await res.text();
      let json = null;
      try {
        json = text ? JSON.parse(text) : null;
      } catch {
        json = { raw: text };
      }
      return { status: res.status, json };
    });
  } finally {
    await new Promise((resolve) => srv.close(resolve));
  }
}

test('parseGithubPlatformExtensionsConfig defaults off and enables only on === "true"', () => {
  assert.deepEqual(parseGithubPlatformExtensionsConfig({}), {
    enabled: false,
    allowSubIssueLink: false,
  });
  assert.deepEqual(
    parseGithubPlatformExtensionsConfig({
      GITHUB_PLATFORM_EXTENSIONS_ENABLED: '1',
      GITHUB_PLATFORM_EXTENSIONS_SUB_ISSUES_LINK_ENABLED: 'true',
    }),
    {
      enabled: false,
      allowSubIssueLink: false,
    },
  );
  assert.deepEqual(
    parseGithubPlatformExtensionsConfig({
      GITHUB_PLATFORM_EXTENSIONS_ENABLED: 'true',
      GITHUB_PLATFORM_EXTENSIONS_SUB_ISSUES_LINK_ENABLED: 'true',
    }),
    {
      enabled: true,
      allowSubIssueLink: true,
    },
  );
});

test('default-off gate returns 503 for authorized hub callers and service methods when disabled', async () => {
  const { handler, githubExtensions, tokens } = makeHttpHarness({
    extensionsEnabled: false,
    allowSubIssueLink: false,
  });
  assert.equal(githubExtensions.enabled, false);
  await assert.rejects(
    () => githubExtensions.listProjects({ repo: 'example-repo', actor: 'hub' }),
    (e) => e.status === 503,
  );

  await withServer(handler, async (call) => {
    for (const [method, path, body] of [
      ['GET', '/api/repos/example-repo/projects'],
      ['GET', '/api/repos/example-repo/issues/1/sub-issues'],
      ['POST', '/api/repos/example-repo/issues/1/sub-issues', { subIssueNumber: 2 }],
      [
        'POST',
        '/api/repos/example-repo/check-runs',
        { name: 'ext/smoke', headSha: SHA, status: 'completed', conclusion: 'success' },
      ],
      ['GET', '/api/repos/example-repo/deployments'],
      ['GET', '/api/repos/example-repo/discussions'],
    ]) {
      for (const tok of [tokens.hub, tokens.hubAdmin]) {
        const res = await call(method, path, { token: tok, body });
        assert.equal(res.status, 503, `${method} ${path} should be 503 when disabled`);
        assert.match(res.json.error, /GITHUB_PLATFORM_EXTENSIONS_ENABLED/);
      }
    }
  });
});

test('REPOS_ALLOWLIST returns 403 for unlisted repositories before contacting GitHub', async () => {
  let githubCalled = 0;
  const { handler, tokens } = makeHttpHarness({
    extensionsEnabled: true,
    allowSubIssueLink: true,
    githubResponder: async () => {
      githubCalled += 1;
      return new Response(JSON.stringify({}), { status: 200 });
    },
  });

  await withServer(handler, async (call) => {
    for (const [method, path, body] of [
      ['GET', '/api/repos/unlisted-repo/projects'],
      ['GET', '/api/repos/other-org%2Fprivate-repo/projects'],
      ['GET', '/api/repos/unlisted-repo/issues/1/sub-issues'],
      ['POST', '/api/repos/unlisted-repo/issues/1/sub-issues', { subIssueNumber: 2 }],
      [
        'POST',
        '/api/repos/unlisted-repo/check-runs',
        { name: 'ext/smoke', headSha: SHA, status: 'queued' },
      ],
      ['GET', '/api/repos/unlisted-repo/deployments'],
      ['GET', '/api/repos/unlisted-repo/discussions'],
    ]) {
      const res = await call(method, path, { token: tokens.hub, body });
      assert.equal(res.status, 403, `${method} ${path} must return 403 for unlisted repo`);
      assert.match(res.json.error, /REPOS_ALLOWLIST/);
    }
  });
  assert.equal(githubCalled, 0);
});

test('role and scope denial: tenants, coding-agents, auditors, spoke-admins, and unprivileged observers are refused 403', async () => {
  const { handler, tokens } = makeHttpHarness({
    extensionsEnabled: true,
    allowSubIssueLink: true,
    githubResponder: async (method, path) => {
      if (path === '/graphql') {
        return new Response(
          JSON.stringify({
            data: {
              repository: {
                projectsV2: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] },
                discussions: {
                  totalCount: 0,
                  pageInfo: { hasNextPage: false, endCursor: null },
                  nodes: [],
                },
              },
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (path.endsWith('/sub_issues') && method === 'GET') {
        return new Response(JSON.stringify([]), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (path.includes('/deployments')) {
        return new Response(JSON.stringify([]), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ id: 1 }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    },
  });

  await withServer(handler, async (call) => {
    const readRoutes = [
      '/api/repos/example-repo/projects',
      '/api/repos/example-repo/issues/1/sub-issues',
      '/api/repos/example-repo/deployments',
      '/api/repos/example-repo/discussions',
    ];
    const writeRoutes = [
      ['/api/repos/example-repo/issues/1/sub-issues', { subIssueNumber: 2, audit: AUDIT_LINE }],
      [
        '/api/repos/example-repo/check-runs',
        {
          name: 'ext/smoke',
          headSha: SHA,
          status: 'completed',
          conclusion: 'success',
          audit: AUDIT_LINE,
        },
      ],
    ];

    // Tenants, coding-agents, auditors, spoke-admins, and unprivileged observers (no repos:read) are refused ALL routes.
    for (const tok of [
      tokens.tenant,
      tokens.codingAgent,
      tokens.auditor,
      tokens.spokeAdmin,
      tokens.observerNoRead,
    ]) {
      for (const path of readRoutes) {
        const res = await call('GET', path, { token: tok });
        assert.equal(res.status, 403, `GET ${path} must deny forbidden principal`);
      }
      for (const [path, body] of writeRoutes) {
        const res = await call('POST', path, { token: tok, body });
        assert.equal(res.status, 403, `POST ${path} must deny forbidden principal`);
      }
    }

    // Read-only hub-agent and privileged observer can read, NEVER write (even testbed observer with repos:write).
    for (const tok of [
      tokens.hubAgentReadOnly,
      tokens.observerWithRead,
      tokens.observerWithWriteTestbed,
    ]) {
      for (const path of readRoutes) {
        const res = await call('GET', path, { token: tok });
        assert.equal(res.status, 200, `GET ${path} should succeed for repos:read principal`);
      }
      for (const [path, body] of writeRoutes) {
        const res = await call('POST', path, { token: tok, body });
        assert.equal(res.status, 403, `POST ${path} must deny read-only/observer principal`);
      }
    }

    // Hub-agent with repos:write must supply valid audit header/field.
    const missingAudit = await call('POST', '/api/repos/example-repo/check-runs', {
      token: tokens.hubAgentWrite,
      body: { name: 'ext/smoke', headSha: SHA, status: 'queued' },
    });
    assert.equal(missingAudit.status, 403);
  });
});

test('Projects v2 GraphQL reads project items/fields, redacts secrets, and fails closed on GraphQL errors', async () => {
  const { handler, tokens } = makeHttpHarness({
    extensionsEnabled: true,
    githubResponder: async (_method, path, body) => {
      assert.equal(path, '/graphql');
      if (body.variables?.number === 999) {
        return new Response(
          JSON.stringify({
            errors: [{ message: `Could not resolve ${SYNTHETIC_GH_TOKEN}` }],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (body.variables?.number === 404) {
        return new Response(JSON.stringify({ data: { repository: { projectV2: null } } }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (body.variables?.number === 7) {
        return new Response(
          JSON.stringify({
            data: {
              repository: {
                projectV2: {
                  id: 'PVT_7',
                  number: 7,
                  title: `Roadmap ${SYNTHETIC_GH_TOKEN}`,
                  shortDescription: 'token = "supersecretvalue12345"',
                  closed: false,
                  url: 'https://github.com/orgs/example-org/projects/7',
                  updatedAt: '2026-12-18T00:00:00Z',
                  fields: {
                    nodes: [{ id: 'F1', name: 'Status', dataType: 'SINGLE_SELECT' }],
                  },
                  items: {
                    pageInfo: { hasNextPage: false, endCursor: null },
                    nodes: [
                      {
                        id: 'PVTI_1',
                        type: 'DRAFT_ISSUE',
                        isArchived: false,
                        createdAt: '2026-12-18T00:00:00Z',
                        updatedAt: '2026-12-18T00:00:00Z',
                        content: {
                          __typename: 'DraftIssue',
                          title: `Check ${SYNTHETIC_ANT_KEY}`,
                          body: 'Body ok',
                        },
                        fieldValues: {
                          nodes: [
                            {
                              __typename: 'ProjectV2ItemFieldSingleSelectValue',
                              name: 'In Progress',
                              optionId: 'opt-1',
                              field: { name: 'Status' },
                            },
                          ],
                        },
                      },
                    ],
                  },
                },
              },
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response(
        JSON.stringify({
          data: {
            repository: {
              projectsV2: {
                pageInfo: { hasNextPage: false, endCursor: null },
                nodes: [
                  {
                    id: 'PVT_7',
                    number: 7,
                    title: 'Roadmap',
                    shortDescription: '',
                    closed: false,
                    url: 'https://github.com/orgs/example-org/projects/7',
                    updatedAt: '2026-12-18T00:00:00Z',
                    fields: { nodes: [] },
                  },
                ],
              },
            },
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    },
  });

  await withServer(handler, async (call) => {
    const listRes = await call('GET', '/api/repos/example-repo/projects', {
      token: tokens.hubAdmin,
    });
    assert.equal(listRes.status, 200);
    assert.equal(listRes.json.projects.length, 1);
    assert.equal(listRes.json.projects[0].number, 7);

    const detailRes = await call('GET', '/api/repos/example-repo/projects?project_number=7', {
      token: tokens.hubAdmin,
    });
    assert.equal(detailRes.status, 200);
    assert.equal(detailRes.json.project.title.includes('ghp_'), false);
    assert.match(detailRes.json.project.title, /\[redacted:github-token\]/);
    assert.match(detailRes.json.project.shortDescription, /\[redacted:generic-secret\]/);
    assert.match(detailRes.json.project.items[0].content.title, /\[redacted:anthropic-key\]/);
    assert.equal(detailRes.json.project.items[0].fieldValues[0].value, 'In Progress');

    // GraphQL errors fail closed (502) and redact tokens.
    const errRes = await call('GET', '/api/repos/example-repo/projects?project_number=999', {
      token: tokens.hubAdmin,
    });
    assert.equal(errRes.status, 502);
    assert.equal(errRes.json.error.includes(SYNTHETIC_GH_TOKEN), false);

    // Null project fails closed (404).
    const missRes = await call('GET', '/api/repos/example-repo/projects?project_number=404', {
      token: tokens.hubAdmin,
    });
    assert.equal(missRes.status, 404);

    // Unbounded limit rejected (400).
    const badLimit = await call('GET', '/api/repos/example-repo/projects?limit=200', {
      token: tokens.hubAdmin,
    });
    assert.equal(badLimit.status, 400);
  });
});

test('Sub-issues list filters cross-repo leaks and opt-in linking requires flag + repos:write + same allowlisted repo', async () => {
  const postedLinks = [];
  const responder = async (method, path, body) => {
    if (
      method === 'GET' &&
      path.startsWith('/repos/example-org/example-repo/issues/10/sub_issues')
    ) {
      return new Response(
        JSON.stringify([
          {
            id: 201,
            number: 11,
            title: `Sub ${SYNTHETIC_GH_TOKEN}`,
            state: 'open',
            html_url: 'https://github.com/example-org/example-repo/issues/11',
            repository_url: 'https://api.github.com/repos/example-org/example-repo',
          },
          {
            id: 999,
            number: 5,
            title: 'Secret external repo issue',
            state: 'open',
            html_url: 'https://github.com/other-org/private/issues/5',
            repository_url: 'https://api.github.com/repos/other-org/private',
          },
        ]),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    if (method === 'GET' && path === '/repos/example-org/example-repo/issues/12') {
      return new Response(
        JSON.stringify({
          id: 202,
          number: 12,
          title: 'Child issue',
          state: 'open',
          html_url: 'https://github.com/example-org/example-repo/issues/12',
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    if (method === 'GET' && path === '/repos/example-org/example-repo/issues/13') {
      return new Response(
        JSON.stringify({
          id: 203,
          number: 13,
          title: 'A PR not an issue',
          state: 'open',
          pull_request: { url: 'https://api.github.com/repos/example-org/example-repo/pulls/13' },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    if (method === 'POST' && path === '/repos/example-org/example-repo/issues/10/sub_issues') {
      postedLinks.push(body);
      return new Response(
        JSON.stringify({ id: 202, number: 12, title: 'Child issue', state: 'open' }),
        {
          status: 201,
          headers: { 'content-type': 'application/json' },
        },
      );
    }
    return new Response(JSON.stringify({ message: 'not found' }), { status: 404 });
  };

  // Opt-in link disabled by default -> 403 on POST even when extensions enabled.
  const linkDisabled = makeHttpHarness({
    extensionsEnabled: true,
    allowSubIssueLink: false,
    githubResponder: responder,
  });
  await withServer(linkDisabled.handler, async (call) => {
    const listRes = await call('GET', '/api/repos/example-repo/issues/10/sub-issues', {
      token: linkDisabled.tokens.hubAdmin,
    });
    assert.equal(listRes.status, 200);
    assert.equal(listRes.json.subIssues.length, 1);
    assert.match(listRes.json.subIssues[0].title, /\[redacted:github-token\]/);

    const linkRes = await call('POST', '/api/repos/example-repo/issues/10/sub-issues', {
      token: linkDisabled.tokens.hubAdmin,
      body: { subIssueNumber: 12 },
    });
    assert.equal(linkRes.status, 403);
    assert.match(linkRes.json.error, /SUB_ISSUES_LINK_ENABLED/);
  });

  // Opt-in link enabled -> links same-repo issue, rejects self-link & PRs.
  const linkEnabled = makeHttpHarness({
    extensionsEnabled: true,
    allowSubIssueLink: true,
    githubResponder: responder,
  });
  await withServer(linkEnabled.handler, async (call) => {
    const selfLink = await call('POST', '/api/repos/example-repo/issues/10/sub-issues', {
      token: linkEnabled.tokens.hubAgentWrite,
      body: { subIssueNumber: 10, audit: AUDIT_LINE },
    });
    assert.equal(selfLink.status, 400);

    const prLink = await call('POST', '/api/repos/example-repo/issues/10/sub-issues', {
      token: linkEnabled.tokens.hubAgentWrite,
      body: { subIssueNumber: 13, audit: AUDIT_LINE },
    });
    assert.equal(prLink.status, 400);

    const okLink = await call('POST', '/api/repos/example-repo/issues/10/sub-issues', {
      token: linkEnabled.tokens.hubAgentWrite,
      body: { subIssueNumber: 12, audit: AUDIT_LINE },
    });
    assert.equal(okLink.status, 201);
    assert.deepEqual(postedLinks, [{ sub_issue_id: 202 }]);
    assert.ok(linkEnabled.audit.events.some((e) => e.event === 'repo.write'));
  });
});

test('Check runs enforce bounded inputs, secret redaction, and never bypass required CI or SF-P3 gates', async () => {
  const sentPayloads = [];
  const { handler, tokens } = makeHttpHarness({
    extensionsEnabled: true,
    githubResponder: async (method, path, body) => {
      if (method === 'GET' && path === '/repos/example-org/example-repo') {
        return new Response(JSON.stringify({ default_branch: 'main' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (method === 'GET' && path.includes('/branches/main/protection')) {
        return new Response(
          JSON.stringify({
            required_status_checks: { contexts: ['custom/required-gate'] },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (method === 'GET' && path.includes('/rules/branches/main')) {
        return new Response(JSON.stringify([]), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (method === 'POST' && path === '/repos/example-org/example-repo/check-runs') {
        sentPayloads.push({ method, body });
        return new Response(
          JSON.stringify({
            id: 77,
            name: body.name,
            head_sha: body.head_sha,
            status: body.status,
            conclusion: body.conclusion || null,
            html_url: 'https://github.com/example-org/example-repo/runs/77',
          }),
          { status: 201, headers: { 'content-type': 'application/json' } },
        );
      }
      if (method === 'GET' && path === '/repos/example-org/example-repo/check-runs/77') {
        return new Response(JSON.stringify({ id: 77, name: 'ext/smoke' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (method === 'GET' && path === '/repos/example-org/example-repo/check-runs/88') {
        return new Response(JSON.stringify({ id: 88, name: 'axle/independent-review' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (method === 'PATCH' && path === '/repos/example-org/example-repo/check-runs/77') {
        sentPayloads.push({ method, body });
        return new Response(
          JSON.stringify({
            id: 77,
            name: body.name || 'ext/smoke',
            head_sha: SHA,
            status: body.status,
            conclusion: body.conclusion || null,
            html_url: 'https://github.com/example-org/example-repo/runs/77',
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response(JSON.stringify({}), { status: 404 });
    },
  });

  await withServer(handler, async (call) => {
    // Forbidden gate names (SF-P3 and required CI checks) are refused 403.
    for (const forbiddenName of [
      'axle/independent-review',
      'ci required',
      'DCO sign-off',
      'secrets (gitleaks)',
      'custom/required-gate',
    ]) {
      const res = await call('POST', '/api/repos/example-repo/check-runs', {
        token: tokens.hubAdmin,
        body: { name: forbiddenName, headSha: SHA, status: 'completed', conclusion: 'success' },
      });
      assert.equal(res.status, 403, `${forbiddenName} must be refused`);
    }

    // Invalid SHA, invalid URL, oversized text, missing conclusion when completed -> 400.
    assert.equal(
      (
        await call('POST', '/api/repos/example-repo/check-runs', {
          token: tokens.hubAdmin,
          body: { name: 'ext/smoke', headSha: 'not-a-sha', status: 'queued' },
        })
      ).status,
      400,
    );
    assert.equal(
      (
        await call('POST', '/api/repos/example-repo/check-runs', {
          token: tokens.hubAdmin,
          body: {
            name: 'ext/smoke',
            headSha: SHA,
            status: 'completed',
            conclusion: 'success',
            detailsUrl: 'http://insecure.example.test',
          },
        })
      ).status,
      400,
    );
    assert.equal(
      (
        await call('POST', '/api/repos/example-repo/check-runs', {
          token: tokens.hubAdmin,
          body: { name: 'ext/smoke', headSha: SHA, status: 'completed' },
        })
      ).status,
      400,
    );

    // Valid bounded check run creation redacts secrets in title/summary/text.
    const created = await call('POST', '/api/repos/example-repo/check-runs', {
      token: tokens.hubAgentWrite,
      body: {
        name: 'ext/smoke',
        headSha: SHA,
        status: 'completed',
        conclusion: 'success',
        title: 'Smoke ok',
        summary: `Ran with ${SYNTHETIC_GH_TOKEN}`,
        text: 'password = "supersecretvalue12345"',
        detailsUrl: 'https://ci.example.test/runs/1',
        audit: AUDIT_LINE,
      },
    });
    assert.equal(created.status, 201);
    assert.equal(sentPayloads[0].body.output.summary.includes('ghp_'), false);
    assert.match(sentPayloads[0].body.output.summary, /\[redacted:github-token\]/);
    assert.match(sentPayloads[0].body.output.text, /\[redacted:generic-secret\]/);

    // Update via PATCH works, and updating a reserved check run by id is refused 403.
    const updated = await call('PATCH', '/api/repos/example-repo/check-runs/77', {
      token: tokens.hubAdmin,
      body: { status: 'completed', conclusion: 'neutral', summary: 'Updated' },
    });
    assert.equal(updated.status, 200);
    assert.equal(sentPayloads[1].method, 'PATCH');

    const hijackReserved = await call('PATCH', '/api/repos/example-repo/check-runs/88', {
      token: tokens.hubAdmin,
      body: { status: 'completed', conclusion: 'success', summary: 'Bypass attempt' },
    });
    assert.equal(hijackReserved.status, 403);
  });
});

test('Deployments & Discussions list bounded, secret-redacted metadata and handle GraphQL failures fail-closed', async () => {
  const { handler, tokens } = makeHttpHarness({
    extensionsEnabled: true,
    githubResponder: async (method, path, body) => {
      if (method === 'GET' && path.startsWith('/repos/example-org/example-repo/deployments?')) {
        return new Response(
          JSON.stringify([
            {
              id: 501,
              environment: 'staging',
              ref: 'main',
              sha: SHA,
              task: 'deploy',
              description: `Deploy ${SYNTHETIC_GH_TOKEN}`,
              payload: { secret_env: 'should_not_return' },
              creator: { login: 'deployer[bot]' },
              created_at: '2026-12-18T00:00:00Z',
              updated_at: '2026-12-18T00:00:00Z',
            },
          ]),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (
        method === 'GET' &&
        path.startsWith('/repos/example-org/example-repo/deployments/501/statuses')
      ) {
        return new Response(
          JSON.stringify([
            {
              id: 901,
              state: 'success',
              description: `Healthy ${SYNTHETIC_ANT_KEY}`,
              environment: 'staging',
              environment_url: 'https://staging.example.test',
              log_url: 'https://ci.example.test/logs/901',
              creator: { login: 'deployer[bot]' },
              created_at: '2026-12-18T00:01:00Z',
              updated_at: '2026-12-18T00:01:00Z',
            },
          ]),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (method === 'POST' && path === '/graphql') {
        if (body.variables?.number === 500) {
          return new Response(JSON.stringify({ errors: [{ message: 'GraphQL rate limit' }] }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        if (body.variables?.number === 12) {
          return new Response(
            JSON.stringify({
              data: {
                repository: {
                  discussion: {
                    id: 'D_12',
                    number: 12,
                    title: `RFC ${SYNTHETIC_GH_TOKEN}`,
                    body: 'Proposal',
                    url: 'https://github.com/example-org/example-repo/discussions/12',
                    createdAt: '2026-12-18T00:00:00Z',
                    updatedAt: '2026-12-18T00:00:00Z',
                    closed: false,
                    locked: false,
                    author: { login: 'alice' },
                    category: { id: 'C_1', name: 'Ideas', slug: 'ideas', isAnswerable: true },
                    answer: null,
                    comments: {
                      totalCount: 1,
                      pageInfo: { hasNextPage: false, endCursor: null },
                      nodes: [
                        {
                          id: 'DC_1',
                          body: 'Comment with token = "supersecretvalue12345"',
                          createdAt: '2026-12-18T00:05:00Z',
                          updatedAt: '2026-12-18T00:05:00Z',
                          isAnswer: false,
                          url: 'https://github.com/example-org/example-repo/discussions/12#discussioncomment-1',
                          author: { login: 'bob' },
                          replies: { nodes: [] },
                        },
                      ],
                    },
                  },
                },
              },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        return new Response(
          JSON.stringify({
            data: {
              repository: {
                discussions: {
                  totalCount: 1,
                  pageInfo: { hasNextPage: false, endCursor: null },
                  nodes: [
                    {
                      id: 'D_12',
                      number: 12,
                      title: 'RFC',
                      body: 'Proposal',
                      url: 'https://github.com/example-org/example-repo/discussions/12',
                      createdAt: '2026-12-18T00:00:00Z',
                      updatedAt: '2026-12-18T00:00:00Z',
                      closed: false,
                      locked: false,
                      author: { login: 'alice' },
                      category: { id: 'C_1', name: 'Ideas', slug: 'ideas', isAnswerable: true },
                      comments: { totalCount: 1 },
                    },
                  ],
                },
              },
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response(JSON.stringify({}), { status: 404 });
    },
  });

  await withServer(handler, async (call) => {
    const depRes = await call('GET', '/api/repos/example-repo/deployments', {
      token: tokens.hubAdmin,
    });
    assert.equal(depRes.status, 200);
    assert.equal(depRes.json.deployments.length, 1);
    assert.equal(depRes.json.deployments[0].payload, undefined);
    assert.match(depRes.json.deployments[0].description, /\[redacted:github-token\]/);
    assert.match(depRes.json.deployments[0].statuses[0].description, /\[redacted:anthropic-key\]/);

    const discList = await call('GET', '/api/repos/example-repo/discussions', {
      token: tokens.hubAdmin,
    });
    assert.equal(discList.status, 200);
    assert.equal(discList.json.discussions.length, 1);

    const discOne = await call('GET', '/api/repos/example-repo/discussions?discussion_number=12', {
      token: tokens.hubAdmin,
    });
    assert.equal(discOne.status, 200);
    assert.match(discOne.json.discussion.title, /\[redacted:github-token\]/);
    assert.match(discOne.json.discussion.comments[0].body, /\[redacted:generic-secret\]/);

    const discErr = await call('GET', '/api/repos/example-repo/discussions?discussion_number=500', {
      token: tokens.hubAdmin,
    });
    assert.equal(discErr.status, 502);
  });
});
