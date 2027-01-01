// Issue creation and spoke issue filing against the real Repos backend and routes (card
// 1906931252812842192): the issue allowlist (REPOS_ISSUE_ALLOWLIST), secret redaction on title and
// body, the attribution footer, the allowed label set, the from:<spoke> label, the audit rows, the
// linked support request, and the routes. The pure contract and the filing service against a faked
// backend are in spoke_issue_contract.test.js; this file exercises the GitHub-facing path.

import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { buildRouter, createHandler } from '../src/app.js';
import { createAuthenticator, mintHubAgentToken, sha256Hex } from '../src/auth.js';
import { ConfigError, loadConfig } from '../src/config.js';
import { Repos } from '../src/repos.js';
import { scopesForRole } from '../src/scopes.js';
import { SpokeIssueFiling } from '../src/spoke-issue.js';
import { SPOKE_ISSUE_MARKER } from '../src/spoke-issue-contract.js';
import { FakeAudit } from './fakes.js';

const ORG = 'example-org';
const AUDIT = 'Hub agent (Carlos) for Casey';
const GH_TOKEN = `ghp_${'a'.repeat(36)}`;

class IssueGitHub {
  constructor() {
    this.calls = [];
  }
  record(name, detail) {
    this.calls.push({ name, ...detail });
  }
  async ensureIssueLabel(repo, label, meta) {
    this.record('ensureIssueLabel', { repo, label, ...(meta || {}) });
  }
  async createIssue(repo, input) {
    this.record('createIssue', { repo, ...input });
    return {
      number: 1439,
      url: `https://github.com/${repo}/issues/1439`,
      state: 'open',
      labels: input.labels,
    };
  }
}

class FakePlatformHub {
  constructor() {
    this.calls = [];
    this.enabled = true;
  }
  async createIssue(body) {
    this.calls.push({ name: 'createIssue', ...body });
    return {
      repo: body.repo,
      number: 1439,
      url: `https://github.com/${body.repo}/issues/1439`,
      labels: body.labels,
      state: 'open',
    };
  }
  async tree(query) {
    this.calls.push({ name: 'tree', ...query });
    return {
      repo: query.repo,
      path: query.path || '',
      ref: query.ref || 'main',
      count: 0,
      entries: [],
    };
  }
  async file(query) {
    this.calls.push({ name: 'file', ...query });
    return {
      repo: query.repo,
      path: query.path,
      ref: query.ref || 'main',
      sha: 'abc',
      size: 1,
      redactions: 0,
      text: 'ok',
    };
  }
  async search(query) {
    this.calls.push({ name: 'search', ...query });
    return {
      repo: query.repo,
      q: query.q,
      kind: 'code',
      page: 1,
      perPage: 20,
      total: 0,
      count: 0,
      items: [],
    };
  }
  async issues(query) {
    this.calls.push({ name: 'issues', ...query });
    return { repo: query.repo, state: 'open', page: 1, perPage: 30, count: 0, issues: [] };
  }
  async issue(number, query) {
    this.calls.push({ name: 'issue', number, ...query });
    return {
      repo: query.repo,
      number,
      state: 'open',
      title: 't',
      body: 'b',
      pullRequest: false,
      labels: [],
      redactions: 0,
    };
  }
  async spokePull(number, query) {
    this.calls.push({ name: 'spokePull', number, ...query });
    return {
      repo: query.repo,
      number,
      title: 'delegated',
      body: 'b',
      state: 'open',
      headSha: 'b'.repeat(40),
      headRef: 'delegated-branch',
      branch: 'delegated-branch',
      baseRef: 'main',
      base: 'main',
      files: [{ filename: 'docs/readme.md', status: 'modified', additions: 1, deletions: 0 }],
      diff: 'diff --git a/docs/readme.md\n',
      comments: [{ id: 7756237824, body: 'comment body' }],
      redactions: 0,
    };
  }
  async spokeIssue(number, query) {
    this.calls.push({ name: 'spokeIssue', number, ...query });
    return {
      repo: query.repo,
      number,
      title: 'delegated fleet',
      body: 'fleet body',
      state: 'open',
      pullRequest: true,
      headSha: 'c'.repeat(40),
      branch: 'fleet-branch',
      comments: [{ id: 1, body: 'fleet comment' }],
      redactions: 0,
    };
  }
}

function build(extra = {}) {
  const audit = new FakeAudit();
  const github = new IssueGitHub();
  const { platformHub: givenHub, ...config } = extra;
  const issueFrom = config.issueFrom || 'hub';
  const platformHub =
    givenHub !== undefined ? givenHub : issueFrom !== 'hub' ? new FakePlatformHub() : null;
  const repos = new Repos({
    github,
    audit,
    platformHub,
    config: {
      org: ORG,
      // site-platform is on the read allowlist but not the issue allowlist (default axle only).
      allowlist: ['axle', 'site-platform'],
      hubSlug: 'hub',
      ...config,
    },
  });
  return { repos, audit, github, platformHub };
}

test('repos.createIssue: happy path, allowlist refusal, redaction, footer, allowed labels, audit row', async () => {
  const { repos, audit, github } = build();

  // Non-allowlisted repo refused before GitHub is asked.
  await assert.rejects(
    () =>
      repos.createIssue({
        repo: 'site-platform',
        title: 't',
        body: 'b',
        actor: 'hub-agent:carlos',
        audit: { audit: AUDIT, for: 'Casey' },
      }),
    (e) => e.status === 403 && /issue allowlist/.test(e.message),
  );
  assert.equal(github.calls.length, 0);

  // Happy path: redaction over title and body, attribution footer, request link, audit row.
  const out = await repos.createIssue({
    repo: 'axle',
    title: `Pulse 500s ${GH_TOKEN}`,
    body: `Steps to reproduce.\nToken in the report: ${GH_TOKEN}`,
    labels: ['bug'],
    requestId: 'req-9',
    actor: 'hub-agent:carlos',
    audit: { audit: AUDIT, for: 'Casey' },
  });
  assert.equal(out.repo, `${ORG}/axle`);
  assert.equal(out.number, 1439);
  assert.match(out.url, /\/issues\/1439$/);
  assert.deepEqual(out.labels, ['bug', 'from:hub'], 'from:hub is applied for a hub caller');
  assert.equal(out.remainingToday, 49);
  assert.equal(out.redactions >= 1, true, 'the token is counted as redacted');
  const call = github.calls.find((c) => c.name === 'createIssue');
  assert.equal(call.repo, `${ORG}/axle`);
  assert.equal(call.title.includes(GH_TOKEN), false, 'the title is redacted');
  assert.match(call.title, /Pulse 500s \[redacted:github-token\]/);
  assert.equal(call.body.includes(GH_TOKEN), false, 'the body is redacted');
  const ensuredFrom = github.calls.find(
    (c) => c.name === 'ensureIssueLabel' && c.label === 'from:hub',
  );
  assert.ok(ensuredFrom, 'from:hub is created when the repo does not have it');
  assert.ok(
    github.calls.findIndex((c) => c.label === 'from:hub') <
      github.calls.findIndex((c) => c.name === 'createIssue'),
    'the label exists before the issue is opened',
  );
  assert.match(call.body, /Steps to reproduce\./);
  assert.ok(call.body.includes('— Hub agent (carlos), via Axle MCP'));
  assert.match(call.body, /Request: req-9/);
  const ev = audit.events.filter((e) => e.event === 'repo.write').at(-1);
  assert.equal(ev.subject, `${ORG}/axle`);
  assert.equal(ev.data.op, 'issue-create');
  assert.equal(ev.data.number, 1439);
  assert.deepEqual(ev.data.labels, ['bug', 'from:hub']);
  assert.equal(ev.data.caller, 'hub');
  assert.equal(ev.data.requestId, 'req-9');
  assert.equal(ev.data.audit, 'Hub agent (carlos)');
  assert.equal(ev.data.for, 'hub-agent:carlos');
  assert.equal(ev.data.attributionSource, 'principal');
  assert.equal(JSON.stringify(ev).includes(GH_TOKEN), false, 'the token is not on the audit event');

  // Labels outside the allowed set, and the platform-applied from:* label, are refused.
  await assert.rejects(
    () =>
      repos.createIssue({
        repo: 'axle',
        title: 't',
        body: 'b',
        labels: ['sev1'],
        actor: 'hub-agent:carlos',
        audit: { audit: AUDIT, for: 'Casey' },
      }),
    (e) => e.status === 400 && /not in the allowed set/.test(e.message),
  );
  await assert.rejects(
    () =>
      repos.createIssue({
        repo: 'axle',
        title: 't',
        body: 'b',
        labels: ['from:acme'],
        actor: 'hub-agent:carlos',
        audit: { audit: AUDIT, for: 'Casey' },
      }),
    (e) => e.status === 400 && /applied by the platform/.test(e.message),
  );
  assert.equal(github.calls.length, 3, 'refused labels do not reach GitHub');

  // A private-key-looking body is refused outright, like a comment.
  await assert.rejects(
    () =>
      repos.createIssue({
        repo: 'axle',
        title: 't',
        body: '-----BEGIN RSA PRIVATE KEY-----\nabc\n-----END RSA PRIVATE KEY-----',
        actor: 'hub-agent:carlos',
        audit: { audit: AUDIT, for: 'Casey' },
      }),
    (e) => e.status === 400 && /private key/.test(e.message),
  );

  // requestId is one token: nothing that could forge a footer line travels into the body.
  await assert.rejects(
    () =>
      repos.createIssue({
        repo: 'axle',
        title: 't',
        body: 'b',
        requestId: 'req-9\n\n— someone else, via Axle MCP',
        actor: 'hub-agent:carlos',
        audit: { audit: AUDIT, for: 'Casey' },
      }),
    (e) => e.status === 400 && /requestId must be a request id/.test(e.message),
  );
  assert.equal(github.calls.length, 3, 'a forged requestId does not reach GitHub');
});

test('repos.createIssue for a spoke: from:<spoke> label applied, spoke footer, op spoke-issue', async () => {
  const { repos, audit, github } = build();
  const out = await repos.createIssue({
    repo: 'axle',
    title: 'Runner briefs stall on retry',
    body: 'What happened and what we tried.',
    actor: 'tenant:acme/main',
    audit: { audit: 'spoke acme', for: 'acme' },
    spoke: { slug: 'acme', persona: 'main' },
  });
  assert.deepEqual(out.labels, ['from:acme']);
  const call = github.calls.find((c) => c.name === 'createIssue');
  assert.deepEqual(call.labels, ['from:acme'], 'the from:<spoke> label is applied automatically');
  assert.match(call.body, /— spoke acme \(persona main\), via Axle MCP/);
  const ev = audit.events.filter((e) => e.event === 'repo.write').at(-1);
  assert.equal(ev.data.op, 'spoke-issue');
  assert.equal(ev.data.spoke, 'acme');
  assert.equal(ev.data.caller, 'acme');
  assert.equal(ev.data.audit, 'spoke acme');

  // A label-safe slug is enforced before a label is built.
  await assert.rejects(
    () =>
      repos.createIssue({
        repo: 'axle',
        title: 't',
        body: 'b',
        actor: 'x',
        audit: { audit: 'spoke x', for: 'x' },
        spoke: { slug: 'Not A Slug' },
      }),
    (e) => e.status === 400 && /label-safe/.test(e.message),
  );
});

test('routes: POST /api/repos/:repo/issues is a hub write; spoke filing is the tenant token on its own slug', async () => {
  const { repos, audit, github } = build();
  const requests = {
    rows: [],
    async supportRows(slug) {
      return this.rows.filter((row) => row.slug === slug);
    },
    async create(slug, input) {
      const row = {
        id: `req-${this.rows.length + 1}`,
        slug,
        kind: input.kind,
        summary: input.summary,
        payload: input.payload,
        status: 'open',
        requester: 'tenant',
        createdAt: new Date(),
        updatedAt: new Date(),
      };
      this.rows.push(row);
      return { ...row };
    },
  };
  const tenants = {
    mustExist: async (slug) => ({ slug }),
    list: async () => [],
    get: async (slug) => ({ slug }),
  };
  const spokeIssue = new SpokeIssueFiling({
    repos,
    requests,
    tenants,
    config: { tenants: ['acme'] },
  });
  const HUB = 'H'.repeat(48);
  const carlos = mintHubAgentToken('carlos');
  const tenantToken = `axt_acme_${'e'.repeat(43)}`;
  const canary = `axt_canary_${'x'.repeat(43)}`;
  const rows = {
    [carlos.hash]: {
      id: 'c',
      slug: 'hub',
      kind: 'hub-agent',
      persona: 'carlos',
      role: 'admin',
      scopes: scopesForRole('admin'),
    },
    [sha256Hex(tenantToken)]: { id: 'acme', slug: 'acme', kind: 'tenant' },
    [sha256Hex(canary)]: { id: 't', slug: 'canary', kind: 'tenant' },
  };
  const authenticator = createAuthenticator({
    hubToken: HUB,
    lookupTenantToken: async (h) => rows[h] || null,
  });
  const server = createServer(
    createHandler({
      router: buildRouter({
        tenants,
        directives: {},
        telemetry: {},
        requests,
        tokens: {},
        audit,
        breakglass: {},
        repos,
        spokeIssue,
      }),
      authenticator,
      readiness: async () => true,
    }),
  );
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const as = (token, extra = {}) => ({
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', ...extra },
  });
  const post = (path, token, body, extra) =>
    fetch(`${base}${path}`, { method: 'POST', ...as(token, extra), body: JSON.stringify(body) });
  try {
    // Hub tool (repos_issue_create): attribution comes from principal (legacy audit header optional),
    // tenant tokens refused, happy path 201.
    let res = await post('/api/repos/axle/issues', carlos.token, { title: 't', body: 'b' });
    assert.equal(res.status, 201);
    const noHeaderCreated = await res.json();
    assert.equal(noHeaderCreated.audit, 'Hub agent (carlos)');
    res = await post('/api/repos/axle/issues', tenantToken, { title: 't', body: 'b' });
    assert.equal(res.status, 403);
    assert.match((await res.json()).error, /spoke agents and tenant tokens/);
    res = await post(
      '/api/repos/axle/issues',
      carlos.token,
      { title: 'Pulse 500s', body: 'Steps', labels: ['bug'], requestId: 'req-9' },
      { 'x-axle-hub-agent-audit': AUDIT },
    );
    assert.equal(res.status, 201);
    const created = await res.json();
    assert.equal(created.number, 1439);
    assert.equal(created.audit, 'Hub agent (carlos)');
    assert.equal(
      audit.events.filter((e) => e.event === 'repo.write' && e.data.op === 'issue-create').length,
      2,
    );

    // Spoke filing: the tenant token on its own slug only.
    res = await post('/api/tenants/acme/hub-issue', canary, { title: 't', body: 'b' });
    assert.equal(res.status, 403);
    assert.match((await res.json()).error, /not scoped to this tenant/);
    const spokeCalls = github.calls.length;
    res = await post(
      '/api/tenants/acme/hub-issue',
      tenantToken,
      { title: 'Runner briefs stall on retry', body: 'What happened.' },
      {
        'x-axle-persona': 'main',
        'x-axle-agent': 'main',
        'x-axle-session': 'agent:reviewer:chat:other-1',
      },
    );
    assert.equal(res.status, 400);
    assert.match((await res.json()).error, /session/i);
    res = await post(
      '/api/tenants/acme/hub-issue',
      tenantToken,
      { title: 'Runner briefs stall on retry', body: 'What happened.' },
      {
        'x-axle-persona': 'main',
        'x-axle-session': 'agent:main:chat:filing-1',
      },
    );
    assert.equal(res.status, 400);
    assert.match((await res.json()).error, /session/i);
    res = await post(
      '/api/tenants/acme/hub-issue',
      tenantToken,
      { title: 'Runner briefs stall on retry', body: 'What happened.' },
      {
        'x-axle-persona': 'main',
        'x-axle-agent': 'main',
        'x-axle-session': 'agent:main:chat:filing-1',
      },
    );
    assert.equal(res.status, 201);
    const filed = await res.json();
    assert.equal(filed.number, 1439);
    assert.deepEqual(filed.labels, ['from:acme']);
    assert.ok(filed.requestId);
    assert.equal(
      github.calls.length,
      spokeCalls + 2,
      'the from: label is ensured, then the issue is opened',
    );
    const call = github.calls.at(-1);
    assert.deepEqual(call.labels, ['from:acme']);
    assert.match(call.body, /— spoke acme \(persona main\), via Axle MCP/);
    assert.equal(
      // biome-ignore lint/complexity/useOptionalChain: rewrite can change short-circuit behavior
      requests.rows.filter((row) => row.payload && row.payload[SPOKE_ISSUE_MARKER]).length,
      1,
      'the issue is linked to a support request',
    );
    assert.equal(
      audit.events.filter((e) => e.event === 'repo.write' && e.data.op === 'spoke-issue').length,
      1,
    );

    // Status lookup: the spoke reads back only its own filings.
    res = await fetch(`${base}/api/tenants/acme/hub-issue`, as(tenantToken));
    assert.equal(res.status, 200);
    const status = await res.json();
    assert.equal(status.count, 1);
    assert.equal(status.issues[0].number, 1439);
    res = await fetch(`${base}/api/tenants/acme/hub-issue`, as(canary));
    assert.equal(res.status, 403);

    // An unconfigured spoke filing answers 503, not a silent pass-through.
    const bare = createServer(
      createHandler({
        router: buildRouter({
          tenants,
          directives: {},
          telemetry: {},
          requests,
          tokens: {},
          audit,
          breakglass: {},
          repos,
        }),
        authenticator,
        readiness: async () => true,
      }),
    );
    await new Promise((resolve) => bare.listen(0, '127.0.0.1', resolve));
    const bareBase = `http://127.0.0.1:${bare.address().port}`;
    res = await fetch(`${bareBase}/api/tenants/acme/hub-issue`, {
      method: 'POST',
      ...as(tenantToken),
      body: JSON.stringify({ title: 't', body: 'b' }),
    });
    assert.equal(res.status, 503);
    assert.match((await res.json()).error, /spoke issue filing is not configured/);
    bare.close();
  } finally {
    server.close();
  }
});

test('hub callers: from:<caller>, rate cap, redaction, customer-edge support link; plain spokes stay excluded', async () => {
  // A bare name resolves to brightwire-ai/axle when that is the only axle on the allowlist,
  // even on a customer edge whose org is not brightwire-ai.
  const customer = build({
    org: 'acme-energy',
    issueAllowlist: ['brightwire-ai/axle'],
    issueFrom: 'acme',
    allowlist: ['fleet'],
  });
  const filed = await customer.repos.createIssue({
    repo: 'axle',
    title: 'kubectl Forbidden',
    body: 'Contributor has no dataActions.',
    actor: 'human:casey@example.test via mcp-axle',
    audit: {
      audit: 'Hub admin (casey@example.test)',
      for: 'casey@example.test',
      human: 'casey@example.test',
    },
  });
  assert.equal(filed.repo, 'brightwire-ai/axle');
  assert.equal(
    customer.github.calls.length,
    0,
    'a customer edge does not call its own GitHub App for the platform repo',
  );
  assert.deepEqual(customer.platformHub.calls.at(-1).labels, ['src:hub']);
  assert.equal(customer.platformHub.calls.at(-1).caller, 'acme');
  assert.equal(customer.platformHub.calls.at(-1).title.includes('ghp_'), false);
  assert.equal(customer.platformHub.calls.at(-1).gatewaySlug, undefined);
  assert.equal(customer.platformHub.calls.at(-1).persona, undefined);
  assert.equal(customer.platformHub.calls.at(-1).session, undefined);

  // Rate cap is per caller and refuses before GitHub is asked.
  const capped = build({ dailyCap: 2 });
  const input = {
    repo: 'axle',
    title: 't',
    body: 'b',
    actor: 'hub-agent:main',
    audit: { audit: AUDIT, for: 'Casey' },
  };
  await capped.repos.createIssue(input);
  await capped.repos.createIssue({ ...input, title: 't2' });
  const before = capped.github.calls.length;
  await assert.rejects(
    () => capped.repos.createIssue({ ...input, title: 't3' }),
    (e) => e.status === 429 && /caller hub filed 2 issues today \(cap 2\)/.test(e.message),
  );
  assert.equal(capped.github.calls.length, before, 'a capped caller does not reach GitHub');
  // A different caller is a different bucket.
  const other = build({
    dailyCap: 2,
    issueFrom: 'canary',
    org: 'acme-energy',
    issueAllowlist: ['brightwire-ai/axle'],
    allowlist: ['fleet'],
  });
  other.audit.events.push(...capped.audit.events);
  const second = await other.repos.createIssue(input);
  assert.equal(other.github.calls.length, 0);
  assert.deepEqual(other.platformHub.calls.at(-1).labels, ['src:hub']);
  assert.equal(other.platformHub.calls.at(-1).caller, 'canary');
  assert.equal(second.remainingToday, 1);

  // Redaction still strips a token from title and body on a customer edge.
  const token = `ghp_${'b'.repeat(36)}`;
  await other.repos.createIssue({ ...input, title: `leak ${token}`, body: `body ${token}` });
  const redacted = other.platformHub.calls.at(-1);
  assert.equal(redacted.title.includes(token), false);
  assert.equal(redacted.body.includes(token), false);
  assert.match(redacted.title, /\[redacted:github-token\]/);

  // Service-account hub admin assistants file as themselves. A spoke user does not.
  const assistant = customer.repos.writeContext({
    kind: 'service-account',
    binding: 'hub',
    client: 'grok-bot',
  });
  assert.equal(assistant.audit, 'Hub admin assistant (grok-bot)');
  assert.throws(
    () =>
      customer.repos.writeContext({
        kind: 'human',
        role: 'spoke-user',
        binding: 'tenant:acme',
        email: 'pat@example.test',
      }),
    /not accepted/,
  );

  // Customer edge route links a hub support request. The hub edge does not. A spoke token cannot use this route.
  const requests = {
    rows: [],
    async supportRows(slug) {
      return this.rows.filter((row) => row.slug === slug);
    },
    async create(slug, input) {
      const row = {
        id: `req-${this.rows.length + 1}`,
        slug,
        kind: input.kind,
        summary: input.summary,
        payload: input.payload,
        status: 'open',
        createdAt: new Date(),
      };
      this.rows.push(row);
      return { ...row };
    },
  };
  const tenants = {
    mustExist: async (slug) => ({ slug }),
    list: async () => [],
    get: async (slug) => ({ slug }),
  };
  const HUB = 'H'.repeat(48);
  const carlos = mintHubAgentToken('carlos');
  const tenantToken = `axt_acme_${'e'.repeat(43)}`;
  const rows = {
    [carlos.hash]: {
      id: 'c',
      slug: 'hub',
      kind: 'hub-agent',
      persona: 'carlos',
      role: 'admin',
      scopes: scopesForRole('admin'),
    },
    [sha256Hex(tenantToken)]: { id: 'acme', slug: 'acme', kind: 'tenant' },
  };
  const authenticator = createAuthenticator({
    hubToken: HUB,
    lookupTenantToken: async (h) => rows[h] || null,
  });
  const spokeIssue = new SpokeIssueFiling({
    repos: customer.repos,
    requests,
    tenants,
    config: { tenants: [] },
  });
  const listen = async (repos) => {
    const server = createServer(
      createHandler({
        router: buildRouter({
          tenants,
          directives: {},
          telemetry: {},
          requests,
          tokens: {},
          audit: repos.audit,
          breakglass: {},
          repos,
          spokeIssue,
          hubSlug: 'hub',
        }),
        authenticator,
        readiness: async () => true,
      }),
    );
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    return server;
  };
  const edge = await listen(customer.repos);
  const hubRepos = build().repos;
  const hub = await listen(hubRepos);
  const post = (server, token, body) =>
    fetch(`http://127.0.0.1:${server.address().port}/api/repos/axle/issues`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        'x-axle-hub-agent-audit': AUDIT,
      },
      body: JSON.stringify(body),
    });
  try {
    let res = await post(edge, tenantToken, { title: 't', body: 'b' });
    assert.equal(res.status, 403, 'a plain spoke agent cannot use the hub issue route');
    res = await post(edge, carlos.token, { title: 'Acme VM cannot file', body: 'What happened.' });
    assert.equal(res.status, 201);
    const created = await res.json();
    assert.equal(created.repo, 'brightwire-ai/axle');
    assert.deepEqual(created.labels, ['src:hub']);
    assert.ok(created.requestId, 'a customer edge links a hub support request');
    assert.equal(requests.rows.length, 1);
    assert.equal(requests.rows[0].kind, 'support');
    assert.equal(requests.rows[0].payload[SPOKE_ISSUE_MARKER].number, created.number);
    assert.equal(requests.rows[0].slug, 'hub');

    const hubRows = requests.rows.length;
    res = await post(hub, carlos.token, {
      title: 'Hub files directly',
      body: 'No request required.',
    });
    assert.equal(res.status, 201);
    const direct = await res.json();
    assert.deepEqual(direct.labels, ['from:hub']);
    assert.equal(direct.requestId, undefined);
    assert.equal(
      requests.rows.length,
      hubRows,
      'a hub-side caller does not open a support request',
    );
  } finally {
    edge.close();
    hub.close();
  }
});

test('hub cap follows spokeIssue.dailyCap and does not count spoke-issue rows', async () => {
  const { repos } = build({ spokeIssue: { dailyCap: 1 } });
  // A spoke filing whose slug collides with the edge id must not spend the hub bucket.
  await repos.createIssue({
    repo: 'axle',
    title: 'spoke',
    body: 'b',
    actor: 'tenant:hub',
    audit: { audit: 'spoke hub', for: 'hub' },
    spoke: { slug: 'hub' },
  });
  const hub = await repos.createIssue({
    repo: 'axle',
    title: 'hub one',
    body: 'b',
    actor: 'hub-agent:carlos',
    audit: { audit: AUDIT, for: 'Casey' },
  });
  assert.equal(hub.remainingToday, 0);
  await assert.rejects(
    () =>
      repos.createIssue({
        repo: 'axle',
        title: 'hub two',
        body: 'b',
        actor: 'hub-agent:carlos',
        audit: { audit: AUDIT, for: 'Casey' },
      }),
    (e) => e.status === 429 && /cap 1/.test(e.message),
  );
});

test('hub callers use dedicated issueDailyCap (default 50) independently of spokeIssue.dailyCap', async () => {
  // Default config from loadConfig passes both issueDailyCap (50) and spokeIssue.dailyCap (10).
  const cfg = loadConfig({
    HUB_TOKEN: 'h'.repeat(40),
    DB_HOST: 'db.example.test',
    DB_PASSWORD: 'pw',
  });
  const { repos } = build({
    issueDailyCap: cfg.repos.issueDailyCap,
    spokeIssue: cfg.repos.spokeIssue,
  });
  // Filing 11 issues in one UTC day succeeds (would 429 at 10 when sharing spokeIssue.dailyCap).
  let last;
  for (let i = 1; i <= 11; i += 1) {
    last = await repos.createIssue({
      repo: 'axle',
      title: `hub issue ${i}`,
      body: 'b',
      actor: 'hub-agent:carlos',
      audit: { audit: AUDIT, for: 'Casey' },
    });
  }
  assert.equal(last.remainingToday, 39);

  // Explicit issueDailyCap overrides spokeIssue.dailyCap and enforces 429 at the configured limit.
  const custom = build({ issueDailyCap: 2, spokeIssue: { dailyCap: 10 } });
  const first = await custom.repos.createIssue({
    repo: 'axle',
    title: 'one',
    body: 'b',
    actor: 'hub-agent:carlos',
    audit: { audit: AUDIT, for: 'Casey' },
  });
  assert.equal(first.remainingToday, 1);
  const second = await custom.repos.createIssue({
    repo: 'axle',
    title: 'two',
    body: 'b',
    actor: 'hub-agent:carlos',
    audit: { audit: AUDIT, for: 'Casey' },
  });
  assert.equal(second.remainingToday, 0);
  await assert.rejects(
    () =>
      custom.repos.createIssue({
        repo: 'axle',
        title: 'three',
        body: 'b',
        actor: 'hub-agent:carlos',
        audit: { audit: AUDIT, for: 'Casey' },
      }),
    (e) => e.status === 429 && /cap 2/.test(e.message),
  );
});

test('a failed support link still spends the spoke cap and does not echo a secret', async () => {
  const { repos, audit, github } = build();
  const requests = {
    rows: [],
    async supportRows(slug) {
      return this.rows.filter((row) => row.slug === slug);
    },
    async create() {
      throw new Error('db down');
    },
  };
  const tenants = { mustExist: async (slug) => ({ slug }) };
  const filing = new SpokeIssueFiling({
    repos,
    requests,
    tenants,
    config: { tenants: ['acme'], dailyCap: 1 },
  });
  await assert.rejects(
    () =>
      filing.file({
        slug: 'acme',
        persona: 'main',
        title: 't',
        body: `token ${GH_TOKEN}`,
        principal: { kind: 'tenant', slug: 'acme' },
      }),
    (e) =>
      e.status === 502 && /not linked/.test(e.message) && !String(e.message).includes(GH_TOKEN),
  );
  assert.equal(
    github.calls.some((c) => c.name === 'createIssue' && String(c.body).includes(GH_TOKEN)),
    false,
  );
  assert.equal(audit.events.filter((e) => e.data?.op === 'spoke-issue').length, 1);
  const before = github.calls.length;
  await assert.rejects(
    () =>
      filing.file({
        slug: 'acme',
        persona: 'main',
        title: 't2',
        body: 'again',
        principal: { kind: 'tenant', slug: 'acme' },
      }),
    (e) => e.status === 429,
  );
  assert.equal(github.calls.length, before, 'a failed link still consumes the daily cap');
});

test('a customer edge refuses before GitHub when support requests are not configured', async () => {
  const customer = build({
    org: 'acme-energy',
    issueAllowlist: ['brightwire-ai/axle'],
    issueFrom: 'acme',
    allowlist: ['fleet'],
  });
  const tenants = {
    mustExist: async (slug) => ({ slug }),
    list: async () => [],
    get: async (slug) => ({ slug }),
  };
  const HUB = 'H'.repeat(48);
  const carlos = mintHubAgentToken('carlos');
  const rows = {
    [carlos.hash]: {
      id: 'c',
      slug: 'hub',
      kind: 'hub-agent',
      persona: 'carlos',
      role: 'admin',
      scopes: scopesForRole('admin'),
    },
  };
  const authenticator = createAuthenticator({
    hubToken: HUB,
    lookupTenantToken: async (h) => rows[h] || null,
  });
  const server = createServer(
    createHandler({
      router: buildRouter({
        tenants,
        directives: {},
        telemetry: {},
        requests: null,
        tokens: {},
        audit: customer.audit,
        breakglass: {},
        repos: customer.repos,
        hubSlug: 'hub',
      }),
      authenticator,
      readiness: async () => true,
    }),
  );
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/api/repos/axle/issues`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${carlos.token}`,
        'content-type': 'application/json',
        'x-axle-hub-agent-audit': AUDIT,
      },
      body: JSON.stringify({ title: 't', body: 'b' }),
    });
    assert.equal(res.status, 503);
    assert.match((await res.json()).error, /support requests are not configured/);
    assert.equal(
      customer.github.calls.length,
      0,
      'GitHub is not called when the support link cannot be written',
    );
    assert.equal(
      customer.platformHub.calls.length,
      0,
      'the platform hub is not called when the support link cannot be written',
    );
  } finally {
    server.close();
  }
});

test('config: issue allowlist defaults to brightwire-ai/axle and the caller id defaults to hub', () => {
  const cfg = loadConfig({
    HUB_TOKEN: 'h'.repeat(40),
    DB_HOST: 'db.example.test',
    DB_PASSWORD: 'pw',
  });
  assert.deepEqual(cfg.repos.issueAllowlist, ['brightwire-ai/axle']);
  assert.equal(cfg.repos.issueFrom, 'hub');
  assert.equal(cfg.repos.platformHubUrl, '');
  assert.deepEqual(cfg.repos.platformCallers, {});
  assert.deepEqual(cfg.repos.issueCommentCallers, []);
  assert.equal(cfg.repos.issueCommentEnabled, true);
  assert.deepEqual(cfg.repos.issueCommentOptOut, []);
  assert.equal(cfg.repos.issueDailyCap, 50);
  assert.equal(cfg.repos.issueCommentDailyCap, 15);
  assert.equal(cfg.repos.spokeIssue.enabled, true);
  assert.deepEqual(cfg.repos.spokeIssue.optOut, []);
  assert.equal(cfg.repos.spokeIssue.dailyCap, 10);
  const acme = loadConfig({
    HUB_TOKEN: 'h'.repeat(40),
    DB_HOST: 'db.example.test',
    DB_PASSWORD: 'pw',
    REPOS_ISSUE_FROM: 'acme',
    REPOS_ISSUE_DAILY_CAP: '75',
    REPOS_ISSUE_COMMENT_ENABLED: 'off',
    REPOS_ISSUE_COMMENT_OPT_OUT: 'hub,acme',
    SPOKE_ISSUE_ENABLED: 'off',
    SPOKE_ISSUE_OPT_OUT: 'canary,acme',
  });
  assert.equal(acme.repos.issueFrom, 'acme');
  assert.equal(acme.repos.issueDailyCap, 75);
  assert.equal(acme.repos.issueCommentEnabled, false);
  assert.deepEqual(acme.repos.issueCommentOptOut, ['hub', 'acme']);
  assert.equal(acme.repos.platformHubUrl, '');
  assert.equal(acme.repos.spokeIssue.enabled, false);
  assert.deepEqual(acme.repos.spokeIssue.optOut, ['canary', 'acme']);
  assert.deepEqual(acme.repos.spokeIssue.readAllowlist, ['brightwire-ai/axle']);
  assert.equal(
    loadConfig({
      HUB_TOKEN: 'h'.repeat(40),
      DB_HOST: 'db.example.test',
      DB_PASSWORD: 'pw',
      REPOS_ISSUE_DAILY_CAP: '0',
    }).repos.issueDailyCap,
    1,
  );
  assert.throws(
    () =>
      loadConfig({
        HUB_TOKEN: 'h'.repeat(40),
        DB_HOST: 'db.example.test',
        DB_PASSWORD: 'pw',
        REPOS_ISSUE_DAILY_CAP: 'not-a-number',
      }),
    ConfigError,
  );
  assert.throws(
    () =>
      loadConfig({
        HUB_TOKEN: 'h'.repeat(40),
        DB_HOST: 'db.example.test',
        DB_PASSWORD: 'pw',
        REPOS_ISSUE_FROM: 'Not A Slug',
      }),
    ConfigError,
  );
  assert.throws(
    () =>
      loadConfig({
        HUB_TOKEN: 'h'.repeat(40),
        DB_HOST: 'db.example.test',
        DB_PASSWORD: 'pw',
        REPOS_ISSUE_COMMENT_CALLERS: 'Not A Slug',
      }),
    ConfigError,
  );
  assert.throws(
    () =>
      loadConfig({
        HUB_TOKEN: 'h'.repeat(40),
        DB_HOST: 'db.example.test',
        DB_PASSWORD: 'pw',
        REPOS_ISSUE_COMMENT_OPT_OUT: 'Not A Slug',
      }),
    ConfigError,
  );
  assert.throws(
    () =>
      loadConfig({
        HUB_TOKEN: 'h'.repeat(40),
        DB_HOST: 'db.example.test',
        DB_PASSWORD: 'pw',
        REPOS_ISSUE_COMMENT_ENABLED: 'maybe',
      }),
    ConfigError,
  );
  const listed = loadConfig({
    HUB_TOKEN: 'h'.repeat(40),
    DB_HOST: 'db.example.test',
    DB_PASSWORD: 'pw',
    REPOS_ISSUE_COMMENT_CALLERS: 'hub, acme',
    REPOS_ISSUE_COMMENT_DAILY_CAP: '3',
  });
  assert.deepEqual(listed.repos.issueCommentCallers, ['hub', 'acme']);
  assert.equal(listed.repos.issueCommentDailyCap, 3);
  assert.throws(
    () =>
      loadConfig({
        HUB_TOKEN: 'h'.repeat(40),
        DB_HOST: 'db.example.test',
        DB_PASSWORD: 'pw',
        SPOKE_ISSUE_ENABLED: 'maybe',
      }),
    ConfigError,
  );
});

test('platform repo reads work without the general allowlist; pulls, comments, and closed issues stay closed', async () => {
  const audit = new FakeAudit();
  const github = new IssueGitHub();
  const text = `hello ${GH_TOKEN}`;
  github.listDirectory = async (repo, path, ref) => {
    github.record('listDirectory', { repo, path, ref });
    return [{ name: 'README.md', path: 'README.md', type: 'file', size: 5, sha: 'abc' }];
  };
  github.contentsEntry = async (repo, path, ref) => {
    github.record('contentsEntry', { repo, path, ref });
    return {
      type: 'file',
      encoding: 'base64',
      content: Buffer.from(text).toString('base64'),
      size: Buffer.byteLength(text),
      sha: 'abc',
      html_url: 'https://example.test/README.md',
    };
  };
  github.searchCode = async (repo, q) => {
    github.record('searchCode', { repo, q });
    return {
      total: 1,
      incomplete: false,
      page: 1,
      perPage: 20,
      items: [
        {
          path: 'README.md',
          name: 'README.md',
          sha: 'abc',
          url: 'u',
          score: 1,
          textMatches: [{ fragment: 'hello' }],
        },
      ],
    };
  };
  github.listIssues = async (repo, query) => {
    github.record('listIssues', { repo, ...query });
    return [
      {
        number: 1,
        title: 'open',
        body: 'b',
        state: 'open',
        pullRequest: false,
        labels: ['bug'],
        author: 'a',
        url: 'u',
      },
      {
        number: 2,
        title: 'a pull request',
        body: 'b',
        state: 'open',
        pullRequest: true,
        labels: [],
        author: 'a',
        url: 'u',
      },
    ];
  };
  github.getIssue = async (repo, number) => {
    github.record('getIssue', { repo, number });
    if (number === 9)
      return {
        number: 9,
        title: 'ours',
        body: 'b',
        state: 'closed',
        pullRequest: false,
        labels: ['from:acme'],
        author: 'a',
        url: 'u',
      };
    if (number === 8)
      return {
        number: 8,
        title: 'theirs',
        body: 'b',
        state: 'closed',
        pullRequest: false,
        labels: ['from:hub'],
        author: 'a',
        url: 'u',
      };
    if (number === 7)
      return {
        number: 7,
        title: 'pr',
        body: 'b',
        state: 'open',
        pullRequest: true,
        labels: [],
        author: 'a',
        url: 'u',
      };
    if (String(repo).endsWith('/example-fleet') && number === 1519)
      return {
        number: 1519,
        title: 'fleet pull request',
        body: 'fleet body',
        state: 'open',
        pullRequest: true,
        labels: [],
        author: 'a',
        url: 'https://github.com/example-org/example-fleet/pull/1519',
      };
    return {
      number,
      title: 'open',
      body: 'b',
      state: 'open',
      pullRequest: false,
      labels: ['bug'],
      author: 'a',
      url: 'u',
    };
  };
  const pullOf = (repo, number) => ({
    number,
    title: String(repo).endsWith('/example-fleet') ? 'fleet pull request' : 'pr',
    body: String(repo).endsWith('/example-fleet') ? 'fleet body' : 'b',
    state: 'open',
    draft: false,
    headSha: 'a'.repeat(40),
    headRef: 'feature-branch',
    baseRef: 'main',
  });
  github.pullRequest = async (repo, number) => {
    github.record('pullRequest', { repo, number });
    if (number === 1519 && !String(repo).endsWith('/example-fleet')) {
      return { ...pullOf(repo, number), title: 'platform object', headRef: 'wrong' };
    }
    return pullOf(repo, number);
  };
  github.pullRequestFileDetails = async (repo, number) => {
    github.record('pullRequestFileDetails', { repo, number });
    return [{ filename: 'docs/readme.md', status: 'modified', additions: 2, deletions: 1 }];
  };
  github.pullRequestDiff = async (repo, number) => {
    github.record('pullRequestDiff', { repo, number });
    return 'diff --git a/docs/readme.md b/docs/readme.md\n';
  };
  github.listIssueComments = async (repo, number) => {
    github.record('listIssueComments', { repo, number });
    return [
      {
        id: 7756237824,
        author: 'maintainer',
        body: 'comment body',
        url: 'https://example.test/comment',
      },
    ];
  };
  github.listReviewComments = async (repo, number) => {
    github.record('listReviewComments', { repo, number });
    return [];
  };
  github.getIssueComment = async (repo, id) => {
    github.record('getIssueComment', { repo, id });
    if (id !== 7756237824 || !String(repo).endsWith('/axle')) {
      const err = new Error('missing');
      err.status = 404;
      throw err;
    }
    return {
      id,
      issueNumber: 2285,
      author: 'maintainer',
      body: 'comment body',
      url: 'https://example.test/comment',
    };
  };
  github.getReviewComment = async (repo, id) => {
    github.record('getReviewComment', { repo, id });
    const err = new Error('missing');
    err.status = 404;
    throw err;
  };
  const repos = new Repos({
    github,
    audit,
    config: {
      org: 'acme-energy',
      allowlist: ['fleet'],
      issueAllowlist: ['brightwire-ai/axle'],
      issueFrom: 'hub',
      hubSlug: 'hub',
      spokePolicies: {
        acme: {
          repos: {
            'example-org/example-fleet': ['read', 'comment', 'labels'],
          },
        },
      },
    },
  });
  const tree = await repos.tree({ repo: 'axle', actor: 'hub-agent:main' });
  assert.equal(tree.repo, 'brightwire-ai/axle');
  assert.equal(tree.entries[0].name, 'README.md');
  const file = await repos.file({
    repo: 'brightwire-ai/axle',
    path: 'README.md',
    actor: 'hub-agent:main',
  });
  assert.equal(file.text.includes(GH_TOKEN), false);
  assert.match(file.text, /\[redacted:github-token\]/);
  const found = await repos.search({ repo: 'axle', q: 'hello', actor: 'hub-agent:main' });
  assert.equal(found.kind, 'code');
  assert.equal(found.count, 1);
  await assert.rejects(
    () => repos.search({ repo: 'axle', q: 'hello', kind: 'issues', actor: 'hub-agent:main' }),
    (e) => e.status === 403 && /code only/.test(e.message),
  );
  const open = await repos.issues({ repo: 'axle', actor: 'hub-agent:main' });
  assert.deepEqual(
    open.issues.map((issue) => issue.number),
    [1],
    'pull requests are omitted',
  );
  await assert.rejects(
    () => repos.issues({ repo: 'axle', state: 'closed', actor: 'hub-agent:main' }),
    (e) => e.status === 403 && /open issues only/.test(e.message),
  );
  const own = await repos.issue({ repo: 'axle', number: 8, actor: 'hub-agent:main' });
  assert.equal(own.state, 'closed');
  await assert.rejects(
    () => repos.issue({ repo: 'axle', number: 9, actor: 'hub-agent:main' }),
    (e) => e.status === 403 && /this caller filed it/.test(e.message),
  );
  await assert.rejects(
    () => repos.issue({ repo: 'axle', number: 7, actor: 'hub-agent:main' }),
    (e) => e.status === 403 && /pull requests/.test(e.message),
    'the general issue route still refuses a platform pull request',
  );
  github.commitChecks = async () => ({ pending: 0, failed: 0, total: 0, names: [] });
  github.listPullRequestReviews = async () => [];
  const pull = await repos.pull({
    repo: 'brightwire-ai/axle',
    number: 2285,
    actor: 'tenant:acme',
    spoke: true,
    slug: 'acme',
  });
  assert.equal(pull.repo, 'brightwire-ai/axle');
  assert.equal(pull.title, 'pr');
  assert.equal(pull.state, 'open');
  assert.equal(pull.headSha, 'a'.repeat(40));
  assert.equal(pull.headRef, 'feature-branch');
  assert.equal(pull.baseRef, 'main');
  const diff = await repos.pullDiff({
    repo: 'axle',
    number: 2285,
    actor: 'tenant:acme',
    spoke: true,
    slug: 'acme',
  });
  assert.match(diff.diff, /docs\/readme.md/);
  const thread = await repos.pullComments({
    repo: 'brightwire-ai/axle',
    number: 2285,
    actor: 'tenant:acme',
    spoke: true,
    slug: 'acme',
  });
  assert.equal(thread.issueComments[0].id, 7756237824);
  assert.equal(thread.issueComments[0].body, 'comment body');
  const byId = await repos.readSpokeComment({
    slug: 'acme',
    repo: 'axle',
    id: 7756237824,
    actor: 'tenant:acme',
  });
  assert.equal(byId.repo, 'brightwire-ai/axle');
  assert.equal(byId.body, 'comment body');
  const byNumber = await repos.readSpokeComments({
    slug: 'acme',
    repo: 'brightwire-ai/axle',
    number: 2285,
    actor: 'tenant:acme',
  });
  assert.equal(byNumber.comments[0].id, 7756237824);
  assert.equal(byNumber.comments[0].body, 'comment body');
  const fleet = await repos.readSpokeIssue({
    slug: 'acme',
    repo: 'example-fleet',
    number: 1519,
    actor: 'tenant:acme',
  });
  assert.equal(fleet.repo, 'example-org/example-fleet');
  assert.equal(fleet.title, 'fleet pull request');
  assert.equal(fleet.body, 'fleet body');
  assert.equal(fleet.state, 'open');
  assert.equal(fleet.headSha, 'a'.repeat(40));
  assert.equal(fleet.branch, 'feature-branch');
  assert.equal(fleet.comments[0].body, 'comment body');
  assert.equal(
    github.calls.some(
      (call) =>
        call.name === 'getIssue' && call.repo === 'brightwire-ai/axle' && call.number === 1519,
    ),
    false,
    'a fleet number is not read from the platform repo',
  );
  const beforeMismatch = github.calls.length;
  await assert.rejects(
    () =>
      repos.readSpokeIssue({
        slug: 'acme',
        repo: 'other-org/axle',
        number: 1519,
        actor: 'tenant:acme',
      }),
    (e) => e.status === 403 && /spoke repository allowlist/.test(e.message),
  );
  assert.equal(
    github.calls.length,
    beforeMismatch,
    'a refused repo does not read the platform object',
  );
  await assert.rejects(
    () => repos.pulls({ repo: 'brightwire-ai/axle', actor: 'hub-agent:main' }),
    (e) => e.status === 403 && /REPOS_ALLOWLIST/.test(e.message),
    'the general pull list stays on REPOS_ALLOWLIST',
  );
  await assert.rejects(
    () =>
      repos.comment({
        repo: 'brightwire-ai/axle',
        number: 1,
        body: 'follow up',
        actor: 'hub-agent:main',
        audit: { audit: AUDIT, for: 'Casey' },
      }),
    (e) => e.status === 403 && /REPOS_ALLOWLIST/.test(e.message),
  );
  const filed = await repos.createIssue({
    repo: 'axle',
    title: 't',
    body: 'b',
    actor: 'hub-agent:main',
    audit: { audit: AUDIT, for: 'Casey' },
  });
  assert.equal(filed.repo, 'brightwire-ai/axle');
  assert.equal(
    github.calls.some((c) => c.name === 'listPullRequests' || c.name === 'createIssueComment'),
    false,
  );

  const requests = {
    rows: [],
    async supportRows() {
      return this.rows;
    },
    async create(slug, input) {
      const row = {
        id: 'req-1',
        slug,
        kind: input.kind,
        summary: input.summary,
        payload: input.payload,
        status: 'open',
        createdAt: new Date(),
        updatedAt: new Date(),
      };
      this.rows.push(row);
      return { ...row };
    },
  };
  const tenants = { mustExist: async (slug) => ({ slug }) };
  const filing = new SpokeIssueFiling({
    repos,
    requests,
    tenants,
    config: { enabled: false, repo: 'axle' },
  });
  const read = await filing.readFile({ slug: 'acme', path: 'README.md' });
  assert.equal(read.path, 'README.md');
  await assert.rejects(
    () =>
      filing.file({
        slug: 'acme',
        persona: 'main',
        title: 't',
        body: 'b',
        principal: { kind: 'tenant', slug: 'acme' },
      }),
    (e) => e.status === 403 && /SPOKE_ISSUE_ENABLED/.test(e.message),
  );
  const spokeRead = await filing.issue({ slug: 'acme', number: 9 });
  assert.equal(
    spokeRead.number,
    9,
    'a closed issue this spoke filed is readable while filing is off',
  );
  await assert.rejects(
    () => filing.issue({ slug: 'canary', number: 9 }),
    (e) => e.status === 403 && /this caller filed it/.test(e.message),
  );
  const spokePull = await filing.pull({ slug: 'acme', number: 2285 });
  assert.equal(spokePull.repo, 'brightwire-ai/axle');
  assert.equal(spokePull.headSha, 'a'.repeat(40));
  assert.equal(spokePull.branch, 'feature-branch');
  const spokeComment = await filing.comment({ slug: 'acme', id: 7756237824 });
  assert.equal(spokeComment.body, 'comment body');
  const fleetRead = await filing.issue({
    slug: 'acme',
    number: 1519,
    repo: 'example-org/example-fleet',
  });
  assert.equal(fleetRead.repo, 'example-org/example-fleet');
  assert.equal(fleetRead.title, 'fleet pull request');
  const grantedFile = await filing.readFile({
    slug: 'acme',
    path: 'README.md',
    repo: 'example-org/example-fleet',
  });
  assert.equal(grantedFile.repo, 'example-org/example-fleet');
  await assert.rejects(
    () => filing.issue({ slug: 'acme', number: 1519, repo: 'other-org/axle' }),
    (e) => e.status === 403 && /spoke repository allowlist/.test(e.message),
  );
  await assert.rejects(
    () => filing.readFile({ slug: 'canary', path: 'README.md', repo: 'example-org/example-fleet' }),
    (e) => e.status === 403 && /spoke repository allowlist/.test(e.message),
  );
});

test('a customer edge delegates spoke pull reads and refuses an unknown repository', async () => {
  const { repos, github, platformHub } = build({
    issueFrom: 'acme',
    org: 'example-org',
    allowlist: ['fleet'],
    issueAllowlist: ['brightwire-ai/axle'],
  });
  github.pullRequest = async () => {
    throw new Error('local app must not read the platform pull');
  };
  const pull = await repos.pull({
    repo: 'brightwire-ai/axle',
    number: 2285,
    actor: 'tenant:acme',
    spoke: true,
    slug: 'acme',
  });
  assert.equal(pull.repo, 'brightwire-ai/axle');
  assert.equal(pull.headSha, 'b'.repeat(40));
  assert.equal(pull.branch, 'delegated-branch');
  assert.equal(pull.comments[0].id, 7756237824);
  assert.equal(platformHub.calls.at(-1).name, 'spokePull');
  assert.equal(platformHub.calls.at(-1).repo, 'brightwire-ai/axle');
  assert.equal(
    github.calls.some((call) => call.name === 'pullRequest'),
    false,
  );
  const before = platformHub.calls.length;
  await assert.rejects(
    () =>
      repos.readSpokeIssue({
        slug: 'acme',
        repo: 'other-org/nope',
        number: 1519,
        actor: 'tenant:acme',
      }),
    (e) => e.status === 403 && /spoke repository allowlist/.test(e.message),
  );
  assert.equal(platformHub.calls.length, before);
});

test('hub-repo routes return comment and pull reads and refuse a mismatched repo', async () => {
  const github = new IssueGitHub();
  github.getIssue = async (repo, number) => {
    github.record('getIssue', { repo, number });
    if (String(repo).endsWith('/example-fleet')) {
      return {
        number,
        title: 'fleet pull request',
        body: 'fleet body',
        state: 'open',
        pullRequest: true,
        labels: [],
        author: 'a',
        url: 'u',
      };
    }
    return {
      number,
      title: 'pr',
      body: 'b',
      state: 'open',
      pullRequest: true,
      labels: [],
      author: 'a',
      url: 'u',
    };
  };
  github.pullRequest = async (repo, number) => ({
    number,
    title: String(repo).endsWith('/example-fleet') ? 'fleet pull request' : 'pr',
    body: String(repo).endsWith('/example-fleet') ? 'fleet body' : 'b',
    state: 'open',
    draft: false,
    headSha: 'd'.repeat(40),
    headRef: 'feature-branch',
    baseRef: 'main',
  });
  github.pullRequestFileDetails = async () => [
    { filename: 'docs/readme.md', status: 'modified', additions: 1, deletions: 0 },
  ];
  github.pullRequestDiff = async () => 'diff --git a/docs/readme.md\n';
  github.listIssueComments = async () => [
    { id: 7756237824, author: 'maintainer', body: 'comment body', url: 'u' },
  ];
  github.listReviewComments = async () => [];
  github.getIssueComment = async (repo, id) => {
    github.record('getIssueComment', { repo, id });
    return { id, issueNumber: 2285, author: 'maintainer', body: 'comment body', url: 'u' };
  };
  github.getReviewComment = async () => {
    const err = new Error('missing');
    err.status = 404;
    throw err;
  };
  github.commitChecks = async () => ({ pending: 0, failed: 0, total: 0, names: [] });
  github.listPullRequestReviews = async () => [];
  const repos = new Repos({
    github,
    audit: new FakeAudit(),
    config: {
      org: 'acme-energy',
      allowlist: ['fleet'],
      issueAllowlist: ['brightwire-ai/axle'],
      issueFrom: 'hub',
      hubSlug: 'hub',
      spokePolicies: {
        acme: {
          repos: {
            'example-org/example-fleet': ['read'],
          },
        },
      },
    },
  });
  const tenants = { mustExist: async (slug) => ({ slug }) };
  const spokeIssue = new SpokeIssueFiling({
    repos,
    requests: { supportRows: async () => [], create: async () => ({}) },
    tenants,
    config: { repo: 'axle' },
  });
  const tenantToken = `axt_acme_${'e'.repeat(43)}`;
  const authenticator = createAuthenticator({
    hubToken: 'H'.repeat(48),
    lookupTenantToken: async (hash) =>
      hash === sha256Hex(tenantToken) ? { id: 'acme', slug: 'acme', kind: 'tenant' } : null,
  });
  const server = createServer(
    createHandler({
      router: buildRouter({
        tenants,
        directives: {},
        telemetry: {},
        requests: {},
        tokens: {},
        audit: new FakeAudit(),
        breakglass: {},
        repos,
        spokeIssue,
      }),
      authenticator,
      readiness: async () => true,
    }),
  );
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const headers = { authorization: `Bearer ${tenantToken}` };
  try {
    const comment = await fetch(`${base}/api/tenants/acme/hub-repo/comments/7756237824`, {
      headers,
    });
    assert.equal(comment.status, 200);
    assert.equal((await comment.json()).body, 'comment body');
    const thread = await fetch(`${base}/api/tenants/acme/hub-repo/issues/2285/comments`, {
      headers,
    });
    assert.equal(thread.status, 200);
    assert.equal((await thread.json()).comments[0].id, 7756237824);
    const pull = await fetch(`${base}/api/tenants/acme/hub-repo/pulls/2285`, { headers });
    assert.equal(pull.status, 200);
    const pullBody = await pull.json();
    assert.equal(pullBody.repo, 'brightwire-ai/axle');
    assert.equal(pullBody.headSha, 'd'.repeat(40));
    assert.equal(pullBody.branch, 'feature-branch');
    assert.equal(pullBody.base, 'main');
    const diffRes = await fetch(`${base}/api/tenants/acme/hub-repo/pulls/2285/diff`, { headers });
    assert.equal(diffRes.status, 200);
    assert.match((await diffRes.json()).diff, /docs\/readme.md/);
    const fleet = await fetch(
      `${base}/api/tenants/acme/hub-repo/issues/1519?repo=${encodeURIComponent('example-org/example-fleet')}`,
      { headers },
    );
    assert.equal(fleet.status, 200);
    const fleetBody = await fleet.json();
    assert.equal(fleetBody.repo, 'example-org/example-fleet');
    assert.equal(fleetBody.title, 'fleet pull request');
    assert.equal(fleetBody.state, 'open');
    assert.equal(fleetBody.headSha, 'd'.repeat(40));
    assert.equal(fleetBody.branch, 'feature-branch');
    assert.equal(fleetBody.comments[0].body, 'comment body');
    const mismatch = await fetch(
      `${base}/api/tenants/acme/hub-repo/issues/1519?repo=${encodeURIComponent('other-org/axle')}`,
      { headers },
    );
    assert.equal(mismatch.status, 403);
    assert.match((await mismatch.json()).error, /spoke repository allowlist/);
    const write = await fetch(`${base}/api/tenants/acme/hub-repo/pulls/2285`, {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify({ title: 'no' }),
    });
    assert.equal(write.status, 405);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('a comment id does not bypass closed platform issue visibility', async () => {
  const github = new IssueGitHub();
  const issue = (number, state, labels, pullRequest = false) => ({
    number,
    title: 't',
    body: 'b',
    state,
    pullRequest,
    labels,
    author: 'a',
    url: 'u',
  });
  github.getIssue = async (repo, number) => {
    github.record('getIssue', { repo, number });
    if (number === 8) return issue(8, 'closed', ['from:hub']);
    if (number === 9) return issue(9, 'closed', ['from:acme']);
    if (number === 2285) return issue(2285, 'closed', [], true);
    return issue(number, 'open', []);
  };
  const parents = {
    801: { issueNumber: 8 },
    901: { issueNumber: 9 },
    902: {},
    7756237824: { issueNumber: 2285 },
  };
  github.getIssueComment = async (repo, id) => {
    github.record('getIssueComment', { repo, id });
    if (!parents[id]) {
      const err = new Error('missing');
      err.status = 404;
      throw err;
    }
    return { id, ...parents[id], author: 'maintainer', body: 'comment body', url: 'u' };
  };
  github.getReviewComment = async (repo, id) => {
    github.record('getReviewComment', { repo, id });
    const err = new Error('missing');
    err.status = 404;
    throw err;
  };
  const repos = new Repos({
    github,
    audit: new FakeAudit(),
    config: {
      org: 'acme-energy',
      allowlist: ['fleet'],
      issueAllowlist: ['brightwire-ai/axle'],
      issueFrom: 'hub',
      hubSlug: 'hub',
    },
  });
  const filing = new SpokeIssueFiling({
    repos,
    requests: { supportRows: async () => [] },
    tenants: { mustExist: async (slug) => ({ slug }) },
    config: { enabled: true, repo: 'axle' },
  });

  // Comment on a closed platform issue filed by someone else: refused, like the issue itself.
  await assert.rejects(
    () => filing.comment({ slug: 'acme', id: 801 }),
    (e) => e.status === 403 && /this caller filed it/.test(e.message),
  );
  // Comment on a closed platform issue this spoke filed: readable.
  const own = await filing.comment({ slug: 'acme', id: 901 });
  assert.equal(own.body, 'comment body');
  assert.equal('issueNumber' in own, false);
  // Comment whose parent cannot be determined: refused, not returned.
  await assert.rejects(
    () => filing.comment({ slug: 'acme', id: 902 }),
    (e) => e.status === 404,
  );
  // Comment on a closed platform pull request stays readable.
  const pr = await filing.comment({ slug: 'canary', id: 7756237824 });
  assert.equal(pr.body, 'comment body');
});

test('spoke coordination writes comment, edit, delete, and label on the allowlist only, and refuse close', async () => {
  const github = new IssueGitHub();
  const issues = {
    2285: {
      number: 2285,
      title: 'pr',
      body: 'b',
      state: 'open',
      pullRequest: true,
      labels: [],
      url: 'https://github.com/brightwire-ai/axle/pull/2285',
    },
    42: {
      number: 42,
      title: 'filed',
      body: 'b',
      state: 'open',
      pullRequest: false,
      labels: ['from:acme'],
      url: 'https://github.com/brightwire-ai/axle/issues/42',
    },
    43: {
      number: 43,
      title: 'other',
      body: 'b',
      state: 'open',
      pullRequest: false,
      labels: ['from:hub'],
      url: 'https://github.com/brightwire-ai/axle/issues/43',
    },
  };
  github.getIssue = async (repo, number) => {
    github.record('getIssue', { repo, number });
    const issue = issues[number];
    if (!issue) {
      const err = new Error('missing');
      err.status = 404;
      throw err;
    }
    return { ...issue, labels: [...issue.labels] };
  };
  github.createIssueComment = async (repo, number, body) => {
    github.record('createIssueComment', { repo, number, body });
    return { id: 9001, url: `https://github.com/${repo}/issues/${number}#issuecomment-9001` };
  };
  github.getIssueComment = async (repo, id) => {
    github.record('getIssueComment', { repo, id });
    if (id !== 9001) {
      const err = new Error('missing');
      err.status = 404;
      throw err;
    }
    return { id, issueNumber: 2285, author: 'hub[bot]', body: 'posted', url: 'u' };
  };
  github.updateIssueComment = async (repo, id, body) => {
    github.record('updateIssueComment', { repo, id, body });
    return { id, url: 'u' };
  };
  github.deleteIssueComment = async (repo, id) => {
    github.record('deleteIssueComment', { repo, id });
  };
  github.getRepoLabel = async (_repo, name) => {
    const known = ['bug', 'needs-triage', 'from:acme'];
    const hit = known.find((label) => label.toLowerCase() === String(name).toLowerCase());
    return hit ? { name: hit } : null;
  };
  github.addIssueLabels = async (repo, number, labels) => {
    github.record('addIssueLabels', { repo, number, labels });
    return labels;
  };
  github.removeIssueLabel = async (repo, number, name) => {
    github.record('removeIssueLabel', { repo, number, name });
  };
  github.updateIssueState = async (repo, number, state) => {
    github.record('updateIssueState', { repo, number, state });
    issues[number].state = state;
    return { ...issues[number], state };
  };
  const audit = new FakeAudit();
  const repos = new Repos({
    github,
    audit,
    config: {
      org: 'acme-energy',
      allowlist: ['fleet'],
      issueAllowlist: ['brightwire-ai/axle'],
      issueFrom: 'hub',
      hubSlug: 'hub',
      spokeIssue: { dailyCap: 10, repo: 'axle' },
    },
  });
  const spokeIssue = new SpokeIssueFiling({
    repos,
    requests: { supportRows: async () => [], create: async () => ({}) },
    tenants: { mustExist: async (slug) => ({ slug }) },
    config: { repo: 'axle', dailyCap: 10 },
  });
  const posted = await spokeIssue.createComment({
    slug: 'acme',
    number: 2285,
    body: 'Looks good.\n\n— spoke acme (persona main), via Axle MCP',
    persona: 'main',
    principal: { kind: 'tenant', slug: 'acme', persona: 'main' },
  });
  assert.equal(posted.id, 9001);
  assert.equal(posted.repo, 'brightwire-ai/axle');
  assert.match(github.calls.find((c) => c.name === 'createIssueComment').body, /Looks good\./);
  assert.match(
    github.calls.find((c) => c.name === 'createIssueComment').body,
    /— spoke acme \(persona main\), via Axle MCP/,
  );
  assert.equal(
    (github.calls.find((c) => c.name === 'createIssueComment').body.match(/via Axle MCP/g) || [])
      .length,
    1,
  );
  const created = audit.events.filter(
    (e) => e.event === 'repo.write' && e.data.op === 'spoke-comment',
  );
  assert.equal(created.length, 1);
  assert.equal(created[0].data.caller, 'acme');
  assert.equal(created[0].data.commentId, '9001');
  assert.equal(created[0].actor, 'tenant:acme/main');

  const edited = await spokeIssue.updateComment({
    slug: 'acme',
    id: 9001,
    body: 'Updated note',
    persona: 'main',
  });
  assert.equal(edited.id, 9001);
  assert.match(github.calls.find((c) => c.name === 'updateIssueComment').body, /Updated note/);
  assert.match(
    github.calls.find((c) => c.name === 'updateIssueComment').body,
    /— spoke acme \(persona main\), via Axle MCP$/,
  );

  await assert.rejects(
    () => spokeIssue.updateComment({ slug: 'acme', id: 12, body: 'nope', persona: 'main' }),
    (e) => e.status === 404,
  );
  await assert.rejects(
    () => spokeIssue.deleteComment({ slug: 'other', id: 9001 }),
    (e) => e.status === 403 && /this spoke created/.test(e.message),
  );
  const removed = await spokeIssue.deleteComment({ slug: 'acme', id: 9001 });
  assert.equal(removed.deleted, true);
  assert.equal(
    github.calls.some((c) => c.name === 'deleteIssueComment'),
    true,
  );

  const labeled = await spokeIssue.setLabels({
    slug: 'acme',
    number: 2285,
    add: ['bug'],
    remove: ['needs-triage'],
  });
  assert.deepEqual(labeled.added, ['bug']);
  assert.deepEqual(labeled.removed, ['needs-triage']);
  await assert.rejects(
    () => spokeIssue.setLabels({ slug: 'acme', number: 2285, add: ['from:acme'] }),
    (e) => e.status === 403 && /from:/.test(e.message),
  );
  await assert.rejects(
    () => spokeIssue.setLabels({ slug: 'acme', number: 2285, add: ['invented'] }),
    (e) => e.status === 400 && /cannot create labels/.test(e.message),
  );

  // Close and reopen are default-denied unless close-issue is explicitly granted in spokePolicies.
  await assert.rejects(
    () => spokeIssue.setIssueState({ slug: 'acme', number: 42, state: 'closed' }),
    (e) => e.status === 403 && /close-issue/.test(e.message),
  );
  await assert.rejects(
    () =>
      repos.spokeSetIssueState({
        slug: 'acme',
        number: 42,
        state: 'closed',
        actor: 'tenant:acme',
        audit: { audit: 'spoke acme', for: 'acme' },
      }),
    (e) => e.status === 403 && /close-issue/.test(e.message),
  );
  assert.equal(
    github.calls.some((c) => c.name === 'updateIssueState' || c.name === 'updateIssue'),
    false,
  );
  await assert.rejects(
    () =>
      spokeIssue.createComment({
        slug: 'acme',
        number: 1,
        body: 'no',
        repo: 'other-org/axle',
      }),
    (e) => e.status === 403 && /allowlist/.test(e.message),
  );
  assert.equal(
    github.calls.some((c) => c.name === 'createPullRequest'),
    false,
  );
  assert.equal(
    github.calls.some((c) => c.name === 'updatePullRequest'),
    false,
  );
  assert.equal(
    github.calls.some((c) => c.name === 'createBranch'),
    false,
  );

  const capped = new SpokeIssueFiling({
    repos: new Repos({
      github,
      audit: new FakeAudit(),
      config: {
        org: 'acme-energy',
        allowlist: ['fleet'],
        issueAllowlist: ['brightwire-ai/axle'],
        issueFrom: 'hub',
        hubSlug: 'hub',
      },
    }),
    requests: { supportRows: async () => [], create: async () => ({}) },
    tenants: { mustExist: async (slug) => ({ slug }) },
    config: { repo: 'axle', dailyCap: 1 },
  });
  await capped.createComment({ slug: 'acme', number: 42, body: 'one', persona: 'main' });
  await assert.rejects(
    () => capped.setLabels({ slug: 'acme', number: 42, add: ['bug'] }),
    (e) => e.status === 429 && /repository writes today/.test(e.message),
  );
});

test('a customer edge forwards a spoke comment to the platform hub and does not call GitHub itself', async () => {
  const github = new IssueGitHub();
  github.createIssueComment = async () => {
    throw new Error('local GitHub must not be called');
  };
  const platformHub = new FakePlatformHub();
  platformHub.spokeCreateComment = async (number, body) => {
    platformHub.calls.push({ name: 'spokeCreateComment', number, ...body });
    return {
      id: 77,
      url: 'https://github.com/brightwire-ai/axle/issues/42#issuecomment-77',
      repo: body.repo,
      number,
    };
  };
  const repos = new Repos({
    github,
    audit: new FakeAudit(),
    platformHub,
    config: {
      org: 'example-org',
      allowlist: ['fleet'],
      issueAllowlist: ['brightwire-ai/axle'],
      issueFrom: 'example',
      hubSlug: 'example',
    },
  });
  const spokeIssue = new SpokeIssueFiling({
    repos,
    requests: { supportRows: async () => [], create: async () => ({}) },
    tenants: { mustExist: async (slug) => ({ slug }) },
    config: { repo: 'axle', dailyCap: 10 },
  });
  const out = await spokeIssue.createComment({
    slug: 'acme',
    number: 42,
    body: 'from the edge',
    persona: 'main',
  });
  assert.equal(out.id, 77);
  assert.equal(platformHub.calls[0].name, 'spokeCreateComment');
  assert.equal(platformHub.calls[0].caller, 'acme');
  assert.match(platformHub.calls[0].body, /from the edge/);
  assert.match(platformHub.calls[0].body, /— spoke acme \(persona main\), via Axle MCP/);
  const row = repos.audit.events.find((e) => e.data?.op === 'spoke-comment');
  assert.equal(row.data.via, 'platform-hub');
  assert.equal(row.data.commentId, '77');
});

test('forwarded spoke writes cannot claim a spoke hosted on this hub, and edits stay bound to the edge', async () => {
  const github = new IssueGitHub();
  github.getIssue = async (repo, number) => {
    github.record('getIssue', { repo, number });
    return {
      number,
      title: 't',
      body: 'b',
      state: 'open',
      pullRequest: false,
      labels: [],
      url: 'u',
    };
  };
  let nextId = 5000;
  github.createIssueComment = async (repo, number, body) => {
    github.record('createIssueComment', { repo, number, body });
    nextId += 1;
    return { id: nextId, url: 'u' };
  };
  github.getIssueComment = async (repo, id) => {
    github.record('getIssueComment', { repo, id });
    return { id, issueNumber: 42, author: 'hub[bot]', body: 'posted', url: 'u' };
  };
  github.updateIssueComment = async (repo, id, body) => {
    github.record('updateIssueComment', { repo, id, body });
    return { id, url: 'u' };
  };
  github.deleteIssueComment = async (repo, id) => {
    github.record('deleteIssueComment', { repo, id });
  };
  const audit = new FakeAudit();
  const repos = new Repos({
    github,
    audit,
    config: {
      org: 'brightwire-ai',
      allowlist: ['fleet'],
      issueAllowlist: ['brightwire-ai/axle'],
      issueFrom: 'hub',
      hubSlug: 'hub',
    },
  });
  const hosted = new Set(['axle-maint', 'brightwire']);
  repos.spokeTenantExists = async (slug) => hosted.has(slug);

  // A customer edge naming a spoke hosted on this hub is refused before GitHub is asked.
  await assert.rejects(
    () => repos.spokeCreateComment({ number: 42, body: 'hi', slug: 'axle-maint', edge: 'pilot-a' }),
    (e) => e.status === 403 && /cannot write as that spoke/.test(e.message),
  );
  await assert.rejects(
    () => repos.spokeSetLabels({ number: 42, add: ['bug'], slug: 'brightwire', edge: 'pilot-b' }),
    (e) => e.status === 403 && /cannot write as that spoke/.test(e.message),
  );
  assert.equal(
    github.calls.some((c) => c.name === 'createIssueComment'),
    false,
  );

  // Even the edge's own id is refused when a spoke hosted on this hub has that slug.
  hosted.add('pilot-a');
  await assert.rejects(
    () => repos.spokeCreateComment({ number: 42, body: 'hi', slug: 'pilot-a', edge: 'pilot-a' }),
    (e) => e.status === 403 && /cannot write as that spoke/.test(e.message),
  );
  hosted.delete('pilot-a');

  // A spoke of the customer edge writes, and the verified edge is recorded.
  const posted = await repos.spokeCreateComment({
    number: 42,
    body: 'from shop',
    slug: 'shop',
    edge: 'pilot-a',
  });
  const row = audit.events.find(
    (e) => e.data?.op === 'spoke-comment' && e.data?.commentId === String(posted.id),
  );
  assert.equal(row.data.caller, 'shop');
  assert.equal(row.data.edge, 'pilot-a');

  // Another edge cannot edit or delete it, even under the same caller name.
  await assert.rejects(
    () => repos.spokeUpdateComment({ id: posted.id, body: 'x', slug: 'shop', edge: 'pilot-b' }),
    (e) => e.status === 403 && /this spoke created/.test(e.message),
  );
  await assert.rejects(
    () => repos.spokeDeleteComment({ id: posted.id, slug: 'shop', edge: 'pilot-b' }),
    (e) => e.status === 403 && /this spoke created/.test(e.message),
  );
  const edited = await repos.spokeUpdateComment({
    id: posted.id,
    body: 'edited',
    slug: 'shop',
    edge: 'pilot-a',
  });
  assert.equal(edited.id, posted.id);

  // A hub spoke's own comment (no edge) cannot be edited through a forwarded call.
  const own = await repos.spokeCreateComment({ number: 42, body: 'hub spoke', slug: 'axle-maint' });
  await assert.rejects(
    () => repos.spokeDeleteComment({ id: own.id, slug: 'axle-maint', edge: 'pilot-a' }),
    (e) => e.status === 403,
  );

  // Forwarded writes fail closed when the hub cannot check its spokes.
  const bare = new Repos({ github, audit: new FakeAudit(), config: repos.cfg });
  await assert.rejects(
    () => bare.spokeCreateComment({ number: 42, body: 'hi', slug: 'shop', edge: 'pilot-a' }),
    (e) => e.status === 503,
  );
});

test('spoke writes follow the closed platform issue visibility of the reads', async () => {
  const github = new IssueGitHub();
  github.getIssue = async (repo, number) => {
    github.record('getIssue', { repo, number });
    if (number === 8)
      return { number, state: 'closed', pullRequest: false, labels: ['from:hub'], url: 'u' };
    if (number === 9)
      return { number, state: 'closed', pullRequest: false, labels: ['from:acme'], url: 'u' };
    return { number, state: 'open', pullRequest: false, labels: [], url: 'u' };
  };
  github.createIssueComment = async (repo, number, body) => {
    github.record('createIssueComment', { repo, number, body });
    return { id: 9100, url: 'u' };
  };
  github.getRepoLabel = async (_repo, name) => (name === 'bug' ? { name: 'bug' } : null);
  github.addIssueLabels = async (_repo, _number, labels) => labels;
  const repos = new Repos({
    github,
    audit: new FakeAudit(),
    config: {
      org: 'brightwire-ai',
      allowlist: ['fleet'],
      issueAllowlist: ['brightwire-ai/axle'],
      issueFrom: 'hub',
      hubSlug: 'hub',
    },
  });
  const spokeIssue = new SpokeIssueFiling({
    repos,
    requests: { supportRows: async () => [], create: async () => ({}) },
    tenants: { mustExist: async (slug) => ({ slug }) },
    config: { repo: 'axle', dailyCap: 10 },
  });
  await assert.rejects(
    () => spokeIssue.createComment({ slug: 'acme', number: 8, body: 'no' }),
    (e) => e.status === 403,
  );
  await assert.rejects(
    () => spokeIssue.setLabels({ slug: 'acme', number: 8, add: ['bug'] }),
    (e) => e.status === 403,
  );
  assert.equal(
    github.calls.some((c) => c.name === 'createIssueComment'),
    false,
  );
  const ok = await spokeIssue.createComment({ slug: 'acme', number: 9, body: 'mine' });
  assert.equal(ok.id, 9100);
});
