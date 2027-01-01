// Review kickback wake (fleet self-improvement P1c): a request_changes verdict on a runner PR wakes the
// persona that briefed that runner with one bounded run-turn, at most twice per PR. A human-briefed
// runner is never woken, and with no Directives wired the review is unaffected.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { REVIEW_KICKBACK_RULE, validateRunTurnParams } from '../src/directives.js';
import { Reviews } from '../src/reviews.js';
import { FakeAudit, FakeGitHubApp, MemPool } from './fakes.js';

const ROUTINE = ['docs/**', 'spokes/*/values.yaml', 'spokes/*/modules.yaml', 'versions.yaml'];
const RUNNER = {
  id: 'runner-uuid-0001',
  slug: 'hub',
  repo: 'your-org/fleet-repo',
  pr: { url: 'https://github.com/your-org/fleet-repo/pull/7', number: 7 },
};
const KICKBACK = {
  verdict: 'request_changes',
  summary: 'The pin is bumped without a changelog entry',
  findings: ['add a changelog entry'],
};

function fakeLlm(answer) {
  return async () => ({
    ok: true,
    status: 200,
    json: async () => ({
      model: 'anthropic/claude-x',
      choices: [{ message: { content: JSON.stringify(answer) } }],
    }),
  });
}

function fakeDirectives({ inflight = [] } = {}) {
  const calls = [];
  return {
    calls,
    list: async () => [...inflight],
    create: async (slug, input, principal) => {
      calls.push({ slug, input, principal });
      return { id: 'd1' };
    },
  };
}

function build({
  requester = 'hub-agent:engineering',
  directives = fakeDirectives(),
  cardId = '9000000000000001054',
  answer = KICKBACK,
} = {}) {
  const pool = new MemPool();
  const audit = new FakeAudit();
  const github = new FakeGitHubApp({
    files: ['versions.yaml'],
    diff: 'diff --git a/versions.yaml b/versions.yaml\n+pin\n',
  });
  pool.tables.runners.push({
    id: RUNNER.id,
    slug: RUNNER.slug,
    requester,
    repo: RUNNER.repo,
    card: cardId ? `https://boards.example.test/cards/${cardId}` : null,
    card_id: cardId,
  });
  const reviews = new Reviews({
    pool,
    audit,
    github,
    directives,
    config: {
      routinePaths: ROUTINE,
      auto: true,
      llmKey: 'k',
      model: 'reviewer',
      persona: 'governance',
      display: 'G',
      llmProxyUrl: 'http://llm-proxy:4000',
    },
    fetchImpl: fakeLlm(answer),
  });
  return { pool, audit, github, directives, reviews };
}

test('request_changes on a persona-briefed runner PR wakes that persona once, with an auditable round', async () => {
  const { audit, directives, reviews } = build();
  const review = await reviews.requestForRunner(RUNNER);
  assert.equal(review.status, 'changes-requested');

  assert.equal(directives.calls.length, 1);
  const [{ slug, input, principal }] = directives.calls;
  assert.equal(slug, 'hub');
  assert.equal(principal.requester, 'control-api');
  assert.equal(input.type, 'run-turn');
  assert.equal(input.reason, 'review kickback on your-org/fleet-repo#7');
  assert.equal(input.ticket, '9000000000000001054');
  assert.equal(input.params.agent, 'engineering');
  assert.equal(input.params.rule, REVIEW_KICKBACK_RULE);
  assert.equal(input.params.cardId, '9000000000000001054');
  assert.equal(
    input.params.message,
    `Review ${review.id.slice(0, 8)} on https://github.com/your-org/fleet-repo/pull/7 requested changes: The pin is bumped without a changelog entry. Fix on the same branch (round 1 of 2) and reply on the card.`,
  );
  // The issued params are a legal run-turn: REVIEW_KICKBACK is an accepted rule and the limits hold.
  assert.equal(validateRunTurnParams(input.params).rule, REVIEW_KICKBACK_RULE);

  const wakes = audit.events.filter((e) => e.event === 'review.kickback_wake');
  assert.equal(wakes.length, 1);
  assert.equal(wakes[0].actor, 'control-api');
  assert.equal(wakes[0].subject, review.id);
  assert.deepEqual(
    {
      runnerId: wakes[0].data.runnerId,
      persona: wakes[0].data.persona,
      round: wakes[0].data.round,
      number: wakes[0].data.pr.number,
    },
    { runnerId: RUNNER.id, persona: 'engineering', round: 1, number: 7 },
  );
});

test('a third request_changes on the same PR does not wake again (two rounds max)', async () => {
  const { audit, directives, reviews } = build();
  for (const round of [1, 2]) {
    await audit.append({
      slug: 'hub',
      event: 'review.kickback_wake',
      actor: 'control-api',
      subject: `earlier-${round}`,
      data: {
        runnerId: RUNNER.id,
        persona: 'engineering',
        pr: { url: RUNNER.pr.url, number: 7 },
        round,
      },
    });
  }
  // A wake for another PR of the same tenant does not count towards this PR's rounds.
  await audit.append({
    slug: 'hub',
    event: 'review.kickback_wake',
    actor: 'control-api',
    subject: 'other-pr',
    data: { pr: { url: 'https://github.com/your-org/fleet-repo/pull/9', number: 9 }, round: 1 },
  });

  const review = await reviews.requestForRunner(RUNNER);
  assert.equal(review.status, 'changes-requested');
  assert.equal(directives.calls.length, 0);
  assert.equal(
    audit.events.filter((e) => e.event === 'review.kickback_wake').length,
    3,
    'no fourth wake recorded',
  );
});

test('an in-flight run-turn for the same card suppresses the wake', async () => {
  const inflight = [
    {
      id: 'd0',
      type: 'run-turn',
      status: 'dispatched',
      ticket: '9000000000000001054',
      params: { cardId: '9000000000000001054' },
    },
  ];
  const { audit, directives, reviews } = build({ directives: fakeDirectives({ inflight }) });
  await reviews.requestForRunner(RUNNER);
  assert.equal(directives.calls.length, 0);
  assert.equal(audit.events.filter((e) => e.event === 'review.kickback_wake').length, 0);
});

test('a human-briefed runner is never woken', async () => {
  const { audit, directives, reviews } = build({
    requester: 'human:casey@example.com via mcp-axle',
  });
  const review = await reviews.requestForRunner(RUNNER);
  assert.equal(review.status, 'changes-requested');
  assert.equal(directives.calls.length, 0);
  assert.equal(audit.events.filter((e) => e.event === 'review.kickback_wake').length, 0);
});

test('without Directives wired the kickback is recorded as before: no wake, no throw', async () => {
  const { audit, reviews } = build({ directives: null });
  const review = await reviews.requestForRunner(RUNNER);
  assert.equal(review.status, 'changes-requested');
  assert.deepEqual(
    audit.events.map((e) => e.event),
    ['review.requested', 'review.posted'],
  );
});
