// Issue follow: a deterministic pass over one hub board. Off unless configured. Own comments
// (the Axle attribution footer) and label-only events do not wake. A close moves the card to Done.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  classifyIssueFollow,
  isOwnIssueComment,
  issueUrlFromCard,
  parseFollowCursor,
  parseIssueUrl,
  renderIssueFollowComment,
} from '../src/issue-follow.js';
import { Sweep } from '../src/sweep.js';
import { FakeAudit, MemPool } from './fakes.js';

const URL = 'https://github.com/example-org/axle/issues/12';
const FOOTER = '\n\n— Hub agent (Ada) for the hub admin, via Axle MCP';
const NOW = Date.parse('2026-11-20T16:00:00.000Z');

function makeSweep(config = {}) {
  const audit = new FakeAudit();
  const sweep = new Sweep({
    pool: new MemPool(),
    audit,
    config: {
      hubSlug: 'hub',
      mode: 'act',
      issueFollow: { enabled: true, boardId: 'board-issues' },
      ...config,
    },
    now: () => NOW,
  });
  return { sweep, audit };
}

function talkingClient({ comments = [], description = '' } = {}) {
  const calls = [];
  return {
    calls,
    async call(slug, name, args) {
      calls.push({ slug, name, args });
      if (name === 'planka_list_comments') return { comments };
      if (name === 'planka_get_card')
        return { item: { id: args.cardId, name: 'fetched', description } };
      if (name === 'planka_create_comment') return { item: { id: 'cm-new', cardId: args.cardId } };
      if (name === 'planka_move_card') return { item: { id: args.cardId, listId: args.listId } };
      return {};
    },
  };
}

function github(issue, comments = [], events = []) {
  const calls = [];
  return {
    calls,
    async getIssue(repo, number) {
      calls.push({ name: 'getIssue', repo, number });
      return issue;
    },
    async listIssueComments(repo, number) {
      calls.push({ name: 'listIssueComments', repo, number });
      return comments;
    },
    async listIssueEvents(repo, number) {
      calls.push({ name: 'listIssueEvents', repo, number });
      return events;
    },
  };
}

function queue() {
  const events = [];
  return {
    events,
    async enqueueEvent(row) {
      events.push(row);
      return { postId: row.postId, status: 'pending' };
    },
  };
}

const openCard = {
  id: 'c1',
  name: 'Pack install fails',
  list: 'Open',
  listId: 'list-open',
  description: `Tracked at ${URL}`,
};
const summaryOf = (cards) => ({
  board: { id: 'board-issues', name: 'Axle Issues' },
  lists: [
    { id: 'list-open', name: 'Open' },
    { id: 'list-done', name: 'Done' },
  ],
  epic: null,
  cards,
});

test('parseIssueUrl reads an issue URL and ignores a pull request', () => {
  assert.equal(parseIssueUrl('see https://github.com/example-org/axle/pull/12'), null);
  assert.deepEqual(parseIssueUrl(`before ${URL}#issuecomment-9 after`), {
    repo: 'example-org/axle',
    number: 12,
    url: URL,
  });
  assert.equal(parseIssueUrl('https://github.com/example-org/axle/issues/12/extra').url, URL);
  assert.equal(
    issueUrlFromCard({ name: 'no link', description: '', state: { issue_url: URL } }).number,
    12,
  );
});

test('own comments are the attribution footer; label events are noise', () => {
  assert.equal(isOwnIssueComment(`shipped${FOOTER}`), true);
  assert.equal(isOwnIssueComment('a maintainer wrote this'), false);
  const cursor = { state: 'open', seenComment: 3, at: '2026-11-20T12:00:00.000Z' };
  const own = classifyIssueFollow({
    issue: { state: 'open' },
    comments: [{ id: 4, body: `still working${FOOTER}` }],
    cursor,
  });
  assert.equal(own.action, 'quiet');
  const noise = classifyIssueFollow({
    issue: { state: 'open' },
    comments: [],
    events: [
      { event: 'labeled', createdAt: '2026-11-20T13:00:00.000Z', label: 'bug' },
      { event: 'unlabeled', createdAt: '2026-11-20T13:01:00.000Z' },
    ],
    cursor,
  });
  assert.equal(noise.action, 'ignore');
  assert.equal(noise.reason, 'label-noise');
  const external = classifyIssueFollow({
    issue: { state: 'open' },
    comments: [
      { id: 4, body: `ours${FOOTER}` },
      { id: 5, body: 'please add a repro' },
    ],
    cursor,
  });
  assert.equal(external.action, 'wake');
  assert.equal(external.reason, 'external-comment');
  assert.deepEqual(
    external.external.map((comment) => comment.id),
    [5],
  );
  const closed = classifyIssueFollow({
    issue: { state: 'closed' },
    comments: [{ id: 9, body: 'fixed in the release' }],
    cursor,
  });
  assert.equal(closed.action, 'close');
  assert.equal(closed.seenComment, 9);
  const first = classifyIssueFollow({
    issue: { state: 'open' },
    comments: [
      { id: 1, body: 'already there' },
      { id: 2, body: `note${FOOTER}` },
    ],
  });
  assert.equal(first.action, 'baseline');
  assert.equal(first.seenComment, 2);
  assert.equal(first.external.length, 0);
});

test('the follow cursor is the newest ISSUE-FOLLOW comment', () => {
  const older = renderIssueFollowComment({
    url: URL,
    decision: { state: 'open', seenComment: 1, reason: 'baseline', external: [] },
    runId: 'a',
  });
  const newer = renderIssueFollowComment({
    url: URL,
    decision: { state: 'open', seenComment: 8, reason: 'external-comment', external: [{}] },
    runId: 'b',
  });
  const cursor = parseFollowCursor([
    { text: older, createdAt: '2026-11-20T01:00:00.000Z' },
    { text: 'a person wrote this', createdAt: '2026-11-20T02:00:00.000Z' },
    { text: newer, createdAt: '2026-11-20T03:00:00.000Z' },
  ]);
  assert.equal(cursor.seenComment, 8);
  assert.equal(cursor.state, 'open');
  assert.equal(
    renderIssueFollowComment({
      url: URL,
      decision: {
        state: 'open',
        seenComment: 8,
        reason: 'external-comment',
        external: [{ body: 'secret tenant dump' }],
      },
      runId: 'b',
    }).includes('secret'),
    false,
  );
});

test('issue follow is off unless this hub names the board', () => {
  const off = makeSweep({ issueFollow: { enabled: false, boardId: 'board-issues' } });
  assert.equal(off.sweep.shouldFollowIssues('hub', 'board-issues'), false);
  const { sweep } = makeSweep();
  assert.equal(sweep.shouldFollowIssues('hub', 'board-issues'), true);
  assert.equal(sweep.shouldFollowIssues('hub', 'other'), false);
  assert.equal(sweep.shouldFollowIssues('spoke', 'board-issues'), false);
  assert.equal(sweep.cfg.issueFollow.enabled, true);
});

test('a disabled pass does not read GitHub, including from sweepBoard', async () => {
  const { sweep } = makeSweep({ issueFollow: { enabled: false, boardId: '' } });
  const gh = github({ state: 'open', number: 12, pullRequest: false });
  sweep.github = gh;
  sweep.client = talkingClient();
  const skipped = await sweep.followLinkedIssues('hub', summaryOf([openCard]), {
    mode: 'act',
    runId: 'r',
  });
  assert.deepEqual(skipped, { checked: 0, writes: 0, wakes: 0 });
  const counts = { skipped: {}, errors: 0, writes: 0 };
  const board = await sweep.sweepBoard('hub', {
    boardId: 'board-issues',
    mode: 'act',
    thresholds: {},
    runId: 'r',
    counts,
    nonStandard: [],
    skipped: [],
  });
  assert.equal(board, null);
  assert.equal(gh.calls.length, 0);
  assert.equal(
    sweep.client.calls.some((call) => call.name === 'planka_create_comment'),
    false,
  );
});

test('the first act pass baselines and does not wake for comments already on the issue', async () => {
  const { sweep } = makeSweep();
  const gh = github({ state: 'open', number: 12, pullRequest: false }, [
    { id: 4, body: 'opened yesterday' },
    { id: 5, body: `filed${FOOTER}` },
  ]);
  const q = queue();
  sweep.github = gh;
  sweep.mentionQueue = q;
  sweep.client = talkingClient();
  const out = await sweep.followLinkedIssues('hub', summaryOf([openCard]), {
    mode: 'act',
    runId: 'run-1',
  });
  assert.equal(out.checked, 1);
  assert.equal(out.wakes, 0);
  assert.equal(out.writes, 1);
  assert.equal(q.events.length, 0);
  const comment = sweep.client.calls.find((call) => call.name === 'planka_create_comment');
  assert.match(comment.args.text, /## ISSUE-FOLLOW/);
  assert.match(comment.args.text, /reason: baseline/);
  assert.match(comment.args.text, /seen_comment: 5/);
  assert.match(comment.args.text, /no model was called/);
  assert.equal(
    sweep.client.calls.some((call) => call.name === 'planka_move_card'),
    false,
  );
});

test('an external comment wakes the assistant; an own comment and a label event do not', async () => {
  const cursor = {
    text: renderIssueFollowComment({
      url: URL,
      decision: { state: 'open', seenComment: 5, reason: 'baseline', external: [] },
      runId: 'run-1',
    }),
    createdAt: '2026-11-20T12:00:00.000Z',
  };
  const external = makeSweep();
  external.sweep.github = github({ state: 'open', number: 12, pullRequest: false }, [
    { id: 5, body: 'old' },
    { id: 6, body: `status${FOOTER}` },
    { id: 7, body: 'needs a fixture' },
  ]);
  external.sweep.mentionQueue = queue();
  external.sweep.client = talkingClient({ comments: [cursor] });
  const woke = await external.sweep.followLinkedIssues('hub', summaryOf([openCard]), {
    mode: 'act',
    runId: 'run-2',
  });
  assert.equal(woke.wakes, 1);
  assert.equal(woke.writes, 1);
  assert.equal(external.sweep.mentionQueue.events[0].caps.event, 'card.issue');
  assert.equal(external.sweep.mentionQueue.events[0].caps.rule, 'ISSUE_FOLLOW');
  assert.equal(external.sweep.mentionQueue.events[0].rule, 'hub-admin-assistant');
  const note = external.sweep.client.calls.find((call) => call.name === 'planka_create_comment');
  assert.match(note.args.text, /reason: external-comment/);
  assert.match(note.args.text, /external_comments: 1/);
  assert.equal(note.args.text.includes('needs a fixture'), false);

  const own = makeSweep();
  own.sweep.github = github(
    { state: 'open', number: 12, pullRequest: false },
    [{ id: 8, body: `another note${FOOTER}` }],
    [{ event: 'labeled', createdAt: '2026-11-20T13:00:00.000Z', label: 'enhancement' }],
  );
  own.sweep.mentionQueue = queue();
  own.sweep.client = talkingClient({ comments: [cursor] });
  const quiet = await own.sweep.followLinkedIssues('hub', summaryOf([openCard]), {
    mode: 'act',
    runId: 'run-3',
  });
  assert.equal(quiet.wakes, 0);
  assert.equal(quiet.writes, 0);
  assert.equal(
    own.sweep.client.calls.some((call) => call.name === 'planka_create_comment'),
    false,
  );
});

test('a closed issue comments, wakes, and moves the card to Done; a Done card is not read again', async () => {
  const { sweep, audit } = makeSweep();
  const cursor = {
    text: renderIssueFollowComment({
      url: URL,
      decision: { state: 'open', seenComment: 5, reason: 'baseline', external: [] },
      runId: 'run-1',
    }),
    createdAt: '2026-11-20T12:00:00.000Z',
  };
  sweep.github = github(
    { state: 'closed', number: 12, pullRequest: false, closedAt: '2026-11-20T15:00:00.000Z' },
    [{ id: 9, body: 'merged' }],
  );
  sweep.mentionQueue = queue();
  sweep.client = talkingClient({ comments: [cursor] });
  const closed = await sweep.followLinkedIssues('hub', summaryOf([openCard]), {
    mode: 'act',
    runId: 'run-4',
  });
  assert.equal(closed.wakes, 1);
  assert.equal(closed.writes, 2);
  const move = sweep.client.calls.find((call) => call.name === 'planka_move_card');
  assert.equal(move.args.listId, 'list-done');
  assert.equal(
    audit.events.some(
      (event) => event.event === 'event.queued' && event.data.event === 'card.issue',
    ),
    true,
  );

  const done = { ...openCard, id: 'c-done', list: 'Done', listId: 'list-done' };
  const again = makeSweep();
  again.sweep.github = github({ state: 'closed', number: 12, pullRequest: false });
  again.sweep.client = talkingClient();
  const stopped = await again.sweep.followLinkedIssues('hub', summaryOf([done]), {
    mode: 'act',
    runId: 'run-5',
  });
  assert.equal(stopped.checked, 0);
  assert.equal(again.sweep.github.calls.length, 0);
});

test('report mode reads the issue and does not comment, wake, or move', async () => {
  const { sweep } = makeSweep();
  sweep.github = github({ state: 'closed', number: 12, pullRequest: false }, [
    { id: 3, body: 'old' },
  ]);
  sweep.mentionQueue = queue();
  sweep.client = talkingClient();
  const out = await sweep.followLinkedIssues('hub', summaryOf([openCard]), {
    mode: 'report',
    runId: 'run-r',
  });
  assert.equal(out.checked, 1);
  assert.equal(out.wakes, 0);
  assert.equal(out.writes, 0);
  assert.equal(
    sweep.github.calls.some((call) => call.name === 'getIssue'),
    true,
  );
  assert.equal(
    sweep.client.calls.some(
      (call) => call.name === 'planka_create_comment' || call.name === 'planka_move_card',
    ),
    false,
  );
  assert.equal(sweep.mentionQueue.events.length, 0);
});

test('a pull request link is not an issue, and a missing summary URL is read from the card', async () => {
  const { sweep } = makeSweep();
  sweep.github = github({ state: 'open', number: 12, pullRequest: true });
  sweep.client = talkingClient();
  const pr = await sweep.followLinkedIssues('hub', summaryOf([openCard]), {
    mode: 'act',
    runId: 'run-pr',
  });
  assert.equal(pr.checked, 0);
  assert.equal(
    sweep.client.calls.some((call) => call.name === 'planka_create_comment'),
    false,
  );

  const bare = { id: 'c2', name: 'no url in the summary', list: 'Open', listId: 'list-open' };
  const second = makeSweep();
  second.sweep.github = github({ state: 'open', number: 12, pullRequest: false }, []);
  second.sweep.mentionQueue = queue();
  second.sweep.client = talkingClient({ description: `Issue: ${URL}` });
  const fetched = await second.sweep.followLinkedIssues('hub', summaryOf([bare]), {
    mode: 'act',
    runId: 'run-fetch',
  });
  assert.equal(fetched.checked, 1);
  assert.equal(fetched.wakes, 0);
  assert.equal(
    second.sweep.client.calls.some((call) => call.name === 'planka_get_card'),
    true,
  );
  assert.match(
    second.sweep.client.calls.find((call) => call.name === 'planka_create_comment').args.text,
    /reason: baseline/,
  );
});

test('issueFollow.mode act overrides a report hub sweep and delegates platform-repo reads through repos', async () => {
  const { sweep } = makeSweep({
    mode: 'report',
    issueFollow: { enabled: true, boardId: 'board-issues', mode: 'act' },
  });
  const repoCalls = [];
  sweep.github = github({ state: 'open', number: 12, pullRequest: false });
  sweep.repos = {
    shouldDelegate: (repo) => repo === 'example-org/axle',
    async issue({ repo, number }) {
      repoCalls.push({ name: 'issue', repo, number });
      return { state: 'open', number, pullRequest: false };
    },
    async issueComments({ repo, number }) {
      repoCalls.push({ name: 'issueComments', repo, number });
      return {
        comments: [{ id: 10, body: 'maintainer replied', createdAt: '2026-11-20T15:00:00.000Z' }],
      };
    },
    async issueEvents({ repo, number }) {
      repoCalls.push({ name: 'issueEvents', repo, number });
      return { events: [] };
    },
  };
  sweep.mentionQueue = queue();
  sweep.client = talkingClient({
    comments: [
      {
        id: 'cm-1',
        createdAt: '2026-11-20T14:00:00.000Z',
        text: renderIssueFollowComment({
          url: URL,
          decision: { state: 'open', seenComment: 5, reason: 'baseline', external: [] },
          runId: 'run-0',
        }),
      },
    ],
  });
  const out = await sweep.followLinkedIssues('hub', summaryOf([openCard]), {
    mode: 'report',
    runId: 'run-delegated',
  });
  assert.equal(out.checked, 1);
  assert.equal(out.wakes, 1);
  assert.equal(out.writes, 1);
  assert.equal(sweep.github.calls.length, 0, 'delegated repo must not hit the local GitHub App');
  assert.deepEqual(
    repoCalls.map((c) => c.name),
    ['issue', 'issueComments', 'issueEvents'],
  );
  assert.equal(sweep.mentionQueue.events.length, 1);
  assert.equal(sweep.mentionQueue.events[0].caps.rule, 'ISSUE_FOLLOW');
});
