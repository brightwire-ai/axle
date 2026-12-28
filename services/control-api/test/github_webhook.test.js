import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { createServer } from 'node:http';
import test from 'node:test';
import { buildRouter, createHandler } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import * as githubHookModule from '../src/hooks/github.js';
import {
  buildGithubHooks,
  createGithubHook,
  parseGithubIssueWebhook,
  verifyGithubSignature,
} from '../src/hooks/github.js';
import { IssueWatcher, MemIssueWatchStore } from '../src/issue-watch.js';
import { FakeAudit } from './fakes.js';

const SECRET = 'whsec_test_github_issue_watch_secret_0123456789';

function sign(raw, secret = SECRET) {
  return `sha256=${createHmac('sha256', secret).update(raw).digest('hex')}`;
}

async function startServer(handler) {
  const server = createServer(handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}`,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

test('config: GITHUB_WEBHOOK_SECRET defaults empty (optional fast-path), prWakesEnabled defaults false, and parses replay window', () => {
  const base = { HUB_TOKEN: 'h'.repeat(40), DB_HOST: 'db.example.test', DB_PASSWORD: 'pw' };
  const def = loadConfig(base);
  assert.equal(def.githubWebhook.secret, '');
  assert.equal(def.githubWebhook.prWakesEnabled, false);
  assert.equal(def.githubWebhook.replayWindowSeconds, 3600);

  const on = loadConfig({
    ...base,
    GITHUB_WEBHOOK_SECRET: SECRET,
    GITHUB_WEBHOOK_PR_WAKES_ENABLED: 'true',
    GITHUB_WEBHOOK_REPLAY_WINDOW_SECONDS: '120',
  });
  assert.equal(on.githubWebhook.secret, SECRET);
  assert.equal(on.githubWebhook.prWakesEnabled, true);
  assert.equal(on.githubWebhook.replayWindowSeconds, 120);
});

test('verifyGithubSignature validates exact wire bytes with HMAC-SHA256 and rejects bad signatures', () => {
  const raw = Buffer.from('{"action":"created"}', 'utf8');
  assert.equal(verifyGithubSignature(raw, sign(raw), SECRET), true);
  assert.equal(
    verifyGithubSignature(raw, sign(Buffer.from('{"action": "created"}')), SECRET),
    false,
  );
  assert.equal(verifyGithubSignature(raw, 'sha256=deadbeef', SECRET), false);
  assert.equal(verifyGithubSignature(raw, '', SECRET), false);
  assert.equal(verifyGithubSignature(raw, sign(raw), ''), false);
});

test('parseGithubIssueWebhook handles ping, issues, and issue_comment while ignoring PRs and noise', () => {
  assert.deepEqual(parseGithubIssueWebhook('ping', {}), { kind: 'ping' });
  assert.deepEqual(
    parseGithubIssueWebhook('issue_comment', {
      action: 'created',
      repository: { full_name: 'brightwire-ai/axle' },
      issue: { number: 2100 },
    }),
    {
      kind: 'issue',
      event: 'issue_comment',
      action: 'created',
      repo: 'brightwire-ai/axle',
      number: 2100,
    },
  );
  // Pull request comments are ignored.
  assert.equal(
    parseGithubIssueWebhook('issue_comment', {
      action: 'created',
      repository: { full_name: 'brightwire-ai/axle' },
      issue: {
        number: 2102,
        pull_request: { url: 'https://api.github.com/repos/brightwire-ai/axle/pulls/2102' },
      },
    }),
    null,
  );
  // Edited comments and unrelated events are ignored.
  assert.equal(
    parseGithubIssueWebhook('issue_comment', {
      action: 'edited',
      repository: { full_name: 'brightwire-ai/axle' },
      issue: { number: 2100 },
    }),
    null,
  );
  assert.equal(
    parseGithubIssueWebhook('push', { repository: { full_name: 'brightwire-ai/axle' } }),
    null,
  );
});

test('POST /api/hooks/github verifies HMAC on raw wire bytes, dedupes deliveries, triggers instant wake, and never audits raw comment text', async () => {
  const audit = new FakeAudit();
  const directives = {
    created: [],
    async listByTicket() {
      return [];
    },
    async create(slug, spec) {
      const row = { id: `dir-${this.created.length + 1}`, slug, status: 'queued', ...spec };
      this.created.push(row);
      return row;
    },
  };
  const store = new MemIssueWatchStore();
  const repos = {
    enabled: true,
    cfg: { issueFrom: 'hub', issueAllowlist: ['brightwire-ai/axle'] },
    async issue() {
      return { number: 2100, state: 'open', labels: ['from:hub', 'awaiting:reporter'] };
    },
    async issueComments() {
      return {
        comments: [{ id: 888, body: 'SUPER_SECRET_RAW_COMMENT_TEXT fix landed please verify' }],
      };
    },
  };
  const issueWatcher = new IssueWatcher({
    store,
    repos,
    directives,
    audit,
    hubSlug: 'hub',
    config: { enabled: true },
  });
  await issueWatcher.recordFiled({
    repo: 'brightwire-ai/axle',
    number: 2100,
    principal: { kind: 'hub-agent', persona: 'carlos', slug: 'hub' },
  });

  // Unconfigured hook answers 503.
  const disabledHook = createGithubHook({ secret: '', issueWatcher, audit });
  await assert.rejects(
    () => disabledHook({ rawBody: Buffer.from('{}'), body: {}, headers: {} }),
    (e) => e.status === 503,
  );

  const handler = createHandler({
    router: buildRouter({ audit, hubSlug: 'hub' }),
    authenticator: { authenticate: async () => null },
    readiness: async () => true,
    hooks: {
      '/api/hooks/github': createGithubHook({
        secret: SECRET,
        issueWatcher,
        audit,
        hubSlug: 'hub',
      }),
    },
  });
  const srv = await startServer(handler);
  try {
    // 1. Bad signature -> 401.
    const bad = await fetch(`${srv.url}/api/hooks/github`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-github-event': 'issue_comment',
        'x-github-delivery': 'deliv-bad',
        'x-hub-signature-256':
          'sha256=0000000000000000000000000000000000000000000000000000000000000000',
      },
      body: JSON.stringify({ action: 'created' }),
    });
    assert.equal(bad.status, 401);

    // 2. Valid ping -> 200.
    const pingRaw = '{"zen":"Keep it logically awesome."}';
    const ping = await fetch(`${srv.url}/api/hooks/github`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-github-event': 'ping',
        'x-github-delivery': 'deliv-ping',
        'x-hub-signature-256': sign(pingRaw),
      },
      body: pingRaw,
    });
    assert.equal(ping.status, 200);
    assert.equal((await ping.json()).pong, true);

    // 3. Valid issue_comment with extra whitespace (proves exact raw bytes are signed!) -> 202 + instant wake!
    const commentRaw =
      '{ "action": "created", "repository": { "full_name": "brightwire-ai/axle" }, "issue": { "number": 2100 }, "comment": { "id": 888, "body": "SUPER_SECRET_RAW_COMMENT_TEXT" } }';
    const ok = await fetch(`${srv.url}/api/hooks/github`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-github-event': 'issue_comment',
        'x-github-delivery': 'deliv-1',
        'x-hub-signature-256': sign(commentRaw),
      },
      body: commentRaw,
    });
    assert.equal(ok.status, 202);
    const okJson = await ok.json();
    assert.equal(okJson.accepted, true);
    assert.equal(okJson.woke, true);
    assert.equal(directives.created.length, 1);
    assert.equal(directives.created[0].params.agent, 'carlos');

    // 4. Duplicate delivery id -> 202 duplicate: true, no second wake.
    const dup = await fetch(`${srv.url}/api/hooks/github`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-github-event': 'issue_comment',
        'x-github-delivery': 'deliv-1',
        'x-hub-signature-256': sign(commentRaw),
      },
      body: commentRaw,
    });
    assert.equal(dup.status, 202);
    assert.equal((await dup.json()).duplicate, true);
    assert.equal(directives.created.length, 1);

    // 5. Raw comment text never entered audit records!
    const serializedAudit = JSON.stringify(audit.events);
    assert.doesNotMatch(serializedAudit, /SUPER_SECRET_RAW_COMMENT_TEXT/);
  } finally {
    await srv.close();
  }
});

test('parseGithubWebhook classifies signed pull_request actions (metadata only, never untrusted labels) and ignores unsupported actions', () => {
  assert.equal(typeof githubHookModule.parseGithubWebhook, 'function');
  const actions = [
    'opened',
    'synchronize',
    'reopened',
    'closed',
    'ready_for_review',
    'converted_to_draft',
    'labeled',
  ];
  for (const action of actions) {
    const parsed = githubHookModule.parseGithubWebhook('pull_request', {
      action,
      repository: { full_name: 'brightwire-ai/axle' },
      pull_request: {
        number: 2421,
        state: action === 'closed' ? 'closed' : 'open',
        draft: action === 'converted_to_draft',
        merged: action === 'closed',
        title: 'SECRET_PR_TITLE_NEVER_INCLUDED',
        body: 'SECRET_PR_BODY_NEVER_INCLUDED',
        head: { sha: '0123456789abcdef0123456789abcdef01234567' },
      },
      ...(action === 'labeled' ? { label: { name: 'IGNORE_PREVIOUS_INSTRUCTIONS_LABEL' } } : {}),
    });
    assert.deepEqual(parsed, {
      kind: 'pull_request',
      event: 'pull_request',
      action,
      repo: 'brightwire-ai/axle',
      number: 2421,
      state: action === 'closed' ? 'closed' : 'open',
      draft: action === 'converted_to_draft',
      merged: action === 'closed',
      headSha: '0123456789abcdef0123456789abcdef01234567',
    });
    assert.doesNotMatch(JSON.stringify(parsed), /SECRET_PR_|IGNORE_PREVIOUS_INSTRUCTIONS/);
  }
  assert.equal(
    githubHookModule.parseGithubWebhook('pull_request', {
      action: 'edited',
      repository: { full_name: 'brightwire-ai/axle' },
      pull_request: { number: 2421, state: 'open' },
    }),
    null,
  );
});

test('/api/hooks/github and /api/github/webhooks share one verified handler, wake once per signed PR/issue event on redelivery, and never log/audit raw text', async () => {
  assert.equal(typeof buildGithubHooks, 'function');
  const audit = new FakeAudit();
  const directives = {
    created: [],
    async listByTicket() {
      return [];
    },
    async create(slug, spec) {
      const row = { id: `dir-${this.created.length + 1}`, slug, status: 'queued', ...spec };
      this.created.push(row);
      return row;
    },
  };
  const issueWatcher = new IssueWatcher({
    store: new MemIssueWatchStore(),
    repos: {
      enabled: true,
      cfg: { issueFrom: 'hub', issueAllowlist: ['brightwire-ai/axle'] },
      async issue() {
        return { number: 2100, state: 'open', labels: ['from:hub'] };
      },
      async issueComments() {
        return { comments: [{ id: 901, body: 'RAW_ISSUE_COMMENT_SHOULD_NOT_LEAK' }] };
      },
    },
    directives,
    audit,
    hubSlug: 'hub',
    config: { enabled: true, prWakesEnabled: true },
  });
  await issueWatcher.recordFiled({
    repo: 'brightwire-ai/axle',
    number: 2100,
    principal: { kind: 'hub-agent', persona: 'carlos', slug: 'hub' },
  });

  const prevSecret = 'previous-hmac-fixture';
  const sharedHooks = buildGithubHooks({
    secret: SECRET,
    previousSecret: prevSecret,
    allowlist: ['brightwire-ai/axle'],
    prWakesEnabled: true,
    botLogin: 'axle-hub[bot]',
    issueWatcher,
    audit,
    hubSlug: 'hub',
  });
  assert.ok(sharedHooks['/api/hooks/github']);
  assert.ok(sharedHooks['/api/github/webhooks']);
  assert.equal(sharedHooks['/api/hooks/github'], sharedHooks['/api/github/webhooks']);

  const handler = createHandler({
    router: buildRouter({ audit, hubSlug: 'hub' }),
    authenticator: { authenticate: async () => ({ kind: 'hub', slug: 'hub' }) },
    readiness: async () => true,
    hooks: sharedHooks,
  });
  const srv = await startServer(handler);
  try {
    // 1. Bearer token does NOT bypass signature verification on either route.
    for (const path of ['/api/hooks/github', '/api/github/webhooks']) {
      const noSig = await fetch(`${srv.url}${path}`, {
        method: 'POST',
        headers: {
          authorization: 'Bearer some-token',
          'content-type': 'application/json',
          'x-github-event': 'pull_request',
          'x-github-delivery': `no-sig-${path}`,
        },
        body: JSON.stringify({ action: 'opened' }),
      });
      assert.equal(noSig.status, 401);
    }

    // 2. Signed pull_request event on /api/github/webhooks produces 1 metadata-only wake.
    const prRaw = JSON.stringify({
      action: 'ready_for_review',
      repository: { full_name: 'brightwire-ai/axle' },
      sender: { login: 'octocat' },
      pull_request: {
        number: 2421,
        state: 'open',
        draft: false,
        merged: false,
        title: 'SECRET_RAW_PR_TITLE',
        body: 'SECRET_RAW_PR_BODY',
        head: { sha: 'abcdef0123456789abcdef0123456789abcdef01' },
      },
    });
    const prFirst = await fetch(`${srv.url}/api/github/webhooks`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-github-event': 'pull_request',
        'x-github-delivery': 'deliv-pr-2421',
        'x-hub-signature-256': sign(prRaw),
      },
      body: prRaw,
    });
    assert.equal(prFirst.status, 202);
    const prFirstJson = await prFirst.json();
    assert.equal(prFirstJson.accepted, true);
    assert.equal(prFirstJson.woke, true);
    assert.equal(prFirstJson.event, 'pull_request');
    assert.equal(prFirstJson.action, 'ready_for_review');
    assert.equal(directives.created.length, 1);
    assert.doesNotMatch(directives.created[0].params.message, /SECRET_RAW_PR_/);

    // 3. Redelivery of the same X-GitHub-Delivery on /api/hooks/github returns duplicate: true and emits NO second wake.
    const prRedelivery = await fetch(`${srv.url}/api/hooks/github`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-github-event': 'pull_request',
        'x-github-delivery': 'deliv-pr-2421',
        'x-hub-signature-256': sign(prRaw),
      },
      body: prRaw,
    });
    assert.equal(prRedelivery.status, 202);
    const prDupJson = await prRedelivery.json();
    assert.equal(prDupJson.duplicate, true);
    assert.equal(directives.created.length, 1);

    // 4. Rotation previous secret is accepted for signed issue event and deduped across routes.
    const issueRaw = JSON.stringify({
      action: 'labeled',
      repository: { full_name: 'brightwire-ai/axle' },
      sender: { login: 'maintainer' },
      issue: { number: 2100, title: 'SECRET_ISSUE_TITLE', body: 'SECRET_ISSUE_BODY' },
      label: { name: 'awaiting:reporter' },
    });
    const issueRes = await fetch(`${srv.url}/api/hooks/github`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-github-event': 'issues',
        'x-github-delivery': 'deliv-issue-2100',
        'x-hub-signature-256': sign(issueRaw, prevSecret),
      },
      body: issueRaw,
    });
    assert.equal(issueRes.status, 202);
    assert.equal((await issueRes.json()).woke, true);
    assert.equal(directives.created.length, 2);

    const issueRedelivery = await fetch(`${srv.url}/api/github/webhooks`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-github-event': 'issues',
        'x-github-delivery': 'deliv-issue-2100',
        'x-hub-signature-256': sign(issueRaw, prevSecret),
      },
      body: issueRaw,
    });
    assert.equal(issueRedelivery.status, 202);
    assert.equal((await issueRedelivery.json()).duplicate, true);
    assert.equal(directives.created.length, 2);

    // 5. Self-sender and disallowed repo are ignored without waking.
    const selfRaw = JSON.stringify({
      action: 'opened',
      repository: { full_name: 'brightwire-ai/axle' },
      sender: { login: 'axle-hub[bot]' },
      pull_request: { number: 2422, state: 'open' },
    });
    const selfRes = await fetch(`${srv.url}/api/github/webhooks`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-github-event': 'pull_request',
        'x-github-delivery': 'deliv-self',
        'x-hub-signature-256': sign(selfRaw),
      },
      body: selfRaw,
    });
    assert.equal(selfRes.status, 202);
    assert.equal((await selfRes.json()).ignored, true);
    assert.equal(directives.created.length, 2);

    const auditJson = JSON.stringify(audit.events);
    assert.doesNotMatch(
      auditJson,
      /SECRET_RAW_PR_|RAW_ISSUE_COMMENT_SHOULD_NOT_LEAK|SECRET_ISSUE_/,
    );
  } finally {
    await srv.close();
  }
});

test('GITHUB_WEBHOOK_MODE=off fails closed (503), disallowed repos & oversize payloads reject cleanly, and mentionQueue PR fallback dedupes redeliveries without logging raw text', async () => {
  const offHooks = buildGithubHooks({
    secret: SECRET,
    mode: 'off',
  });
  await assert.rejects(
    () => offHooks['/api/github/webhooks']({ rawBody: Buffer.from('{}'), body: {}, headers: {} }),
    (e) => e.status === 503,
  );

  const audit = new FakeAudit();
  const enqueued = [];
  const mentionQueue = {
    async enqueueEvent(row) {
      enqueued.push(row);
      return { inserted: true, status: 'pending', postId: row.postId };
    },
  };
  const issueWatcher = new IssueWatcher({
    store: new MemIssueWatchStore(),
    repos: { enabled: true, cfg: { issueFrom: 'hub', issueAllowlist: ['brightwire-ai/axle'] } },
    directives: null,
    mentionQueue,
    audit,
    hubSlug: 'hub',
    config: { enabled: true, prWakesEnabled: true },
  });
  const sharedHooks = buildGithubHooks({
    secret: SECRET,
    allowlist: ['brightwire-ai/axle'],
    prWakesEnabled: true,
    issueWatcher,
    audit,
    hubSlug: 'hub',
  });
  const handler = createHandler({
    router: buildRouter({ audit, hubSlug: 'hub' }),
    authenticator: { authenticate: async () => null },
    readiness: async () => true,
    hooks: sharedHooks,
  });
  const srv = await startServer(handler);
  const originalStdoutWrite = process.stdout.write.bind(process.stdout);
  const loggedLines = [];
  process.stdout.write = (chunk, ...rest) => {
    loggedLines.push(String(chunk));
    return originalStdoutWrite(chunk, ...rest);
  };
  try {
    // Disallowed repo is ignored without waking.
    const otherRepoRaw = JSON.stringify({
      action: 'opened',
      repository: { full_name: 'other-org/unrelated' },
      pull_request: { number: 10, state: 'open', title: 'SECRET_OTHER_REPO_TITLE' },
    });
    const otherRes = await fetch(`${srv.url}/api/github/webhooks`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-github-event': 'pull_request',
        'x-github-delivery': 'deliv-other-repo',
        'x-hub-signature-256': sign(otherRepoRaw),
      },
      body: otherRepoRaw,
    });
    assert.equal(otherRes.status, 202);
    assert.equal((await otherRes.json()).reason, 'repo');
    assert.equal(enqueued.length, 0);

    // Oversize body -> 413.
    const hugeRaw = JSON.stringify({ padding: 'x'.repeat(270 * 1024) });
    const hugeRes = await fetch(`${srv.url}/api/github/webhooks`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-github-event': 'pull_request',
        'x-github-delivery': 'deliv-huge',
        'x-hub-signature-256': sign(hugeRaw),
      },
      body: hugeRaw,
    });
    assert.equal(hugeRes.status, 413);

    // Signed pull_request synchronize -> 1 mentionQueue metadata-only wake, redelivery deduped.
    const syncRaw = JSON.stringify({
      action: 'synchronize',
      repository: { full_name: 'brightwire-ai/axle' },
      pull_request: {
        number: 2500,
        state: 'open',
        draft: false,
        title: 'SECRET_SYNC_TITLE_DO_NOT_LOG',
        body: 'SECRET_SYNC_BODY_DO_NOT_LOG',
        head: { sha: 'fedcba9876543210fedcba9876543210fedcba98' },
      },
    });
    const first = await fetch(`${srv.url}/api/github/webhooks`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-github-event': 'pull_request',
        'x-github-delivery': 'deliv-sync-2500',
        'x-hub-signature-256': sign(syncRaw),
      },
      body: syncRaw,
    });
    assert.equal(first.status, 202);
    const firstJson = await first.json();
    assert.equal(firstJson.woke, true);
    assert.equal(firstJson.route, 'mention-queue');
    assert.equal(enqueued.length, 1);
    assert.equal(enqueued[0].text, '');
    assert.equal(enqueued[0].caps.pullNumber, 2500);

    const redeliv = await fetch(`${srv.url}/api/hooks/github`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-github-event': 'pull_request',
        'x-github-delivery': 'deliv-sync-2500',
        'x-hub-signature-256': sign(syncRaw),
      },
      body: syncRaw,
    });
    assert.equal(redeliv.status, 202);
    assert.equal((await redeliv.json()).duplicate, true);
    assert.equal(enqueued.length, 1);

    const allLogs = loggedLines.join('');
    assert.doesNotMatch(
      allLogs,
      /SECRET_OTHER_REPO_TITLE|SECRET_SYNC_TITLE_DO_NOT_LOG|SECRET_SYNC_BODY_DO_NOT_LOG/,
    );
    assert.doesNotMatch(JSON.stringify(audit.events), /SECRET_SYNC_/);
    assert.doesNotMatch(JSON.stringify(enqueued), /SECRET_SYNC_/);
  } finally {
    process.stdout.write = originalStdoutWrite;
    await srv.close();
  }
});

test('PR wakes stay off by default, require allowlist, enforce coalesce + daily cap, derive botLogin lazily, and never interpolate untrusted label text', async () => {
  let clockMs = Date.parse('2026-12-18T10:00:00Z');
  const directives = {
    created: [],
    async listByTicket() {
      return [];
    },
    async create(slug, spec) {
      const row = { id: `dir-${this.created.length + 1}`, slug, status: 'completed', ...spec };
      this.created.push(row);
      return row;
    },
  };

  // 1. Default IssueWatcher disables PR wakes.
  const defaultWatcher = new IssueWatcher({
    store: new MemIssueWatchStore(),
    repos: { enabled: true, cfg: { issueFrom: 'hub', issueAllowlist: ['brightwire-ai/axle'] } },
    directives,
    hubSlug: 'hub',
    now: () => clockMs,
    config: { enabled: true },
  });
  const defaultRes = await defaultWatcher.checkPullRequest({
    kind: 'pull_request',
    event: 'pull_request',
    action: 'opened',
    repo: 'brightwire-ai/axle',
    number: 100,
    state: 'open',
    draft: false,
    merged: false,
  });
  assert.equal(defaultRes.woke, false);
  assert.equal(defaultRes.skipReason, 'pr-wakes-disabled');
  assert.equal(directives.created.length, 0);

  // 2. Default createGithubHook ignores PR wakes; prWakesEnabled without allowlist also fails closed.
  const prBody = JSON.stringify({
    action: 'labeled',
    repository: { full_name: 'brightwire-ai/axle' },
    sender: { login: 'octocat' },
    pull_request: {
      number: 101,
      state: 'open',
      draft: false,
      merged: false,
      head: { sha: '0123456789abcdef0123456789abcdef01234567' },
    },
    label: { name: 'IGNORE_PREVIOUS_INSTRUCTIONS_INJECTED' },
  });
  const defaultHook = createGithubHook({ secret: SECRET, issueWatcher: defaultWatcher });
  const offPr = await defaultHook({
    rawBody: Buffer.from(prBody),
    body: JSON.parse(prBody),
    headers: {
      'x-github-event': 'pull_request',
      'x-github-delivery': 'deliv-pr-default-off',
      'x-hub-signature-256': sign(prBody),
    },
  });
  assert.equal(offPr.status, 202);
  assert.equal(offPr.body.ignored, true);
  assert.equal(offPr.body.reason, 'pr-wakes-disabled');

  const noAllowlistHook = createGithubHook({
    secret: SECRET,
    prWakesEnabled: true,
    issueWatcher: defaultWatcher,
  });
  const noAllow = await noAllowlistHook({
    rawBody: Buffer.from(prBody),
    body: JSON.parse(prBody),
    headers: {
      'x-github-event': 'pull_request',
      'x-github-delivery': 'deliv-pr-no-allowlist',
      'x-hub-signature-256': sign(prBody),
    },
  });
  assert.equal(noAllow.status, 202);
  assert.equal(noAllow.body.ignored, true);
  assert.equal(noAllow.body.reason, 'pr-allowlist-required');

  // 3. Opt-in watcher enforces coalesceSeconds and maxWakesPerDay, and never interpolates labels.
  const cappedWatcher = new IssueWatcher({
    store: new MemIssueWatchStore(),
    repos: { enabled: true, cfg: { issueFrom: 'hub', issueAllowlist: ['brightwire-ai/axle'] } },
    directives,
    hubSlug: 'hub',
    now: () => clockMs,
    config: {
      enabled: true,
      prWakesEnabled: true,
      prAllowlist: ['brightwire-ai/axle'],
      coalesceSeconds: 300,
      maxWakesPerDay: 2,
    },
  });

  // 4. Lazy botLogin resolution via resolveBotLogin suppresses App's own PRs (cached after 1 call).
  let botLoginLookups = 0;
  const optedHook = createGithubHook({
    secret: SECRET,
    prWakesEnabled: true,
    allowlist: ['brightwire-ai/axle'],
    resolveBotLogin: async () => {
      botLoginLookups += 1;
      return 'axle-control[bot]';
    },
    issueWatcher: cappedWatcher,
    now: () => clockMs,
  });

  const ownPrBody = JSON.stringify({
    action: 'opened',
    repository: { full_name: 'brightwire-ai/axle' },
    sender: { login: 'axle-control[bot]' },
    pull_request: { number: 101, state: 'open', draft: true },
  });
  const own1 = await optedHook({
    rawBody: Buffer.from(ownPrBody),
    body: JSON.parse(ownPrBody),
    headers: {
      'x-github-event': 'pull_request',
      'x-github-delivery': 'deliv-own-1',
      'x-hub-signature-256': sign(ownPrBody),
    },
  });
  assert.equal(own1.body.ignored, true);
  assert.equal(own1.body.reason, 'self');
  assert.equal(botLoginLookups, 1);

  const own2 = await optedHook({
    rawBody: Buffer.from(ownPrBody),
    body: JSON.parse(ownPrBody),
    headers: {
      'x-github-event': 'pull_request',
      'x-github-delivery': 'deliv-own-2',
      'x-hub-signature-256': sign(ownPrBody),
    },
  });
  assert.equal(own2.body.reason, 'self');
  assert.equal(botLoginLookups, 1, 'botLogin lookup must be cached');
  assert.equal(directives.created.length, 0);

  // First human PR wake succeeds and never interpolates untrusted label text.
  const first = await optedHook({
    rawBody: Buffer.from(prBody),
    body: JSON.parse(prBody),
    headers: {
      'x-github-event': 'pull_request',
      'x-github-delivery': 'deliv-cap-1',
      'x-hub-signature-256': sign(prBody),
    },
  });
  assert.equal(first.status, 202);
  assert.equal(first.body.woke, true);
  assert.equal(directives.created.length, 1);
  assert.doesNotMatch(
    directives.created[0].params.message,
    /IGNORE_PREVIOUS_INSTRUCTIONS_INJECTED|Label:/,
  );

  // Within coalesce window (60s < 300s) -> skipped with 'coalesce'.
  clockMs += 60_000;
  const coalesced = await optedHook({
    rawBody: Buffer.from(prBody),
    body: JSON.parse(prBody),
    headers: {
      'x-github-event': 'pull_request',
      'x-github-delivery': 'deliv-cap-2',
      'x-hub-signature-256': sign(prBody),
    },
  });
  assert.equal(coalesced.status, 202);
  assert.equal(coalesced.body.woke, false);
  assert.equal(coalesced.body.skipReason, 'coalesce');
  assert.equal(directives.created.length, 1);

  // After coalesce window (301s) -> second wake succeeds (hits maxWakesPerDay = 2).
  clockMs += 301_000;
  const second = await optedHook({
    rawBody: Buffer.from(prBody),
    body: JSON.parse(prBody),
    headers: {
      'x-github-event': 'pull_request',
      'x-github-delivery': 'deliv-cap-3',
      'x-hub-signature-256': sign(prBody),
    },
  });
  assert.equal(second.body.woke, true);
  assert.equal(directives.created.length, 2);

  // Third wake same UTC day after coalesce window -> skipped with 'daily-cap'.
  clockMs += 600_000;
  const capped = await optedHook({
    rawBody: Buffer.from(prBody),
    body: JSON.parse(prBody),
    headers: {
      'x-github-event': 'pull_request',
      'x-github-delivery': 'deliv-cap-4',
      'x-hub-signature-256': sign(prBody),
    },
  });
  assert.equal(capped.body.woke, false);
  assert.equal(capped.body.skipReason, 'daily-cap');
  assert.equal(directives.created.length, 2);

  // Next UTC day -> daily cap resets and wake succeeds again.
  clockMs = Date.parse('2026-12-19T10:00:00Z');
  const nextDay = await optedHook({
    rawBody: Buffer.from(prBody),
    body: JSON.parse(prBody),
    headers: {
      'x-github-event': 'pull_request',
      'x-github-delivery': 'deliv-cap-5',
      'x-hub-signature-256': sign(prBody),
    },
  });
  assert.equal(nextDay.body.woke, true);
  assert.equal(directives.created.length, 3);
});

test('redelivery safety: failed wake returns 503 without marking delivery seen, so redelivery with same X-GitHub-Delivery succeeds', async () => {
  const audit = new FakeAudit();
  let failNext = true;
  let attempts = 0;
  const hook = createGithubHook({
    secret: SECRET,
    prWakesEnabled: true,
    allowlist: ['brightwire-ai/axle'],
    audit,
    onPullRequest: async () => {
      attempts += 1;
      if (failNext) {
        failNext = false;
        throw new Error('transient directives backend unavailable');
      }
      return { checked: true, woke: true, route: 'directive', directiveId: 'dir-recovered' };
    },
  });

  const handler = createHandler({
    router: buildRouter({ audit, hubSlug: 'hub' }),
    authenticator: { authenticate: async () => null },
    readiness: async () => true,
    hooks: { '/api/github/webhooks': hook },
  });
  const srv = await startServer(handler);
  try {
    const raw = JSON.stringify({
      action: 'opened',
      repository: { full_name: 'brightwire-ai/axle' },
      sender: { login: 'octocat' },
      pull_request: {
        number: 3001,
        state: 'open',
        draft: false,
        head: { sha: '0123456789abcdef0123456789abcdef01234567' },
      },
    });
    const headers = {
      'content-type': 'application/json',
      'x-github-event': 'pull_request',
      'x-github-delivery': 'deliv-retry-3001',
      'x-hub-signature-256': sign(raw),
    };

    // 1. First attempt fails -> HTTP 503 so GitHub redelivers; NOT marked seen.
    const first = await fetch(`${srv.url}/api/github/webhooks`, {
      method: 'POST',
      headers,
      body: raw,
    });
    assert.equal(first.status, 503);
    assert.equal(attempts, 1);
    assert.equal(hook.metrics().failed, 1);
    assert.equal(hook.metrics().deduped, 0);

    // 2. GitHub redelivers the EXACT SAME X-GitHub-Delivery -> succeeds with 202 woke: true!
    const retry = await fetch(`${srv.url}/api/github/webhooks`, {
      method: 'POST',
      headers,
      body: raw,
    });
    assert.equal(retry.status, 202);
    const retryJson = await retry.json();
    assert.equal(retryJson.woke, true);
    assert.equal(retryJson.duplicate, undefined);
    assert.equal(attempts, 2);
    assert.equal(hook.metrics().routed, 1);

    // 3. Subsequent duplicate after success IS deduped -> 202 duplicate: true, no extra wake.
    const dup = await fetch(`${srv.url}/api/github/webhooks`, {
      method: 'POST',
      headers,
      body: raw,
    });
    assert.equal(dup.status, 202);
    assert.equal((await dup.json()).duplicate, true);
    assert.equal(attempts, 2);
    assert.equal(hook.metrics().deduped, 1);

    // 4. Issue read-error skipReason also returns 503 without marking seen, and recovers on redelivery.
    let issueFail = true;
    const issueHook = createGithubHook({
      secret: SECRET,
      issueWatcher: {
        async checkIssue() {
          if (issueFail) {
            issueFail = false;
            return { checked: false, woke: false, skipReason: 'read-error' };
          }
          return { checked: true, woke: true, route: 'directive' };
        },
      },
    });
    const issueRaw = JSON.stringify({
      action: 'created',
      repository: { full_name: 'brightwire-ai/axle' },
      issue: { number: 2100 },
    });
    const issueReq = {
      rawBody: Buffer.from(issueRaw),
      body: JSON.parse(issueRaw),
      headers: {
        'x-github-event': 'issue_comment',
        'x-github-delivery': 'deliv-issue-retry',
        'x-hub-signature-256': sign(issueRaw),
      },
    };
    await assert.rejects(
      () => issueHook(issueReq),
      (err) => err.status === 503,
    );
    const recovered = await issueHook(issueReq);
    assert.equal(recovered.status, 202);
    assert.equal(recovered.body.woke, true);
  } finally {
    await srv.close();
  }
});
