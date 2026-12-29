import assert from 'node:assert/strict';
import test from 'node:test';
import { buildIssueWatchWake, IssueWatcher, MemIssueWatchStore } from '../src/issue-watch.js';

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

test('delegated filing is recorded on the webhook hub and a later comment wakes the filing session', async () => {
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
  assert.equal(check.woke, true);
  assert.equal(directives.created.length, 1);
  assert.equal(directives.created[0].slug, 'spoke-a');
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
