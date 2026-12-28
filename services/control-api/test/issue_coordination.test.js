// Cross-deployment coordination on platform-repo issues: a filer may comment on its own
// issue, a second hub may not, and every edge caller is refused on close, reopen, relabel,
// assign, and edit. Comments are redacted, capped, and audited. The caller list defaults empty.

import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { buildRouter, createHandler } from '../src/app.js';
import { createAuthenticator, mintHubAgentToken, sha256Hex } from '../src/auth.js';
import { parseIssueCommentCallers } from '../src/platform-repos.js';
import { Repos } from '../src/repos.js';
import { scopesForRole } from '../src/scopes.js';
import { FakeAudit } from './fakes.js';

const AUDIT = 'Hub agent (Carlos) for Casey';
const TOKEN = `ghp_${'b'.repeat(36)}`;

function github() {
  const issues = {
    6: {
      number: 6,
      title: 'waiting on counsel',
      body: 'b',
      state: 'open',
      pullRequest: false,
      labels: ['bug', 'from:hub', 'affects:counsel'],
      author: 'a',
      url: 'u',
    },
    7: {
      number: 7,
      title: 'filed',
      body: 'b',
      state: 'open',
      pullRequest: false,
      labels: ['bug', 'from:acme', 'affects:hub'],
      author: 'a',
      url: 'https://github.com/brightwire-ai/axle/issues/7',
    },
    8: {
      number: 8,
      title: 'theirs',
      body: 'b',
      state: 'open',
      pullRequest: false,
      labels: ['bug', 'from:counsel'],
      author: 'a',
      url: 'u',
    },
    4: {
      number: 4,
      title: 'pr',
      body: 'b',
      state: 'open',
      pullRequest: true,
      labels: [],
      author: 'a',
      url: 'u',
    },
  };
  return {
    calls: [],
    appId: '4242',
    privateKeyPem: 'not-a-real-key',
    async ensureIssueLabel(repo, label) {
      this.calls.push({ name: 'ensureIssueLabel', repo, label });
    },
    async createIssue(repo, input) {
      this.calls.push({ name: 'createIssue', repo, ...input });
      return {
        number: 7,
        url: `https://github.com/${repo}/issues/7`,
        state: 'open',
        labels: input.labels,
      };
    },
    async getIssue(repo, number) {
      this.calls.push({ name: 'getIssue', repo, number: Number(number) });
      return (
        issues[Number(number)] || {
          number,
          title: 'open',
          body: 'b',
          state: 'open',
          pullRequest: false,
          labels: ['from:hub'],
          author: 'a',
          url: 'u',
        }
      );
    },
    async listIssues(repo, query) {
      this.calls.push({ name: 'listIssues', repo, ...query });
      return [
        issues[7],
        issues[8],
        {
          number: 4,
          title: 'pr',
          body: 'b',
          state: 'open',
          pullRequest: true,
          labels: [],
          author: 'a',
          url: 'u',
        },
      ];
    },
    async createIssueComment(repo, number, body) {
      this.calls.push({ name: 'createIssueComment', repo, number: Number(number), body });
      return { id: 90, url: `https://github.com/${repo}/issues/${number}#issuecomment-90` };
    },
  };
}

function hubRepos(extra = {}) {
  const githubClient = extra.github || github();
  const audit = extra.audit || new FakeAudit();
  const repos = new Repos({
    github: githubClient,
    audit,
    config: {
      org: 'brightwire-ai',
      allowlist: ['axle'],
      issueAllowlist: ['brightwire-ai/axle'],
      issueFrom: 'hub',
      hubSlug: 'hub',
      platformCallers: { 4242: 'acme', 99: 'counsel' },
      issueCommentCallers: ['acme', 'counsel', 'hub'],
      issueCommentDailyCap: 5,
      ...extra.config,
    },
  });
  return { repos, audit, github: githubClient };
}

const auditLine = { audit: AUDIT, for: 'Casey' };

test('comment caller list defaults empty and rejects a bad id', () => {
  assert.deepEqual(parseIssueCommentCallers(''), []);
  assert.deepEqual(parseIssueCommentCallers('hub, acme,acme'), ['hub', 'acme']);
  assert.throws(() => parseIssueCommentCallers('Not A Slug'), /caller id/);
});

test('issue comments are opt-out by default: known callers work, kill switch / opt-out / explicit allowlist / unknown callers refuse before GitHub', async () => {
  // Default config (empty issueCommentCallers, issueCommentEnabled default true):
  // hub and verified platformCallers edges may comment on their own from:/affects: issues.
  const { repos: defaultHub, github: defaultGh } = hubRepos({
    config: { issueCommentCallers: [] },
  });
  const ok = await defaultHub.issueComment({
    repo: 'axle',
    number: 7,
    body: 'hub reply by default',
    actor: 'hub-agent:carlos',
    audit: auditLine,
  });
  assert.equal(ok.id, 90);
  const edgeOk = await defaultHub.acceptDelegatedComment({
    repo: 'axle',
    number: 7,
    body: 'acme reply by default — hub admin (acme), via Axle MCP',
    caller: 'acme',
    actor: 'platform-edge:acme',
    edge: 'acme',
  });
  assert.equal(edgeOk.id, 90);
  assert.equal(defaultGh.calls.filter((c) => c.name === 'createIssueComment').length, 2);

  // Unknown caller is still refused fail-closed even when opt-out default is on.
  const { repos: unknownHub, github: unknownGh } = hubRepos({
    config: { issueCommentCallers: [], platformCallers: { 4242: 'acme' } },
  });
  await assert.rejects(
    () =>
      unknownHub.acceptDelegatedComment({
        repo: 'axle',
        number: 7,
        body: 'rogue edge',
        caller: 'stranger',
        actor: 'platform-edge:stranger',
        edge: 'stranger',
      }),
    (e) => e.status === 403 && /unknown deployment caller/.test(e.message),
  );
  assert.equal(
    unknownGh.calls.some((c) => c.name === 'createIssueComment' || c.name === 'getIssue'),
    false,
  );

  // Fleet kill switch (issueCommentEnabled: false) refuses every caller before GitHub.
  const { repos: killed, github: killedGh } = hubRepos({
    config: { issueCommentEnabled: false, issueCommentCallers: ['hub'] },
  });
  await assert.rejects(
    () =>
      killed.issueComment({
        repo: 'axle',
        number: 7,
        body: 'disabled globally',
        actor: 'hub-agent:carlos',
        audit: auditLine,
      }),
    (e) => e.status === 403 && /REPOS_ISSUE_COMMENT_ENABLED/.test(e.message),
  );
  assert.equal(
    killedGh.calls.some((c) => c.name === 'createIssueComment' || c.name === 'getIssue'),
    false,
  );

  // Per-caller opt-out refuses only opted-out callers before GitHub.
  const { repos: optedOut, github: optedOutGh } = hubRepos({
    config: { issueCommentCallers: [], issueCommentOptOut: ['hub'] },
  });
  await assert.rejects(
    () =>
      optedOut.issueComment({
        repo: 'axle',
        number: 7,
        body: 'opted out',
        actor: 'hub-agent:carlos',
        audit: auditLine,
      }),
    (e) => e.status === 403 && /REPOS_ISSUE_COMMENT_OPT_OUT/.test(e.message),
  );
  assert.equal(
    optedOutGh.calls.some((c) => c.name === 'createIssueComment' || c.name === 'getIssue'),
    false,
  );

  // Non-empty REPOS_ISSUE_COMMENT_CALLERS continues to act as an explicit allowlist.
  const { repos: narrowed, github: narrowedGh } = hubRepos({
    config: { issueCommentCallers: ['acme'] },
  });
  await assert.rejects(
    () =>
      narrowed.issueComment({
        repo: 'axle',
        number: 7,
        body: 'not in explicit allowlist',
        actor: 'hub-agent:carlos',
        audit: auditLine,
      }),
    (e) => e.status === 403 && /not listed in REPOS_ISSUE_COMMENT_CALLERS/.test(e.message),
  );
  assert.equal(
    narrowedGh.calls.some((c) => c.name === 'createIssueComment' || c.name === 'getIssue'),
    false,
  );
});

test('a listed caller may comment when the issue is labeled affects:<caller>', async () => {
  const { repos, github, audit } = hubRepos({
    config: { issueFrom: 'hub', issueCommentCallers: ['hub'], issueCommentDailyCap: 1 },
  });
  const posted = await repos.issueComment({
    repo: 'axle',
    number: 7,
    body: 'the platform will take this',
    actor: 'hub-agent:carlos',
    audit: auditLine,
  });
  assert.equal(posted.id, 90);
  const call = github.calls.find((c) => c.name === 'createIssueComment');
  assert.equal(call.number, 7);
  assert.equal(
    audit.events.filter((e) => e.data?.op === 'issue-comment').at(-1).data.caller,
    'hub',
  );
  await assert.rejects(
    () =>
      repos.issueComment({
        repo: 'axle',
        number: 7,
        body: 'again',
        actor: 'hub-agent:carlos',
        audit: auditLine,
      }),
    (e) => e.status === 429 && /cap 1/.test(e.message),
  );
  const other = hubRepos({ github, config: { issueFrom: 'hub', issueCommentCallers: ['hub'] } });
  await assert.rejects(
    () =>
      other.repos.issueComment({
        repo: 'axle',
        number: 8,
        body: 'not our label',
        actor: 'hub-agent:carlos',
        audit: auditLine,
      }),
    (e) =>
      e.status === 403 &&
      /affects:hub/.test(e.message) &&
      /from:hub/.test(e.message) &&
      /read-only/.test(e.message),
  );
  assert.equal(github.calls.filter((c) => c.name === 'createIssueComment').length, 1);
});

test('the filer comments on its own issue; a second hub is read-only', async () => {
  const { repos, audit, github } = hubRepos({
    config: { issueFrom: 'acme', issueCommentCallers: ['acme', 'counsel'] },
  });
  const posted = await repos.issueComment({
    repo: 'axle',
    number: 7,
    body: `adopted ${TOKEN}`,
    actor: 'hub-agent:carlos',
    audit: auditLine,
  });
  assert.equal(posted.id, 90);
  assert.equal(posted.redactions, 1);
  const call = github.calls.find((c) => c.name === 'createIssueComment');
  assert.equal(call.number, 7);
  assert.equal(String(call.body).includes(TOKEN), false);
  assert.match(call.body, /\[redacted:github-token\]/);
  assert.match(call.body, /via Axle MCP/);
  const row = audit.events
    .filter((e) => e.event === 'repo.write' && e.data.op === 'issue-comment')
    .at(-1);
  assert.equal(row.data.caller, 'acme');
  assert.equal(JSON.stringify(row.data).includes(TOKEN), false);
  assert.equal(row.data.body, undefined);

  const other = hubRepos({
    github,
    audit,
    config: { issueFrom: 'counsel', issueCommentCallers: ['acme', 'counsel'] },
  });
  const before = github.calls.filter((c) => c.name === 'createIssueComment').length;
  await assert.rejects(
    () =>
      other.repos.issueComment({
        repo: 'axle',
        number: 7,
        body: 'we are blocked too',
        actor: 'hub-agent:main',
        audit: auditLine,
      }),
    (e) => e.status === 403 && /read-only/.test(e.message) && /from:counsel/.test(e.message),
  );
  assert.equal(github.calls.filter((c) => c.name === 'createIssueComment').length, before);
});

test('the filer is refused on close, reopen, relabel, assign, and edit', async () => {
  const { repos, github } = hubRepos({
    config: { issueFrom: 'acme', issueCommentCallers: ['acme'] },
  });
  for (const action of ['close', 'reopen', 'relabel', 'assign', 'edit']) {
    await assert.rejects(
      () =>
        repos.issueCoordination({
          repo: 'axle',
          number: 7,
          body: 'please',
          action,
          actor: 'hub-agent:carlos',
          audit: auditLine,
        }),
      (e) =>
        e.status === 403 &&
        new RegExp(action).test(e.message) &&
        /person or the product agent/.test(e.message),
    );
  }
  assert.equal(
    github.calls.some((c) => c.name === 'createIssueComment' || c.name === 'getIssue'),
    false,
  );
});

test('comment cap and private-key refusal', async () => {
  const { repos, github } = hubRepos({
    config: { issueFrom: 'acme', issueCommentCallers: ['acme'], issueCommentDailyCap: 1 },
  });
  await repos.issueComment({
    repo: 'axle',
    number: 7,
    body: 'first',
    actor: 'hub-agent:carlos',
    audit: auditLine,
  });
  await assert.rejects(
    () =>
      repos.issueComment({
        repo: 'axle',
        number: 7,
        body: 'second',
        actor: 'hub-agent:carlos',
        audit: auditLine,
      }),
    (e) => e.status === 429 && /cap 1/.test(e.message),
  );
  assert.equal(github.calls.filter((c) => c.name === 'createIssueComment').length, 1);
  const fresh = hubRepos({ config: { issueFrom: 'acme', issueCommentCallers: ['acme'] } });
  await assert.rejects(
    () =>
      fresh.repos.issueComment({
        repo: 'axle',
        number: 7,
        body: '-----BEGIN RSA PRIVATE KEY-----\nabc\n-----END RSA PRIVATE KEY-----',
        actor: 'hub-agent:carlos',
        audit: auditLine,
      }),
    (e) => e.status === 400 && /private key/.test(e.message),
  );
  assert.equal(
    fresh.github.calls.some((c) => c.name === 'createIssueComment'),
    false,
  );
});

test('affects is applied for a known caller and refused otherwise', async () => {
  const { repos, github } = hubRepos();
  const filed = await repos.createIssue({
    repo: 'axle',
    title: 'waiting',
    body: 'blocked on the platform hub',
    affects: 'acme',
    labels: ['bug'],
    actor: 'hub-agent:carlos',
    audit: auditLine,
  });
  assert.deepEqual(filed.labels, ['bug', 'from:hub', 'affects:acme']);
  await assert.rejects(
    () =>
      repos.createIssue({
        repo: 'axle',
        title: 't',
        body: 'b',
        affects: 'stranger',
        actor: 'hub-agent:carlos',
        audit: auditLine,
      }),
    (e) => e.status === 400 && /not a known deployment/.test(e.message),
  );
  await assert.rejects(
    () =>
      repos.createIssue({
        repo: 'axle',
        title: 't',
        body: 'b',
        labels: ['affects:acme'],
        actor: 'hub-agent:carlos',
        audit: auditLine,
      }),
    (e) => e.status === 400 && /applied by the platform/.test(e.message),
  );
  assert.equal(github.calls.filter((c) => c.name === 'createIssue').length, 1);
});

test('repos_issues filters by from and affects without changing an unfiltered list', async () => {
  const { repos, github } = hubRepos();
  const all = await repos.issues({ repo: 'axle', actor: 'hub-agent:carlos' });
  assert.deepEqual(
    all.issues.map((issue) => issue.number),
    [7, 8, 4],
  );
  const filed = await repos.issues({ repo: 'axle', from: 'acme', actor: 'hub-agent:carlos' });
  assert.deepEqual(
    filed.issues.map((issue) => issue.number),
    [7],
  );
  const waiting = await repos.issues({ repo: 'axle', affects: 'hub', actor: 'hub-agent:carlos' });
  assert.deepEqual(
    waiting.issues.map((issue) => issue.number),
    [7],
  );
  const labels = github.calls.filter((c) => c.name === 'listIssues').map((c) => c.labels);
  assert.deepEqual(labels[0], []);
  assert.deepEqual(labels[1], ['from:acme']);
  assert.deepEqual(labels[2], ['affects:hub']);
});

test('a customer edge forwards the comment and the hub posts, redacts, and refuses the other edge', async () => {
  const hubGitHub = github();
  const hubAudit = new FakeAudit();
  const hub = new Repos({
    github: hubGitHub,
    audit: hubAudit,
    config: {
      org: 'brightwire-ai',
      allowlist: ['axle'],
      issueAllowlist: ['brightwire-ai/axle'],
      issueFrom: 'hub',
      hubSlug: 'hub',
      platformCallers: { 4242: 'acme', 99: 'counsel' },
      issueCommentCallers: ['acme'],
    },
  });
  const edgeAudit = new FakeAudit();
  const forwarded = [];
  const edge = new Repos({
    github: { appId: '4242', privateKeyPem: 'edge-key', calls: [] },
    audit: edgeAudit,
    platformHub: {
      enabled: true,
      async comment(number, body) {
        forwarded.push({ number, body });
        return hub.acceptDelegatedComment({
          ...body,
          number,
          actor: 'platform-edge:acme',
          edge: 'acme',
        });
      },
    },
    config: {
      org: 'acme-energy',
      allowlist: ['fleet'],
      issueAllowlist: ['brightwire-ai/axle'],
      issueFrom: 'acme',
      hubSlug: 'acme',
      issueCommentCallers: [],
    },
  });
  const posted = await edge.issueComment({
    repo: 'axle',
    number: 7,
    body: `result ${TOKEN}`,
    actor: 'hub-agent:carlos',
    audit: auditLine,
  });
  assert.equal(posted.number, 7);
  assert.equal(forwarded[0].body.caller, 'acme');
  assert.equal(String(forwarded[0].body.body).includes(TOKEN), false);
  const edgeRow = edgeAudit.events.find((e) => e.data?.op === 'issue-comment');
  const hubRow = hubAudit.events.find((e) => e.data?.op === 'issue-comment');
  assert.equal(edgeRow.data.via, 'platform-hub');
  assert.equal(hubRow.data.via, 'platform-edge');
  assert.equal(hubRow.data.caller, 'acme');
  assert.equal(JSON.stringify(hubRow.data).includes(TOKEN), false);
  assert.equal(hubGitHub.calls.filter((c) => c.name === 'createIssueComment').length, 1);
  await assert.rejects(
    () =>
      hub.acceptDelegatedComment({
        repo: 'axle',
        number: 7,
        body: 'not our issue',
        caller: 'counsel',
        actor: 'platform-edge:counsel',
        edge: 'counsel',
      }),
    (e) => e.status === 403 && /not listed/.test(e.message),
  );
  const listedOther = new Repos({
    github: hubGitHub,
    audit: new FakeAudit(),
    config: {
      org: 'brightwire-ai',
      allowlist: ['axle'],
      issueAllowlist: ['brightwire-ai/axle'],
      issueFrom: 'hub',
      hubSlug: 'hub',
      issueCommentCallers: ['acme', 'counsel'],
    },
  });
  const comments = hubGitHub.calls.filter((c) => c.name === 'createIssueComment').length;
  await assert.rejects(
    () =>
      listedOther.acceptDelegatedComment({
        repo: 'axle',
        number: 7,
        body: 'still not ours',
        caller: 'counsel',
        actor: 'platform-edge:counsel',
        edge: 'counsel',
      }),
    (e) => e.status === 403 && /read-only/.test(e.message),
  );
  assert.equal(hubGitHub.calls.filter((c) => c.name === 'createIssueComment').length, comments);
  const affects = new Repos({
    github: hubGitHub,
    audit: new FakeAudit(),
    config: {
      org: 'brightwire-ai',
      allowlist: ['axle'],
      issueAllowlist: ['brightwire-ai/axle'],
      issueFrom: 'hub',
      hubSlug: 'hub',
      issueCommentCallers: ['counsel', 'acme'],
    },
  });
  const affected = await affects.acceptDelegatedComment({
    repo: 'axle',
    number: 6,
    body: 'we are the affects target',
    caller: 'counsel',
    actor: 'platform-edge:counsel',
    edge: 'counsel',
  });
  assert.equal(affected.number, 6);
  const commentsAfterAffects = hubGitHub.calls.filter(
    (c) => c.name === 'createIssueComment',
  ).length;
  await assert.rejects(
    () =>
      affects.acceptDelegatedComment({
        repo: 'axle',
        number: 6,
        body: 'not the affects target',
        caller: 'acme',
        actor: 'platform-edge:acme',
        edge: 'acme',
      }),
    (e) => e.status === 403 && /read-only/.test(e.message) && /affects:acme/.test(e.message),
  );
  assert.equal(
    hubGitHub.calls.filter((c) => c.name === 'createIssueComment').length,
    commentsAfterAffects,
  );
  await assert.rejects(
    () =>
      hub.acceptDelegatedComment({
        repo: 'axle',
        number: 7,
        body: 'spoof',
        caller: 'counsel',
        actor: 'platform-edge:acme',
        edge: 'acme',
      }),
    (e) => e.status === 403 && /verified platform edge/.test(e.message),
  );
});

test('the general-allowlist comment route does not gain the from: check', async () => {
  const { repos, github } = hubRepos({ config: { issueCommentCallers: [] } });
  const out = await repos.comment({
    repo: 'axle',
    number: 8,
    body: 'allowlist note',
    actor: 'hub-agent:carlos',
    audit: auditLine,
  });
  assert.equal(out.id, 90);
  assert.equal(
    github.calls.some((c) => c.name === 'getIssue'),
    false,
  );
});

test('coordination route: filer comment, second action refused, tenant refused', async () => {
  const { repos, audit, github } = hubRepos({
    config: { issueFrom: 'hub', issueCommentCallers: ['hub'] },
  });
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
  const server = createServer(
    createHandler({
      router: buildRouter({
        tenants: {},
        directives: {},
        telemetry: {},
        requests: null,
        tokens: {},
        audit,
        breakglass: {},
        repos,
        hubSlug: 'hub',
      }),
      authenticator: createAuthenticator({
        hubToken: HUB,
        lookupTenantToken: async (h) => rows[h] || null,
      }),
      readiness: async () => true,
    }),
  );
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = (body, token = carlos.token, extra = { 'x-axle-hub-agent-audit': AUDIT }) =>
    fetch(`${base}/api/repos/axle/issues/11/coordination`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', ...extra },
      body: JSON.stringify(body),
    });
  try {
    const tenant = await post({ body: 'no' }, tenantToken, {});
    assert.equal(tenant.status, 403);
    const closed = await post({ body: 'please close', action: 'close' });
    assert.equal(closed.status, 403);
    assert.match((await closed.json()).error, /cannot close/);
    const commented = await post({ body: 'adopted on the platform hub' });
    assert.equal(commented.status, 201);
    const body = await commented.json();
    assert.equal(body.number, 11);
    assert.equal(github.calls.filter((c) => c.name === 'createIssueComment').length, 1);
    const listed = await fetch(`${base}/api/repos/axle/issues?from=acme`, {
      headers: { authorization: `Bearer ${carlos.token}` },
    });
    assert.equal(listed.status, 200);
    const page = await listed.json();
    assert.deepEqual(
      page.issues.map((issue) => issue.number),
      [7],
    );
  } finally {
    server.close();
  }
});

test('repos.issueComments and repos.issueEvents redact, enforce closed ownership, and delegate on a customer edge', async () => {
  const commentsByIssue = {
    11: [
      {
        id: 101,
        author: 'maintainer',
        body: `status update with leaked token ${TOKEN}`,
        createdAt: '2026-11-20T12:00:00.000Z',
        updatedAt: '2026-11-20T12:00:00.000Z',
        url: 'https://github.com/brightwire-ai/axle/issues/11#issuecomment-101',
      },
    ],
    22: [
      {
        id: 201,
        author: 'maintainer',
        body: 'closed for affects caller',
        createdAt: '2026-11-20T12:00:00.000Z',
        updatedAt: '2026-11-20T12:00:00.000Z',
        url: 'https://github.com/brightwire-ai/axle/issues/22#issuecomment-201',
      },
    ],
  };
  const eventsByIssue = {
    11: [{ id: 1, event: 'labeled', createdAt: '2026-11-20T11:00:00.000Z', label: 'bug' }],
    22: [{ id: 2, event: 'closed', createdAt: '2026-11-20T13:00:00.000Z', label: null }],
  };
  const issues = {
    11: {
      number: 11,
      title: 'open issue',
      body: '',
      state: 'open',
      pullRequest: false,
      labels: ['bug', 'from:acme'],
    },
    22: {
      number: 22,
      title: 'closed affects issue',
      body: '',
      state: 'closed',
      pullRequest: false,
      labels: ['bug', 'from:hub', 'affects:acme'],
    },
    33: {
      number: 33,
      title: 'closed unrelated issue',
      body: '',
      state: 'closed',
      pullRequest: false,
      labels: ['bug', 'from:other'],
    },
  };
  const hubGithub = {
    enabled: true,
    async getIssue(_repo, number) {
      return issues[number];
    },
    async listIssueComments(_repo, number) {
      return commentsByIssue[number] || [];
    },
    async listIssueEvents(_repo, number) {
      return eventsByIssue[number] || [];
    },
  };

  const hubRepos = new Repos({
    github: hubGithub,
    audit: new FakeAudit(),
    config: {
      org: 'brightwire-ai',
      allowlist: [],
      issueAllowlist: ['brightwire-ai/axle'],
      issueFrom: 'hub',
      issueCommentCallers: ['acme'],
      platformCallers: { 12345: 'acme' },
    },
  });

  // Closed issue owned via affects:acme is readable; unrelated closed issue is 403.
  const closedOk = await hubRepos.issueComments({
    repo: 'brightwire-ai/axle',
    number: 22,
    actor: 'platform-edge:acme',
    owner: 'acme',
    forcePlatform: true,
  });
  assert.equal(closedOk.count, 1);
  assert.equal(closedOk.comments[0].id, 201);
  await assert.rejects(
    () =>
      hubRepos.issueComments({
        repo: 'brightwire-ai/axle',
        number: 33,
        actor: 'platform-edge:acme',
        owner: 'acme',
        forcePlatform: true,
      }),
    (err) => err.status === 403 && /closed platform issue/.test(err.message),
  );

  // Customer edge delegates both comments and events through platformHub.
  const delegatedCalls = [];
  const edgeRepos = new Repos({
    github: github(),
    audit: new FakeAudit(),
    platformHub: {
      enabled: true,
      async issueComments(number, query) {
        delegatedCalls.push({ op: 'issueComments', number, query });
        return hubRepos.issueComments({
          repo: query.repo,
          number,
          page: query.page,
          perPage: query.per_page,
          actor: 'platform-edge:acme',
          owner: query.owner,
          forcePlatform: true,
        });
      },
      async issueEvents(number, query) {
        delegatedCalls.push({ op: 'issueEvents', number, query });
        return hubRepos.issueEvents({
          repo: query.repo,
          number,
          page: query.page,
          perPage: query.per_page,
          actor: 'platform-edge:acme',
          owner: query.owner,
          forcePlatform: true,
        });
      },
    },
    config: {
      org: 'acme-org',
      allowlist: ['acme-org/acme-fleet'],
      issueAllowlist: ['brightwire-ai/axle'],
      issueFrom: 'acme',
    },
  });

  const comments = await edgeRepos.issueComments({
    repo: 'axle',
    number: 11,
    actor: 'hub-agent:main',
  });
  assert.equal(comments.count, 1);
  assert.equal(comments.redactions > 0, true, 'secret token in comment must be redacted');
  assert.equal(comments.comments[0].body.includes(TOKEN), false);
  const events = await edgeRepos.issueEvents({
    repo: 'axle',
    number: 11,
    actor: 'control-api:issue-follow',
  });
  assert.equal(events.count, 1);
  assert.equal(events.events[0].event, 'labeled');
  assert.deepEqual(
    delegatedCalls.map((c) => c.op),
    ['issueComments', 'issueEvents'],
  );
});
