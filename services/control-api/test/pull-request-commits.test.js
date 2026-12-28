import assert from 'node:assert/strict';
import { test } from 'node:test';
import { GitHubClient } from '../src/github.js';

function jsonResponse(body, status = 200) {
  const text = JSON.stringify(body);
  return { ok: status >= 200 && status < 300, status, text: async () => text };
}

function clientFor(fetchImpl) {
  const now = 1_700_000_000_000;
  const client = new GitHubClient({
    appId: '1',
    installationId: '2',
    privateKeyPem: 'not-used',
    now: () => now,
    fetchImpl,
  });
  client.installation = { token: 'ghs_cached', exp: now + 120_000 };
  return client;
}

function rawCommit(i) {
  const row = {
    sha: `sha-${i}`,
    parents: i === 1 ? [{ sha: 'base' }, { sha: 'head' }] : [{ sha: 'base' }],
    commit: {
      author: { name: `Author ${i}`, email: `author-${i}@example.com` },
      committer: { name: `Committer ${i}`, email: `committer-${i}@example.com` },
      verification: { verified: i === 1 },
    },
  };
  if (i !== 0) {
    row.author = { login: `author-${i}` };
    row.committer = { login: `committer-${i}` };
  }
  return row;
}

test('two full pages and a short third page map 250 commits', async () => {
  const seen = [];
  const pages = [
    Array.from({ length: 100 }, (_, i) => rawCommit(i)),
    Array.from({ length: 100 }, (_, i) => rawCommit(i + 100)),
    Array.from({ length: 50 }, (_, i) => rawCommit(i + 200)),
  ];
  const client = clientFor(async (url) => {
    seen.push(String(url));
    return jsonResponse(pages[seen.length - 1]);
  });
  const commits = await client.pullRequestCommits('brightwire-ai/axle', 42);
  assert.deepEqual(seen, [
    'https://api.github.com/repos/brightwire-ai/axle/pulls/42/commits?per_page=100&page=1',
    'https://api.github.com/repos/brightwire-ai/axle/pulls/42/commits?per_page=100&page=2',
    'https://api.github.com/repos/brightwire-ai/axle/pulls/42/commits?per_page=100&page=3',
  ]);
  assert.equal(commits.length, 250);
  for (let i = 0; i < commits.length; i++) {
    assert.deepEqual(commits[i], {
      sha: `sha-${i}`,
      parents: i === 1 ? 2 : 1,
      authorLogin: i === 0 ? null : `author-${i}`,
      authorName: `Author ${i}`,
      authorEmail: `author-${i}@example.com`,
      committerLogin: i === 0 ? null : `committer-${i}`,
      committerName: `Committer ${i}`,
      committerEmail: `committer-${i}@example.com`,
      verified: i === 1,
    });
  }
});

test('a short first page stops the reads', async () => {
  const seen = [];
  const client = clientFor(async (url) => {
    seen.push(String(url));
    return jsonResponse([
      {
        sha: 'only',
        parents: [],
        author: { login: 'casey' },
        committer: { login: 'casey' },
        commit: {
          author: { name: 'Casey', email: 'casey@example.com' },
          committer: { name: 'Casey', email: 'casey@example.com' },
          verification: { verified: false },
        },
      },
    ]);
  });
  const commits = await client.pullRequestCommits('example-org/axle', 7);
  assert.equal(seen.length, 1);
  assert.match(seen[0], /\/pulls\/7\/commits\?per_page=100&page=1$/);
  assert.deepEqual(commits, [
    {
      sha: 'only',
      parents: 0,
      authorLogin: 'casey',
      authorName: 'Casey',
      authorEmail: 'casey@example.com',
      committerLogin: 'casey',
      committerName: 'Casey',
      committerEmail: 'casey@example.com',
      verified: false,
    },
  ]);
});

test('500 throws', async () => {
  const client = clientFor(async () => jsonResponse({ message: 'boom' }, 500));
  await assert.rejects(
    () => client.pullRequestCommits('example-org/axle', 7),
    (err) => err.status === 500,
  );
});
