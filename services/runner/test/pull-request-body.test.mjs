import assert from 'node:assert/strict';
import { test } from 'node:test';
import { replaceRunnerReport, runnerPullRequestBody } from '../src/pull-request-body.mjs';

const RUN = '11111111-2222-4333-8444-555555555555';

test('a runner pull request body contains the run id', () => {
  const body = runnerPullRequestBody('From the card.', {
    id: 'abcdef0123456789',
    runId: RUN,
  });
  assert.match(body, new RegExp(`Run: \`${RUN}\``));
  assert.match(body, /Opened by the Axle coding runner `abcdef01`/);
  assert.match(body, /^From the card\./);
});

test('a claim without a run id keeps the footer and does not invent one', () => {
  const body = runnerPullRequestBody('notes', { id: 'abcdef0123456789' });
  assert.match(body, /Opened by the Axle coding runner `abcdef01`/);
  assert.doesNotMatch(body, /Run: `/);
});

const RUN_A = '61d35560-1111-4111-8111-111111111111';
const RUN_B = '1fb54424-2222-4222-8222-222222222222';

function describedReport({ files, partial = false, id, runId, card }) {
  const fileLine = files.length ? files.map((f) => `\`${f}\``).join(', ') : '(none)';
  const lines = [
    card,
    '',
    '## Runner report (llm)',
    '',
    'Brief: write the manifest',
    `Files: ${fileLine}`,
    ...(partial
      ? [
          'This pull request is a checkpoint of partial work. The run did not finish; a later dispatch of the same card continues this branch. Nothing here is merged.',
        ]
      : []),
    'Coder: exit 0',
  ];
  return runnerPullRequestBody(lines.join('\n'), { id, runId });
}

test('a later run replaces the runner report and keeps the card text above it', () => {
  const first = describedReport({
    files: [],
    partial: true,
    id: '61d35560aaaaaaaa',
    runId: RUN_A,
    card: 'From card C50.\n\nCard: https://boards.example.test/cards/1',
  });
  const withStatus = `${first.replace(
    '## Runner report (llm)',
    'Status: still reviewing the card.\n\n## Runner report (llm)',
  )}\n\nNote below the footer stays.`;
  const next = describedReport({
    files: ['datasets/projects/manifest.json'],
    id: '1fb54424bbbbbbbb',
    runId: RUN_B,
    card: 'From card C50.\n\nCard: https://boards.example.test/cards/1',
  });
  const updated = replaceRunnerReport(withStatus, next);
  assert.match(updated, /^From card C50\./);
  assert.match(updated, /Status: still reviewing the card\./);
  assert.match(updated, /Files: `datasets\/projects\/manifest\.json`/);
  assert.doesNotMatch(updated, /Files: \(none\)/);
  assert.doesNotMatch(updated, /checkpoint of partial work/);
  assert.match(updated, new RegExp(`Run: \`${RUN_B}\``));
  assert.doesNotMatch(updated, new RegExp(RUN_A));
  assert.match(updated, /Opened by the Axle coding runner `1fb54424`/);
  assert.doesNotMatch(updated, /Opened by the Axle coding runner `61d35560`/);
  assert.match(updated, /Note below the footer stays\./);
  assert.equal((updated.match(/From card C50\./g) || []).length, 1);
  assert.equal((updated.match(/## Runner report/g) || []).length, 1);
});

test('a description with no runner report gets the report section appended', () => {
  const existing = 'From card C50.\n\nThe card text stays put.';
  const next = describedReport({
    files: ['datasets/projects/manifest.json'],
    id: '1fb54424bbbbbbbb',
    runId: RUN_B,
    card: 'From card C50.\n\nThis preamble is the new run and must not be copied.',
  });
  const updated = replaceRunnerReport(existing, next);
  assert.match(
    updated,
    /^From card C50\.\n\nThe card text stays put\.\n\n## Runner report \(llm\)/,
  );
  assert.match(updated, /Files: `datasets\/projects\/manifest\.json`/);
  assert.match(updated, /Opened by the Axle coding runner `1fb54424`/);
  assert.match(updated, new RegExp(`Run: \`${RUN_B}\``));
  assert.equal((updated.match(/From card C50\./g) || []).length, 1);
  assert.equal((updated.match(/## Runner report/g) || []).length, 1);
  assert.doesNotMatch(updated, /must not be copied/);
  assert.equal(replaceRunnerReport(existing, 'just a card body, no report'), existing);
});
