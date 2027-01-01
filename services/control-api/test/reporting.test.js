// Runner -> card reporting as `coding-agent` (spoke project workflow, plan C63; PRD C3 v2): on every runner
// state change the Control API posts a `## REPORT` comment on the runner's card through the governed
// gateway (mcp-planka `planka_create_comment`) with the `coding-agent` persona (signed X-Axle-Persona,
// C13). No card -> no comment; a failed post never fails the runner; the owner's v1 mirror is untouched.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { postSubagentReport } from '../src/card-dispatch.js';
import { ReportScopes, scopedReportWriter } from '../src/dispatch-grants.js';
import {
  boardIdOf,
  classifyBoardLookupFailure,
  classifyRunnerFailure,
  extractCardRef,
  FAILURE_REASONS,
  isPlankaCardNotFound,
  isPlankaTenantKeyMissing,
  mirrorTarget,
  postCardComment,
  REPORT_STATES,
  RUN_REPORT_MAX_CHARS,
  RunnerReporter,
  redactReportText,
  renderRunnerNote,
  renderRunnerReport,
  runOutcome,
  runReportBlock,
} from '../src/reporting.js';
import { Runners, validateRunnerInput } from '../src/runners.js';
import { GatewayToolClient } from '../src/sweep.js';
import { FakeAudit, FakeGitHubApp, FakeKube, MemPool } from './fakes.js';

const NOW = () => Date.parse('2026-09-22T10:00:00Z');
const CARD = 'https://boards.example.test/cards/1869359967958467778';
const BASE = {
  id: '0123abcd-4567-89ef-0123-456789abcdef',
  slug: 'canary',
  requester: 'tenant:canary/francisco-finance',
  repo: 'example-org/canary-content',
  base: 'main',
  branch: 'card/1869359967958467778-datasets-projects-manifest',
  title: 'datasets: projects manifest',
  body: `From card C50.\n\nCard: ${CARD}`,
  card: CARD,
  cardId: '1869359967958467778',
  budgetUsd: 8,
  tier: 'premium',
  timeoutSeconds: 600,
  status: 'queued',
  pr: null,
  result: null,
};

class FakeClient {
  constructor() {
    this.calls = [];
    this.fail = null;
  }
  async call(slug, name, args) {
    this.calls.push({ slug, name, args });
    if (this.fail) throw this.fail;
    return { id: `c${this.calls.length}` };
  }
}

test('C63 extractCardRef: record fields first, else the Card: line of the brief, else null', () => {
  assert.deepEqual(extractCardRef(BASE), { card: CARD, cardId: '1869359967958467778' });
  assert.deepEqual(extractCardRef({ body: `why\n\nCard: ${CARD}\n` }), {
    card: CARD,
    cardId: '1869359967958467778',
  });
  assert.deepEqual(extractCardRef({ body: `see ${CARD} please` }), {
    card: CARD,
    cardId: '1869359967958467778',
  });
  assert.equal(extractCardRef({ body: 'no card here', card: null, cardId: null }), null);
  assert.equal(extractCardRef({ body: 'http://boards.example.test/cards/1' }), null, 'https only');
  assert.equal(extractCardRef({}), null);
  assert.equal(extractCardRef(null), null);
  assert.deepEqual(extractCardRef({ card: null, cardId: '1893261600193003322', body: 'no url' }), {
    card: null,
    cardId: '1893261600193003322',
  });
  assert.deepEqual(
    extractCardRef({ card: '1893261600193003322', cardId: '1893261600193003322', body: '' }),
    { card: null, cardId: '1893261600193003322' },
  );
  const other = 'https://boards.example.test/cards/99';
  assert.equal(
    extractCardRef({ ...BASE, body: `Card: ${other}`, cardId: BASE.cardId }).cardId,
    BASE.cardId,
    'the row card_id wins over another card URL in the brief',
  );
  assert.deepEqual(extractCardRef({ card: null, cardId: BASE.cardId, body: `Card: ${other}` }), {
    card: null,
    cardId: BASE.cardId,
  });
});

test('hub-card-report.v1 (HAK-PM PM2): a succeeded run with .axle/report.md posts its block; without it the report is as today', () => {
  const at = { now: NOW };
  const pr = {
    url: 'https://github.com/example-org/canary-content/pull/12',
    number: 12,
    branch: BASE.branch,
    sha: 'abc1234',
  };
  const report = [
    'Migrated the manifest reader and pinned the columns.',
    '',
    '## Done',
    '- merged datasets/projects/manifest.json (#12)',
    '### Verified',
    '- node --test: 14 pass, 0 fail',
    '### Learned',
    '- the manifest reader needs a trailing newline (source: datasets/README.md)',
    '- a token in the log: ghp_EXAMPLE0000000000000000000000000000',
    '### Next',
    '- none',
    'RESULT: PASS manifest migrated',
  ].join('\r\n');
  const withBlock = renderRunnerReport(
    { ...BASE, status: 'succeeded', pr, result: { report } },
    'succeeded',
    { pr },
    at,
  );
  assert.match(
    withBlock,
    /next: reviewer runs critical-review[\s\S]*\n### Learned\n- the manifest reader/,
    'the block is last, after the state lines',
  );
  assert.match(
    withBlock,
    /\n### Done\n- merged datasets/,
    'a ## heading inside the file is demoted to ###',
  );
  assert.doesNotMatch(withBlock, /\r/, 'CRLF normalised');
  assert.doesNotMatch(
    withBlock,
    /ghp_EXAMPLE/,
    'the block is redacted like the rest of the comment',
  );
  assert.match(withBlock, /\[REDACTED\]/);
  assert.match(withBlock, /RESULT: PASS manifest migrated$/);
  // the runner sends it on the result post; extra.report wins over the stored result
  const fromExtra = renderRunnerReport(
    { ...BASE, status: 'succeeded', pr },
    'succeeded',
    { pr, report },
    at,
  );
  assert.match(fromExtra, /### Learned\n- the manifest reader/);
  // no file: exactly the report of today
  const without = renderRunnerReport({ ...BASE, status: 'succeeded', pr }, 'succeeded', { pr }, at);
  assert.equal(
    without.split('\n').at(-1),
    'next: reviewer runs critical-review on the PR; routine paths auto-merge on approve + green CI, anything else is a human merge; the card moves on merge, not on this report',
  );
  // a failed run still posts the log tail and never a block
  const failed = renderRunnerReport(
    { ...BASE, status: 'failed', result: { report } },
    'failed',
    { error: 'x', log: 'boom' },
    at,
  );
  assert.doesNotMatch(failed, /### Learned/);
  assert.match(failed, /log \(tail\):/);
});

test('runReportBlock: only the contract shape, redacted, capped on a line boundary; anything else is null', () => {
  const good = '### Learned\n- something durable\nRESULT: PASS';
  assert.equal(runReportBlock(null), null);
  assert.equal(runReportBlock(''), null);
  assert.equal(runReportBlock('   '), null);
  assert.equal(runReportBlock('just a paragraph, no contract'), null);
  assert.equal(runReportBlock(good), good);
  assert.equal(
    runReportBlock('ghp_EXAMPLE0000000000000000000000000000 seen\nRESULT: FAIL'),
    '[REDACTED] seen\nRESULT: FAIL',
  );
  assert.equal(redactReportText('Bearer axr_x_y'), '[REDACTED]');
  const long = `${'### Learned\n'}${'- fact\n'.repeat(4000)}RESULT: PASS`;
  const capped = runReportBlock(long);
  assert.ok(
    capped.length <= RUN_REPORT_MAX_CHARS + 60,
    `capped near ${RUN_REPORT_MAX_CHARS} characters`,
  );
  assert.match(capped, /\(report truncated at 6000 characters\)$/);
  assert.match(capped, /^### Learned/);
});

test('C63 renderRunnerReport: one snapshot per state', () => {
  assert.deepEqual(
    [...REPORT_STATES],
    ['queued', 'running', 'succeeded', 'failed', 'timed-out', 'cancelled'],
  );
  const at = { now: NOW };
  const head = (state) => [
    '## REPORT coding-agent',
    'runner: 0123abcd-4567-89ef-0123-456789abcdef',
    'card: 1869359967958467778',
    `state: **${state}**`,
    'repo: `example-org/canary-content` · branch: `card/1869359967958467778-datasets-projects-manifest` · base: `main`',
    'title: datasets: projects manifest',
    'requested_by: tenant:canary/francisco-finance · tier: premium · budget_usd: 8 · timeout: 600 s',
  ];
  assert.equal(
    renderRunnerReport(BASE, 'queued', {}, at),
    [
      ...head('queued'),
      'at: 2026-09-22T10:00:00.000Z',
      'next: the Job starts; the next report says running or failed',
    ].join('\n'),
  );
  assert.equal(
    renderRunnerReport({ ...BASE, status: 'running' }, 'running', {}, at),
    [
      ...head('running'),
      'at: 2026-09-22T10:00:00.000Z',
      'next: the runner clones, edits, pushes and opens the PR; the next report carries the PR or the error',
    ].join('\n'),
  );
  const pr = {
    url: 'https://github.com/example-org/canary-content/pull/12',
    number: 12,
    branch: BASE.branch,
    sha: 'abc1234',
  };
  assert.equal(
    renderRunnerReport(
      { ...BASE, status: 'succeeded', pr },
      'succeeded',
      { pr, spendUsd: 1.25 },
      at,
    ),
    [
      ...head('succeeded'),
      'pr: https://github.com/example-org/canary-content/pull/12 (#12, `abc1234`)',
      'pr.url: https://github.com/example-org/canary-content/pull/12',
      'pr.number: 12',
      'pr.sha: abc1234',
      'spend_usd: 1.25',
      'at: 2026-09-22T10:00:00.000Z',
      'next: reviewer runs critical-review on the PR; routine paths auto-merge on approve + green CI, anything else is a human merge; the card moves on merge, not on this report',
    ].join('\n'),
  );
  const failed = renderRunnerReport(
    { ...BASE, status: 'failed' },
    'failed',
    {
      error: 'git push failed (exit 1): remote rejected',
      // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
      log: 'line1\n'.repeat(400) + 'last line',
      spendUsd: 0.5,
    },
    at,
  );
  assert.equal(
    failed.split('\n').slice(0, 9).join('\n'),
    [
      ...head('failed'),
      'error_class: failed',
      'error: git push failed (exit 1): remote rejected',
    ].join('\n'),
  );
  assert.match(failed, /spend_usd: 0\.5/);
  assert.match(failed, /\nlog \(tail\):\n```\n[\s\S]*last line\n```\n/);
  assert.ok(failed.length < 2200, 'log excerpt is bounded');
  assert.match(
    failed,
    /\nnext: owner reads `result\.log` on GET \/api\/tenants\/canary\/runners\/0123abcd-4567-89ef-0123-456789abcdef, fixes the brief, resubmits once, then Blocked$/,
  );
  const partial = renderRunnerReport(
    { ...BASE, status: 'failed' },
    'failed',
    {
      error: 'coder timed out after 1710 s; partial work kept on card/1-note',
      pr: { url: 'https://github.com/acme/fleet/pull/12', number: 12, sha: 'abc1234def' },
    },
    at,
  );
  assert.match(partial, /error_class: timeout/);
  assert.match(partial, /pr: https:\/\/github.com\/acme\/fleet\/pull\/12/);
  assert.match(partial, /partial: draft pull request holds the branch/);
  const progress = renderRunnerReport(
    BASE,
    'running',
    { progress: 'checkpoint: 2 file(s) at abc1234' },
    at,
  );
  assert.match(progress, /progress: checkpoint: 2 file\(s\) at abc1234/);
  const timed = renderRunnerReport(
    { ...BASE, status: 'timed-out' },
    'timed-out',
    { error: 'no result within timeout' },
    at,
  );
  assert.match(timed, /error_class: timeout\nspend_usd: unknown\n/);
  assert.equal(
    timed.split('\n').slice(-2).join('\n'),
    [
      'at: 2026-09-22T10:00:00.000Z',
      'next: no result within 600 s: the Job was deleted; owner resubmits once with a longer timeout_seconds or a smaller brief, then Blocked',
    ].join('\n'),
  );
  const cancelled = renderRunnerReport(
    { ...BASE, status: 'cancelled' },
    'cancelled',
    { spendUsd: 4.47 },
    at,
  );
  assert.match(
    cancelled,
    /error: cancelled by hub; the Job was deleted; the branch and any pull request were left open/,
  );
  assert.match(cancelled, /spend_usd: 4\.47/);
  assert.match(
    cancelled,
    /next: the Job was deleted; the branch and any pull request were left open; the owner may dispatch again/,
  );
  assert.equal(mirrorTarget('cancelled', { list: 'In Progress' }), null);
  // a hub runner without tier/budget prints only what it has
  const hub = renderRunnerReport(
    {
      ...BASE,
      slug: 'hub',
      requester: 'hub-agent:carlos',
      tier: null,
      budgetUsd: null,
      timeoutSeconds: null,
    },
    'queued',
    {},
    at,
  );
  assert.match(hub, /\nrequested_by: hub-agent:carlos\n/);
  assert.doesNotMatch(hub, /tier:|budget_usd:|timeout:/);
  // secrets never reach the card
  const leak = renderRunnerReport(
    { ...BASE },
    'failed',
    // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
    { error: 'token ghs_' + 'a'.repeat(36) + ' rejected', log: 'Authorization: Bearer axr_x_y' },
    at,
  );
  assert.doesNotMatch(leak, /ghs_a|axr_x_y|Bearer axr/);
});

test('renderRunnerReport: usage follows spend_usd on a terminal run that has a record', () => {
  const at = { now: NOW };
  const usage = {
    requests: 3,
    failed: 1,
    promptTokens: 100,
    completionTokens: 40,
    totalTokens: 140,
    cost: 'unknown',
  };
  const line =
    'usage: 3 requests (1 failed) · tokens in 100 · out 40' +
    ' · cost unknown (subscription sign-in)';
  const afterSpend = (text) => {
    const lines = text.split('\n');
    return lines[lines.findIndex((item) => item.startsWith('spend_usd:')) + 1];
  };
  for (const state of ['succeeded', 'failed', 'timed-out']) {
    const fromExtra = renderRunnerReport(
      { ...BASE, status: state },
      state,
      state === 'timed-out' ? { error: 'no result within timeout', usage } : { usage },
      at,
    );
    assert.equal(afterSpend(fromExtra), line);
    const fromResult = renderRunnerReport(
      { ...BASE, status: state, result: { usage } },
      state,
      state === 'timed-out' ? { error: 'no result within timeout' } : {},
      at,
    );
    assert.equal(afterSpend(fromResult), line);
  }
  const unknownIn = renderRunnerReport(
    { ...BASE, status: 'timed-out' },
    'timed-out',
    { error: 'no result within timeout', usage: { ...usage, promptTokens: null } },
    at,
  );
  assert.equal(
    afterSpend(unknownIn),
    'usage: 3 requests (1 failed) · tokens in unknown · out 40' +
      ' · cost unknown (subscription sign-in)',
  );
  const absent = renderRunnerReport({ ...BASE, status: 'succeeded' }, 'succeeded', {}, at);
  assert.equal(absent.includes('\nusage:'), false);
  const nulled = renderRunnerReport(
    { ...BASE, status: 'failed', result: { usage: null } },
    'failed',
    { usage: null },
    at,
  );
  assert.equal(nulled.includes('\nusage:'), false);
  const queued = renderRunnerReport(BASE, 'queued', { usage }, at);
  assert.equal(queued.includes('\nusage:'), false);
  const running = renderRunnerReport(
    { ...BASE, status: 'running', result: { usage } },
    'running',
    { usage },
    at,
  );
  assert.equal(running.includes('\nusage:'), false);
});

test('C63 RunnerReporter.report: posts planka_create_comment as coding-agent on the runner slug; no card -> skipped; a failing gateway never throws; audited', async () => {
  const client = new FakeClient();
  const audit = new FakeAudit();
  const reporter = new RunnerReporter({ client, audit, persona: 'coding-agent', now: NOW });
  assert.equal(reporter.enabled, true);
  const out = await reporter.report(BASE, 'queued');
  assert.deepEqual(out, {
    posted: true,
    cardId: '1869359967958467778',
    state: 'queued',
    seated: false,
    mirror: null,
  });
  assert.equal(client.calls.length, 1);
  assert.deepEqual(
    { slug: client.calls[0].slug, name: client.calls[0].name, cardId: client.calls[0].args.cardId },
    { slug: 'canary', name: 'planka_create_comment', cardId: '1869359967958467778' },
  );
  assert.match(client.calls[0].args.text, /^## REPORT coding-agent\n/);
  const ev = audit.events.find((e) => e.event === 'runner.reported');
  assert.equal(ev.actor, 'coding-agent');
  assert.equal(ev.slug, 'canary');
  assert.deepEqual(
    { state: ev.data.state, cardId: ev.data.cardId, runnerId: ev.subject },
    { state: 'queued', cardId: '1869359967958467778', runnerId: BASE.id },
  );
  assert.deepEqual(
    await reporter.report({ ...BASE, card: null, cardId: null, body: 'no card' }, 'running'),
    { posted: false, reason: 'no card', state: 'running' },
  );
  assert.equal(client.calls.length, 1, 'no comment without a card');
  assert.ok(
    audit.events.some(
      (e) =>
        e.event === 'runner.report-skipped' &&
        e.data.reason === 'no card' &&
        e.data.state === 'running',
    ),
  );
  const idOnly = await reporter.report(
    { ...BASE, card: null, cardId: '1893261600193003322', body: 'no url' },
    'running',
  );
  assert.equal(idOnly.posted, true);
  assert.equal(client.calls[1].args.cardId, '1893261600193003322');
  assert.equal(audit.events.filter((e) => e.event === 'runner.reported').at(-1).data.card, null);
  client.fail = new Error('Planka HTTP 404: Card not found');
  const missing = await reporter.report(BASE, 'failed', {
    error: 'diff outside the allowed paths, checkout reverted',
  });
  assert.equal(missing.posted, false);
  assert.match(missing.reason, /Card not found/);
  assert.ok(
    audit.events.some(
      (e) =>
        e.event === 'runner.report-failed' &&
        /Card not found/.test(e.data.error) &&
        e.data.state === 'failed',
    ),
  );
  assert.ok(
    !client.calls.some((c) => c.name === 'planka_move_card'),
    'a 404 does not move the card',
  );
  client.fail = new Error('gateway 403 on planka_create_comment: persona not allowed');
  const failed = await reporter.report(BASE, 'running');
  assert.equal(failed.posted, false);
  assert.match(failed.reason, /persona not allowed/);
  assert.ok(
    audit.events.some(
      (e) => e.event === 'runner.report-failed' && /persona not allowed/.test(e.data.error),
    ),
  );
  assert.equal(new RunnerReporter({ client: null, audit }).enabled, false);
  assert.deepEqual(await new RunnerReporter({ client: null, audit }).report(BASE, 'queued'), {
    posted: false,
    reason: 'reporting disabled',
    state: 'queued',
  });
  await assert.rejects(reporter.report(BASE, 'bogus'), /state/);
});

test('C63 GatewayToolClient with a persona sends the signed-persona header next to the tenant JWT', async () => {
  const seen = [];
  const fetchImpl = async (url, init) => {
    seen.push({ url, headers: init.headers, body: JSON.parse(init.body) });
    return {
      ok: true,
      status: 200,
      text: async () =>
        JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          result: { content: [{ type: 'text', text: '{"id":"c1"}' }] },
        }),
    };
  };
  const tenantJwt = {
    mint: (slug) => ({
      token: `jwt-${slug}`,
      expiresAt: new Date(Date.now() + 900_000).toISOString(),
    }),
  };
  const client = new GatewayToolClient({
    url: 'http://gw',
    tenantJwt,
    fetch: fetchImpl,
    persona: 'coding-agent',
  });
  const out = await client.call('canary', 'planka_create_comment', { cardId: '1', text: 'x' });
  assert.deepEqual(out, { id: 'c1' });
  assert.equal(seen[0].url, 'http://gw/mcp/planka');
  assert.equal(seen[0].headers['x-axle-persona'], 'coding-agent');
  assert.equal(seen[0].headers.authorization, 'Bearer jwt-canary');
  await client.call(
    'canary',
    'planka_get_card',
    { cardId: '1' },
    { persona: ' Francisco-Finance ' },
  );
  assert.equal(seen[1].headers['x-axle-persona'], 'francisco-finance');
  await client.call('canary', 'planka_get_card', { cardId: '1' }, { persona: 'not/a-persona' });
  assert.equal(seen[2].headers['x-axle-persona'], undefined, 'an invalid override is dropped');
  const plain = new GatewayToolClient({ url: 'http://gw', tenantJwt, fetch: fetchImpl });
  await plain.call('canary', 'planka_get_card', { cardId: '1' });
  assert.equal(
    seen[3].headers['x-axle-persona'],
    undefined,
    'no persona header unless asked (the sweep stays the tenant identity)',
  );
  const actor = '00000000-0000-0000-0000-0000000000a1';
  await plain.call(
    'canary',
    'sharepoint_download_file',
    { site_id: 's', drive_id: 'd', item_id: 'i' },
    { actor: actor.toUpperCase() },
  );
  assert.equal(seen[4].headers['x-axle-actor'], actor);
  assert.equal(
    seen[4].headers['x-axle-actor-signature'],
    undefined,
    'the gateway signs the actor; this client does not',
  );
  assert.equal(seen[4].headers['x-rag-purpose'], undefined);
  await plain.call(
    'canary',
    'sharepoint_download_file',
    { site_id: 's', drive_id: 'd', item_id: 'i' },
    { actor: 'cynthia' },
  );
  assert.equal(seen[5].headers['x-axle-actor'], undefined, 'a non-guid actor is not forwarded');
  tenantJwt.mintHuman = () => ({
    token: 'human-jwt',
    expiresAt: new Date(Date.now() + 900_000).toISOString(),
  });
  await client.call(
    'canary',
    'planka_create_comment',
    { cardId: '1', text: 'human' },
    { human: { subject: 'sub', email: 'person@example.test' }, persona: 'francisco-finance' },
  );
  assert.equal(seen[6].headers.authorization, 'Bearer human-jwt');
  assert.equal(seen[6].headers['x-axle-persona'], undefined, 'human tokens never carry a persona');
});

test('a comment 404 does not add a board member', async () => {
  const notFound = new Error(
    'tool error: Planka HTTP 404 (tenant-d): {"code":"E_NOT_FOUND","message":"Card not found"}',
  );
  assert.equal(isPlankaCardNotFound(notFound), true);
  const tenantKeyMissing = new Error(
    "Planka tenant key for 'tenant-d' is not configured (only persona keys are); call as a persona",
  );
  assert.equal(isPlankaTenantKeyMissing(tenantKeyMissing), true);
  assert.equal(
    isPlankaTenantKeyMissing(
      new Error("Planka tenant key for 'tenant-d' is not configured; call as a persona"),
    ),
    false,
  );
  assert.equal(
    isPlankaCardNotFound(new Error('gateway 403 on planka_create_comment: persona not allowed')),
    false,
  );
  assert.equal(boardIdOf({ item: { boardId: '1893127328955893001' } }), '1893127328955893001');
  assert.equal(
    boardIdOf({ item: { boardId: Number('1893127328955893449') } }),
    null,
    'a rounded snowflake is not a board id',
  );
  assert.equal(boardIdOf({ item: { boardId: 42 } }), '42');

  assert.equal(
    classifyBoardLookupFailure(
      new Error(
        'tool error: Planka HTTP 404 (spoke): {"code":"E_NOT_FOUND","message":"Board not found"}',
      ),
    ),
    'not-found',
  );
  assert.equal(
    classifyBoardLookupFailure(
      new Error("tool error: Denied: 'planka_list_board_members' is not a seat tool"),
    ),
    'permission',
  );
  assert.equal(
    classifyBoardLookupFailure(new Error('tool error: Planka HTTP 403 (spoke): Forbidden')),
    'permission',
  );
  assert.equal(
    classifyBoardLookupFailure(new Error('gateway 404 on planka_list_board_members: Not Found')),
    'unreachable',
  );
  assert.equal(
    classifyBoardLookupFailure(new Error('gateway 503 on planka_list_board_members: busy')),
    'unreachable',
  );
  assert.equal(classifyBoardLookupFailure(new Error('fetch failed: ECONNREFUSED')), 'unreachable');
  assert.equal(
    classifyBoardLookupFailure(new Error('planka_list_board_members returned no members array')),
    'malformed',
  );
  assert.equal(
    classifyBoardLookupFailure(new Error('board member list contained unresolved usernames')),
    'malformed',
  );
  assert.equal(classifyBoardLookupFailure(new Error('something unexpected')), 'unreadable');

  const membership = [];
  const client = new FakeClient();
  client.fail = notFound;
  client.call = async (slug, name, args) => {
    client.calls.push({ slug, name, args });
    if (name === 'planka_add_board_member') membership.push(args);
    if (client.fail) throw client.fail;
    return { id: `c${client.calls.length}` };
  };
  const audit = new FakeAudit();
  const out = await new RunnerReporter({
    client,
    audit,
    persona: 'coding-agent',
    now: NOW,
  }).report({ ...BASE, requester: 'tenant:canary/main' }, 'queued');
  assert.equal(out.posted, false);
  assert.equal(out.seated, undefined);
  assert.match(out.reason, /Card not found/);
  assert.deepEqual(membership, []);
  assert.equal(
    client.calls.some((call) => call.name === 'planka_add_board_member'),
    false,
  );
  assert.equal(client.calls.filter((call) => call.name === 'planka_create_comment').length, 1);
  const failure = audit.events.find((event) => event.event === 'runner.report-failed');
  assert.equal(failure.data.cardId, BASE.cardId);
  assert.equal(failure.data.cardAccess, undefined);
});

function reportAuthorization(overrides = {}) {
  return {
    slug: 'canary',
    cardId: BASE.cardId,
    boardId: '100',
    runId: BASE.id,
    writer: 'coding-agent',
    revoked: false,
    ...overrides,
  };
}

function scopedBoardClient(boardId) {
  const calls = [];
  return {
    calls,
    async call(slug, name, args) {
      calls.push({ slug, name, args });
      if (name === 'planka_add_board_member') throw new Error('board membership is not changed');
      if (name === 'planka_get_card') return { item: { id: args.cardId, boardId } };
      if (name === 'planka_create_comment') return { id: 'c1' };
      throw new Error(`unexpected ${name}`);
    },
  };
}

test('an authorized report writer comments on the admitted card and does not join the board', async () => {
  const client = scopedBoardClient('100');
  const out = await postCardComment({
    client,
    slug: 'canary',
    cardId: BASE.cardId,
    text: 'runner queued',
    persona: 'coding-agent',
    authorization: reportAuthorization(),
    runId: BASE.id,
  });
  assert.deepEqual(out, { posted: true, seated: false });
  assert.deepEqual(
    client.calls.map((call) => call.name),
    ['planka_get_card', 'planka_create_comment'],
  );
  assert.equal(client.calls[0].args.cardId, BASE.cardId);
  assert.equal(client.calls[1].args.cardId, BASE.cardId);
  assert.equal(
    client.calls.some((call) => call.name === 'planka_add_board_member'),
    false,
  );
});

test('a revoked writer or a card that left its board is refused without a membership change', async () => {
  const revoked = scopedBoardClient('100');
  await assert.rejects(
    postCardComment({
      client: revoked,
      slug: 'canary',
      cardId: BASE.cardId,
      text: 'runner queued',
      persona: 'coding-agent',
      authorization: reportAuthorization({ revoked: true }),
      runId: BASE.id,
    }),
    (err) => err.reportScope === 'revoked',
  );
  assert.deepEqual(revoked.calls, []);

  const moved = scopedBoardClient('200');
  await assert.rejects(
    postCardComment({
      client: moved,
      slug: 'canary',
      cardId: BASE.cardId,
      text: 'runner queued',
      persona: 'coding-agent',
      authorization: reportAuthorization(),
      runId: BASE.id,
    }),
    (err) => err.reportScope === 'board',
  );
  assert.deepEqual(
    moved.calls.map((call) => call.name),
    ['planka_get_card'],
  );

  const otherCard = scopedBoardClient('100');
  await assert.rejects(
    postCardComment({
      client: otherCard,
      slug: 'canary',
      cardId: '16',
      text: 'runner queued',
      persona: 'coding-agent',
      authorization: reportAuthorization(),
      runId: BASE.id,
    }),
    (err) => err.reportScope === 'card',
  );
  assert.deepEqual(otherCard.calls, []);

  const audit = new FakeAudit();
  const reporterClient = scopedBoardClient('200');
  const pool = new MemPool();
  const scopes = new ReportScopes({ pool });
  await scopes.put({
    runId: BASE.id,
    slug: 'canary',
    boardId: '100',
    cardId: BASE.cardId,
    writer: 'coding-agent',
  });
  await scopes.revoke(BASE.id);
  const reloaded = new ReportScopes({ pool });
  const reporter = new RunnerReporter({
    client: reporterClient,
    audit,
    persona: 'coding-agent',
    now: NOW,
    loadScope: (runId) => reloaded.get(runId),
  });
  const out = await reporter.report(BASE, 'queued');
  assert.equal(out.posted, false);
  assert.match(out.reason, /report writer scope refused/);
  assert.deepEqual(reporterClient.calls, []);
  assert.equal(
    audit.events.find((event) => event.event === 'runner.report-failed').data.cardId,
    BASE.cardId,
  );
});

test('a scoped report writer refuses another card and a board membership change', async () => {
  const calls = [];
  const client = {
    async call(slug, name, args) {
      calls.push({ slug, name, args });
      return { id: 'c1' };
    },
  };
  const writer = scopedReportWriter(client, { slug: 'canary', cardId: BASE.cardId });
  await writer.comment('ok');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].name, 'planka_create_comment');
  assert.equal(calls[0].args.cardId, BASE.cardId);
  await assert.rejects(
    () => writer.call('canary', 'planka_create_comment', { cardId: '16', text: 'no' }),
    (err) => err.reportScope === 'refused',
  );
  await assert.rejects(
    () =>
      writer.call('canary', 'planka_add_board_member', {
        boardId: '100',
        user: 'coding-agent',
        role: 'editor',
      }),
    (err) => err.reportScope === 'refused',
  );
  assert.equal(calls.length, 1);
});

test('a terminal report revokes the writer and a later report is refused', async () => {
  const pool = new MemPool();
  const scopes = new ReportScopes({ pool });
  await scopes.put({
    runId: BASE.id,
    slug: 'canary',
    boardId: '100',
    cardId: BASE.cardId,
    writer: 'coding-agent',
  });
  const client = scopedBoardClient('100');
  const reporter = new RunnerReporter({
    client,
    audit: new FakeAudit(),
    persona: 'coding-agent',
    now: NOW,
    loadScope: (runId) => scopes.get(runId),
    revokeScope: (runId) => scopes.revoke(runId),
  });
  const queued = await reporter.report(BASE, 'queued');
  assert.equal(queued.posted, true);
  assert.equal((await scopes.get(BASE.id)).revoked, false);
  const done = await reporter.report(BASE, 'cancelled');
  assert.equal(done.posted, true);
  assert.equal((await scopes.get(BASE.id)).revoked, true);
  const again = await reporter.report(BASE, 'queued');
  assert.equal(again.posted, false);
  assert.match(again.reason, /report writer scope refused/);
  assert.equal(client.calls.filter((call) => call.name === 'planka_create_comment').length, 2);
});

test('C63 through Runners: queued / running / succeeded / timed-out reports fire on state changes and never fail the runner', async () => {
  const TEMPLATE = {
    apiVersion: 'batch/v1',
    kind: 'Job',
    metadata: {},
    spec: { template: { spec: { containers: [{ name: 'runner', image: 'x' }] } } },
  };
  const pool = new MemPool();
  const audit = new FakeAudit();
  const kube = new FakeKube();
  const github = new FakeGitHubApp();
  const client = new FakeClient();
  const reporter = new RunnerReporter({ client, audit, now: NOW });
  const runners = new Runners({
    pool,
    kube,
    audit,
    github,
    config: {
      namespace: 'runners',
      allowedRepos: ['example-org/fleet'],
      timeoutSeconds: 1800,
      bootstrapTtlSeconds: 900,
      hubSlug: 'hub',
    },
    jobTemplate: TEMPLATE,
    reporter,
  });
  const agent = { kind: 'hub-agent', slug: 'hub', persona: 'carlos', scopes: ['runners:create'] };
  const brief = {
    repo: 'example-org/fleet',
    title: 'docs: note',
    body: `why\n\nCard: ${CARD}`,
    reason: 'card brief',
    task: { kind: 'edit', ops: [{ op: 'append-line', path: 'docs/x.md', line: 'x' }] },
  };
  const states = () =>
    client.calls
      .map((c) => /state: \*\*([a-z-]+)\*\*/.exec(c.args.text))
      .filter(Boolean)
      .map((m) => m[1]);
  const rec = await runners.create(
    validateRunnerInput(brief, { allowedRepos: ['example-org/fleet'] }),
    agent,
  );
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(states(), ['queued']);
  assert.equal(client.calls[0].slug, 'hub');
  const principal = { kind: 'runner', runnerId: rec.id, slug: 'hub' };
  await runners.claim(rec.id, principal);
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(states(), ['queued', 'running']);
  client.fail = new Error('gateway down');
  const done = await runners.complete(
    rec.id,
    {
      status: 'succeeded',
      pr: {
        url: 'https://github.com/example-org/fleet/pull/3',
        number: 3,
        branch: rec.branch,
        sha: 'abc',
      },
      error: '',
      log: '',
    },
    principal,
  );
  assert.equal(done.status, 'succeeded', 'a failing report never fails the result call');
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(states(), ['queued', 'running', 'succeeded']);
  assert.match(client.calls[2].args.text, /pr: https:\/\/github\.com\/example-org\/fleet\/pull\/3/);
  client.fail = null;
  // timed-out from the sweep
  const rec2 = await runners.create(
    validateRunnerInput(brief, { allowedRepos: ['example-org/fleet'] }),
    agent,
  );
  pool.now = Date.now() + 1801 * 1000;
  assert.equal(await runners.sweep(), 1);
  await new Promise((r) => setImmediate(r));
  assert.equal(states().at(-1), 'timed-out');
  const timedReport = client.calls
    .filter((c) => c.name === 'planka_create_comment' && c.args.text.includes('**timed-out**'))
    .at(-1);
  assert.match(timedReport.args.text, new RegExp(`runner: ${rec2.id}`));
  assert.match(timedReport.args.text, /spend_usd: unknown/);
  const timedNote = client.calls.filter(
    (c) => c.args.text.startsWith('## SWEEP RUNNER') && c.args.text.includes(rec2.id.slice(0, 8)),
  );
  assert.equal(timedNote.length, 1);
  assert.match(timedNote[0].args.text, /timed-out: no result within timeout/);
  assert.match(timedNote[0].args.text, /No turn was started/);
  // a brief without a card posts nothing
  const quiet = await runners.create(
    validateRunnerInput({ ...brief, body: 'no card' }, { allowedRepos: ['example-org/fleet'] }),
    agent,
  );
  await new Promise((r) => setImmediate(r));
  assert.ok(quiet.id);
  assert.equal(
    client.calls.filter((c) => c.name === 'planka_create_comment' && c.args.text.includes(quiet.id))
      .length,
    0,
  );
  assert.ok(
    audit.events.some((e) => e.event === 'runner.report-skipped' && e.subject === quiet.id),
  );
});

test('terminal failure classes: timeout and max turns are recoverable; path policy, placeholder and workflow permission are not', () => {
  assert.deepEqual(classifyRunnerFailure('no result within timeout', 'timed-out'), {
    errorClass: 'timeout',
    recoverable: true,
  });
  assert.deepEqual(classifyRunnerFailure('coder timed out after 1710 s', 'failed'), {
    errorClass: 'timeout',
    recoverable: true,
  });
  assert.deepEqual(classifyRunnerFailure('Reached max turns (120)', 'failed'), {
    errorClass: 'max-turns',
    recoverable: true,
  });
  assert.deepEqual(
    classifyRunnerFailure(
      'diff outside the allowed paths (OWNS / repo policy), checkout reverted: charts/x.yaml',
      'failed',
    ),
    { errorClass: 'path-policy', recoverable: false },
  );
  assert.deepEqual(
    classifyRunnerFailure(
      'destructive write refused, checkout reverted: README.md would replace 100 bytes with placeholder content',
      'failed',
    ),
    { errorClass: 'placeholder', recoverable: false },
  );
  assert.deepEqual(
    classifyRunnerFailure(
      'refusing to allow a GitHub App to create or update workflow without workflows permission',
      'failed',
    ),
    { errorClass: 'workflow-permission', recoverable: false },
  );
  assert.deepEqual(classifyRunnerFailure('GitHub create PR failed: HTTP 422', 'failed'), {
    errorClass: 'create-rejected',
    recoverable: false,
  });
  assert.equal(
    mirrorTarget('timed-out', { error: 'no result within timeout', list: 'In Progress' }),
    null,
  );
  assert.equal(
    mirrorTarget('failed', { error: 'Reached max turns (120)', list: 'In Progress' }),
    null,
  );
  assert.deepEqual(
    mirrorTarget('succeeded', {
      pr: { url: 'https://github.com/acme/repo/pull/1' },
      list: 'Human Review',
    }),
    { listName: 'QA', status: 'qa' },
  );
  assert.equal(
    mirrorTarget('succeeded', {
      pr: { url: 'https://github.com/acme/repo/pull/1' },
      list: 'Blockers',
    }),
    null,
    'a policy hold is not moved',
  );
  assert.equal(
    mirrorTarget('succeeded', { list: 'In Progress' }),
    null,
    'success without a PR does not move',
  );
  assert.deepEqual(
    mirrorTarget('failed', {
      error: 'diff outside the allowed paths, checkout reverted',
      list: 'In Progress',
    }),
    { listName: 'Blockers', status: 'blocked' },
  );
});

test('each recorded failure has one fixed reason and outcome blocked or failed', () => {
  const stdout = '\n--- coder stdout (last 1 lines) ---\n';
  const cases = [
    [
      'coder exited 1; ' +
        stdout +
        'API Error: 502 {"error":"coding turn failed (502): hub gateway coding turn failed: ' +
        'internal error"}',
      'gateway-error',
      'failed',
      false,
    ],
    [
      `coder exited 1; ${stdout}API Error: Connection dropped (ECONNRESET)`,
      'connection-reset',
      'failed',
      false,
    ],
    [
      `fetch failed${stdout}The timeout paragraph is already on this branch.`,
      'fetch-failed',
      'blocked',
      false,
    ],
    [
      `no changes produced${stdout}The content was too large for one call.`,
      'no-changes',
      'failed',
      false,
    ],
    [
      'verify failed (npm test exited 1; VERIFY line: cd services/control-api && npm ci && ' +
        'npm test); no commit, no push, no pull request',
      'verify-failed',
      'failed',
      false,
    ],
    ['coder exited 1 (spend ceiling); ', 'spend-ceiling', 'blocked', false],
    [
      'coding pace: no work after 26 min; stopped instead of waiting out the timeout',
      'pace-stop',
      'failed',
      false,
    ],
    [
      'coding pace: no in-scope edit after 12 turns (40 read tools, 0 write tools); stopped instead of waiting out the timeout',
      'pace-stop',
      'failed',
      false,
    ],
    [
      'coding pace: no work after 35 min (28 read tools, 0 write tools); stopped instead of waiting out the timeout',
      'pace-stop',
      'failed',
      false,
    ],
    ['github token refresh failed: HTTP 404', 'token-refresh', 'failed', false],
    ['coder timed out after 3508 s (spend so far 0)', 'timeout', 'failed', true],
    [
      'diff outside the allowed paths (OWNS / repo policy), checkout reverted: x.md',
      'path-policy',
      'blocked',
      false,
    ],
    ['GitHub create PR failed: HTTP 422', 'create-rejected', 'blocked', false],
    ['git push failed (exit 1): remote rejected', 'failed', 'failed', false],
  ];
  assert.equal(Object.isFrozen(FAILURE_REASONS), true);
  assert.deepEqual(Object.keys(FAILURE_REASONS), [
    'timeout',
    'max-turns',
    'pace-stop',
    'gateway-error',
    'connection-reset',
    'token-refresh',
    'no-changes',
    'verify-failed',
    'failed',
    'path-policy',
    'placeholder',
    'workflow-permission',
    'create-rejected',
    'spend-ceiling',
    'fetch-failed',
  ]);
  for (const [error, errorClass, outcome, recoverable] of cases) {
    assert.equal(FAILURE_REASONS[errorClass], outcome);
    assert.deepEqual(classifyRunnerFailure(error, 'failed'), { errorClass, recoverable });
    assert.equal(runOutcome('failed', error), outcome);
  }
  assert.equal(runOutcome('succeeded'), 'success');
  assert.equal(runOutcome('cancelled'), 'blocked');
  assert.equal(runOutcome('running'), null);
});

test('report mirrors QA on an open PR and Blockers on a non-recoverable failure; status is the only STATE change', async () => {
  const state =
    '## STATE\n```json\n{\n  "schema": "card-state.v1",\n  "status": "in_progress",\n  "card": "C1"\n}\n```\n\n## BRIEF\nkeep me\n';
  function clientFor(listName, description = state) {
    const calls = [];
    return {
      calls,
      async call(slug, name, args) {
        calls.push({ slug, name, args });
        if (name === 'planka_get_card') {
          return {
            item: { id: args.cardId, boardId: 'b1', listId: 'l-cur', description },
            included: { lists: [{ id: 'l-cur', name: listName }] },
          };
        }
        return { ok: true };
      },
    };
  }
  const audit = new FakeAudit();
  const pr = {
    url: 'https://github.com/example-org/canary-content/pull/12',
    number: 12,
    sha: 'abc1234def',
  };
  const qa = clientFor('In Progress');
  const qaReporter = new RunnerReporter({ client: qa, audit, now: NOW });
  const moved = await qaReporter.report({ ...BASE, status: 'succeeded', pr }, 'succeeded', {
    pr,
    spendUsd: 2,
  });
  assert.equal(moved.posted, true);
  assert.deepEqual(moved.mirror, { mirrored: true, list: 'QA', status: 'qa', statusPatched: true });
  const comment = qa.calls.find((c) => c.name === 'planka_create_comment');
  assert.match(comment.args.text, /spend_usd: 2\n/);
  assert.match(comment.args.text, /pr\.sha: abc1234def/);
  assert.equal(qa.calls.find((c) => c.name === 'planka_move_card').args.listName, 'QA');
  const patched = qa.calls.find((c) => c.name === 'planka_update_card').args.description;
  assert.match(patched, /## BRIEF\nkeep me/);
  const block = JSON.parse(/```json\n([\s\S]*?)```/.exec(patched)[1]);
  assert.deepEqual(block, { schema: 'card-state.v1', status: 'qa', card: 'C1' });
  const held = clientFor('Blockers');
  const heldOut = await new RunnerReporter({ client: held, audit, now: NOW }).report(
    { ...BASE, status: 'succeeded', pr },
    'succeeded',
    { pr },
  );
  assert.equal(heldOut.mirror.mirrored, false);
  assert.ok(!held.calls.some((c) => c.name === 'planka_move_card'));
  const retry = clientFor('In Progress');
  const retryOut = await new RunnerReporter({ client: retry, audit, now: NOW }).report(
    BASE,
    'failed',
    { error: 'coder timed out after 1710 s', spendUsd: 4 },
  );
  assert.equal(retryOut.mirror, null, 'a recoverable failure is not read or moved');
  assert.match(retry.calls[0].args.text, /error_class: timeout/);
  const blocked = clientFor('Ready');
  const blockedOut = await new RunnerReporter({ client: blocked, audit, now: NOW }).report(
    BASE,
    'failed',
    { error: 'diff outside the allowed paths, checkout reverted: a.yaml' },
  );
  assert.deepEqual(blockedOut.mirror, {
    mirrored: true,
    list: 'Blockers',
    status: 'blocked',
    statusPatched: true,
  });
  const bare = clientFor('In Progress', 'no state block');
  const bareOut = await new RunnerReporter({ client: bare, audit, now: NOW }).report(
    { ...BASE, pr },
    'succeeded',
    { pr },
  );
  assert.equal(bareOut.mirror.statusPatched, false);
  assert.equal(bare.calls.find((c) => c.name === 'planka_move_card').args.listName, 'QA');
  assert.ok(
    !bare.calls.some((c) => c.name === 'planka_update_card'),
    'no STATE block means no invented keys',
  );
});

test('timeout RETURNING keeps card columns, so a body without the card URL still reports', async () => {
  const TEMPLATE = {
    apiVersion: 'batch/v1',
    kind: 'Job',
    metadata: {},
    spec: { template: { spec: { containers: [{ name: 'runner', image: 'x' }] } } },
  };
  const pool = new MemPool();
  const audit = new FakeAudit();
  const client = new FakeClient();
  const reporter = new RunnerReporter({ client, audit, now: NOW });
  const runners = new Runners({
    pool,
    kube: new FakeKube(),
    audit,
    github: new FakeGitHubApp(),
    config: {
      namespace: 'runners',
      allowedRepos: ['example-org/fleet'],
      timeoutSeconds: 1800,
      bootstrapTtlSeconds: 900,
      hubSlug: 'hub',
    },
    jobTemplate: TEMPLATE,
    reporter,
  });
  const agent = { kind: 'hub-agent', slug: 'hub', persona: 'carlos', scopes: ['runners:create'] };
  const brief = {
    repo: 'example-org/fleet',
    title: 'docs: note',
    // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
    body: 'why\n\nCard: ' + CARD,
    reason: 'card brief',
    task: { kind: 'edit', ops: [{ op: 'append-line', path: 'docs/x.md', line: 'x' }] },
  };
  const rec = await runners.create(
    validateRunnerInput(brief, { allowedRepos: ['example-org/fleet'] }),
    agent,
  );
  const cardId = CARD.split('/').pop();
  await pool.query('UPDATE runners SET body = $2, card = $3, card_id = $4 WHERE id = $1', [
    rec.id,
    'the brief text has no card url',
    CARD,
    cardId,
  ]);
  pool.now = Date.now() + 1801 * 1000;
  assert.equal(await runners.sweep(), 1);
  await new Promise((r) => setImmediate(r));
  const comments = client.calls.filter((c) => c.name === 'planka_create_comment');
  const timed = comments.find(
    (c) => c.args.text.includes(rec.id) && c.args.text.includes('**timed-out**'),
  );
  assert.ok(timed, 'the timeout report posted from card_id, not from the body');
  assert.match(timed.args.text, new RegExp(`card: ${CARD.split('/').pop()}`));
  assert.match(timed.args.text, /spend_usd: unknown/);
  assert.equal(timed.args.cardId, CARD.split('/').pop());
});

test('renderRunnerNote is a plain sweep line: progress states name the wait, terminal states name the reason, tokens are redacted', () => {
  const at = { now: NOW };
  const running = renderRunnerNote({ ...BASE, status: 'running' }, { ageSeconds: 300, ...at });
  assert.match(running, /^## SWEEP RUNNER\n/);
  assert.match(running, /is still running with no pull request, 5 minutes after dispatch/);
  assert.match(running, /No turn was started/);
  assert.doesNotMatch(running, /## REPORT/);
  const queued = renderRunnerNote({ ...BASE, status: 'queued' }, { ageSeconds: 600, ...at });
  assert.match(queued, /is still queued with no pull request, 10 minutes/);
  const secret = `ghs_${'b'.repeat(20)}`;
  const failed = renderRunnerNote(
    { ...BASE, status: 'failed' },
    {
      error: `diff outside the allowed paths, checkout reverted: services/control-api/openapi.yaml ${secret}`,
      ...at,
    },
  );
  assert.match(failed, /failed: diff outside the allowed paths/);
  assert.match(failed, /openapi\.yaml/);
  assert.match(failed, /left as they are/);
  assert.doesNotMatch(failed, /ghs_b/);
  const timed = renderRunnerNote({ ...BASE, status: 'timed-out' }, at);
  assert.match(timed, /timed-out: no result within timeout/);
});

test('a failed report scope lookup is an audited refusal: nothing posted and no throw', async () => {
  // Codex re-review of #1786: the lookup ran outside the try, so a store error escaped report().
  const coding = scopedBoardClient('100');
  const audit = new FakeAudit();
  const reporter = new RunnerReporter({
    client: coding,
    audit,
    persona: 'coding-agent',
    now: NOW,
    loadScope: async () => {
      throw new Error('scope store down');
    },
  });
  const out = await reporter.report(BASE, 'queued');
  assert.equal(out.posted, false);
  assert.deepEqual(coding.calls, []);
  assert.ok(audit.events.some((event) => event.event === 'runner.report-failed'));

  const sub = scopedBoardClient('100');
  const subAudit = new FakeAudit();
  const result = await postSubagentReport(
    { id: 'run-1', agent: 'engineering', slug: 'canary', cardId: BASE.cardId, title: 't' },
    'queued',
    {},
    {
      client: sub,
      audit: subAudit,
      persona: 'coding-agent',
      loadScope: async () => {
        throw new Error('scope store down');
      },
    },
  );
  assert.equal(result.posted, false);
  assert.deepEqual(sub.calls, []);
  assert.ok(subAudit.events.some((event) => event.event === 'runner.report-failed'));
});
