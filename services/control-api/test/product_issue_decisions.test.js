// Product director bounded issue-decision route (issue #1665):
// - Dedicated GitHub App (Issues R/W, Metadata R) used only by this route
// - Named tenant + persona gate (off when unset; 403 + audited for any other caller)
// - Bounded actions on open platform issues (accepted, needs-triage, priority/P0..P3, kind,
//   milestone set/clear, comment, close as not_planned with reason)
// - One comment per call with attribution footer, idempotency key, spoke + hub audit, daily cap,
//   and secret redaction
// - Does not shadow the existing GET /api/tenants/:slug/hub-repo/issues/:number/comments route.

import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { buildRouter, createHandler } from '../src/app.js';
import { createAuthenticator, sha256Hex } from '../src/auth.js';
import { ProductIssueDecisions } from '../src/product-issue-decisions.js';
import { FakeAudit } from './fakes.js';

const GH_TOKEN = `ghp_${'a'.repeat(36)}`;
const PRODUCT_PERSONA = 'product-lead';

class FakeDecisionGitHub {
  constructor() {
    this.calls = [];
    this.issues = new Map([
      [
        42,
        {
          number: 42,
          title: 'Open feature request',
          body: 'body',
          state: 'open',
          pullRequest: false,
          labels: ['from:other-spoke', 'needs-triage', 'priority/P2', 'bug'],
          url: 'https://github.com/example-org/axle/issues/42',
          milestone: null,
        },
      ],
      [
        43,
        {
          number: 43,
          title: 'Closed issue',
          body: 'body',
          state: 'closed',
          pullRequest: false,
          labels: ['from:other-spoke'],
          url: 'https://github.com/example-org/axle/issues/43',
          milestone: null,
        },
      ],
      [
        44,
        {
          number: 44,
          title: 'Pull request',
          body: 'body',
          state: 'open',
          pullRequest: true,
          labels: [],
          url: 'https://github.com/example-org/axle/pull/44',
          milestone: null,
        },
      ],
    ]);
    this.comments = new Map();
  }

  async getIssue(repo, number) {
    this.calls.push({ op: 'getIssue', repo, number });
    const issue = this.issues.get(number);
    if (!issue) throw Object.assign(new Error('not found'), { status: 404 });
    return { ...issue, labels: [...issue.labels] };
  }

  async addIssueLabels(repo, number, labels) {
    this.calls.push({ op: 'addIssueLabels', repo, number, labels });
    const issue = this.issues.get(number);
    for (const l of labels) {
      if (!issue.labels.includes(l)) issue.labels.push(l);
    }
    return [...issue.labels];
  }

  async removeIssueLabel(repo, number, name) {
    this.calls.push({ op: 'removeIssueLabel', repo, number, name });
    const issue = this.issues.get(number);
    issue.labels = issue.labels.filter((l) => l !== name);
  }

  async updateIssue(repo, number, patch) {
    this.calls.push({ op: 'updateIssue', repo, number, patch });
    const issue = this.issues.get(number);
    if ('milestone' in patch) issue.milestone = patch.milestone;
    if (patch.state) issue.state = patch.state;
    if (patch.state_reason) issue.stateReason = patch.state_reason;
    return { ...issue, labels: [...issue.labels] };
  }

  async createIssueComment(repo, number, body) {
    this.calls.push({ op: 'createIssueComment', repo, number, body });
    const list = this.comments.get(number) || [];
    const id = 200 + list.length;
    const url = `https://github.com/example-org/axle/issues/${number}#issuecomment-${id}`;
    list.push({ id, author: 'product-app[bot]', body, createdAt: '2026-12-08T00:00:00Z', url });
    this.comments.set(number, list);
    return { id, url };
  }
}

async function makeApp(configOverrides = {}, { githubOverride, omitService = false } = {}) {
  const audit = new FakeAudit();
  const github = githubOverride === undefined ? new FakeDecisionGitHub() : githubOverride;
  const tenants = {
    async mustExist(slug) {
      if (slug !== 'acme' && slug !== 'other') {
        throw Object.assign(new Error(`unknown tenant ${slug}`), { status: 404 });
      }
    },
    assertGatewayAuditRoute() {},
  };
  const productDecisions = omitService
    ? null
    : new ProductIssueDecisions({
        github,
        audit,
        tenants,
        config: {
          org: 'example-org',
          repo: 'axle',
          hubSlug: 'hub',
          tenant: 'acme',
          persona: PRODUCT_PERSONA,
          dailyCap: 30,
          ...configOverrides,
        },
      });

  const tenantToken = 'tenant-acme-secret';
  const otherToken = 'tenant-other-secret';
  const hubToken = 'hub-secret';
  const auth = createAuthenticator({
    lookupTenantToken: async (h) => {
      if (h === sha256Hex(tenantToken))
        return { id: 'tok-acme', kind: 'tenant', slug: 'acme', scopes: ['*'] };
      if (h === sha256Hex(otherToken))
        return { id: 'tok-other', kind: 'tenant', slug: 'other', scopes: ['*'] };
      return null;
    },
    hubToken,
  });

  const router = buildRouter({ tenants, productDecisions });
  const srv = createServer(createHandler({ router, authenticator: auth }));
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const { port } = srv.address();
  const base = `http://127.0.0.1:${port}`;

  const call = async (method, path, token, { persona, body, idempotencyKey } = {}) => {
    const headers = {
      authorization: `Bearer ${token}`,
      accept: 'application/json',
      ...(persona ? { 'x-axle-persona': persona } : {}),
      ...(idempotencyKey ? { 'idempotency-key': idempotencyKey } : {}),
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
    };
    const res = await fetch(`${base}${path}`, {
      method,
      headers,
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const text = await res.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      json = { raw: text };
    }
    return { status: res.status, body: json };
  };

  return {
    srv,
    audit,
    github,
    productDecisions,
    tenantToken,
    otherToken,
    hubToken,
    call,
  };
}

test('allowed call: replaces priority & kind, toggles accepted & needs-triage, sets/clears milestone, posts one redacted comment with footer, audits spoke + hub', async () => {
  const { srv, audit, github, tenantToken, call } = await makeApp();
  try {
    const res = await call('POST', '/api/tenants/acme/hub-issue/42/decision', tenantToken, {
      persona: PRODUCT_PERSONA,
      body: {
        idempotencyKey: 'dec-1',
        accepted: true,
        needsTriage: false,
        priority: 'priority/P0',
        kind: 'feature',
        milestone: 7,
        comment: `Accepted for next sprint. Redact ${GH_TOKEN}.`,
      },
    });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.repo, 'example-org/axle');
    assert.equal(res.body.number, 42);
    assert.equal(res.body.replayed, false);
    assert.ok(res.body.commentUrl);

    const issue = github.issues.get(42);
    assert.ok(issue.labels.includes('accepted'));
    assert.ok(!issue.labels.includes('needs-triage'));
    assert.ok(issue.labels.includes('priority/P0'));
    assert.ok(!issue.labels.includes('priority/P2'), 'old priority label replaced');
    assert.ok(issue.labels.includes('feature'));
    assert.ok(!issue.labels.includes('bug'), 'old kind label replaced');
    assert.equal(issue.milestone, 7);

    const comments = github.calls.filter((c) => c.op === 'createIssueComment');
    assert.equal(comments.length, 1, 'exactly one comment posted in the same call');
    assert.ok(!comments[0].body.includes(GH_TOKEN), 'secret redacted from comment');
    assert.ok(comments[0].body.includes(PRODUCT_PERSONA), 'attribution footer names persona');

    // Audit rows written on both spoke and platform hub
    const spokeWrites = audit.events.filter((e) => e.slug === 'acme' && e.event === 'repo.write');
    const hubWrites = audit.events.filter((e) => e.slug === 'hub' && e.event === 'repo.write');
    assert.equal(spokeWrites.length, 1);
    assert.equal(hubWrites.length, 1);
    assert.equal(spokeWrites[0].data.op, 'product-issue-decision');
    assert.equal(hubWrites[0].data.op, 'product-issue-decision');

    // Re-applying an already-present label without comment still posts a clean comment
    const resNoop = await call('POST', '/api/tenants/acme/hub-issue/42/decision', tenantToken, {
      persona: PRODUCT_PERSONA,
      body: { idempotencyKey: 'dec-noop', accepted: true },
    });
    assert.equal(resNoop.status, 200);
    assert.equal(github.calls.filter((c) => c.op === 'createIssueComment').length, 2);
    assert.match(
      github.calls.filter((c) => c.op === 'createIssueComment')[1].body,
      /no changes applied/,
    );

    // Clear milestone and close as not planned (with redacted reason)
    const res2 = await call('POST', '/api/tenants/acme/hub-issue/42/decision', tenantToken, {
      persona: PRODUCT_PERSONA,
      body: {
        idempotencyKey: 'dec-2',
        milestone: null,
        closeReason: `Superseded by platform refactor (leak ${GH_TOKEN})`,
      },
    });
    assert.equal(res2.status, 200, JSON.stringify(res2.body));
    assert.equal(issue.milestone, null);
    assert.equal(issue.state, 'closed');
    assert.equal(issue.stateReason, 'not_planned');
    const closeComment = github.calls.filter((c) => c.op === 'createIssueComment')[2].body;
    assert.ok(!closeComment.includes(GH_TOKEN), 'secret redacted from closeReason');
  } finally {
    srv.close();
  }
});

test('refused caller: unset/partial config, wrong persona, wrong tenant, and hub token return 403 and are audited', async () => {
  for (const [label, overrides] of [
    ['both unset', { tenant: '', persona: '' }],
    ['persona unset', { tenant: 'acme', persona: '' }],
    ['tenant unset', { tenant: '', persona: PRODUCT_PERSONA }],
  ]) {
    const off = await makeApp(overrides);
    try {
      const r = await off.call('POST', '/api/tenants/acme/hub-issue/42/decision', off.tenantToken, {
        persona: PRODUCT_PERSONA,
        body: { idempotencyKey: 'off-1', accepted: true },
      });
      assert.equal(r.status, 403, label);
      assert.equal(off.github.calls.length, 0, label);
      assert.ok(
        off.audit.events.some((e) => e.slug === 'acme' && e.event === 'repo.write.refused'),
        `refusal audited on spoke (${label})`,
      );
      assert.ok(
        off.audit.events.some((e) => e.slug === 'hub' && e.event === 'repo.write.refused'),
        `refusal audited on hub (${label})`,
      );
    } finally {
      off.srv.close();
    }
  }

  const app = await makeApp();
  try {
    // Wrong persona
    const r1 = await app.call('POST', '/api/tenants/acme/hub-issue/42/decision', app.tenantToken, {
      persona: 'other-persona',
      body: { idempotencyKey: 'bad-p', accepted: true },
    });
    assert.equal(r1.status, 403);

    // Wrong tenant
    const r2 = await app.call('POST', '/api/tenants/other/hub-issue/42/decision', app.otherToken, {
      persona: PRODUCT_PERSONA,
      body: { idempotencyKey: 'bad-t', accepted: true },
    });
    assert.equal(r2.status, 403);

    // Hub token
    const r3 = await app.call('POST', '/api/tenants/acme/hub-issue/42/decision', app.hubToken, {
      persona: PRODUCT_PERSONA,
      body: { idempotencyKey: 'bad-h', accepted: true },
    });
    assert.equal(r3.status, 403);

    assert.equal(app.github.calls.length, 0);
    const hubRefusals = app.audit.events.filter(
      (e) => e.slug === 'hub' && e.event === 'repo.write.refused',
    );
    assert.equal(hubRefusals.length, 3);
  } finally {
    app.srv.close();
  }
});

test('fails closed with 503 when service or dedicated GitHub App is missing', async () => {
  const noSvc = await makeApp({}, { omitService: true });
  try {
    const r = await noSvc.call(
      'POST',
      '/api/tenants/acme/hub-issue/42/decision',
      noSvc.tenantToken,
      { persona: PRODUCT_PERSONA, body: { idempotencyKey: 'nosvc', accepted: true } },
    );
    assert.equal(r.status, 503);
  } finally {
    noSvc.srv.close();
  }

  const noGh = await makeApp({}, { githubOverride: null });
  try {
    const r = await noGh.call('POST', '/api/tenants/acme/hub-issue/42/decision', noGh.tenantToken, {
      persona: PRODUCT_PERSONA,
      body: { idempotencyKey: 'nogh', accepted: true },
    });
    assert.equal(r.status, 503);
    assert.match(JSON.stringify(r.body), /GitHub App/);
  } finally {
    noGh.srv.close();
  }
});

test('refuses labels outside allowed set, editing text, reopening, locking, other repos, and malformed payloads', async () => {
  const { srv, github, tenantToken, call } = await makeApp();
  try {
    for (const body of [
      { idempotencyKey: 'k1', labels: ['arbitrary'] },
      { idempotencyKey: 'k2', priority: 'priority/P9' },
      { idempotencyKey: 'k3', kind: 'security' },
      { idempotencyKey: 'k4', title: 'edited' },
      { idempotencyKey: 'k5', body: 'edited' },
      { idempotencyKey: 'k6', state: 'open' },
      { idempotencyKey: 'k7', locked: true },
      { idempotencyKey: 'k8', repo: 'other-org/other-repo', accepted: true },
      { accepted: true },
      { idempotencyKey: 'k9' },
      { idempotencyKey: 'k10', comment: '   ' },
      { idempotencyKey: 'k11', closeReason: '   ' },
      { idempotencyKey: 'k12', milestone: 0 },
      { idempotencyKey: 'k13', comment: 'x'.repeat(2001) },
    ]) {
      const res = await call('POST', '/api/tenants/acme/hub-issue/42/decision', tenantToken, {
        persona: PRODUCT_PERSONA,
        body,
      });
      assert.ok(
        res.status === 400 || res.status === 403,
        `expected 400/403 for ${JSON.stringify(body)}, got ${res.status}`,
      );
    }
    assert.equal(github.calls.length, 0);
  } finally {
    srv.close();
  }
});

test('refuses closed issues and pull requests', async () => {
  const { srv, github, tenantToken, call } = await makeApp();
  try {
    const rClosed = await call('POST', '/api/tenants/acme/hub-issue/43/decision', tenantToken, {
      persona: PRODUCT_PERSONA,
      body: { idempotencyKey: 'closed-1', accepted: true },
    });
    assert.equal(rClosed.status, 403);

    const rPr = await call('POST', '/api/tenants/acme/hub-issue/44/decision', tenantToken, {
      persona: PRODUCT_PERSONA,
      body: { idempotencyKey: 'pr-1', accepted: true },
    });
    assert.equal(rPr.status, 403);

    const writes = github.calls.filter((c) => c.op !== 'getIssue');
    assert.equal(writes.length, 0);
  } finally {
    srv.close();
  }
});

test('daily cap enforced and replayed idempotency key returns cached response without spending cap', async () => {
  const { srv, github, tenantToken, call } = await makeApp({ dailyCap: 2 });
  try {
    const r1 = await call('POST', '/api/tenants/acme/hub-issue/42/decision', tenantToken, {
      persona: PRODUCT_PERSONA,
      body: { idempotencyKey: 'cap-1', priority: 'priority/P1' },
    });
    assert.equal(r1.status, 200);

    // Replay with same payload -> cached, no new GitHub write
    const callsBeforeReplay = github.calls.length;
    const r1Replay = await call('POST', '/api/tenants/acme/hub-issue/42/decision', tenantToken, {
      persona: PRODUCT_PERSONA,
      body: { idempotencyKey: 'cap-1', priority: 'priority/P1' },
    });
    assert.equal(r1Replay.status, 200);
    assert.equal(r1Replay.body.replayed, true);
    assert.equal(github.calls.length, callsBeforeReplay);

    // Replay with different payload -> 409 Conflict
    const r1Conflict = await call('POST', '/api/tenants/acme/hub-issue/42/decision', tenantToken, {
      persona: PRODUCT_PERSONA,
      body: { idempotencyKey: 'cap-1', priority: 'priority/P0' },
    });
    assert.equal(r1Conflict.status, 409);

    // Second distinct write succeeds (header idempotency-key supported)
    const r2 = await call('POST', '/api/tenants/acme/hub-issue/42/decision', tenantToken, {
      persona: PRODUCT_PERSONA,
      idempotencyKey: 'cap-2',
      body: { accepted: true },
    });
    assert.equal(r2.status, 200);

    // Third distinct write hits daily cap (429)
    const r3 = await call('POST', '/api/tenants/acme/hub-issue/42/decision', tenantToken, {
      persona: PRODUCT_PERSONA,
      body: { idempotencyKey: 'cap-3', needsTriage: false },
    });
    assert.equal(r3.status, 429);
  } finally {
    srv.close();
  }
});

test('does not shadow existing GET /api/tenants/:slug/hub-repo/issues/:number/comments route', async () => {
  const { srv, tenantToken, call } = await makeApp();
  try {
    const r = await call('GET', '/api/tenants/acme/hub-repo/issues/42/comments', tenantToken, {
      persona: PRODUCT_PERSONA,
    });
    // In this harness spokeIssue is omitted while productDecisions is configured.
    // The GET route must hit spokeIssueReady() (503 spoke issue filing), NOT productDecisions.
    assert.equal(r.status, 503);
    assert.match(JSON.stringify(r.body), /spoke issue filing is not configured/);
  } finally {
    srv.close();
  }
});
