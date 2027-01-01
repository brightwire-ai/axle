import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { createServer } from 'node:http';
import test from 'node:test';
import { buildRouter, createHandler } from '../src/app.js';
import { createAuthenticator } from '../src/auth.js';
import { appJwt } from '../src/github.js';
import { buildIssueWatchWake, IssueWatcher, MemIssueWatchStore } from '../src/issue-watch.js';
import { Repos } from '../src/repos.js';
import { FakeAudit } from './fakes.js';

const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const PEM = privateKey.export({ type: 'pkcs8', format: 'pem' });

function makeDirectives() {
  const created = [];
  return {
    created,
    async listByTicket(slug, ticket) {
      return created.filter((d) => d.slug === slug && d.ticket === ticket);
    },
    async create(slug, spec) {
      const row = { id: `dir-${created.length + 1}`, slug, status: 'queued', ...spec };
      created.push(row);
      return row;
    },
  };
}

function githubFake() {
  return {
    appId: '4242',
    privateKeyPem: PEM,
    async ensureIssueLabel() {},
    async createIssue(repo, input) {
      return {
        number: 44,
        url: `https://github.com/${repo}/issues/44`,
        labels: input.labels,
        state: 'open',
      };
    },
    async getIssue(_repo, number) {
      return {
        number,
        title: 't',
        body: 'b',
        state: 'open',
        pullRequest: false,
        labels: ['from:edge'],
        author: 'a',
        url: 'u',
      };
    },
    async listIssueComments() {
      return [{ id: 12, body: 'please confirm the retry window', user: 'maintainer' }];
    },
  };
}

test('delegated filing is recorded on the webhook hub and the hub does not dispatch to the edge', async () => {
  const store = new MemIssueWatchStore();
  const directives = makeDirectives();
  const watcher = new IssueWatcher({
    store,
    repos: {
      enabled: true,
      cfg: { issueFrom: 'hub', issueAllowlist: ['example-org/platform'] },
      async issue() {
        return { number: 44, state: 'open', labels: ['from:edge'] };
      },
      async issueComments() {
        return {
          comments: [{ id: 12, body: 'please confirm the retry window' }],
        };
      },
    },
    directives,
    hubSlug: 'hub',
    spokeTenantExists: async (slug) => slug === 'spoke-a',
    platformEdgeCallers: ['spoke-a'],
    config: { enabled: true },
  });

  const recorded = await watcher.recordFiled({
    repo: 'example-org/platform',
    number: 44,
    principal: { kind: 'tenant', persona: 'main', slug: 'spoke-a' },
    gatewaySlug: 'spoke-a',
    session: 'agent:main:chat:filing-1',
  });
  assert.equal(recorded.creatorPersona, 'main');
  assert.equal(recorded.gatewaySlug, 'spoke-a');
  assert.equal(recorded.filingSession, 'agent:main:chat:filing-1');

  const check = await watcher.checkIssue('example-org/platform', 44);
  assert.equal(check.woke, false);
  assert.equal(directives.created.length, 0);
});

test('a production hub watcher does not dispatch to a customer edge whose tenant exists', async () => {
  const store = new MemIssueWatchStore();
  const directives = makeDirectives();
  const repos = new Repos({
    github: githubFake(),
    audit: new FakeAudit(),
    config: {
      org: 'example-org',
      allowlist: ['platform'],
      issueAllowlist: ['example-org/platform'],
      issueFrom: 'hub',
      hubSlug: 'hub',
      platformCallers: { 1001: 'edge' },
    },
  });
  repos.issue = async () => ({ number: 21, state: 'open', labels: ['from:edge'] });
  repos.issueComments = async () => ({ comments: [{ id: 4, body: 'please confirm' }] });
  const watcher = new IssueWatcher({
    store,
    repos,
    directives,
    hubSlug: 'hub',
    spokeTenantExists: async (slug) => slug === 'edge',
    platformEdgeCallers: Object.values(repos.cfg.platformCallers || {}),
    config: { enabled: true },
  });
  await watcher.recordFiled({
    repo: 'example-org/platform',
    number: 21,
    principal: { kind: 'hub-agent', persona: 'main' },
    gatewaySlug: 'edge',
    session: 'agent:main:chat:filing-21',
  });
  const check = await watcher.checkIssue('example-org/platform', 21);
  assert.equal(check.woke, false);
  assert.equal(directives.created.length, 0);
});

test('a customer edge watcher wakes the filing session locally', async () => {
  const store = new MemIssueWatchStore();
  const directives = makeDirectives();
  const watcher = new IssueWatcher({
    store,
    repos: {
      enabled: true,
      cfg: { issueFrom: 'edge', issueAllowlist: ['example-org/platform'] },
      async issue() {
        return { number: 44, state: 'open', labels: ['from:edge'] };
      },
      async issueComments() {
        return { comments: [{ id: 12, body: 'please confirm the retry window' }] };
      },
    },
    directives,
    hubSlug: 'edge',
    spokeTenantExists: async () => false,
    config: { enabled: true },
  });
  await watcher.recordFiled({
    repo: 'example-org/platform',
    number: 44,
    principal: { kind: 'hub-agent', persona: 'main' },
    gatewaySlug: 'edge',
    session: 'agent:main:chat:filing-1',
  });
  const check = await watcher.checkIssue('example-org/platform', 44);
  assert.equal(check.woke, true);
  assert.equal(directives.created.length, 1);
  assert.equal(directives.created[0].slug, 'edge');
  assert.equal(directives.created[0].params.agent, 'main');
  assert.equal(directives.created[0].params.sessionKey, 'agent:main:chat:filing-1');
});

test('wake falls back to the per-issue session when no filing session was stored', () => {
  const built = buildIssueWatchWake(
    {
      repo: 'example-org/platform',
      issueNumber: 9,
      creatorKind: 'hub-agent',
      creatorPersona: 'main',
    },
    { state: 'open', reason: 'comment', action: 'comment', external: [] },
  );
  assert.equal(built.params.sessionKey, 'agent:main:issue:9');
});

test('invalid or unbound personas fall back to triage, including existing spoke rows', () => {
  const decision = { state: 'open', reason: 'comment', action: 'comment', external: [] };
  const invalid = buildIssueWatchWake(
    {
      repo: 'example-org/platform',
      issueNumber: 3,
      creatorKind: 'hub-agent',
      creatorPersona: 'Not A Seat',
      gatewaySlug: 'hub',
    },
    decision,
  );
  assert.equal(invalid.params.agent, 'sonya-support');

  const legacySpoke = buildIssueWatchWake(
    {
      repo: 'example-org/platform',
      issueNumber: 4,
      creatorKind: 'spoke',
      creatorPersona: 'main',
      gatewaySlug: '',
    },
    decision,
  );
  assert.equal(legacySpoke.params.agent, 'sonya-support');

  const boundSpoke = buildIssueWatchWake(
    {
      repo: 'example-org/platform',
      issueNumber: 5,
      creatorKind: 'spoke',
      creatorPersona: 'main',
      gatewaySlug: 'spoke-a',
    },
    decision,
  );
  assert.equal(boundSpoke.params.agent, 'main');
});

test('a remote customer-edge gateway is not dispatched on the platform hub', async () => {
  const store = new MemIssueWatchStore();
  const directives = makeDirectives();
  const watcher = new IssueWatcher({
    store,
    repos: {
      enabled: true,
      cfg: { issueFrom: 'hub', issueAllowlist: ['example-org/platform'] },
      async issue() {
        return { number: 8, state: 'open', labels: ['from:edge'] };
      },
      async issueComments() {
        return { comments: [{ id: 3, body: 'status?' }] };
      },
    },
    directives,
    hubSlug: 'hub',
    spokeTenantExists: async () => false,
    config: { enabled: true },
  });
  await watcher.recordFiled({
    repo: 'example-org/platform',
    number: 8,
    principal: { kind: 'hub-agent', persona: 'main' },
    gatewaySlug: 'edge',
    session: 'agent:main:chat:filing-8',
  });
  const check = await watcher.checkIssue('example-org/platform', 8);
  assert.equal(check.woke, false);
  assert.equal(directives.created.length, 0);
});

test('delegated platform-repos filing ignores body gateway, persona, and session', async () => {
  const github = githubFake();
  const audit = new FakeAudit();
  const store = new MemIssueWatchStore();
  const directives = makeDirectives();
  const repos = new Repos({
    github,
    audit,
    config: {
      org: 'example-org',
      allowlist: ['platform'],
      issueAllowlist: ['example-org/platform'],
      issueFrom: 'hub',
      hubSlug: 'hub',
    },
  });
  const watcher = new IssueWatcher({
    store,
    repos,
    directives,
    hubSlug: 'hub',
    spokeTenantExists: async () => false,
    config: { enabled: true },
  });
  const edge = {
    kind: 'platform-edge',
    appId: '4242',
    caller: 'edge',
    slug: null,
    role: '',
    persona: '',
    scopes: [],
  };
  const authenticator = createAuthenticator({
    hubToken: 'H'.repeat(48),
    lookupTenantToken: async () => null,
    verifyPlatformEdge: async () => edge,
  });
  const server = createServer(
    createHandler({
      router: buildRouter({
        tenants: {},
        directives,
        telemetry: {},
        requests: null,
        tokens: {},
        audit,
        breakglass: {},
        repos,
        hubSlug: 'hub',
        issueWatcher: watcher,
      }),
      authenticator,
      readiness: async () => true,
    }),
  );
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const jwt = appJwt({ appId: '4242', privateKeyPem: PEM, now: () => Date.now() });
  try {
    const filed = await fetch(`${base}/api/platform-repos/issues`, {
      method: 'POST',
      headers: { authorization: `Bearer ${jwt}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        repo: 'platform',
        title: 't',
        body: 'b',
        labels: ['from:edge'],
        caller: 'edge',
        gatewaySlug: 'hub',
        persona: 'main',
        session: 'agent:main:chat:stolen',
      }),
    });
    assert.equal(filed.status, 201);
    const watch = await store.getByIssue('example-org/platform', 44);
    assert.equal(watch, null);
    const check = await watcher.checkIssue('example-org/platform', 44);
    assert.equal(check.woke, false);
    assert.equal(directives.created.length, 0);
  } finally {
    server.close();
  }
});
