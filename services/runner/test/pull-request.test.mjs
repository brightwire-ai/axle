// A checkpoint opens the pull request. The same run later succeeds, create returns 422
// because the pull request already exists, and the runner replaces only the report section
// with the coder's final report (including a follow-up for a person).

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { composeReport } from '../src/llm.mjs';
import { openRunnerPullRequest } from '../src/pull-request.mjs';

const RUN = 'f78d21ef-1111-4111-8111-111111111111';
const FOLLOW_UP = [
  'Docs are updated.',
  '',
  '### Next',
  '- a person should add the notes file that sits outside the runner path policy',
  'RESULT: PASS docs',
].join('\n');

const CLAIM = {
  id: 'f78d21ef01234567',
  runId: RUN,
  repo: 'example-org/docs',
  base: 'main',
  branch: 'card/docs',
  title: 'docs',
  draft: true,
  body: 'From card C50.',
};

function github() {
  let pr = null;
  const calls = [];
  const gh = async (method, url, body) => {
    calls.push({ method, url, body });
    if (method === 'POST' && url.endsWith('/pulls')) {
      if (pr) {
        return {
          ok: false,
          status: 422,
          json: {
            message: 'Validation Failed',
            errors: ['A pull request already exists for example-org:card/docs'],
          },
        };
      }
      pr = {
        number: 42,
        html_url: 'https://github.com/example-org/docs/pull/42',
        state: 'open',
        draft: true,
        body: body.body,
        head: { ref: CLAIM.branch, repo: { full_name: CLAIM.repo } },
        base: { ref: CLAIM.base },
      };
      return { ok: true, status: 201, json: { ...pr } };
    }
    if (method === 'GET' && url.includes('/pulls?')) {
      return { ok: true, status: 200, json: pr ? [{ ...pr }] : [] };
    }
    if (method === 'GET') {
      return { ok: true, status: 200, json: pr ? { ...pr } : null };
    }
    if (method === 'PATCH') {
      pr = { ...pr, body: body.body };
      return { ok: true, status: 200, json: { ...pr } };
    }
    throw new Error(`unexpected ${method} ${url}`);
  };
  return {
    gh,
    calls,
    current: () => pr,
  };
}

test('a checkpoint pull request reused on 422 gets the final coder report, and the card result carries it', async () => {
  const hub = github();
  const logs = [];
  const log = (line) => logs.push(line);
  const checkpoint = composeReport({
    claim: { ...CLAIM, body: 'From card C50.\n\nStatus: still reviewing the card.' },
    touched: ['docs.txt'],
    spendUsd: null,
    coder: { status: 0 },
    partial: true,
  });
  const opened = await openRunnerPullRequest({ ...CLAIM, body: checkpoint }, hub.gh, { log });
  assert.equal(opened.number, 42);
  assert.match(hub.current().body, /checkpoint of partial work/);
  assert.match(hub.current().body, /Status: still reviewing the card\./);

  const succeeded = composeReport({
    claim: { ...CLAIM, body: 'From card C50.\n\nStatus: still reviewing the card.' },
    touched: ['docs.txt', 'docs/more.txt'],
    spendUsd: 1.25,
    coder: { status: 0 },
    verifyRan: ['cd docs && npm test'],
    runReport: FOLLOW_UP,
  });
  const reused = await openRunnerPullRequest({ ...CLAIM, body: succeeded }, hub.gh, { log });
  const description = reused.body;
  const trace = logs.join('\n');
  assert.match(trace, /create PR returned 422 \(Validation Failed; A pull request already exists/);
  assert.match(trace, /reusing PR #42/);
  assert.match(trace, /replaced runner report on PR #42/);
  assert.doesNotMatch(description, /checkpoint of partial work/);
  assert.match(description, /^From card C50\./);
  assert.match(description, /Status: still reviewing the card\./);
  assert.match(description, /Files: `docs\.txt`, `docs\/more\.txt`/);
  assert.match(
    description,
    /### Next\n- a person should add the notes file that sits outside the runner path policy/,
  );
  assert.match(description, /RESULT: PASS docs/);
  assert.equal((description.match(/## Runner report/g) || []).length, 1);
  assert.equal((description.match(/From card C50\./g) || []).length, 1);
  const patch = hub.calls.filter((c) => c.method === 'PATCH');
  assert.equal(patch.length, 1);
  assert.equal(patch[0].body.body, description);
  // The result post sends this same text as `report`. The card comment keeps a block that has a
  // `### Next` section or a `RESULT:` line, which is the follow-up the description now shows.
  assert.match(FOLLOW_UP, /^### Next\b/m);
  assert.match(FOLLOW_UP, /^RESULT: /m);
  assert.match(description, /Coder report:\n\nDocs are updated\./);
});
