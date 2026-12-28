// Runner commit detection follows the deployment's configured author.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Repos } from '../src/repos.js';
import { Reviews } from '../src/reviews.js';

const author = {
  name: 'axle-runner[bot]',
  email: '1000+axle-runner[bot]@users.noreply.github.com',
};

function commit(over = {}) {
  return {
    sha: 'a'.repeat(40),
    parents: 1,
    authorLogin: null,
    authorName: 'A Person',
    authorEmail: 'person@example.invalid',
    committerLogin: null,
    committerName: 'A Person',
    committerEmail: 'person@example.invalid',
    verified: false,
    ...over,
  };
}

function github(commits) {
  return {
    async botLogin() {
      return 'fleet-app[bot]';
    },
    async pullRequestCommits() {
      return commits;
    },
  };
}

test('review detection uses the configured runner author', async () => {
  const commits = [commit({ authorName: author.name, authorEmail: author.email })];
  const reviews = new Reviews({
    pool: {},
    audit: {},
    github: github(commits),
    config: { runnerAuthor: author },
  });
  assert.equal(await reviews.isRunnerWork({ repo: 'example/repo', prNumber: 1 }, 'a-person'), true);
  commits[0] = commit();
  assert.equal(
    await reviews.isRunnerWork({ repo: 'example/repo', prNumber: 1 }, 'a-person'),
    false,
  );
});

test('merge detection uses the configured runner author', async () => {
  const commits = [commit({ committerEmail: author.email })];
  const repos = new Repos({
    github: github(commits),
    audit: { async append() {} },
    config: { allowlist: ['repo'], org: 'example', runnerAuthor: author },
  });
  assert.equal(await repos.runnerAuthored({ author: 'a-person' }, 'example/repo', 1), true);
  commits[0] = commit();
  assert.equal(await repos.runnerAuthored({ author: 'a-person' }, 'example/repo', 1), false);
});
