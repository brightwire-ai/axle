/** Zero-network unit tests for CustomerGithubClient covering all 20 repo-scoped tools, listRepos, App JWT/cache, security caps, and scrubbing. */

import assert from 'node:assert/strict';
import { createVerify, generateKeyPairSync } from 'node:crypto';
import { test } from 'node:test';
import { ControlApiHttpError, ControlApiValidationError } from '../control-api.js';
import {
  CustomerGithubClient,
  GITHUB_API_BASE_URL,
  MAX_CONTENT_BYTES,
  mintAppJwt,
  stripSearchScopeQualifiers,
  utf8OffsetSlice,
} from '../customer-github.js';
import type { CustomerGithubCreds } from '../tenants.js';

const { privateKey: RSA_KEY_1, publicKey: RSA_PUB_1 } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  publicKeyEncoding: { type: 'spki', format: 'pem' },
});

const { privateKey: RSA_KEY_2 } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  publicKeyEncoding: { type: 'spki', format: 'pem' },
});

const TEST_PAT = 'ghp_customerSecretToken1234567890abcdef';
const REPO = 'customer-org/app';

const PAT_CREDS: CustomerGithubCreds = {
  slug: 'alpha',
  auth: { mode: 'pat', token: TEST_PAT },
  orgs: ['customer-org'],
  repos: [],
  source: 'test',
};

interface RecordedRequest {
  url: string;
  method: string;
  headers: Record<string, string>;
  redirect: string | undefined;
  body: unknown;
}

function makeClient(
  handler: (req: RecordedRequest) => Response | Promise<Response>,
  opts: { apiBaseUrl?: string; now?: () => number } = {},
) {
  const calls: RecordedRequest[] = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    const headers: Record<string, string> = {};
    if (init?.headers && !Array.isArray(init.headers) && !(init.headers instanceof Headers)) {
      for (const [k, v] of Object.entries(init.headers)) {
        headers[k.toLowerCase()] = String(v);
      }
    }
    const rec: RecordedRequest = {
      url: String(input),
      method: init?.method ?? 'GET',
      headers,
      redirect: init?.redirect,
      body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined,
    };
    calls.push(rec);
    return handler(rec);
  };
  const client = new CustomerGithubClient({
    apiBaseUrl: opts.apiBaseUrl,
    fetchImpl,
    now: opts.now,
  });
  return { client, calls };
}

function jsonRes(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

test('default apiBaseUrl is hardcoded https://api.github.com and every fetch sets redirect: error', async () => {
  const { client, calls } = makeClient(() =>
    jsonRes([{ name: 'README.md', path: 'README.md', type: 'file', size: 10, sha: 'abc' }]),
  );
  assert.equal(client.apiBaseUrl, 'https://api.github.com');
  assert.equal(GITHUB_API_BASE_URL, 'https://api.github.com');

  await client.getTree(PAT_CREDS, { repo: REPO });
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.url, 'https://api.github.com/repos/customer-org/app/contents');
  assert.equal(calls[0]?.redirect, 'error');
  assert.equal(calls[0]?.headers.authorization, `Bearer ${TEST_PAT}`);
});

test('all 20 repo-scoped operations + listRepos hit exact GitHub REST/GraphQL endpoints', async () => {
  const { client, calls } = makeClient((req) => {
    if (req.url.endsWith('/orgs/customer-org/repos?per_page=100&page=1')) {
      return jsonRes([
        {
          full_name: 'customer-org/app',
          name: 'app',
          description: 'Customer app',
          default_branch: 'main',
          private: true,
          html_url: 'https://github.com/customer-org/app',
          pushed_at: '2026-12-01T00:00:00Z',
        },
        {
          full_name: 'other-org/ignored',
          name: 'ignored',
          default_branch: 'main',
          private: true,
        },
      ]);
    }
    if (req.url.includes('/contents/src')) {
      return jsonRes([
        { name: 'b.ts', path: 'src/b.ts', type: 'file', size: 10, sha: 's1' },
        { name: 'dir', path: 'src/dir', type: 'dir', size: 0, sha: 's2' },
      ]);
    }
    if (req.url.includes('/contents/README.md')) {
      return jsonRes({
        type: 'file',
        encoding: 'base64',
        size: 11,
        sha: 'file-sha',
        content: Buffer.from('hello world', 'utf8').toString('base64'),
        html_url: 'https://github.com/customer-org/app/blob/main/README.md',
      });
    }
    if (req.url.includes('/search/code')) {
      return jsonRes({
        total_count: 1,
        incomplete_results: false,
        items: [
          {
            path: 'src/index.ts',
            name: 'index.ts',
            sha: 'sha1',
            html_url: 'https://github.com/customer-org/app/blob/main/src/index.ts',
            score: 1.0,
            text_matches: [{ fragment: 'export function run()' }],
          },
        ],
      });
    }
    if (
      req.method === 'GET' &&
      req.url.endsWith('/pulls/42') &&
      req.headers.accept === 'application/vnd.github.diff'
    ) {
      return new Response('diff --git a/a.ts b/a.ts\n+const x = 1;\n', { status: 200 });
    }
    if (req.method === 'GET' && req.url.endsWith('/pulls/42')) {
      return jsonRes({
        number: 42,
        node_id: 'PR_kwDO123',
        title: 'Test PR',
        body: 'PR body',
        state: 'open',
        draft: false,
        mergeable_state: 'clean',
        user: { login: 'alice' },
        head: { ref: 'feat/x', sha: 'a'.repeat(40), repo: { full_name: REPO } },
        base: { ref: 'main' },
        labels: [{ name: 'enhancement' }],
      });
    }
    if (req.method === 'POST' && req.url.endsWith('/graphql')) {
      const q = String((req.body as { query?: string })?.query ?? '');
      if (q.includes('convertPullRequestToDraft')) {
        return jsonRes({ data: { convertPullRequestToDraft: { pullRequest: { isDraft: true } } } });
      }
      return jsonRes({
        data: { markPullRequestReadyForReview: { pullRequest: { isDraft: false } } },
      });
    }
    if (req.method === 'POST' && req.url.endsWith('/issues/10/labels')) {
      return jsonRes([{ name: 'bug' }, { name: 'triaged' }]);
    }
    if (req.method === 'DELETE' && req.url.includes('/issues/10/labels/')) {
      return jsonRes([{ name: 'bug' }]);
    }
    if (req.method === 'DELETE' && req.url.includes('/issues/comments/')) {
      return new Response(null, { status: 204 });
    }
    if (req.method === 'PUT' && req.url.endsWith('/pulls/42/merge')) {
      return jsonRes({
        merged: true,
        sha: 'b'.repeat(40),
        message: 'Pull Request successfully merged',
      });
    }
    if (req.url.includes('/issues/10/comments')) {
      if (req.method === 'POST') return jsonRes({ id: 501, html_url: 'https://github.com/c/501' });
      return jsonRes([
        {
          id: 501,
          body: 'hi',
          user: { login: 'alice' },
          issue_url: 'https://api.github.com/repos/customer-org/app/issues/10',
        },
      ]);
    }
    if (req.url.includes('/issues/comments/501')) {
      return jsonRes({
        id: 501,
        body: 'edited',
        user: { login: 'alice' },
        html_url: 'https://github.com/c/501',
      });
    }
    if (req.url.includes('/pulls/42/reviews')) {
      return jsonRes({ id: 88, state: 'APPROVED', html_url: 'https://github.com/r/88' });
    }
    if (req.url.includes('/pulls?')) {
      return jsonRes([{ number: 42, title: 'Test PR', state: 'open', draft: false }]);
    }
    if (req.url.includes('/issues?')) {
      return jsonRes([{ number: 10, title: 'Bug', state: 'open', labels: [{ name: 'bug' }] }]);
    }
    if (req.url.endsWith('/issues') && req.method === 'POST') {
      return jsonRes({
        number: 11,
        state: 'open',
        html_url: 'https://github.com/i/11',
        labels: [{ name: 'bug' }],
      });
    }
    return jsonRes({ number: 10, title: 'Bug', state: 'closed', body: 'done' });
  });

  // listRepos filters strictly to scope and tags backend: 'customer-github'
  const repos = await client.listRepos(PAT_CREDS, { orgs: ['customer-org'], repos: [] });
  assert.equal(repos.length, 1);
  assert.equal(repos[0]?.repo, 'customer-org/app');
  assert.equal(repos[0]?.backend, 'customer-github');

  // 1. getTree
  const tree = (await client.getTree(PAT_CREDS, { repo: REPO, path: 'src', ref: 'main' })) as {
    entries: { type: string }[];
  };
  assert.equal(tree.entries[0]?.type, 'dir');

  // 2. getFile
  const file = (await client.getFile(PAT_CREDS, {
    repo: REPO,
    path: 'README.md',
    ref: 'main',
  })) as {
    text: string;
  };
  assert.equal(file.text, 'hello world');

  // 3. searchCode
  const search = (await client.searchCode(PAT_CREDS, {
    repo: REPO,
    q: 'run repo:evil/secret org:other-org user:bob',
    page: 1,
    per_page: 10,
  })) as { q: string; count: number };
  assert.equal(search.q, 'run');
  assert.equal(search.count, 1);
  const searchUrl = calls.at(-1)?.url ?? '';
  assert.equal(new URL(searchUrl).searchParams.get('q'), 'run repo:customer-org/app');
  assert.ok(!searchUrl.includes('evil'), searchUrl);
  assert.ok(!searchUrl.includes('other-org'), searchUrl);

  // 4-10: read issues, comments, pulls, diff
  await client.listIssues(PAT_CREDS, { repo: REPO, state: 'all' });
  await client.getIssue(PAT_CREDS, { repo: REPO, number: 10 });
  await client.listComments(PAT_CREDS, { repo: REPO, number: 10 });
  await client.getComment(PAT_CREDS, { repo: REPO, id: 501 });
  assert.equal(
    calls.at(-1)?.url,
    'https://api.github.com/repos/customer-org/app/issues/comments/501',
  );
  await client.listPulls(PAT_CREDS, { repo: REPO, state: 'open', head: 'feat/x', base: 'main' });
  await client.getPull(PAT_CREDS, { repo: REPO, number: 42 });
  const diff = (await client.getPullDiff(PAT_CREDS, { repo: REPO, number: 42 })) as {
    diff: string;
    truncated: boolean;
  };
  assert.equal(diff.truncated, false);
  assert.match(diff.diff, /\+const x = 1;/);

  // 11-16: write ops
  await client.fileIssue(PAT_CREDS, { repo: REPO, title: 'Bug', body: 'Details', labels: ['bug'] });
  await client.createComment(PAT_CREDS, { repo: REPO, number: 10, body: 'Hello' });
  await client.updateComment(PAT_CREDS, { repo: REPO, id: 501, body: 'Updated' });
  assert.equal(calls.at(-1)?.method, 'PATCH');
  assert.equal(
    calls.at(-1)?.url,
    'https://api.github.com/repos/customer-org/app/issues/comments/501',
  );

  const lblRes = (await client.manageLabels(PAT_CREDS, {
    repo: REPO,
    number: 10,
    add: ['bug', 'triaged'],
    remove: ['triaged'],
  })) as { labels: string[] };
  assert.deepEqual(lblRes.labels, ['bug']);

  const toDraft = (await client.pullDraftReady(PAT_CREDS, {
    repo: REPO,
    number: 42,
    draft: true,
  })) as { draft: boolean; already: boolean };
  assert.equal(toDraft.draft, true);
  assert.equal(toDraft.already, false);
  assert.equal(calls.at(-1)?.url, 'https://api.github.com/graphql');

  await client.pullReview(PAT_CREDS, { repo: REPO, number: 42, event: 'APPROVE', body: 'LGTM' });

  // 17-20: destructive ops
  await client.deleteComment(PAT_CREDS, { repo: REPO, id: 501 });
  assert.equal(calls.at(-1)?.method, 'DELETE');
  assert.equal(
    calls.at(-1)?.url,
    'https://api.github.com/repos/customer-org/app/issues/comments/501',
  );

  const merged = (await client.pullMerge(PAT_CREDS, {
    repo: REPO,
    number: 42,
    sha: 'a'.repeat(40),
  })) as { merged: boolean };
  assert.equal(merged.merged, true);
  assert.equal(calls.at(-1)?.method, 'PUT');
  assert.deepEqual(calls.at(-1)?.body, { merge_method: 'squash', sha: 'a'.repeat(40) });

  await client.closeIssue(PAT_CREDS, { repo: REPO, number: 10, state: 'closed' });
  await client.closePull(PAT_CREDS, { repo: REPO, number: 42, state: 'closed' });
});

test('RS256 App JWT minting, installation token caching, expiry refresh, key-rotation invalidation, and cross-tenant isolation', async () => {
  let clockMs = Date.parse('2026-12-17T12:00:00Z');
  let mintCount = 0;

  const { client, calls } = makeClient(
    (req) => {
      if (req.url.endsWith('/app/installations/777/access_tokens')) {
        mintCount += 1;
        // Verify RS256 JWT header, claims (iat = now - 30s, exp = iat + 540s), and signature
        const jwt = (req.headers.authorization ?? '').replace(/^Bearer\s+/, '');
        const [hdrB64, payB64, sigB64] = jwt.split('.');
        assert.ok(hdrB64 && payB64 && sigB64);
        const hdr = JSON.parse(Buffer.from(hdrB64, 'base64url').toString('utf8'));
        const pay = JSON.parse(Buffer.from(payB64, 'base64url').toString('utf8'));
        assert.equal(hdr.alg, 'RS256');
        assert.equal(pay.iss, '12345');
        assert.equal(pay.iat, Math.floor(clockMs / 1000) - 30);
        assert.equal(pay.exp, pay.iat + 540);
        if (mintCount <= 2) {
          const v = createVerify('RSA-SHA256');
          v.update(`${hdrB64}.${payB64}`);
          assert.equal(v.verify(RSA_PUB_1, Buffer.from(sigB64, 'base64url')), true);
        }
        return jsonRes({
          token: `ghs_installTokenNumber${mintCount}abcdef1234`,
          expires_at: new Date(clockMs + 10 * 60_000).toISOString(),
        });
      }
      return jsonRes({ number: 1, title: 'Issue', state: 'open' });
    },
    { now: () => clockMs },
  );

  const appCredsAlpha1: CustomerGithubCreds = {
    slug: 'alpha',
    auth: { mode: 'app', appId: '12345', installationId: '777', privateKeyPem: RSA_KEY_1 },
    orgs: ['customer-org'],
    repos: [],
    source: 'test',
  };

  // Call 1 -> mints installation token #1
  await client.getIssue(appCredsAlpha1, { repo: REPO, number: 1 });
  assert.equal(mintCount, 1);

  // Call 2 within TTL -> cache hit (no new mint)
  clockMs += 5 * 60_000;
  await client.getIssue(appCredsAlpha1, { repo: REPO, number: 1 });
  assert.equal(mintCount, 1);

  // Advance into exp - 60s refresh window -> refreshes token #2
  clockMs += 4 * 60_000 + 5_000;
  await client.getIssue(appCredsAlpha1, { repo: REPO, number: 1 });
  assert.equal(mintCount, 2);

  // Cross-tenant cache isolation: beta with same appId/installationId MUST NOT reuse alpha's token!
  const appCredsBeta: CustomerGithubCreds = {
    ...appCredsAlpha1,
    slug: 'beta',
  };
  await client.getIssue(appCredsBeta, { repo: REPO, number: 1 });
  assert.equal(mintCount, 3, 'different tenant slug must have isolated cache entry');

  // Key rotation on alpha -> sha256(privateKeyPem) changes -> immediate cache miss -> token #4
  const appCredsAlphaRotated: CustomerGithubCreds = {
    slug: 'alpha',
    auth: { mode: 'app', appId: '12345', installationId: '777', privateKeyPem: RSA_KEY_2 },
    orgs: ['customer-org'],
    repos: [],
    source: 'test',
  };
  await client.getIssue(appCredsAlphaRotated, { repo: REPO, number: 1 });
  assert.equal(mintCount, 4, 'rotated private key must immediately invalidate token cache');
  assert.ok(calls.every((c) => c.redirect === 'error'));

  // Standalone mintAppJwt check
  const standalone = mintAppJwt('99', RSA_KEY_1, () => clockMs);
  assert.equal(standalone.split('.').length, 3);
});

test('searchCode strips caller repo:/org:/user:/owner: qualifiers, rejects empty query, and post-filters out-of-scope hits', async () => {
  assert.equal(
    stripSearchScopeQualifiers('foo repo:other/repo -org:evil user:"bob" owner:victim bar'),
    'foo bar',
  );
  const { client } = makeClient(() =>
    jsonRes({
      total_count: 2,
      incomplete_results: false,
      items: [
        {
          path: 'in-scope.ts',
          name: 'in-scope.ts',
          sha: 's1',
          repository: { full_name: 'Customer-Org/App' },
          text_matches: [{ fragment: 'ok' }],
        },
        {
          path: 'leaked.ts',
          name: 'leaked.ts',
          sha: 's2',
          repository: { full_name: 'other-org/secret-repo' },
          text_matches: [{ fragment: 'leaked' }],
        },
      ],
    }),
  );

  const res = (await client.searchCode(PAT_CREDS, {
    repo: REPO,
    q: 'owner:other-org secret',
  })) as { count: number; total: number; items: { path: string }[] };
  assert.equal(res.count, 1);
  assert.equal(res.total, 1);
  assert.deepEqual(
    res.items.map((i) => i.path),
    ['in-scope.ts'],
  );

  await assert.rejects(
    () => client.searchCode(PAT_CREDS, { repo: REPO, q: 'repo:other/repo org:evil owner:victim' }),
    (e: unknown) => e instanceof ControlApiValidationError,
  );
});

test('getFile enforces 256 KiB cap and rejects binary, symlink, submodule, directory, and traversal', async () => {
  // > 256 KiB rejected (413)
  const bigClient = makeClient(() =>
    jsonRes({
      type: 'file',
      encoding: 'base64',
      size: MAX_CONTENT_BYTES + 1,
      content: Buffer.from('x'.repeat(10)).toString('base64'),
    }),
  ).client;
  await assert.rejects(
    () => bigClient.getFile(PAT_CREDS, { repo: REPO, path: 'big.txt' }),
    (e: unknown) => e instanceof ControlApiHttpError && e.status === 413,
  );

  // Binary NUL bytes rejected (415)
  const binClient = makeClient(() =>
    jsonRes({
      type: 'file',
      encoding: 'base64',
      size: 8,
      content: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02, 0x03]).toString('base64'),
    }),
  ).client;
  await assert.rejects(
    () => binClient.getFile(PAT_CREDS, { repo: REPO, path: 'img.png' }),
    (e: unknown) => e instanceof ControlApiHttpError && e.status === 415,
  );

  // Symlink rejected (415)
  const symClient = makeClient(() => jsonRes({ type: 'symlink', target: '/etc/passwd' })).client;
  await assert.rejects(
    () => symClient.getFile(PAT_CREDS, { repo: REPO, path: 'link' }),
    (e: unknown) => e instanceof ControlApiHttpError && e.status === 415,
  );

  // Submodule rejected (415)
  const subClient = makeClient(() => jsonRes({ type: 'submodule' })).client;
  await assert.rejects(
    () => subClient.getFile(PAT_CREDS, { repo: REPO, path: 'sub' }),
    (e: unknown) => e instanceof ControlApiHttpError && e.status === 415,
  );

  // Directory rejected (400)
  const dirClient = makeClient(() => jsonRes([{ name: 'a.ts', type: 'file' }])).client;
  await assert.rejects(
    () => dirClient.getFile(PAT_CREDS, { repo: REPO, path: 'src' }),
    (e: unknown) => e instanceof ControlApiHttpError && e.status === 400,
  );

  // Traversal rejected
  await assert.rejects(
    () => dirClient.getFile(PAT_CREDS, { repo: REPO, path: '../secret.txt' }),
    (e: unknown) => e instanceof ControlApiValidationError,
  );
});

test('getPullDiff enforces 256 KiB cap and scrubs active PAT, ghs_ token, and private key in 200 responses and errors', async () => {
  const customToken = 'custom_nonprefixed_pat_secret_987654321';
  const creds: CustomerGithubCreds = {
    slug: 'alpha',
    auth: { mode: 'pat', token: customToken },
    orgs: ['customer-org'],
    repos: [],
    source: 'test',
  };

  // Oversized diff with leaked secrets inside the diff text
  const oversizedDiff = `token=${customToken}\nghs=ghs_leakedInstallToken1234567890\n${'a'.repeat(MAX_CONTENT_BYTES + 1000)}`;
  const { client: diffClient } = makeClient(() => new Response(oversizedDiff, { status: 200 }));
  const diffRes = (await diffClient.getPullDiff(creds, { repo: REPO, number: 1 })) as {
    truncated: boolean;
    diff: string;
  };
  assert.equal(diffRes.truncated, true);
  assert.ok(!diffRes.diff.includes(customToken), 'active PAT scrubbed from 200 diff');
  assert.ok(!diffRes.diff.includes('ghs_leakedInstallToken1234567890'), 'ghs_ token scrubbed');
  assert.match(diffRes.diff, /\[diff truncated at 262144 bytes\]/);

  // Paginated diff reassembles complete content and guards head_sha (409 on mismatch).
  const fullDiff = `diff --git a/app.py b/app.py\n+${'z'.repeat(2500)}\n`;
  const SHA_MATCH = '1'.repeat(40);
  const SHA_OTHER = '2'.repeat(40);
  const { client: pagedClient } = makeClient((req) => {
    const accept = String(req.headers?.accept || req.headers?.Accept || '');
    if (req.url.includes('/pulls/7') && accept !== 'application/vnd.github.diff') {
      return jsonRes({
        number: 7,
        state: 'open',
        head: { sha: SHA_MATCH, ref: 'main' },
        base: { sha: '0'.repeat(40), ref: 'main' },
      });
    }
    return new Response(fullDiff, { status: 200 });
  });
  const p1 = (await pagedClient.getPullDiff(creds, {
    repo: REPO,
    number: 7,
    page: 1,
    limit: 1024,
    head_sha: SHA_MATCH,
  })) as { diff: string; hasNext: boolean; nextOffset: number };
  const p2 = (await pagedClient.getPullDiff(creds, {
    repo: REPO,
    number: 7,
    offset: p1.nextOffset,
    limit: 2048,
    head_sha: SHA_MATCH,
  })) as { diff: string; complete: boolean };
  assert.equal(p1.hasNext, true);
  assert.equal(p2.complete, true);
  assert.equal(p1.diff + p2.diff, fullDiff);
  await assert.rejects(
    () => pagedClient.getPullDiff(creds, { repo: REPO, number: 7, head_sha: SHA_OTHER }),
    (e: unknown) => e instanceof Error && /head_sha moved/.test(e.message),
  );

  // File response with leaked PEM and active PAT
  const fileText = `KEY=${customToken}\n${RSA_KEY_1}\n`;
  const { client: fileClient } = makeClient(() =>
    jsonRes({
      type: 'file',
      encoding: 'base64',
      size: Buffer.byteLength(fileText),
      content: Buffer.from(fileText, 'utf8').toString('base64'),
    }),
  );
  const fileRes = (await fileClient.getFile(creds, { repo: REPO, path: 'config.txt' })) as {
    text: string;
  };
  assert.ok(!fileRes.text.includes(customToken));
  assert.ok(!fileRes.text.includes('BEGIN PRIVATE KEY'));

  // Error response leaking active token & private key is scrubbed
  const { client: errClient } = makeClient(() =>
    jsonRes({ message: `auth failed for ${customToken} and ${RSA_KEY_1}` }, 401),
  );
  await assert.rejects(
    () => errClient.getIssue(creds, { repo: REPO, number: 1 }),
    (e: unknown) => {
      assert.ok(e instanceof ControlApiHttpError);
      assert.equal(e.status, 401);
      assert.ok(!e.message.includes(customToken), 'error must not leak PAT');
      assert.ok(!e.message.includes('BEGIN PRIVATE KEY'), 'error must not leak private key');
      return true;
    },
  );

  // Body-read failure (res.text() rejecting) is caught inside timeout guard and scrubbed with extraSecrets
  const bodyFailClient = new CustomerGithubClient({
    fetchImpl: async () =>
      ({
        ok: true,
        status: 200,
        statusText: 'OK',
        text: async () => {
          throw new Error(`stream aborted while reading with ${customToken}`);
        },
      }) as unknown as Response,
  });
  await assert.rejects(
    () => bodyFailClient.getIssue(creds, { repo: REPO, number: 1 }),
    (e: unknown) => {
      assert.ok(e instanceof ControlApiHttpError);
      assert.equal(e.status, 502);
      assert.ok(!e.message.includes(customToken), 'body-read error must scrub active PAT');
      return true;
    },
  );
});

test('getPullDiff pages multibyte and non-BMP text on UTF-8 character boundaries', async () => {
  type Page = {
    diff: string;
    cursorUnit: string;
    offset: number;
    limit: number;
    returnedBytes: number;
    totalBytes: number;
    page: number;
    totalPages: number;
    hasNext: boolean;
    nextOffset: number | null;
    nextPage: number | null;
    truncated: boolean;
    paginationComplete: boolean;
    complete: boolean;
  };
  const utf8 = (s: string) => Buffer.byteLength(s, 'utf8');
  // No lone surrogate (with the u flag, a paired surrogate does not match) and no U+FFFD.
  const intact = (d: string) => !/\p{Surrogate}/u.test(d) && !d.includes('\uFFFD');
  const LIMIT = 1024;

  const readBy = async (text: string, mode: 'offset' | 'page'): Promise<Page[]> => {
    const { client } = makeClient(() => new Response(text, { status: 200 }));
    const pages: Page[] = [];
    let cursor = mode === 'offset' ? 0 : 1;
    for (let i = 0; i < 200; i++) {
      const pg = (await client.getPullDiff(PAT_CREDS, {
        repo: REPO,
        number: 9,
        [mode]: cursor,
        limit: LIMIT,
      })) as Page;
      pages.push(pg);
      if (!pg.hasNext) return pages;
      cursor = (mode === 'offset' ? pg.nextOffset : pg.nextPage) as number;
    }
    throw new Error('pagination did not terminate');
  };

  // 2-byte, 3-byte, and 4-byte (surrogate pair) characters; the lead shifts every page boundary.
  for (const ch of ['é', '€', '\u{1F600}', 'aé€\u{1F600}']) {
    for (const lead of ['', 'x', 'xx', 'xxx']) {
      const text = lead + ch.repeat(900);
      const total = utf8(text);
      for (const mode of ['offset', 'page'] as const) {
        const pages = await readBy(text, mode);
        assert.ok(pages.length > 1);
        assert.equal(pages.map((pg) => pg.diff).join(''), text);
        let expected = 0;
        for (const pg of pages) {
          assert.equal(pg.cursorUnit, 'utf8-bytes');
          assert.ok(intact(pg.diff), 'no lone surrogate or replacement character');
          assert.equal(pg.offset, expected);
          assert.equal(pg.returnedBytes, utf8(pg.diff));
          assert.equal(pg.totalBytes, total);
          expected += pg.returnedBytes;
          assert.equal(pg.nextOffset, pg.hasNext ? expected : null);
          assert.equal(pg.paginationComplete, !pg.hasNext);
          assert.equal(pg.complete, !pg.hasNext);
          assert.equal(pg.truncated, pg.hasNext);
          if (!pg.hasNext) assert.equal(pg.nextPage, null);
        }
        assert.equal(expected, total);
        if (mode === 'page') assert.ok(pages.length <= (pages[0]?.totalPages ?? 0));
      }
    }
  }

  // 2048 bytes: the 4-byte character at bytes 1022..1025 straddles the 1024-byte boundary.
  const straddle = `${'a'.repeat(1022)}\u{1F600}${'a'.repeat(1022)}`;
  assert.equal(utf8(straddle), 2048);
  const byOffset = await readBy(straddle, 'offset');
  assert.deepEqual(
    byOffset.map((pg) => [pg.offset, pg.returnedBytes, pg.nextOffset]),
    [
      [0, 1022, 1022],
      [1022, 1024, 2046],
      [2046, 2, null],
    ],
  );
  assert.equal(byOffset[1]?.diff.startsWith('\u{1F600}'), true);
  // Same page metadata as the Control API route: nextPage only where the page read is lossless.
  assert.deepEqual(
    byOffset.map((pg) => [pg.page, pg.nextPage, pg.totalPages]),
    [
      [1, 2, 2],
      [2, null, 2],
      [2, null, 2],
    ],
  );
  const byPage = await readBy(straddle, 'page');
  assert.deepEqual(
    byPage.map((pg) => [pg.offset, pg.returnedBytes, pg.page, pg.nextPage]),
    [
      [0, 1022, 1, 2],
      [1022, 1026, 2, null],
    ],
  );

  // An offset inside the 4-byte character moves back to its start; one past the end is empty.
  const { client } = makeClient(() => new Response(straddle, { status: 200 }));
  for (const offset of [1023, 1024, 1025]) {
    const mid = (await client.getPullDiff(PAT_CREDS, {
      repo: REPO,
      number: 9,
      offset,
      limit: LIMIT,
    })) as Page;
    assert.equal(mid.offset, 1022);
    assert.ok(mid.diff.startsWith('\u{1F600}'));
    assert.ok(intact(mid.diff));
  }
  for (const offset of [2048, 2049, 10_000_000]) {
    const past = (await client.getPullDiff(PAT_CREDS, {
      repo: REPO,
      number: 9,
      offset,
      limit: LIMIT,
    })) as Page;
    assert.deepEqual(
      [past.diff, past.offset, past.returnedBytes, past.hasNext, past.nextOffset, past.complete],
      ['', 2048, 0, false, null, true],
    );
  }
  // A limit below the minimum is raised to 1024 bytes; a non-finite offset or page reads from 0.
  for (const args of [
    { limit: 1 },
    { offset: Number.NaN, limit: 1 },
    { page: Number.NaN, limit: 1 },
  ]) {
    const first = (await client.getPullDiff(PAT_CREDS, { repo: REPO, number: 9, ...args })) as Page;
    assert.deepEqual(
      [first.limit, first.offset, first.returnedBytes, first.nextOffset],
      [1024, 0, 1022, 1022],
    );
  }

  // The unpaginated capped read also ends on a character boundary before the notice.
  const big = `${'b'.repeat(MAX_CONTENT_BYTES - 2)}\u{1F600}tail\n`;
  const { client: bigClient } = makeClient(() => new Response(big, { status: 200 }));
  const capped = (await bigClient.getPullDiff(PAT_CREDS, { repo: REPO, number: 9 })) as Page;
  assert.equal(capped.hasNext, true);
  assert.equal(capped.paginationComplete, false);
  assert.equal(capped.nextOffset, MAX_CONTENT_BYTES - 2);
  assert.equal(capped.returnedBytes, MAX_CONTENT_BYTES - 2);
  assert.ok(intact(capped.diff));
  assert.ok(capped.diff.startsWith(`${'b'.repeat(MAX_CONTENT_BYTES - 2)}\n... [diff truncated`));
});

const MERGE_SHA = 'a'.repeat(40);
const OTHER_SHA = 'b'.repeat(40);

function mergePullBody(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    number: 42,
    title: 'Test PR',
    state: 'open',
    draft: false,
    mergeable_state: 'clean',
    head: { ref: 'feat/x', sha: MERGE_SHA, repo: { full_name: REPO } },
    base: { ref: 'main' },
    ...overrides,
  };
}

test('customer pullMerge refuses a missing sha with no PUT', async () => {
  const { client, calls } = makeClient((req) => {
    if (req.method === 'PUT' && req.url.endsWith('/pulls/42/merge')) {
      return jsonRes({ merged: true, sha: MERGE_SHA, message: 'merged' });
    }
    if (req.method === 'GET' && req.url.endsWith('/pulls/42')) {
      return jsonRes(mergePullBody());
    }
    return jsonRes({ message: 'unexpected' }, 500);
  });

  await assert.rejects(
    () => client.pullMerge(PAT_CREDS, { repo: REPO, number: 42 }),
    (e: unknown) => e instanceof ControlApiValidationError && /sha/i.test(e.message),
  );
  assert.equal(calls.filter((c) => c.method === 'PUT').length, 0, 'missing sha must not PUT merge');
});

test('customer pullMerge refuses a head SHA mismatch with no PUT', async () => {
  const { client, calls } = makeClient((req) => {
    if (req.method === 'PUT' && req.url.endsWith('/pulls/42/merge')) {
      return jsonRes({ merged: true, sha: OTHER_SHA, message: 'merged' });
    }
    if (req.method === 'GET' && req.url.endsWith('/pulls/42')) {
      return jsonRes(mergePullBody({ head: { ref: 'feat/x', sha: OTHER_SHA } }));
    }
    return jsonRes({ message: 'unexpected' }, 500);
  });

  await assert.rejects(
    () => client.pullMerge(PAT_CREDS, { repo: REPO, number: 42, sha: MERGE_SHA }),
    (e: unknown) => e instanceof ControlApiHttpError && /head/i.test(e.message),
  );
  assert.equal(calls.filter((c) => c.method === 'PUT').length, 0);
  assert.equal(calls.filter((c) => c.method === 'GET' && c.url.endsWith('/pulls/42')).length, 1);
});

test('customer pullMerge refuses a draft pull request with no PUT', async () => {
  const { client, calls } = makeClient((req) => {
    if (req.method === 'PUT' && req.url.endsWith('/pulls/42/merge')) {
      return jsonRes({ merged: true, sha: MERGE_SHA, message: 'merged' });
    }
    if (req.method === 'GET' && req.url.endsWith('/pulls/42')) {
      return jsonRes(mergePullBody({ draft: true }));
    }
    return jsonRes({ message: 'unexpected' }, 500);
  });

  await assert.rejects(
    () => client.pullMerge(PAT_CREDS, { repo: REPO, number: 42, sha: MERGE_SHA }),
    (e: unknown) => e instanceof ControlApiHttpError && /draft/i.test(e.message),
  );
  assert.equal(calls.filter((c) => c.method === 'PUT').length, 0);
});

test('customer pullMerge refuses a pull request whose mergeable_state is not clean', async () => {
  const { client, calls } = makeClient((req) => {
    if (req.method === 'PUT' && req.url.endsWith('/pulls/42/merge')) {
      return jsonRes({ merged: true, sha: MERGE_SHA, message: 'merged' });
    }
    if (req.method === 'GET' && req.url.endsWith('/pulls/42')) {
      return jsonRes(mergePullBody({ mergeable_state: 'blocked' }));
    }
    return jsonRes({ message: 'unexpected' }, 500);
  });

  await assert.rejects(
    () => client.pullMerge(PAT_CREDS, { repo: REPO, number: 42, sha: MERGE_SHA }),
    (e: unknown) => e instanceof ControlApiHttpError && /clean|mergeable/i.test(e.message),
  );
  assert.equal(calls.filter((c) => c.method === 'PUT').length, 0);
});

test('customer pullMerge merges a clean pull request when the expected head SHA matches', async () => {
  const { client, calls } = makeClient((req) => {
    if (req.method === 'PUT' && req.url.endsWith('/pulls/42/merge')) {
      return jsonRes({ merged: true, sha: MERGE_SHA, message: 'Pull Request successfully merged' });
    }
    if (req.method === 'GET' && req.url.endsWith('/pulls/42')) {
      return jsonRes(mergePullBody());
    }
    return jsonRes({ message: 'unexpected' }, 500);
  });

  const merged = (await client.pullMerge(PAT_CREDS, {
    repo: REPO,
    number: 42,
    sha: MERGE_SHA,
  })) as { merged: boolean };
  assert.equal(merged.merged, true);
  assert.equal(calls.filter((c) => c.method === 'GET' && c.url.endsWith('/pulls/42')).length, 1);
  assert.equal(calls.at(-1)?.method, 'PUT');
  assert.deepEqual(calls.at(-1)?.body, { merge_method: 'squash', sha: MERGE_SHA });
});

test('utf8OffsetSlice always moves forward, also when the limit is smaller than a character', () => {
  const text = 'a\u{1F600}é€\u{1F600}b';
  const buf = Buffer.from(text, 'utf8');
  for (const limit of [1, 2, 3, 4, 5, 7]) {
    const parts: string[] = [];
    let offset = 0;
    let rounds = 0;
    while (offset < buf.length) {
      const slice = utf8OffsetSlice(buf, offset, limit);
      assert.equal(slice.start, offset);
      assert.ok(slice.end > slice.start, `limit ${limit} moves forward at offset ${offset}`);
      assert.ok(!/\p{Surrogate}/u.test(slice.text) && !slice.text.includes('\uFFFD'));
      assert.equal(Buffer.byteLength(slice.text, 'utf8'), slice.end - slice.start);
      parts.push(slice.text);
      offset = slice.end;
      assert.ok(++rounds <= buf.length);
    }
    assert.equal(parts.join(''), text);
  }
  // An offset inside a character moves back; one at or past the end is an empty slice.
  assert.deepEqual(utf8OffsetSlice(buf, 3, 1), { text: '\u{1F600}', start: 1, end: 5 });
  assert.deepEqual(utf8OffsetSlice(buf, buf.length + 9, 4), {
    text: '',
    start: buf.length,
    end: buf.length,
  });
});
