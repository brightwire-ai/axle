// MCP issue and comment footers name the deployment, not the signed-in person.
// An email-only principal still leaves the full address on the audit row.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ConfigError, loadConfig } from '../src/config.js';
import { Repos } from '../src/repos.js';
import { FakeAudit } from './fakes.js';

const EMAIL = 'operator@example.test';
const LOCAL = 'operator';

const principal = {
  kind: 'human',
  role: 'hub-admin',
  binding: 'hub',
  email: EMAIL,
};

function leaksIdentity(text) {
  const folded = String(text || '').toLowerCase();
  if (folded.includes('@') || folded.includes(EMAIL)) return true;
  const tokens = folded.split(/[^a-z0-9._+-]+/).filter(Boolean);
  return tokens.includes(LOCAL);
}

class FooterGitHub {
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
      number: 41,
      url: `https://github.com/${repo}/issues/41`,
      state: 'open',
      labels: input.labels,
    };
  }
  async addIssueLabels(repo, number, labels) {
    this.record('addIssueLabels', { repo, number, labels });
    return labels;
  }
  async getIssue(repo, number) {
    this.record('getIssue', { repo, number: Number(number) });
    return {
      number: Number(number),
      pullRequest: false,
      labels: ['bug', 'from:hub', 'from:pilot'],
      state: 'open',
    };
  }
  async createIssueComment(repo, number, body) {
    this.record('createIssueComment', { repo, number: Number(number), body });
    return { id: 9, url: `https://github.com/${repo}/issues/${number}#issuecomment-9` };
  }
}

class FooterHub {
  constructor() {
    this.calls = [];
    this.enabled = true;
  }
  async createIssue(body) {
    this.calls.push({ name: 'createIssue', ...body });
    return {
      repo: body.repo,
      number: 41,
      url: `https://github.com/${body.repo}/issues/41`,
      labels: body.labels,
      state: 'open',
    };
  }
  async comment(number, body) {
    this.calls.push({ name: 'comment', number, ...body });
    return { id: 9, url: 'https://example.test/comment/9', number };
  }
}

function build(extra = {}) {
  const audit = new FakeAudit();
  const github = new FooterGitHub();
  const platformHub = extra.platformHub === undefined ? null : extra.platformHub;
  const repos = new Repos({
    github,
    audit,
    platformHub,
    config: {
      org: 'example-org',
      allowlist: ['axle'],
      issueAllowlist: ['axle'],
      hubSlug: 'hub',
      issueFrom: 'hub',
      issueCommentCallers: ['hub'],
      ...extra.config,
    },
  });
  return { repos, audit, github, platformHub };
}

function auditRow(audit, op) {
  return audit.events.filter((e) => e.event === 'repo.write' && e.data?.op === op).at(-1);
}

test('email-only principal: hub issue, status comment, and triage comment omit the mailbox', async () => {
  const { repos, audit, github } = build();
  const ctx = repos.writeContext(principal);
  assert.equal(ctx.for, EMAIL);
  assert.match(ctx.audit, /operator@example\.test/);

  await repos.createIssue({
    repo: 'axle',
    title: 'status',
    body: 'status update',
    actor: `human:${EMAIL} via mcp`,
    audit: ctx,
  });
  const issue = github.calls.find((c) => c.name === 'createIssue');
  assert.equal(leaksIdentity(issue.body), false, issue.body);
  assert.match(issue.body, /— hub admin \(hub\), via Axle MCP/);
  const filed = auditRow(audit, 'issue-create');
  assert.equal(filed.data.for, EMAIL);
  assert.match(filed.data.audit, /operator@example\.test/);

  await repos.issueComment({
    repo: 'axle',
    number: 41,
    body: 'status update',
    actor: `human:${EMAIL} via mcp`,
    audit: ctx,
  });
  const note = github.calls.find((c) => c.name === 'createIssueComment');
  assert.equal(leaksIdentity(note.body), false, note.body);
  assert.match(note.body, /— hub admin \(hub\), via Axle MCP/);
  const commented = auditRow(audit, 'issue-comment');
  assert.equal(commented.data.for, EMAIL);
  assert.match(commented.data.audit, /operator@example\.test/);

  await repos.comment({
    repo: 'axle',
    number: 41,
    body: 'status update',
    actor: `human:${EMAIL} via mcp`,
    audit: ctx,
  });
  const triage = github.calls.filter((c) => c.name === 'createIssueComment').at(-1);
  assert.equal(leaksIdentity(triage.body), false, triage.body);
  assert.match(triage.body, /— hub admin \(hub\), via Axle MCP/);
  const general = auditRow(audit, 'comment');
  assert.equal(general.data.for, EMAIL);
  assert.match(general.data.audit, /operator@example\.test/);
});

test('email-only principal: a customer edge forwards a footer with no mailbox', async () => {
  const platformHub = new FooterHub();
  const { repos, audit } = build({
    platformHub,
    config: {
      org: 'pilot-org',
      allowlist: ['fleet'],
      issueAllowlist: ['example-org/axle'],
      issueFrom: 'pilot',
      hubSlug: 'pilot',
      issueCommentCallers: [],
    },
  });
  const ctx = repos.writeContext(principal);
  await repos.createIssue({
    repo: 'axle',
    title: 'status',
    body: 'status update',
    actor: `human:${EMAIL} via mcp`,
    audit: ctx,
  });
  const forwarded = platformHub.calls.find((c) => c.name === 'createIssue');
  assert.equal(leaksIdentity(forwarded.body), false, forwarded.body);
  assert.match(forwarded.body, /— hub admin \(pilot\), via Axle MCP/);
  const filed = auditRow(audit, 'issue-create');
  assert.equal(filed.data.for, EMAIL);
  assert.match(filed.data.audit, /operator@example\.test/);

  await repos.issueComment({
    repo: 'axle',
    number: 41,
    body: 'status update',
    actor: `human:${EMAIL} via mcp`,
    audit: ctx,
  });
  const note = platformHub.calls.find((c) => c.name === 'comment');
  assert.equal(leaksIdentity(note.body), false, note.body);
  assert.match(note.body, /— hub admin \(pilot\), via Axle MCP/);
  const commented = auditRow(audit, 'issue-comment');
  assert.equal(commented.data.for, EMAIL);
  assert.match(commented.data.audit, /operator@example\.test/);
});

test('a configured handle is posted; an email or its local part is not', async () => {
  const named = build({
    config: { issueFrom: 'pilot', publicHandle: 'desk', issueCommentCallers: ['pilot'] },
  });
  const ctx = named.repos.writeContext(principal);
  const prepared = named.repos.prepareIssueComment('status update', ctx);
  assert.match(prepared.text, /— desk \(pilot\), via Axle MCP/);
  assert.equal(leaksIdentity(prepared.text), false, prepared.text);

  for (const publicHandle of [EMAIL, LOCAL, 'ops@example.test']) {
    const repos = build({
      config: { issueFrom: 'pilot', publicHandle, issueCommentCallers: ['pilot'] },
    }).repos;
    const text = repos.prepareIssueComment('status update', repos.writeContext(principal)).text;
    assert.equal(leaksIdentity(text), false, text);
    assert.match(text, /— hub admin \(pilot\), via Axle MCP/);
  }
});

test('the platform hub rewrites a delegated footer that still carries an email', async () => {
  const { repos, github } = build({
    config: {
      org: 'example-org',
      issueAllowlist: ['example-org/axle'],
      issueFrom: 'hub',
      issueCommentCallers: ['pilot'],
    },
  });
  const leaked = `status update\n\n— ${EMAIL} (hub admin), via Axle MCP`;
  await repos.acceptDelegatedIssue({
    repo: 'axle',
    title: 'status',
    body: leaked,
    labels: ['from:pilot'],
    caller: 'pilot',
    actor: 'platform-edge:pilot',
    edge: 'pilot',
  });
  const issue = github.calls.find((c) => c.name === 'createIssue');
  assert.equal(leaksIdentity(issue.body), false, issue.body);
  assert.match(issue.body, /— hub admin \(pilot\), via Axle MCP/);

  await repos.acceptDelegatedComment({
    repo: 'axle',
    number: 41,
    body: leaked,
    caller: 'pilot',
    actor: 'platform-edge:pilot',
    edge: 'pilot',
  });
  const note = github.calls.find((c) => c.name === 'createIssueComment');
  assert.equal(leaksIdentity(note.body), false, note.body);
  assert.match(note.body, /— hub admin \(pilot\), via Axle MCP/);
});

test('REPOS_PUBLIC_HANDLE rejects an email address', () => {
  const base = {
    HUB_TOKEN: 'h'.repeat(40),
    DB_HOST: 'db.example.test',
    DB_PASSWORD: 'pw',
  };
  assert.equal(loadConfig(base).repos.publicHandle, '');
  assert.equal(loadConfig({ ...base, REPOS_PUBLIC_HANDLE: 'desk' }).repos.publicHandle, 'desk');
  assert.throws(() => loadConfig({ ...base, REPOS_PUBLIC_HANDLE: EMAIL }), ConfigError);
});
