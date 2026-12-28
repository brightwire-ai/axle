/** Zero-network unit tests for ControlApiClient covering every tool for spoke ('alpha') and 'hub'. */

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  type CallerContext,
  ControlApiClient,
  ControlApiHttpError,
  ControlApiValidationError,
  redactSecrets,
  scrubText,
} from '../control-api.js';

interface RecordedCall {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: unknown;
}

const TEST_TOKEN = 'mcp-github-internal-token-0123456789abcdef';
const BASE_URL = 'http://control-api.test:8080';
const REPO = 'example-org/example-repo';
const ENCODED_REPO = encodeURIComponent(REPO);

const SPOKE_CTX: CallerContext = {
  slug: 'alpha',
  persona: 'engineering',
  requestId: 'req-spoke-1',
};

const HUB_CTX: CallerContext = {
  slug: 'hub',
  persona: 'reviewer',
  requestId: 'req-hub-1',
};

function makeRecorder(responseBody: unknown = { ok: true }, status = 200) {
  const calls: RecordedCall[] = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    const headers: Record<string, string> = {};
    if (init?.headers && !Array.isArray(init.headers) && !(init.headers instanceof Headers)) {
      for (const [k, v] of Object.entries(init.headers)) {
        headers[k.toLowerCase()] = String(v);
      }
    }
    calls.push({
      url: String(input),
      method: init?.method ?? 'GET',
      headers,
      body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined,
    });
    return new Response(
      typeof responseBody === 'string' ? responseBody : JSON.stringify(responseBody),
      {
        status,
        headers: { 'content-type': 'application/json' },
      },
    );
  };
  const client = new ControlApiClient({ baseUrl: BASE_URL, token: TEST_TOKEN, fetchImpl });
  return { client, calls };
}

function assertHeaders(call: RecordedCall, ctx: CallerContext) {
  assert.equal(call.headers.authorization, `Bearer ${TEST_TOKEN}`);
  assert.equal(call.headers['x-axle-tenant'], ctx.slug);
  assert.equal(call.headers['x-axle-persona'], ctx.persona ?? undefined);
  assert.equal(call.headers['x-axle-request-id'], ctx.requestId ?? undefined);
}

test('spoke tenant routes every read, write, and destructive tool to /api/tenants/:slug/* and refuses pull_merge locally', async () => {
  const { client, calls } = makeRecorder();

  // Read tools (12 Control API tools)
  await client.listRepos(SPOKE_CTX);
  assert.equal(calls.at(-1)?.method, 'GET');
  assert.equal(calls.at(-1)?.url, `${BASE_URL}/api/tenants/alpha/hub-repo/repos`);
  assertHeaders(calls.at(-1) as RecordedCall, SPOKE_CTX);

  await client.getTree(SPOKE_CTX, { repo: REPO, path: 'docs', ref: 'main' });
  assert.equal(
    calls.at(-1)?.url,
    `${BASE_URL}/api/tenants/alpha/hub-repo/tree?repo=${ENCODED_REPO}&path=docs&ref=main`,
  );

  await client.getFile(SPOKE_CTX, { repo: REPO, path: 'README.md', ref: 'main' });
  assert.equal(
    calls.at(-1)?.url,
    `${BASE_URL}/api/tenants/alpha/hub-repo/file?repo=${ENCODED_REPO}&path=README.md&ref=main`,
  );

  await client.searchCode(SPOKE_CTX, { repo: REPO, q: 'tenantPolicy', page: 2, per_page: 15 });
  assert.equal(
    calls.at(-1)?.url,
    `${BASE_URL}/api/tenants/alpha/hub-repo/search?repo=${ENCODED_REPO}&q=tenantPolicy&page=2&per_page=15`,
  );

  await client.listIssues(SPOKE_CTX, { repo: REPO, state: 'all', page: 2, per_page: 25 });
  assert.equal(
    calls.at(-1)?.url,
    `${BASE_URL}/api/tenants/alpha/hub-repo/issues?repo=${ENCODED_REPO}&state=all&page=2&per_page=25`,
  );

  await client.getIssue(SPOKE_CTX, { repo: REPO, number: 12 });
  assert.equal(
    calls.at(-1)?.url,
    `${BASE_URL}/api/tenants/alpha/hub-repo/issues/12?repo=${ENCODED_REPO}`,
  );

  await client.listComments(SPOKE_CTX, { repo: REPO, number: 12, page: 1, per_page: 10 });
  assert.equal(
    calls.at(-1)?.url,
    `${BASE_URL}/api/tenants/alpha/hub-repo/issues/12/comments?repo=${ENCODED_REPO}&page=1&per_page=10`,
  );

  await client.getComment(SPOKE_CTX, { repo: REPO, id: '4567' });
  assert.equal(
    calls.at(-1)?.url,
    `${BASE_URL}/api/tenants/alpha/hub-repo/comments/4567?repo=${ENCODED_REPO}`,
  );

  await client.listPulls(SPOKE_CTX, {
    repo: REPO,
    state: 'open',
    head: 'feat/x',
    base: 'main',
    sort: 'updated',
    direction: 'desc',
  });
  assert.equal(
    calls.at(-1)?.url,
    `${BASE_URL}/api/tenants/alpha/hub-repo/pulls?repo=${ENCODED_REPO}&state=open&head=feat%2Fx&base=main&sort=updated&direction=desc`,
  );

  await client.getPull(SPOKE_CTX, { repo: REPO, number: 42 });
  assert.equal(
    calls.at(-1)?.url,
    `${BASE_URL}/api/tenants/alpha/hub-repo/pulls/42?repo=${ENCODED_REPO}`,
  );

  await client.getPullDiff(SPOKE_CTX, { repo: REPO, number: 42 });
  assert.equal(
    calls.at(-1)?.url,
    `${BASE_URL}/api/tenants/alpha/hub-repo/pulls/42/diff?repo=${ENCODED_REPO}`,
  );

  await client.issueStatus(SPOKE_CTX);
  assert.equal(calls.at(-1)?.url, `${BASE_URL}/api/tenants/alpha/hub-issue`);

  // Write tools (6)
  await client.fileIssue(SPOKE_CTX, { repo: REPO, title: 'Bug', body: 'Details' });
  assert.equal(calls.at(-1)?.method, 'POST');
  assert.equal(calls.at(-1)?.url, `${BASE_URL}/api/tenants/alpha/hub-issue`);
  assert.deepEqual(calls.at(-1)?.body, { repo: REPO, title: 'Bug', body: 'Details' });

  await client.createComment(SPOKE_CTX, { repo: REPO, number: 12, body: 'Looks good' });
  assert.equal(calls.at(-1)?.method, 'POST');
  assert.equal(calls.at(-1)?.url, `${BASE_URL}/api/tenants/alpha/hub-repo/issues/12/comments`);
  assert.deepEqual(calls.at(-1)?.body, { repo: REPO, body: 'Looks good' });

  await client.updateComment(SPOKE_CTX, { repo: REPO, id: 4567, body: 'Edited' });
  assert.equal(calls.at(-1)?.method, 'PATCH');
  assert.equal(calls.at(-1)?.url, `${BASE_URL}/api/tenants/alpha/hub-repo/comments/4567`);
  assert.deepEqual(calls.at(-1)?.body, { repo: REPO, body: 'Edited' });

  await client.manageLabels(SPOKE_CTX, {
    repo: REPO,
    number: 12,
    add: ['bug'],
    remove: ['triage'],
  });
  assert.equal(calls.at(-1)?.method, 'POST');
  assert.equal(calls.at(-1)?.url, `${BASE_URL}/api/tenants/alpha/hub-repo/issues/12/labels`);
  assert.deepEqual(calls.at(-1)?.body, { repo: REPO, add: ['bug'], remove: ['triage'] });

  await client.pullDraftReady(SPOKE_CTX, { repo: REPO, number: 42, draft: true });
  assert.equal(calls.at(-1)?.method, 'POST');
  assert.equal(calls.at(-1)?.url, `${BASE_URL}/api/tenants/alpha/hub-repo/pulls/42/draft`);
  assert.deepEqual(calls.at(-1)?.body, { repo: REPO });

  await client.pullDraftReady(SPOKE_CTX, { repo: REPO, number: 42, draft: false });
  assert.equal(calls.at(-1)?.url, `${BASE_URL}/api/tenants/alpha/hub-repo/pulls/42/ready`);
  assert.deepEqual(calls.at(-1)?.body, { repo: REPO });

  await client.pullReview(SPOKE_CTX, {
    repo: REPO,
    number: 42,
    event: 'REQUEST_CHANGES',
    body: 'Please add a test',
  });
  assert.equal(calls.at(-1)?.method, 'POST');
  assert.equal(calls.at(-1)?.url, `${BASE_URL}/api/tenants/alpha/hub-repo/pulls/42/reviews`);
  assert.deepEqual(calls.at(-1)?.body, {
    repo: REPO,
    event: 'REQUEST_CHANGES',
    body: 'Please add a test',
  });

  // Destructive tools (4)
  await client.deleteComment(SPOKE_CTX, { repo: REPO, id: 4567 });
  assert.equal(calls.at(-1)?.method, 'DELETE');
  assert.equal(
    calls.at(-1)?.url,
    `${BASE_URL}/api/tenants/alpha/hub-repo/comments/4567?repo=${ENCODED_REPO}`,
  );

  await client.closeIssue(SPOKE_CTX, { repo: REPO, number: 12 });
  assert.equal(calls.at(-1)?.method, 'POST');
  assert.equal(calls.at(-1)?.url, `${BASE_URL}/api/tenants/alpha/hub-repo/issues/12/state`);
  assert.deepEqual(calls.at(-1)?.body, { repo: REPO, state: 'closed' });

  await client.closePull(SPOKE_CTX, { repo: REPO, number: 42, state: 'open' });
  assert.equal(calls.at(-1)?.method, 'POST');
  assert.equal(calls.at(-1)?.url, `${BASE_URL}/api/tenants/alpha/hub-repo/pulls/42/state`);
  assert.deepEqual(calls.at(-1)?.body, { repo: REPO, state: 'open' });

  // github_pull_merge hard-refused locally for spoke without invoking fetch
  const beforeMergeCalls = calls.length;
  await assert.rejects(
    () => client.pullMerge(SPOKE_CTX, { repo: REPO, number: 42 }),
    (e: unknown) => e instanceof ControlApiHttpError && e.status === 403,
  );
  assert.equal(calls.length, beforeMergeCalls, 'spoke pullMerge must not call Control API');
});

test('hub tenant routes every tool to /api/repos/:repo/* with encodeURIComponent(repo)', async () => {
  const { client, calls } = makeRecorder();

  await client.listRepos(HUB_CTX);
  assert.equal(calls.at(-1)?.url, `${BASE_URL}/api/repos`);
  assertHeaders(calls.at(-1) as RecordedCall, HUB_CTX);

  await client.getTree(HUB_CTX, { repo: REPO, path: 'src', ref: 'main' });
  assert.equal(calls.at(-1)?.url, `${BASE_URL}/api/repos/${ENCODED_REPO}/tree?path=src&ref=main`);

  await client.getFile(HUB_CTX, { repo: REPO, path: 'package.json' });
  assert.equal(calls.at(-1)?.url, `${BASE_URL}/api/repos/${ENCODED_REPO}/file?path=package.json`);

  await client.searchCode(HUB_CTX, { repo: REPO, q: 'foo', page: 1, per_page: 20 });
  assert.equal(
    calls.at(-1)?.url,
    `${BASE_URL}/api/repos/${ENCODED_REPO}/search?q=foo&kind=code&page=1&per_page=20`,
  );

  await client.listIssues(HUB_CTX, { repo: REPO, state: 'open', from: 'alpha', affects: 'beta' });
  assert.equal(
    calls.at(-1)?.url,
    `${BASE_URL}/api/repos/${ENCODED_REPO}/issues?state=open&from=alpha&affects=beta`,
  );

  await client.getIssue(HUB_CTX, { repo: REPO, number: 10 });
  assert.equal(calls.at(-1)?.url, `${BASE_URL}/api/repos/${ENCODED_REPO}/issues/10`);

  await client.listComments(HUB_CTX, { repo: REPO, number: 10, page: 2, per_page: 50 });
  assert.equal(
    calls.at(-1)?.url,
    `${BASE_URL}/api/repos/${ENCODED_REPO}/issues/10/comments?page=2&per_page=50`,
  );

  await client.getComment(HUB_CTX, { repo: REPO, id: 901 });
  assert.equal(calls.at(-1)?.url, `${BASE_URL}/api/repos/${ENCODED_REPO}/comments/901`);

  await client.listPulls(HUB_CTX, { repo: REPO, state: 'closed', base: 'main' });
  assert.equal(
    calls.at(-1)?.url,
    `${BASE_URL}/api/repos/${ENCODED_REPO}/pulls?state=closed&base=main`,
  );

  await client.getPull(HUB_CTX, { repo: REPO, number: 99 });
  assert.equal(calls.at(-1)?.url, `${BASE_URL}/api/repos/${ENCODED_REPO}/pulls/99`);

  await client.getPullDiff(HUB_CTX, { repo: REPO, number: 99 });
  assert.equal(calls.at(-1)?.url, `${BASE_URL}/api/repos/${ENCODED_REPO}/pulls/99/diff`);

  const HEAD_SHA = 'a'.repeat(40);
  await client.getPullDiff(HUB_CTX, {
    repo: REPO,
    number: 99,
    page: 2,
    offset: 1024,
    limit: 2048,
    head_sha: HEAD_SHA,
  });
  assert.equal(
    calls.at(-1)?.url,
    `${BASE_URL}/api/repos/${ENCODED_REPO}/pulls/99/diff?page=2&offset=1024&limit=2048&headSha=${HEAD_SHA}`,
  );
  await client.getPullDiff(SPOKE_CTX, {
    repo: REPO,
    number: 42,
    offset: 2048,
    limit: 4096,
    head_sha: HEAD_SHA,
  });
  assert.equal(
    calls.at(-1)?.url,
    `${BASE_URL}/api/tenants/alpha/hub-repo/pulls/42/diff?repo=${ENCODED_REPO}&offset=2048&limit=4096&headSha=${HEAD_SHA}`,
  );

  await client.issueStatus(HUB_CTX);
  assert.equal(calls.at(-1)?.url, `${BASE_URL}/api/tenants/hub/hub-issue`);

  await client.fileIssue(HUB_CTX, {
    repo: REPO,
    title: 'Hub issue',
    body: 'Body text',
    labels: ['bug'],
    affects: 'alpha',
    request_id: 'req-abc',
  });
  assert.equal(calls.at(-1)?.method, 'POST');
  assert.equal(calls.at(-1)?.url, `${BASE_URL}/api/repos/${ENCODED_REPO}/issues`);
  assert.deepEqual(calls.at(-1)?.body, {
    title: 'Hub issue',
    body: 'Body text',
    labels: ['bug'],
    affects: 'alpha',
    requestId: 'req-abc',
  });

  await client.createComment(HUB_CTX, { repo: REPO, number: 10, body: 'Hub note' });
  assert.equal(calls.at(-1)?.url, `${BASE_URL}/api/repos/${ENCODED_REPO}/issues/10/comments`);
  assert.deepEqual(calls.at(-1)?.body, { body: 'Hub note' });

  await client.updateComment(HUB_CTX, { repo: REPO, id: 901, body: 'Updated hub note' });
  assert.equal(calls.at(-1)?.method, 'PATCH');
  assert.equal(calls.at(-1)?.url, `${BASE_URL}/api/repos/${ENCODED_REPO}/comments/901`);
  assert.deepEqual(calls.at(-1)?.body, { body: 'Updated hub note' });

  await client.manageLabels(HUB_CTX, { repo: REPO, number: 10, add: ['enhancement'] });
  assert.equal(calls.at(-1)?.url, `${BASE_URL}/api/repos/${ENCODED_REPO}/issues/10/labels`);
  assert.deepEqual(calls.at(-1)?.body, { add: ['enhancement'], remove: [] });

  await client.pullDraftReady(HUB_CTX, { repo: REPO, number: 99, draft: false });
  assert.equal(calls.at(-1)?.url, `${BASE_URL}/api/repos/${ENCODED_REPO}/pulls/99/ready`);
  assert.deepEqual(calls.at(-1)?.body, {});

  await client.pullReview(HUB_CTX, { repo: REPO, number: 99, event: 'APPROVE' });
  assert.equal(calls.at(-1)?.url, `${BASE_URL}/api/repos/${ENCODED_REPO}/pulls/99/reviews`);
  assert.deepEqual(calls.at(-1)?.body, { event: 'APPROVE' });

  await client.deleteComment(HUB_CTX, { repo: REPO, id: 901 });
  assert.equal(calls.at(-1)?.method, 'DELETE');
  assert.equal(calls.at(-1)?.url, `${BASE_URL}/api/repos/${ENCODED_REPO}/comments/901`);

  const sha = 'a'.repeat(40);
  await client.pullMerge(HUB_CTX, { repo: REPO, number: 99, sha });
  assert.equal(calls.at(-1)?.method, 'POST');
  assert.equal(calls.at(-1)?.url, `${BASE_URL}/api/repos/${ENCODED_REPO}/pulls/99/merge`);
  assert.deepEqual(calls.at(-1)?.body, { sha });

  await client.closeIssue(HUB_CTX, { repo: REPO, number: 10 });
  assert.equal(calls.at(-1)?.method, 'POST');
  assert.equal(calls.at(-1)?.url, `${BASE_URL}/api/repos/${ENCODED_REPO}/issues/10`);
  assert.deepEqual(calls.at(-1)?.body, { state: 'closed' });

  await client.closePull(HUB_CTX, { repo: REPO, number: 99 });
  assert.equal(calls.at(-1)?.method, 'POST');
  assert.equal(calls.at(-1)?.url, `${BASE_URL}/api/repos/${ENCODED_REPO}/pulls/99`);
  assert.deepEqual(calls.at(-1)?.body, { state: 'closed' });
});

test('reads CONTROL_API_TOKEN_FILE, rejects invalid inputs, and scrubs secrets from upstream errors', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mcp-github-test-'));
  const tokenPath = join(dir, 'token');
  writeFileSync(tokenPath, `${TEST_TOKEN}\n`, 'utf8');
  try {
    const calls: RecordedCall[] = [];
    const client = new ControlApiClient({
      baseUrl: BASE_URL,
      tokenFile: tokenPath,
      fetchImpl: async (input, init) => {
        const headers: Record<string, string> = {};
        if (init?.headers && !Array.isArray(init.headers) && !(init.headers instanceof Headers)) {
          for (const [k, v] of Object.entries(init.headers)) headers[k.toLowerCase()] = String(v);
        }
        calls.push({ url: String(input), method: init?.method ?? 'GET', headers, body: undefined });
        return new Response(
          JSON.stringify({
            error: `bad auth Bearer secret-abc-123 and ghp_abcdefghijklmnopqrstuvwxyz123456 and ${TEST_TOKEN}`,
          }),
          { status: 403, headers: { 'content-type': 'application/json' } },
        );
      },
    });
    assert.equal(client.configured, true);
    assert.equal(client.tokenSource, 'file');

    await assert.rejects(
      () => client.listRepos(SPOKE_CTX),
      (e: unknown) => {
        assert.ok(e instanceof ControlApiHttpError);
        assert.equal(e.status, 403);
        assert.doesNotMatch(e.message, /secret-abc-123/);
        assert.doesNotMatch(e.message, /ghp_/);
        assert.doesNotMatch(e.message, new RegExp(TEST_TOKEN));
        assert.match(e.message, /\[REDACTED\]/);
        return true;
      },
    );

    // Input validation fails closed before fetch
    const beforeValidation = calls.length;
    await assert.rejects(
      () => client.getTree(SPOKE_CTX, { repo: '../etc/passwd' }),
      ControlApiValidationError,
    );
    await assert.rejects(
      () => client.getTree(SPOKE_CTX, { repo: 'https://github.com/a/b' }),
      ControlApiValidationError,
    );
    await assert.rejects(
      () => client.getIssue(SPOKE_CTX, { repo: REPO, number: 0 }),
      ControlApiValidationError,
    );
    await assert.rejects(
      () => client.pullMerge(HUB_CTX, { repo: REPO, number: 1, sha: 'not-a-sha' }),
      ControlApiValidationError,
    );
    assert.equal(calls.length, beforeValidation);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  // Direct scrubber / redactor coverage
  const scrubbed = scrubText(
    'token ghs_1234567890abcdef1234567890 and github_pat_abcdef1234567890 and eyJhbGciOi.eyJzdWIiOi.sig123456',
  );
  assert.doesNotMatch(scrubbed, /ghs_|github_pat_|eyJhbGciOi/);
  const fakePem = [
    '-----BEGIN ',
    'PRIVATE KEY-----\nFAKEKEYBODY\n-----END ',
    'PRIVATE KEY-----',
  ].join('');
  const longSafe = 'a'.repeat(1200);
  const redacted = redactSecrets({
    ok: true,
    token: 'raw-secret',
    nested: {
      apiKey: 'raw-key',
      body: `safe text ${longSafe} header Bearer topsecret-token-999 jwt eyJhbGciOi.eyJzdWIiOi.sig123456 pem ${fakePem}`,
    },
  });
  assert.equal(redacted.token, '[REDACTED]');
  assert.equal(redacted.nested.apiKey, '[REDACTED]');
  assert.doesNotMatch(redacted.nested.body, /topsecret-token-999|eyJhbGciOi|FAKEKEYBODY/);
  assert.match(redacted.nested.body, /Bearer \[REDACTED\]/);
  assert.ok(redacted.nested.body.includes(longSafe), 'must not truncate safe response text');
});
