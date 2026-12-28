import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  cardsFromPlan,
  DEFAULT_MAX_TIMEOUT_SECONDS,
  DISPATCH_TIMEOUT_MAX,
  DISPATCH_TIMEOUT_MIN,
  hubRunnerTimeoutSeconds,
  hubRunnerTimeoutSource,
  resolveMaxTimeoutSeconds,
  runnerTimeoutFromChartText,
} from '../plan-cards.js';
import { planningDescription } from '../template.js';

function section(description: string, name: string): string {
  const match = new RegExp(`^## ${name}\\n([\\s\\S]*?)(?=^## |$)`, 'm').exec(description);
  return match?.[1]?.trim() ?? '';
}

function timeouts(description: string): number[] {
  return [...description.matchAll(/^timeout_seconds:\s*(\d+)\s*$/gm)].map((match) =>
    Number(match[1]),
  );
}

function chartText(): string | null {
  let dir = dirname(fileURLToPath(import.meta.url));
  for (let i = 0; i < 8; i++) {
    try {
      return readFileSync(join(dir, 'charts/axle-hub/values.yaml'), 'utf8');
    } catch {
      dir = dirname(dir);
    }
  }
  return null;
}

test('the default unit cap is the hub runner timeout, and 3600 stays the ceiling', () => {
  const text = chartText();
  const fromChart = text == null ? null : runnerTimeoutFromChartText(text);
  assert.equal(DEFAULT_MAX_TIMEOUT_SECONDS, 1800);
  assert.equal(resolveMaxTimeoutSeconds(), hubRunnerTimeoutSeconds());
  if (fromChart == null) {
    assert.equal(hubRunnerTimeoutSource(), 'default', 'the image build has no chart and uses 1800');
    assert.equal(hubRunnerTimeoutSeconds(), 1800);
  } else {
    assert.equal(hubRunnerTimeoutSource(), 'chart');
    assert.equal(hubRunnerTimeoutSeconds(), fromChart);
  }
  assert.equal(resolveMaxTimeoutSeconds(), hubRunnerTimeoutSeconds());
  assert.equal(resolveMaxTimeoutSeconds(2400), 2400);
  assert.equal(resolveMaxTimeoutSeconds(9000), DISPATCH_TIMEOUT_MAX);
  assert.equal(resolveMaxTimeoutSeconds(1), DISPATCH_TIMEOUT_MIN);
  const nested = [
    'controlApi:',
    '  timeoutSeconds: 900',
    'runners:',
    '  job:',
    '    activeDeadlineSeconds: 999',
    '  timeoutSeconds: 2400',
    'render:',
    '  enabled: false',
    '',
  ].join('\n');
  assert.equal(runnerTimeoutFromChartText(nested), 2400);
  assert.equal(runnerTimeoutFromChartText('nope:\n  timeoutSeconds: 1\n'), null);
});

test('an 8 hour plan unit splits into runner timeouts at the hub cap', () => {
  const cap = hubRunnerTimeoutSeconds();
  const { cards } = cardsFromPlan(
    [
      {
        id: 'CC2',
        goal: 'Publish the cost-review notes for the window.',
        acceptance: ['the note names the window', 'the note names the card'],
        owns: ['axle: services/control-api/src/sweep.js'],
        repo: 'brightwire-ai/axle',
        hours: 8,
        budget_usd: 24,
        depends_on: ['CC1'],
      },
    ],
    { maxTimeoutSeconds: DEFAULT_MAX_TIMEOUT_SECONDS },
  );
  assert.equal(cards.length, 16);
  assert.deepEqual(
    cards.map((card) => card.timeoutSeconds),
    Array(16).fill(1800),
  );
  // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
  assert.equal(cards[0]!.dependsOn[0], 'CC1');
  // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
  assert.equal(cards[1]!.dependsOn[0], 'CC2.1');
  // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
  assert.equal(cards[15]!.id, 'CC2.16');
  let budget = 0;
  for (const card of cards) {
    assert.equal(card.needsSplit, false);
    for (const heading of ['BRIEF', 'SCOPE', 'VERIFY', 'BUDGET'])
      assert.ok(section(card.description, heading).length > 0, heading);
    assert.match(section(card.description, 'SCOPE'), /repo: brightwire-ai\/axle/);
    assert.match(section(card.description, 'VERIFY'), /the note names the window/);
    assert.ok(section(card.description, 'BRIEF').length >= 20);
    const values = timeouts(card.description);
    assert.equal(values.length, 1);
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    assert.ok(values[0]! >= DISPATCH_TIMEOUT_MIN && values[0]! <= DEFAULT_MAX_TIMEOUT_SECONDS);
    budget += Number(/^budget_usd:\s*([0-9.]+)/m.exec(section(card.description, 'BUDGET'))?.[1]);
  }
  assert.ok(Math.abs(budget - 24) < 0.02, String(budget));
  const atHubCap = cardsFromPlan([
    {
      id: 'CC2',
      goal: 'Publish the cost-review notes for the window.',
      repo: 'brightwire-ai/axle',
      hours: 8,
      budget_usd: 24,
      depends_on: ['CC1'],
    },
  ]);
  const expectedAtHubCap = Math.ceil((8 * 3600) / cap);
  assert.equal(atHubCap.cards.length, expectedAtHubCap);
  assert.deepEqual(
    atHubCap.cards.map((card) => card.timeoutSeconds),
    Array(expectedAtHubCap).fill(cap),
  );
  const atCeiling = cardsFromPlan(
    [
      {
        id: 'CC2',
        goal: 'Publish the cost-review notes for the window.',
        repo: 'brightwire-ai/axle',
        hours: 8,
        budget_usd: 24,
        depends_on: ['CC1'],
      },
    ],
    { maxTimeoutSeconds: DISPATCH_TIMEOUT_MAX },
  );
  assert.equal(atCeiling.cards.length, 8);
  assert.deepEqual(
    atCeiling.cards.map((card) => card.timeoutSeconds),
    Array(8).fill(3600),
  );
});

test('a unit at the hub cap stays one card, and a longer unit is chained or marked', () => {
  const ready = cardsFromPlan([
    {
      id: 'CC1',
      goal: 'Close the merged card once its pull request lands.',
      repo: 'brightwire-ai/axle',
      hours: 0.5,
      budget_usd: 4,
    },
  ]);
  assert.equal(ready.cards.length, 1);
  // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
  assert.equal(ready.cards[0]!.id, 'CC1');
  // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
  assert.equal(ready.cards[0]!.timeoutSeconds, 1800);
  // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
  assert.equal(ready.cards[0]!.needsSplit, false);
  const hour = cardsFromPlan(
    [
      {
        id: 'CC1',
        goal: 'Close the merged card once its pull request lands.',
        repo: 'brightwire-ai/axle',
        hours: 1,
        budget_usd: 4,
      },
    ],
    { maxTimeoutSeconds: DEFAULT_MAX_TIMEOUT_SECONDS },
  );
  assert.deepEqual(
    hour.cards.map((card) => card.id),
    ['CC1.1', 'CC1.2'],
  );
  assert.deepEqual(
    hour.cards.map((card) => card.timeoutSeconds),
    [1800, 1800],
  );
  // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
  assert.equal(hour.cards[1]!.dependsOn[0], 'CC1.1');
  const ceiling = cardsFromPlan(
    [
      {
        id: 'CC1',
        goal: 'Close the merged card once its pull request lands.',
        repo: 'brightwire-ai/axle',
        hours: 1,
        budget_usd: 4,
      },
    ],
    { maxTimeoutSeconds: 3600 },
  );
  assert.equal(ceiling.cards.length, 1);
  // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
  assert.equal(ceiling.cards[0]!.timeoutSeconds, 3600);
  const marked = cardsFromPlan([
    {
      id: 'CC9',
      goal: 'One migration that cannot be sliced across runners.',
      repo: 'brightwire-ai/axle',
      hours: 8,
      indivisible: true,
      budget_usd: 10,
    },
  ]);
  assert.equal(marked.cards.length, 1);
  // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
  assert.equal(marked.cards[0]!.needsSplit, true);
  // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
  assert.equal(marked.cards[0]!.timeoutSeconds, null);
  // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
  assert.match(marked.cards[0]!.description, /"needs_split":true/);
  // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
  assert.match(marked.cards[0]!.description, /needs_split: true/);
  // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
  assert.equal(timeouts(marked.cards[0]!.description).length, 0);
  // biome-ignore-start lint/style/noNonNullAssertion: existing assertion; removal can change control flow
  for (const heading of ['BRIEF', 'SCOPE', 'VERIFY', 'BUDGET'])
    assert.ok(section(marked.cards[0]!.description, heading).length > 0);
  // biome-ignore-end lint/style/noNonNullAssertion: existing assertion; removal can change control flow
  const tooMany = cardsFromPlan(
    [
      {
        id: 'CC13',
        goal: 'A plan unit longer than twenty four runner slices.',
        repo: 'brightwire-ai/axle',
        hours: 13,
        budget_usd: 10,
      },
    ],
    { maxTimeoutSeconds: DEFAULT_MAX_TIMEOUT_SECONDS },
  );
  assert.equal(tooMany.cards.length, 1);
  // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
  assert.equal(tooMany.cards[0]!.needsSplit, true);
  const splittable = cardsFromPlan(
    [
      {
        id: 'CC13',
        goal: 'A plan unit longer than twenty four runner slices.',
        repo: 'brightwire-ai/axle',
        hours: 13,
        budget_usd: 10,
      },
    ],
    { maxTimeoutSeconds: 3600 },
  );
  assert.equal(splittable.cards.length, 13);
  // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
  assert.equal(splittable.cards[0]!.needsSplit, false);
});

test('planning cards from the board template use the hub runner cap', () => {
  const cap = hubRunnerTimeoutSeconds();
  const description = planningDescription('P4', 'owner-persona', ['P3']);
  for (const heading of ['## STATE', '## BRIEF', '## SCOPE', '## VERIFY', '## BUDGET'])
    assert.match(description, new RegExp(heading));
  assert.match(description, new RegExp(`timeout_seconds: ${cap}`));
  assert.match(description, /agent: owner-persona/);
  assert.match(description, /runner: subagent/);
  assert.match(description, /"depends_on":\["P3"\]/);
  const capped = planningDescription('P4', 'owner-persona', ['P3'], {
    maxTimeoutSeconds: DEFAULT_MAX_TIMEOUT_SECONDS,
  });
  assert.match(capped, /timeout_seconds: 1800/);
  assert.doesNotMatch(capped, /timeout_seconds: 3600/);
  const raised = planningDescription('P1', 'owner-persona', [], { maxTimeoutSeconds: 9000 });
  assert.match(raised, /timeout_seconds: 3600/);
});
