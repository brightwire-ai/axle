// Hub repository comment edit and delete: the caller may change only a comment it posted,
// matching the spoke path. The hub token follows the same author rule.

import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { buildRouter, createHandler } from '../src/app.js';
import { createAuthenticator, mintHubAgentToken } from '../src/auth.js';
import { Repos } from '../src/repos.js';
import { scopesForRole } from '../src/scopes.js';
import { FakeAudit } from './fakes.js';

const ORG = 'example-org';
const REPO = 'site-platform';
const HUB = 'H'.repeat(48);
const AUDIT = 'Hub agent (Carlos) for Casey';
const OTHER_AUDIT = 'Hub agent (Riley) for Casey';

class CommentGitHub {
  constructor() {
    this.calls = [];
    this.nextId = 40;
    this.comments = new Map();
  }
  record(name, data) {
    this.calls.push({ name, ...data });
  }
  async createIssueComment(repo, number, body) {
    this.record('createIssueComment', { repo, number: Number(number), body });
    this.nextId += 1;
    const row = {
      id: this.nextId,
      issueNumber: Number(number),
      author: 'axle-bot[bot]',
      body,
      url: `https://github.com/${repo}/issues/${number}#issuecomment-${this.nextId}`,
    };
    this.comments.set(String(row.id), row);
    return { id: row.id, url: row.url };
  }
  async getIssueComment(repo, id) {
    this.record('getIssueComment', { repo, id: Number(id) });
    const found = this.comments.get(String(id));
    if (!found) {
      const err = new Error('not found');
      err.status = 404;
      throw err;
    }
    return { ...found };
  }
  async updateIssueComment(repo, id, body) {
    this.record('updateIssueComment', { repo, id: Number(id), body });
    const existing = this.comments.get(String(id));
    if (existing) existing.body = body;
    return { id: Number(id), url: existing?.url || null };
  }
  async deleteIssueComment(repo, id) {
    this.record('deleteIssueComment', { repo, id: Number(id) });
    this.comments.delete(String(id));
  }
}

function buildRepos() {
  const audit = new FakeAudit();
  const github = new CommentGitHub();
  const repos = new Repos({
    github,
    audit,
    loadPolicy: async () => ({ defaults: { unlisted: 'b' }, repos: {} }),
    config: { org: ORG, allowlist: [REPO], hubSlug: 'hub' },
  });
  return { repos, audit, github };
}

async function withServer(fn) {
  const { repos, audit, github } = buildRepos();
  const author = mintHubAgentToken('carlos');
  const other = mintHubAgentToken('riley');
  const rows = {
    [author.hash]: {
      id: 'c',
      slug: 'hub',
      kind: 'hub-agent',
      persona: 'carlos',
      role: 'admin',
      scopes: scopesForRole('admin'),
    },
    [other.hash]: {
      id: 'r',
      slug: 'hub',
      kind: 'hub-agent',
      persona: 'riley',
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
        tenants: {
          mustExist: async (slug) => ({ slug }),
          list: async () => [],
          get: async (slug) => ({ slug }),
        },
        directives: {},
        telemetry: {},
        requests: {},
        tokens: {},
        audit: {},
        breakglass: {},
        repos,
      }),
      authenticator,
      readiness: async () => true,
    }),
  );
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (token, method, path, body, extraHeaders = {}) => {
    const res = await fetch(`${base}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        ...extraHeaders,
      },
      body: body == null ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = { raw: text };
    }
    return { status: res.status, body: json };
  };
  try {
    await fn({
      call,
      github,
      audit,
      author,
      other,
      admin: HUB,
    });
  } finally {
    server.close();
  }
}

async function postComment(call, token, body, auditLine) {
  const headers = auditLine ? { 'x-axle-hub-agent-audit': auditLine } : {};
  const created = await call(
    token,
    'POST',
    `/api/repos/${REPO}/issues/12/comments`,
    { body },
    headers,
  );
  assert.equal(created.status, 201, created.body?.error || 'comment create');
  return created.body.id;
}

test('hub comment edit: the author can update a comment it posted', async () => {
  await withServer(async ({ call, author, github }) => {
    const id = await postComment(call, author.token, 'first note', AUDIT);
    const edited = await call(
      author.token,
      'PATCH',
      `/api/repos/${REPO}/comments/${id}`,
      { body: 'revised note' },
      { 'x-axle-hub-agent-audit': AUDIT },
    );
    assert.equal(edited.status, 200, edited.body?.error);
    assert.equal(edited.body.id, id);
    assert.equal(
      github.calls.some((c) => c.name === 'updateIssueComment' && c.body === 'revised note'),
      true,
    );
  });
});

test('hub comment delete: the author can delete a comment it posted', async () => {
  await withServer(async ({ call, author, github }) => {
    const id = await postComment(call, author.token, 'to remove', AUDIT);
    const removed = await call(author.token, 'DELETE', `/api/repos/${REPO}/comments/${id}`, null, {
      'x-axle-hub-agent-audit': AUDIT,
    });
    assert.equal(removed.status, 200, removed.body?.error);
    assert.equal(removed.body.deleted, true);
    assert.equal(
      github.calls.some((c) => c.name === 'deleteIssueComment' && Number(c.id) === Number(id)),
      true,
    );
  });
});

test('hub comment edit: another hub agent cannot update a comment it did not post', async () => {
  await withServer(async ({ call, author, other, github }) => {
    const id = await postComment(call, author.token, 'author note', AUDIT);
    const before = github.calls.filter((c) => c.name === 'updateIssueComment').length;
    const refused = await call(
      other.token,
      'PATCH',
      `/api/repos/${REPO}/comments/${id}`,
      { body: 'not yours' },
      { 'x-axle-hub-agent-audit': OTHER_AUDIT },
    );
    assert.equal(refused.status, 403);
    assert.match(String(refused.body?.error || ''), /comment this caller created/);
    assert.equal(github.calls.filter((c) => c.name === 'updateIssueComment').length, before);
  });
});

test('hub comment delete: another hub agent cannot delete a comment it did not post', async () => {
  await withServer(async ({ call, author, other, github }) => {
    const id = await postComment(call, author.token, 'author note', AUDIT);
    const refused = await call(other.token, 'DELETE', `/api/repos/${REPO}/comments/${id}`, null, {
      'x-axle-hub-agent-audit': OTHER_AUDIT,
    });
    assert.equal(refused.status, 403);
    assert.match(String(refused.body?.error || ''), /comment this caller created/);
    assert.equal(
      github.calls.some((c) => c.name === 'deleteIssueComment'),
      false,
    );
  });
});

test('hub comment edit: the hub token can update a comment it posted', async () => {
  await withServer(async ({ call, admin, github }) => {
    const id = await postComment(call, admin, 'hub note');
    const edited = await call(admin, 'PATCH', `/api/repos/${REPO}/comments/${id}`, {
      body: 'hub revised',
    });
    assert.equal(edited.status, 200, edited.body?.error);
    assert.equal(
      github.calls.some((c) => c.name === 'updateIssueComment' && c.body === 'hub revised'),
      true,
    );
  });
});

test('hub comment edit: the hub token cannot update a comment another caller posted', async () => {
  await withServer(async ({ call, author, admin, github }) => {
    const id = await postComment(call, author.token, 'agent note', AUDIT);
    const before = github.calls.filter((c) => c.name === 'updateIssueComment').length;
    const refused = await call(admin, 'PATCH', `/api/repos/${REPO}/comments/${id}`, {
      body: 'hub rewrite',
    });
    assert.equal(refused.status, 403);
    assert.match(String(refused.body?.error || ''), /comment this caller created/);
    assert.equal(github.calls.filter((c) => c.name === 'updateIssueComment').length, before);
  });
});

test('hub comment delete: the hub token cannot delete a comment another caller posted', async () => {
  await withServer(async ({ call, author, admin, github }) => {
    const id = await postComment(call, author.token, 'agent note', AUDIT);
    const refused = await call(admin, 'DELETE', `/api/repos/${REPO}/comments/${id}`);
    assert.equal(refused.status, 403);
    assert.match(String(refused.body?.error || ''), /comment this caller created/);
    assert.equal(
      github.calls.some((c) => c.name === 'deleteIssueComment'),
      false,
    );
  });
});
