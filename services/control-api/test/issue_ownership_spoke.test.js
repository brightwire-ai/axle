// #2575: Spoke Planka card creation, Engineering handoff, runner admission & retry,
// 4-hour maintainer claim rule alignment, qualifying claim activity, GitHub assignees,
// stale-claim takeover, timeout+replay reconciliation, competing card detection,
// fail-closed evidence/guard checks, unrelated boards / non-issue cards, and
// internal mcp-planka Control API route auth & scoping.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import http from 'node:http';
import { test } from 'node:test';
import { buildRouter, createHandler } from '../src/app.js';
import { createAuthenticator, mcpPlankaRouteScope } from '../src/auth.js';
import { CheckFixLoop } from '../src/checkfix.js';
import { loadConfig } from '../src/config.js';
import { GitHubClient } from '../src/github.js';
import { HubPlanka } from '../src/hub-planka.js';
import {
  cardIdFromPlankaCreate,
  claimMatchesOwner,
  DEFAULT_CLAIM_TTL_MS,
  evaluateIssueClaim,
  IssueOwnershipCoordinator,
  issueFromTrustedCardMetadata,
  ownerFromRequester,
  ownerIdentityForPrincipal,
} from '../src/issue-ownership.js';
import { Runners } from '../src/runners.js';
import { FakeAudit, FakeGitHubApp, FakeKube, MemPool } from './fakes.js';

const REPO = 'example-org/platform-repo';
const ISSUE_KEY = `${REPO}#2575`;
const MCP_PLANKA_TOKEN = 'p'.repeat(40);
const HUB_TOKEN = 'h'.repeat(40);
const TEMPLATE = {
  apiVersion: 'batch/v1',
  kind: 'Job',
  spec: {
    template: {
      spec: { restartPolicy: 'Never', containers: [{ name: 'runner', image: 'runner:1' }] },
    },
  },
};
const CFG = {
  namespace: 'runners',
  allowedRepos: [REPO],
  timeoutSeconds: 900,
  hubSlug: 'hub',
  llm: { enabled: true },
  repoPolicies: {
    [REPO]: {
      paths: ['docs/**', 'services/**'],
      ops: ['write', 'replace'],
      principals: ['hub', 'hub-agent', 'tenant', 'human'],
    },
  },
  tenantRepos: {
    'maint-a': REPO,
    'maint-b': REPO,
  },
  tenantPaths: ['docs/**', 'services/**'],
  tenantOps: ['write', 'replace'],
  tenantPolicies: {
    'maint-a': [
      {
        repo: REPO,
        paths: ['docs/**', 'services/**'],
        ops: ['write', 'replace'],
      },
    ],
    'maint-b': [
      {
        repo: REPO,
        paths: ['docs/**', 'services/**'],
        ops: ['write', 'replace'],
      },
    ],
  },
};

function cardDesc(issueKey, owner = 'maint-a', extra = {}) {
  const state = { issue: issueKey, owner, status: 'ready', ...(extra.state || {}) };
  const runnerKind = extra.runnerKind || 'coding';
  return [
    '## STATE',
    '```json',
    JSON.stringify(state),
    '```',
    '## BRIEF',
    extra.brief || `Work on ${issueKey}.`,
    '## SCOPE',
    `repo: ${REPO}`,
    'base: main',
    'owns:',
    '- docs/**',
    `agent: ${extra.agent || 'engineering'}`,
    '## VERIFY',
    '- unit tests pass',
    '## BUDGET',
    'budget_usd: 5',
    'timeout_seconds: 900',
    'tier: budget',
    `runner: ${runnerKind}`,
  ].join('\n');
}

class SpokeRacePool extends MemPool {
  constructor(tables = {}) {
    super({ issue_ownership_reservations: [], ...tables });
    this._txQueue = Promise.resolve();
    this._insertQueue = Promise.resolve();
  }

  async connect() {
    const self = this;
    let releaseLock = () => {};
    let acquired = false;
    return {
      async query(sql, args = []) {
        const norm = sql.replace(/\s+/g, ' ').trim().toUpperCase();
        if (norm === 'BEGIN') {
          const prev = self._txQueue;
          self._txQueue = new Promise((r) => {
            releaseLock = r;
          });
          await prev;
          acquired = true;
          return { rows: [], rowCount: 0 };
        }
        if (norm === 'COMMIT' || norm === 'ROLLBACK') {
          if (acquired) {
            acquired = false;
            releaseLock();
          }
          return { rows: [], rowCount: 0 };
        }
        if (/^SELECT\s+PG_ADVISORY_XACT_LOCK\b/i.test(norm)) {
          return { rows: [{ pg_advisory_xact_lock: '' }], rowCount: 1 };
        }
        return self.query(sql, args);
      },
      release() {
        if (acquired) {
          acquired = false;
          releaseLock();
        }
      },
    };
  }

  async _runInsertAtomic(fn) {
    const prev = this._insertQueue;
    let release;
    this._insertQueue = new Promise((r) => {
      release = r;
    });
    await prev;
    try {
      return await fn();
    } finally {
      release();
    }
  }

  async query(sql, args = []) {
    const s = sql.replace(/\s+/g, ' ').trim();
    if (/^INSERT INTO runners\b/i.test(s)) {
      return this._runInsertAtomic(async () => {
        const res = await super.query(sql, args);
        const inserted = this.tables.runners.at(-1);
        const conflictIssue = this.tables.runners
          .slice(0, -1)
          .find(
            (r) =>
              inserted.canonical_issue != null &&
              r.canonical_issue === inserted.canonical_issue &&
              ['queued', 'running', 'partial'].includes(r.status),
          );
        if (conflictIssue) {
          this.tables.runners.pop();
          throw Object.assign(new Error('duplicate canonical issue'), {
            code: '23505',
            constraint: 'runners_active_issue_idx',
          });
        }
        return res;
      });
    }
    if (/^INSERT INTO issue_ownership_reservations\b/i.test(s)) {
      return this._runInsertAtomic(async () => {
        const res = await super.query(sql, args);
        const inserted = this.tables.issue_ownership_reservations.at(-1);
        const conflict = this.tables.issue_ownership_reservations
          .slice(0, -1)
          .find(
            (r) =>
              r.canonical_issue === inserted.canonical_issue &&
              ['reserved', 'active'].includes(r.status),
          );
        if (conflict) {
          this.tables.issue_ownership_reservations.pop();
          throw Object.assign(new Error('duplicate issue reservation'), {
            code: '23505',
            constraint: 'issue_ownership_global_active_idx',
          });
        }
        return res;
      });
    }
    return super.query(sql, args);
  }
}

function makeHarness({
  nowIso = '2026-12-20T12:00:00Z',
  issueState = 'open',
  labels = [],
  assignees = [],
  comments = [],
  pulls = [],
  cards = [],
  tenants = [],
  boards = [],
  reservationTtlSeconds = 300,
  claimTtlMs = DEFAULT_CLAIM_TTL_MS,
  requirePersonaForSpokeReads = false,
} = {}) {
  let nowMs = Date.parse(nowIso);
  const pool = new SpokeRacePool();
  const audit = new FakeAudit();
  const kube = new FakeKube();
  const state = {
    issueState,
    labels: [...labels],
    assignees: [...assignees],
    comments: [...comments],
    pulls: [...pulls],
    cards: new Map(cards.map((c) => [String(c.id), structuredClone(c)])),
    boards: [
      { id: 'b-maint', projectId: 'p1', name: 'Maintainer Board' },
      { id: 'b-other', projectId: 'p1', name: 'Marketing Board' },
    ],
    failIssueRead: false,
    failPullsRead: false,
    failCardsRead: false,
    subagentDirectives: [],
    cardReadPersonas: [],
  };

  const github = {
    async getIssue(_repo, number) {
      if (state.failIssueRead) throw new Error('github issue lookup failed');
      return {
        number,
        state: state.issueState,
        labels: [...state.labels],
        assignees: [...state.assignees],
      };
    },
    async listIssueComments(_repo, _number, { perPage = 100, page = 1 } = {}) {
      if (state.failIssueRead) throw new Error('github comments lookup failed');
      const start = (page - 1) * perPage;
      return state.comments.slice(start, start + perPage);
    },
    async listPullRequests(_repo, { perPage = 100, page = 1 } = {}) {
      if (state.failPullsRead) throw new Error('github pulls lookup failed');
      const start = (page - 1) * perPage;
      return state.pulls.slice(start, start + perPage);
    },
  };

  const cardsClient = {
    async call(slug, tool, args, opts = {}) {
      if (tool === 'planka_list_projects' || tool === 'planka_list_cards') {
        state.cardReadPersonas.push({ slug, tool, persona: opts?.persona || null });
        if (requirePersonaForSpokeReads && slug !== 'hub' && !opts?.persona) {
          throw new Error(`Planka tenant key for '${slug}' is not configured`);
        }
      }
      if (tool === 'planka_list_projects') {
        if (state.failCardsRead) throw new Error('planka unreachable');
        return { items: [{ id: 'p1', name: 'Project' }], included: { boards: state.boards } };
      }
      if (tool === 'planka_list_cards') {
        if (state.failCardsRead) throw new Error('planka unreachable');
        const boardId = String(args?.boardId || '');
        return {
          boardId,
          lists: [
            { id: 'l-ready', name: 'Ready', type: 'active' },
            { id: 'l-prog', name: 'In Progress', type: 'active' },
            { id: 'l-done', name: 'Done', type: 'closed' },
          ],
          cards: [...state.cards.values()].filter(
            (c) => String(c.boardId || 'b-maint') === boardId && (!c.slug || c.slug === slug),
          ),
        };
      }
      if (tool === 'planka_get_card') {
        const card = state.cards.get(String(args?.cardId));
        if (!card) throw new Error(`Card ${args?.cardId} not found`);
        return { item: structuredClone(card) };
      }
      if (tool === 'planka_list_board_members') {
        return { members: [{ username: 'coding_agent' }] };
      }
      if (tool === 'planka_list_comments') {
        return { comments: [] };
      }
      throw new Error(`unexpected Planka tool ${tool}`);
    },
  };

  const coord = new IssueOwnershipCoordinator({
    pool,
    github,
    cards: cardsClient,
    audit,
    now: () => new Date(nowMs),
    claimTtlMs,
    reservationTtlSeconds,
    tenants,
    boards,
  });

  const directives = {
    async create(slug, body) {
      const rec = { id: `dir-${state.subagentDirectives.length + 1}`, slug, ...body };
      state.subagentDirectives.push(rec);
      return rec;
    },
  };

  const runners = new Runners({
    pool,
    kube,
    audit,
    github: new FakeGitHubApp(),
    cards: cardsClient,
    directives,
    jobTemplate: TEMPLATE,
    config: CFG,
    issueOwnership: coord,
    now: () => nowMs,
  });

  return {
    pool,
    audit,
    kube,
    state,
    github,
    cardsClient,
    coord,
    runners,
    advanceMs(delta) {
      nowMs += delta;
    },
    getNowMs() {
      return nowMs;
    },
  };
}

test('#2575: 4-hour maintainer claim rule default (14400s), exact boundary, stale-label takeover, and qualifying activity', () => {
  assert.equal(DEFAULT_CLAIM_TTL_MS, 4 * 60 * 60 * 1000, 'DEFAULT_CLAIM_TTL_MS must be 4 hours');
  const baseEnv = {
    HUB_TOKEN,
    DB_HOST: 'localhost',
    DB_NAME: 'axle',
    DB_USER: 'axle',
    DB_PASSWORD: 'pw',
    K8S_ENABLED: 'false',
  };
  const cfgDefault = loadConfig(baseEnv);
  assert.equal(cfgDefault.runners.issueOwnership.enabled, false, 'default stays off');
  assert.equal(cfgDefault.runners.issueOwnership.claimTtlSeconds, 14400, '4h default claim TTL');
  assert.equal(cfgDefault.runners.issueOwnership.reservationTtlSeconds, 300);

  const claimAt = Date.parse('2026-12-20T08:00:00Z');
  const claimComment = {
    author: 'dana-bot',
    createdAt: '2026-12-20T08:00:00Z',
    body: '[maintainer:dana]\n## Claim\nowner: dana',
  };

  // At 3h 59m 59s (< 4h): claim is still LIVE.
  const live = evaluateIssueClaim({
    issueDoc: { state: 'open', labels: ['maintainer:dana'], assignees: [] },
    comments: [claimComment],
    now: () => claimAt + 4 * 60 * 60 * 1000 - 1000,
  });
  assert.equal(live.ok, true);
  assert.equal(live.active, true);
  assert.equal(live.owner, 'dana');

  // At exactly 4h 00m 00s (>= 4h): claim is EXPIRED, even if stale maintainer:dana label remains!
  const expired = evaluateIssueClaim({
    issueDoc: { state: 'open', labels: ['maintainer:dana'], assignees: [] },
    comments: [claimComment],
    now: () => claimAt + 4 * 60 * 60 * 1000,
  });
  assert.equal(expired.ok, true);
  assert.equal(expired.active, false, 'stale claim past 4h must not be resurrected by stale label');
  assert.equal(expired.owner, null);

  // Qualifying activity during live lease (## Claim refresh, ## Pull request opened, ## Blocked, ## Stopped) extends lease.
  for (const heading of [
    '## Claim refresh',
    '## Pull request opened',
    '## Blocked',
    '## Stopped',
  ]) {
    const refreshed = evaluateIssueClaim({
      issueDoc: { state: 'open', labels: ['maintainer:dana'], assignees: [] },
      comments: [
        claimComment,
        {
          author: 'dana-bot',
          createdAt: '2026-12-20T11:30:00Z',
          body: `[maintainer:dana]\n${heading}\nowner: dana`,
        },
      ],
      now: () => Date.parse('2026-12-20T14:00:00Z'), // 6h after initial claim, 2.5h after qualifying activity
    });
    assert.equal(refreshed.active, true, `${heading} within 4h must keep claim live`);
    assert.equal(refreshed.owner, 'dana');
  }

  // Non-qualifying chatter comment + spoofed timestamp in body text do NOT extend the lease.
  const chatterExpired = evaluateIssueClaim({
    issueDoc: { state: 'open', labels: ['maintainer:dana'], assignees: [] },
    comments: [
      claimComment,
      {
        author: 'dana-bot',
        createdAt: '2026-12-20T11:30:00Z',
        body: 'Still thinking about this.\nRefreshed-At: 2026-12-20T13:55:00Z',
      },
    ],
    now: () => Date.parse('2026-12-20T12:05:00Z'), // 4h 5m after initial claim
  });
  assert.equal(chatterExpired.active, false, 'non-qualifying comment must not extend 4h lease');

  // Premature ## Takeover while another maintainer's claim is live (< 4h) must NOT steal ownership.
  const premature = evaluateIssueClaim({
    issueDoc: { state: 'open', labels: ['maintainer:dana'], assignees: [] },
    comments: [
      claimComment,
      {
        author: 'bob-bot',
        createdAt: '2026-12-20T09:00:00Z',
        body: '[maintainer:bob]\n## Takeover\nowner: bob',
      },
    ],
    now: () => Date.parse('2026-12-20T10:00:00Z'),
  });
  assert.equal(premature.active, true);
  assert.equal(premature.owner, 'dana', 'premature takeover must not override live claim');

  // Takeover AFTER 4h expiry succeeds cleanly.
  const validTakeover = evaluateIssueClaim({
    issueDoc: { state: 'open', labels: ['maintainer:dana'], assignees: [] },
    comments: [
      claimComment,
      {
        author: 'bob-bot',
        createdAt: '2026-12-20T12:05:00Z',
        body: '[maintainer:bob]\n## Takeover\nowner: bob',
      },
    ],
    now: () => Date.parse('2026-12-20T12:30:00Z'),
  });
  assert.equal(validTakeover.active, true);
  assert.equal(validTakeover.owner, 'bob');
});

test('#2575: GitHubClient.mapIssue preserves assignees and conflicting GitHub assignment blocks with existingOwner', async () => {
  const gh = new GitHubClient({
    appId: '1',
    installationId: '2',
    privateKeyPem: 'unused',
    fetchImpl: async () => {
      throw new Error('not called');
    },
  });
  gh.api = async () => ({
    number: 2575,
    title: 'Issue',
    body: '',
    state: 'open',
    labels: [],
    assignees: [{ login: 'dana-dev' }],
    html_url: `https://github.com/${REPO}/issues/2575`,
  });
  const mapped = await gh.getIssue(REPO, 2575);
  assert.deepEqual(mapped.assignees, ['dana-dev']);

  // Conflicting GitHub assignee blocks spoke reservation and returns structured existingOwner.
  const h = makeHarness({ assignees: ['dana-dev'] });
  const spokeMain = { kind: 'tenant', slug: 'maint-a', persona: 'main' };
  await assert.rejects(
    h.coord.reserve({
      slug: 'maint-a',
      canonicalIssue: ISSUE_KEY,
      expectedOwner: ownerIdentityForPrincipal(spokeMain),
      principal: spokeMain,
      persona: 'main',
    }),
    (e) =>
      e.status === 409 &&
      e.details?.code === 'issue_ownership_conflict' &&
      e.details?.existingOwner === 'dana-dev' &&
      e.details?.hold === true,
  );
});

test('#2575: spoke identity matches own maintainer:<slug> claim without cross-spoke bare persona collision', () => {
  assert.equal(claimMatchesOwner('maint-a', 'tenant:maint-a/main'), true);
  assert.equal(claimMatchesOwner('maintainer:maint-a', 'tenant:maint-a/engineering'), true);
  assert.equal(claimMatchesOwner('tenant:maint-a/main', 'tenant:maint-a/main'), true);
  // Critical: bare persona name must NEVER match across different spokes!
  assert.equal(claimMatchesOwner('main', 'tenant:maint-a/main'), false);
  assert.equal(claimMatchesOwner('maint-b', 'tenant:maint-a/main'), false);
  assert.equal(
    ownerIdentityForPrincipal({
      kind: 'mcp-planka',
      slug: 'maint-a',
      persona: 'main',
      directHuman: false,
    }),
    'tenant:maint-a/main',
  );
  assert.equal(
    ownerIdentityForPrincipal({
      kind: 'mcp-planka',
      slug: 'hub',
      persona: '',
      directHuman: true,
      humanEmail: 'alice@example.test',
    }),
    'human:alice@example.test',
  );
});

test('#2575: concurrent spoke reservations yield exactly 1 reservation; stale claim allows clean takeover', async () => {
  // Stale claim (4h 10m old) with lingering label -> allowed to take over cleanly by exactly ONE spoke.
  const h = makeHarness({
    nowIso: '2026-12-20T12:10:00Z',
    labels: ['maintainer:old-owner'],
    comments: [
      {
        author: 'old-owner',
        createdAt: '2026-12-20T08:00:00Z',
        body: '[maintainer:old-owner]\n## Claim\nowner: old-owner',
      },
    ],
    requirePersonaForSpokeReads: true,
  });

  const pA = { kind: 'tenant', slug: 'maint-a', persona: 'main' };
  const pB = { kind: 'tenant', slug: 'maint-b', persona: 'main' };
  const [resA, resB] = await Promise.allSettled([
    h.coord.reserve({
      slug: 'maint-a',
      canonicalIssue: ISSUE_KEY,
      expectedOwner: ownerIdentityForPrincipal(pA),
      principal: pA,
      persona: 'main',
      listId: 'l-ready',
      cardName: 'Fix #2575',
      cardDescription: cardDesc(ISSUE_KEY, 'maint-a'),
      execute: true,
    }),
    h.coord.reserve({
      slug: 'maint-b',
      canonicalIssue: ISSUE_KEY,
      expectedOwner: ownerIdentityForPrincipal(pB),
      principal: pB,
      persona: 'main',
      listId: 'l-ready',
      cardName: 'Fix #2575',
      cardDescription: cardDesc(ISSUE_KEY, 'maint-b'),
      execute: true,
    }),
  ]);
  const wins = [resA, resB].filter((r) => r.status === 'fulfilled');
  const losses = [resA, resB].filter((r) => r.status === 'rejected');
  assert.equal(wins.length, 1, 'exactly one concurrent spoke wins reservation');
  assert.equal(losses.length, 1, 'the other spoke gets 409');
  assert.equal(losses[0].reason.status, 409);
  assert.equal(losses[0].reason.details?.hold, true);
  assert.equal(losses[0].reason.details?.existingOwner, wins[0].value.owner);
  assert.ok(
    h.state.cardReadPersonas.every((c) => c.persona === 'main'),
    'spoke Planka reads use caller persona key',
  );
});

test('#2575: same-card Engineering handoff (main -> engineering) and startSubagent guard', async () => {
  const h = makeHarness({
    labels: ['maintainer:maint-a'],
    comments: [
      {
        author: 'maint-a-bot',
        createdAt: '2026-12-20T11:30:00Z',
        body: '[maintainer:maint-a]\n## Claim\nowner: maint-a',
      },
    ],
  });
  const mainP = { kind: 'tenant', slug: 'maint-a', persona: 'main' };
  const engP = { kind: 'tenant', slug: 'maint-a', persona: 'engineering' };
  const otherSpokeP = { kind: 'tenant', slug: 'maint-b', persona: 'engineering' };

  // 1. main reserves and binds card 1001
  const res = await h.coord.reserve({
    slug: 'maint-a',
    canonicalIssue: ISSUE_KEY,
    expectedOwner: ownerIdentityForPrincipal(mainP),
    principal: mainP,
    persona: 'main',
    execute: true,
  });
  h.state.cards.set('1001', {
    id: '1001',
    boardId: 'b-maint',
    listId: 'l-ready',
    listName: 'Ready',
    listType: 'active',
    name: `Fix ${ISSUE_KEY}`,
    description: cardDesc(ISSUE_KEY, 'maint-a', { runnerKind: 'subagent' }),
  });
  await h.coord.bindCard('maint-a', ISSUE_KEY, res.generation, '1001');

  // 2. Before handoff, engineering cannot dispatch 1001 yet (409!)
  await assert.rejects(
    h.runners.dispatchCard({ card: 'https://boards.example.test/cards/1001' }, engP, {
      slug: 'maint-a',
    }),
    (e) => e.status === 409 && e.details?.existingOwner === 'tenant:maint-a/main',
  );
  assert.equal(h.state.subagentDirectives.length, 0, 'startSubagent must not fire when refused');

  // 3. main authorizes handoff of 1001 to engineering
  const ho = await h.coord.authorizeHandoff({
    slug: 'maint-a',
    canonicalIssue: ISSUE_KEY,
    cardId: '1001',
    principal: mainP,
    expectedOwner: ownerIdentityForPrincipal(mainP),
    targetOwner: ownerIdentityForPrincipal(engP),
    persona: 'main',
  });
  assert.equal(ho.ok, true);

  // 4. Other spoke is STILL refused with 409
  await assert.rejects(
    h.runners.dispatchCard({ card: 'https://boards.example.test/cards/1001' }, otherSpokeP, {
      slug: 'maint-b',
    }),
    (e) => e.status === 409,
  );

  // 5. Authorized engineering persona dispatches subagent card 1001 cleanly!
  const sub = await h.runners.dispatchCard(
    { card: 'https://boards.example.test/cards/1001' },
    engP,
    { slug: 'maint-a' },
  );
  assert.ok(sub.directiveId);
  assert.equal(h.state.subagentDirectives.length, 1);

  // 6. If a competing open draft PR appears, a subsequent subagent dispatch is refused 409!
  h.state.pulls.push({
    number: 999,
    state: 'open',
    draft: true,
    url: `https://github.com/${REPO}/pull/999`,
    author: 'rival-bot',
    body: `Fixes ${ISSUE_KEY}`,
  });
  await assert.rejects(
    h.runners.dispatchCard({ card: 'https://boards.example.test/cards/1001' }, engP, {
      slug: 'maint-a',
    }),
    (e) => e.status === 409 && e.details?.existingPrUrl?.includes('/pull/999'),
  );
  assert.equal(h.state.subagentDirectives.length, 1);
});

test('#2575: checkfix retry carries canonicalIssue and blocks if competing owner/PR appeared', async () => {
  const h = makeHarness({
    labels: ['maintainer:maint-a'],
    comments: [
      {
        author: 'maint-a-bot',
        createdAt: '2026-12-20T11:30:00Z',
        body: '[maintainer:maint-a]\n## Claim\nowner: maint-a',
      },
    ],
  });
  // Existing runner on c-200 opened PR #55 and finished (so reservation released, PR #55 is open).
  h.state.cards.set('c-200', {
    id: 'c-200',
    boardId: 'b-maint',
    listId: 'l-prog',
    listName: 'In Progress',
    listType: 'active',
    name: `Fix ${ISSUE_KEY}`,
    description: cardDesc(ISSUE_KEY, 'maint-a'),
  });
  h.state.pulls.push({
    number: 55,
    state: 'open',
    draft: true,
    url: `https://github.com/${REPO}/pull/55`,
    author: 'maint-a-bot',
    body: `Fixes ${ISSUE_KEY}`,
  });
  h.pool.tables.runners.push({
    id: 'run-prev-1',
    slug: 'maint-a',
    repo: REPO,
    base: 'main',
    branch: 'card/c-200',
    title: `Fix ${ISSUE_KEY}`,
    status: 'succeeded',
    card_id: 'c-200',
    card_hash: 'h-prev',
    canonical_issue: ISSUE_KEY,
    task: { kind: 'llm', brief: 'initial', verify: [], paths: ['docs/**'] },
    owns: ['docs/**'],
    requester: 'tenant:maint-a/engineering',
  });

  const checkfix = new CheckFixLoop({
    pool: h.pool,
    runners: h.runners,
    audit: h.audit,
    config: { enabled: true, hubSlug: 'hub' },
  });

  const review = {
    id: 'rev-1',
    slug: 'maint-a',
    repo: REPO,
    prNumber: 55,
    runnerId: 'run-prev-1',
  };
  const lineage = {
    buildId: 'build-1',
    target: null,
    latestRunner: h.pool.tables.runners[0],
  };

  // First retry: PR #55 is allowed (own PR), maint-a owns the claim -> succeeds!
  const firstRetry = await checkfix.dispatchCorrectionRunner({
    review,
    lineage,
    branch: 'card/c-200',
    headSha: 'a'.repeat(40),
    fixRound: 1,
    correctionContext: { text: 'Fix lint error on docs/a.md', summary: 'lint' },
    principal: null,
    track: null,
  });
  assert.ok(firstRetry.id);
  // Complete first retry so no active runner lock remains.
  await h.runners.complete(
    firstRetry.id,
    { status: 'succeeded', pr: { url: `https://github.com/${REPO}/pull/55`, number: 55 } },
    { kind: 'runner', runnerId: firstRetry.id, slug: 'maint-a' },
  );

  // Now a competing maintainer opens PR #88 for the same issue -> retry MUST fail 409!
  h.state.pulls.push({
    number: 88,
    state: 'open',
    draft: false,
    url: `https://github.com/${REPO}/pull/88`,
    author: 'rival-bot',
    body: `Closes ${ISSUE_KEY}`,
  });
  await assert.rejects(
    checkfix.dispatchCorrectionRunner({
      review,
      lineage,
      branch: 'card/c-200',
      headSha: 'b'.repeat(40),
      fixRound: 2,
      correctionContext: { text: 'Fix lint error round 2', summary: 'lint' },
      principal: null,
      track: null,
    }),
    (e) => e.status === 409 && /pull\/88/.test(e.message),
  );
});

test('#2575: sweep recovery retry enforces issue ownership under spoke identity (with persona fallback)', async () => {
  const h = makeHarness({
    labels: ['maintainer:maint-a'],
    comments: [
      {
        author: 'maint-a-bot',
        createdAt: '2026-12-20T11:30:00Z',
        body: '[maintainer:maint-a]\n## Claim\nowner: maint-a',
      },
    ],
    requirePersonaForSpokeReads: true,
  });
  h.state.cards.set('2002', {
    id: '2002',
    boardId: 'b-maint',
    listId: 'l-ready',
    listName: 'Ready',
    listType: 'active',
    name: `Retry ${ISSUE_KEY}`,
    description: cardDesc(ISSUE_KEY, 'maint-a'),
  });
  h.pool.tables.runners.push({
    id: 'run-old',
    slug: 'maint-a',
    requester: 'tenant:maint-a/engineering',
    repo: REPO,
    base: 'main',
    branch: 'card/2002-retry',
    title: 'Retry',
    body: '',
    task: { kind: 'llm' },
    reason: 'retry',
    status: 'failed',
    card_id: '2002',
    created_at: new Date(h.getNowMs()),
    _seq: 0,
  });
  const sweepPrincipal = { kind: 'hub-agent', slug: 'maint-a', persona: 'control-api' };
  const retried = await h.runners.dispatchCard(
    { card: 'https://boards.example.test/cards/2002' },
    sweepPrincipal,
    {
      slug: 'maint-a',
      route: 'tenant',
      previous: { id: 'run-old', budgetUsd: 5, status: 'failed' },
    },
  );
  assert.ok(retried.id);
  await h.runners.complete(
    retried.id,
    { status: 'failed', error: 'stopped' },
    { kind: 'runner', runnerId: retried.id, slug: 'maint-a' },
  );
  // If a rival maintainer claims the issue after expiry, even after card edit a sweep recovery retry is refused 409!
  h.advanceMs(5 * 60 * 60 * 1000);
  h.state.cards.get('2002').description = cardDesc(ISSUE_KEY, 'maint-a', {
    brief: `Updated retry brief for ${ISSUE_KEY}.`,
  });
  h.state.comments.push({
    author: 'maint-b-bot',
    createdAt: new Date(h.getNowMs()).toISOString(),
    body: '[maintainer:maint-b]\n## Takeover\nowner: maint-b',
  });
  await assert.rejects(
    h.runners.dispatchCard({ card: 'https://boards.example.test/cards/2002' }, sweepPrincipal, {
      slug: 'maint-a',
      route: 'tenant',
      previous: { id: retried.id, budgetUsd: 5, status: 'failed' },
    }),
    (e) => e.status === 409 && e.details?.existingOwner === 'maint-b',
  );
});

test('#2575: timeout followed by replay reconciles without duplicating; competing card between planning and execution fails 409', async () => {
  const h = makeHarness();
  const spokeMain = { kind: 'tenant', slug: 'maint-a', persona: 'main' };
  const owner = ownerIdentityForPrincipal(spokeMain);
  const desc = cardDesc(ISSUE_KEY, 'maint-a');

  // 1. Reserve (execute=true), simulate card created on Planka, timeout BEFORE bindCard completes!
  const r1 = await h.coord.reserve({
    slug: 'maint-a',
    canonicalIssue: ISSUE_KEY,
    expectedOwner: owner,
    principal: spokeMain,
    persona: 'main',
    listId: 'l-ready',
    cardName: `Fix ${ISSUE_KEY}`,
    cardDescription: desc,
    execute: true,
  });
  assert.equal(r1.reconciled, false);
  // Simulate Planka created card c-301, but caller timed out before bindCard ran!
  h.state.cards.set('c-301', {
    id: 'c-301',
    boardId: 'b-maint',
    listId: 'l-ready',
    listName: 'Ready',
    listType: 'active',
    name: `Fix ${ISSUE_KEY}`,
    description: desc,
  });

  // 2. Caller replays the exact same card creation request -> reconciles c-301 without creating a duplicate!
  const replay = await h.coord.reserve({
    slug: 'maint-a',
    canonicalIssue: ISSUE_KEY,
    expectedOwner: owner,
    principal: spokeMain,
    persona: 'main',
    listId: 'l-ready',
    cardName: `Fix ${ISSUE_KEY}`,
    cardDescription: desc,
    execute: true,
  });
  assert.equal(replay.reconciled, true);
  assert.equal(replay.existingCardId, 'c-301');

  // 3. Competing card created between planning and execution on a fresh issue -> 409 returning existingOwner!
  const issue2 = `${REPO}#2576`;
  h.state.cards.set('c-rival', {
    id: 'c-rival',
    boardId: 'b-maint',
    listId: 'l-prog',
    listName: 'In Progress',
    listType: 'active',
    name: `Rival ${issue2}`,
    description: cardDesc(issue2, 'rival-maint'),
  });
  await assert.rejects(
    h.coord.reserve({
      slug: 'maint-a',
      canonicalIssue: issue2,
      expectedOwner: owner,
      principal: spokeMain,
      persona: 'main',
      listId: 'l-ready',
      cardName: `My ${issue2}`,
      cardDescription: cardDesc(issue2, 'maint-a'),
      execute: true,
    }),
    (e) =>
      e.status === 409 &&
      e.details?.existingOwner === 'rival-maint' &&
      e.details?.existingCardId === 'c-rival',
  );
});

test('#2575: unrelated boards and non-issue cards stay unaffected; internal mcp-planka routes enforce strict scoping and fail-closed', async () => {
  // Board-scoped coordinator: guards only 'Maintainer Board', bypasses 'Marketing Board'.
  const h = makeHarness({ boards: ['Maintainer Board'] });
  const spokeMain = { kind: 'tenant', slug: 'maint-a', persona: 'main' };
  const owner = ownerIdentityForPrincipal(spokeMain);

  // Unrelated board bypasses even when evidence is unavailable!
  h.state.failIssueRead = true;
  const bypassed = await h.coord.reserve({
    slug: 'maint-a',
    canonicalIssue: ISSUE_KEY,
    expectedOwner: owner,
    principal: spokeMain,
    persona: 'main',
    boardId: 'b-other',
    boardName: 'Marketing Board',
    execute: true,
  });
  assert.equal(bypassed.bypassed, true);

  // Non-issue card returns null from issueFromTrustedCardMetadata.
  assert.equal(
    issueFromTrustedCardMetadata({
      name: 'Weekly newsletter',
      description: '## STATE\n```json\n{"status":"ready"}\n```\n## BRIEF\nSee example-org/repo#999',
    }),
    null,
  );

  // Internal mcp-planka HTTP routes: auth scoping + fail-closed when evidence fails or guard off.
  assert.deepEqual(mcpPlankaRouteScope('/api/tenants/maint-a/issue-ownership/reserve'), {
    slug: 'maint-a',
    op: 'reserve',
  });
  assert.equal(mcpPlankaRouteScope('/api/tenants/maint-a/directives'), null);
  assert.equal(mcpPlankaRouteScope('/api/repos'), null);

  const authenticator = createAuthenticator({
    hubToken: HUB_TOKEN,
    mcpPlankaToken: MCP_PLANKA_TOKEN,
    lookupTenantToken: async () => null,
  });
  const router = buildRouter({
    pool: h.pool,
    audit: h.audit,
    issueOwnership: h.coord,
  });
  const server = http.createServer(createHandler({ router, authenticator }));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;
  try {
    // 1. mcp-planka token refused on non-issue-ownership routes (403).
    const deniedRoute = await fetch(`${base}/api/tenants`, {
      headers: { authorization: `Bearer ${MCP_PLANKA_TOKEN}`, 'x-axle-tenant': 'maint-a' },
    });
    assert.equal(deniedRoute.status, 403);

    // 2. mcp-planka token refused when X-Axle-Tenant does not match :slug (403).
    const mismatch = await fetch(`${base}/api/tenants/maint-b/issue-ownership/reserve`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${MCP_PLANKA_TOKEN}`,
        'content-type': 'application/json',
        'x-axle-tenant': 'maint-a',
        'x-axle-persona': 'main',
      },
      body: JSON.stringify({ canonicalIssue: ISSUE_KEY }),
    });
    assert.equal(mismatch.status, 403);

    // 3. Guarded board with unavailable GitHub evidence -> 503 fail-closed with hold: true.
    const unavailable = await fetch(`${base}/api/tenants/maint-a/issue-ownership/reserve`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${MCP_PLANKA_TOKEN}`,
        'content-type': 'application/json',
        'x-axle-tenant': 'maint-a',
        'x-axle-persona': 'main',
      },
      body: JSON.stringify({
        canonicalIssue: ISSUE_KEY,
        listId: 'l-ready',
        boardId: 'b-maint',
        boardName: 'Maintainer Board',
        cardName: `Fix ${ISSUE_KEY}`,
        cardDescription: cardDesc(ISSUE_KEY, 'maint-a'),
        execute: true,
      }),
    });
    assert.equal(unavailable.status, 503);
    const unavailableJson = await unavailable.json();
    assert.equal(unavailableJson.hold, true);

    // 4. Restore evidence -> reserve succeeds under tenant:maint-a/main and bind-card binds c-500!
    h.state.failIssueRead = false;
    const okRes = await fetch(`${base}/api/tenants/maint-a/issue-ownership/reserve`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${MCP_PLANKA_TOKEN}`,
        'content-type': 'application/json',
        'x-axle-tenant': 'maint-a',
        'x-axle-persona': 'main',
      },
      body: JSON.stringify({
        canonicalIssue: ISSUE_KEY,
        listId: 'l-ready',
        boardId: 'b-maint',
        boardName: 'Maintainer Board',
        cardName: `Fix ${ISSUE_KEY}`,
        cardDescription: cardDesc(ISSUE_KEY, 'maint-a'),
        execute: true,
      }),
    });
    assert.equal(okRes.status, 200);
    const okJson = await okRes.json();
    assert.equal(okJson.owner, 'tenant:maint-a/main');
    assert.equal(okJson.generation, 1);

    // 4b. Different persona on same spoke CANNOT release or bind another persona's reservation (403)!
    const rogueRelease = await fetch(`${base}/api/tenants/maint-a/issue-ownership/release`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${MCP_PLANKA_TOKEN}`,
        'content-type': 'application/json',
        'x-axle-tenant': 'maint-a',
        'x-axle-persona': 'engineering',
      },
      body: JSON.stringify({
        canonicalIssue: ISSUE_KEY,
        generation: okJson.generation,
      }),
    });
    assert.equal(rogueRelease.status, 403);

    const bindRes = await fetch(`${base}/api/tenants/maint-a/issue-ownership/bind-card`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${MCP_PLANKA_TOKEN}`,
        'content-type': 'application/json',
        'x-axle-tenant': 'maint-a',
        'x-axle-persona': 'main',
      },
      body: JSON.stringify({
        canonicalIssue: ISSUE_KEY,
        generation: okJson.generation,
        cardId: 'c-500',
      }),
    });
    assert.equal(bindRes.status, 200);
  } finally {
    server.close();
  }
});

test('#2575 Finding 1: HubPlanka extracts card id from plain-text and structured mcp-planka replies and keeps reservation active', async () => {
  assert.equal(
    cardIdFromPlankaCreate('Created card (id: 9001) in list l-ready.\n{"id":"9001"}'),
    '9001',
  );
  assert.equal(
    cardIdFromPlankaCreate('Reconciled existing card (id: 9002) for example-org/repo#1.\n{}'),
    '9002',
  );
  assert.equal(cardIdFromPlankaCreate({ id: '9003', item: { id: '9003' } }), '9003');
  assert.equal(cardIdFromPlankaCreate('Created card (id: ?) in list l-ready.'), null);

  const h = makeHarness();
  const aliceHuman = {
    kind: 'human',
    subject: 'oidc-alice',
    email: 'alice@example.test',
    role: 'hub-admin',
    binding: 'hub',
    client: 'mcp-axle',
  };
  let callCount = 0;
  const hubPlanka = new HubPlanka({
    slug: 'hub',
    config: { enabled: true, allowWrites: true, projects: ['Project'] },
    audit: h.audit,
    client: {
      async call(_slug, tool) {
        if (tool === 'planka_list_projects') {
          return {
            items: [{ id: '3001', name: 'Project' }],
            included: {
              boards: [{ id: '2001', projectId: '3001', name: 'Maintainer Board' }],
            },
          };
        }
        if (tool === 'planka_get_board') {
          return {
            item: { id: '2001', projectId: '3001', name: 'Maintainer Board' },
            included: {
              lists: [{ id: '1001', boardId: '2001', name: 'Ready', type: 'active' }],
              cards: [],
            },
          };
        }
        if (tool === 'planka_list_lists') {
          return {
            lists: [{ id: '1001', boardId: '2001', name: 'Ready', type: 'active' }],
          };
        }
        return {};
      },
    },
    issueOwnership: h.coord,
  });
  hubPlanka.writeAsHuman = async (_principal, _tool, _args) => {
    callCount++;
    if (callCount === 1) {
      // Real mcp-planka plain-text reply format (when structuredContent is absent/stripped).
      return `Created card (id: 9001) in list 1001.\n${JSON.stringify({ id: '9001', listId: '1001' })}`;
    }
    // Structured reply format (mcp-planka structuredContent).
    return { id: '9002', item: { id: '9002', listId: '1001' }, reconciled: false };
  };
  hubPlanka.projectsById.set('3001', { id: '3001', name: 'Project' });
  hubPlanka.boards.set('2001', { id: '2001', projectId: '3001', name: 'Maintainer Board' });
  hubPlanka.lists.set('1001', { id: '1001', boardId: '2001', name: 'Ready' });
  hubPlanka.indexedAt = Date.now();

  const issue1 = `${REPO}#2601`;
  await hubPlanka.call(aliceHuman, {
    name: 'planka_create_card',
    arguments: {
      listId: '1001',
      name: `Fix ${issue1}`,
      description: cardDesc(issue1, 'alice@example.test'),
    },
  });
  const row1 = h.pool.tables.issue_ownership_reservations.find((r) => r.canonical_issue === issue1);
  assert.ok(row1, 'reservation row exists after plain-text mcp-planka reply');
  assert.equal(row1.status, 'active', 'reservation must remain active, NOT released');
  assert.equal(row1.card_id, '9001');

  const issue2 = `${REPO}#2602`;
  await hubPlanka.call(aliceHuman, {
    name: 'planka_create_card',
    arguments: {
      listId: '1001',
      name: `Fix ${issue2}`,
      description: cardDesc(issue2, 'alice@example.test'),
    },
  });
  const row2 = h.pool.tables.issue_ownership_reservations.find((r) => r.canonical_issue === issue2);
  assert.ok(row2, 'reservation row exists after structured mcp-planka reply');
  assert.equal(row2.status, 'active');
  assert.equal(row2.card_id, '9002');
});

test('#2575 Finding 2: tenant ownership & runner routes reject forged X-Axle-Persona and bind strictly to gateway X-Axle-Agent', async () => {
  const h = makeHarness();
  const TENANT_TOKEN = 't'.repeat(40);
  const authenticator = createAuthenticator({
    hubToken: HUB_TOKEN,
    mcpPlankaToken: MCP_PLANKA_TOKEN,
    lookupTenantToken: async () => ({
      id: 'tok-maint-a',
      slug: 'maint-a',
      kind: 'tenant',
      role: '',
      scopes: [],
    }),
  });
  const tenants = { mustExist: async () => ({ slug: 'maint-a' }) };
  const router = buildRouter({
    pool: h.pool,
    audit: h.audit,
    issueOwnership: h.coord,
    runners: h.runners,
    tenants,
  });
  const server = http.createServer(createHandler({ router, authenticator }));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;
  try {
    // 1. Caller with ONLY forged X-Axle-Persona (no gateway X-Axle-Agent) -> 403 fail closed!
    const forgedOnly = await fetch(`${base}/api/tenants/maint-a/issue-ownership/reserve`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${TENANT_TOKEN}`,
        'content-type': 'application/json',
        'x-axle-persona': 'main',
      },
      body: JSON.stringify({ canonicalIssue: ISSUE_KEY, execute: true }),
    });
    assert.equal(forgedOnly.status, 403);

    // 2. Legitimate gateway-stamped X-Axle-Agent: main reserves under tenant:maint-a/main.
    const okRes = await fetch(`${base}/api/tenants/maint-a/issue-ownership/reserve`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${TENANT_TOKEN}`,
        'content-type': 'application/json',
        'x-axle-agent': 'main',
      },
      body: JSON.stringify({
        canonicalIssue: ISSUE_KEY,
        listId: 'l-ready',
        boardId: 'b-maint',
        boardName: 'Maintainer Board',
        execute: true,
      }),
    });
    assert.equal(okRes.status, 200);
    const okJson = await okRes.json();
    assert.equal(okJson.owner, 'tenant:maint-a/main');

    // 3. Attacker stamped as X-Axle-Agent: engineering forging X-Axle-Persona: main -> 403 on release/bind/handoff/runners!
    for (const [op, payload] of [
      ['release', { canonicalIssue: ISSUE_KEY, generation: okJson.generation }],
      [
        'bind-card',
        { canonicalIssue: ISSUE_KEY, generation: okJson.generation, cardId: 'c-hijack' },
      ],
      ['handoff', { canonicalIssue: ISSUE_KEY, cardId: 'c-hijack', targetPersona: 'engineering' }],
    ]) {
      const spoofed = await fetch(`${base}/api/tenants/maint-a/issue-ownership/${op}`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${TENANT_TOKEN}`,
          'content-type': 'application/json',
          'x-axle-agent': 'engineering',
          'x-axle-persona': 'main',
        },
        body: JSON.stringify(payload),
      });
      assert.equal(spoofed.status, 403, `forged persona on ${op} must be refused with 403`);
    }

    // 4. Plain tenant token (no X-Axle-Agent, no X-Axle-Persona) cannot release tenant:maint-a/main's reservation!
    const bareRelease = await fetch(`${base}/api/tenants/maint-a/issue-ownership/release`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${TENANT_TOKEN}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ canonicalIssue: ISSUE_KEY, generation: okJson.generation }),
    });
    assert.equal(bareRelease.status, 403);

    // 5. Forged X-Axle-Persona on POST /api/tenants/:slug/runners also fails closed 403!
    const forgedRunner = await fetch(`${base}/api/tenants/maint-a/runners`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${TENANT_TOKEN}`,
        'content-type': 'application/json',
        'x-axle-agent': 'engineering',
        'x-axle-persona': 'main',
      },
      body: JSON.stringify({ card: 'https://boards.example.test/cards/1001' }),
    });
    assert.equal(forgedRunner.status, 403);
  } finally {
    server.close();
  }
});

test('#2575 Finding 4: boardId & boardName propagate through briefFromCard, Runners.create, and startSubagent with fail-closed board filtering', async () => {
  const h = makeHarness({
    boards: ['Maintainer Board'],
    comments: [
      {
        id: 1,
        body: '## Claim\n- Maintainer: rival-maint\n',
        createdAt: '2026-12-20T11:30:00Z',
        author: 'rival-maint',
      },
    ],
  });
  const engP = { kind: 'tenant', slug: 'maint-a', persona: 'engineering' };

  // Fail-closed isScopeCovered checks when name-based board filter is configured.
  assert.equal(h.coord.isScopeCovered({ slug: 'maint-a', boardId: null, boardName: null }), true);
  assert.equal(
    h.coord.isScopeCovered({ slug: 'maint-a', boardId: '99999', boardName: null }),
    true,
  );
  assert.equal(
    h.coord.isScopeCovered({ slug: 'maint-a', boardId: 'b-other', boardName: 'Marketing Board' }),
    false,
  );
  assert.equal(
    h.coord.isScopeCovered({ slug: 'maint-a', boardId: 'b-maint', boardName: 'Maintainer Board' }),
    true,
  );

  // Cards on Maintainer Board (guarded) and Marketing Board (unrelated), both coding and subagent!
  h.state.cards.set('4001', {
    id: '4001',
    boardId: 'b-maint',
    listId: 'l-ready',
    name: `Coding ${ISSUE_KEY}`,
    description: cardDesc(ISSUE_KEY, 'maint-a'),
  });
  h.state.cards.set('4002', {
    id: '4002',
    boardId: 'b-other',
    listId: 'l-ready',
    name: `Marketing coding ${ISSUE_KEY}`,
    description: cardDesc(ISSUE_KEY, 'maint-a'),
  });
  h.state.cards.set('4003', {
    id: '4003',
    boardId: 'b-maint',
    listId: 'l-ready',
    name: `Subagent ${ISSUE_KEY}`,
    description: cardDesc(ISSUE_KEY, 'maint-a', { runnerKind: 'subagent' }),
  });
  h.state.cards.set('4004', {
    id: '4004',
    boardId: 'b-other',
    listId: 'l-ready',
    name: `Marketing subagent ${ISSUE_KEY}`,
    description: cardDesc(ISSUE_KEY, 'maint-a', { runnerKind: 'subagent' }),
  });

  // Coding runner on Maintainer Board -> blocked 409; on Marketing Board -> bypassed and admitted!
  await assert.rejects(
    h.runners.dispatchCard({ card: 'https://boards.example.test/cards/4001' }, engP, {
      slug: 'maint-a',
      route: 'tenant',
    }),
    (e) => e.status === 409 && e.details?.existingOwner === 'rival-maint',
  );
  const bypassedCoding = await h.runners.dispatchCard(
    { card: 'https://boards.example.test/cards/4002' },
    engP,
    { slug: 'maint-a', route: 'tenant' },
  );
  assert.ok(bypassedCoding?.id, 'unrelated Marketing Board coding runner bypasses guard');

  // Subagent on Maintainer Board -> blocked 409; on Marketing Board -> bypassed and admitted!
  await assert.rejects(
    h.runners.dispatchCard({ card: 'https://boards.example.test/cards/4003' }, engP, {
      slug: 'maint-a',
      route: 'tenant',
    }),
    (e) => e.status === 409 && e.details?.existingOwner === 'rival-maint',
  );
  const bypassedSub = await h.runners.dispatchCard(
    { card: 'https://boards.example.test/cards/4004' },
    engP,
    { slug: 'maint-a', route: 'tenant' },
  );
  assert.ok(bypassedSub?.directiveId, 'unrelated Marketing Board subagent bypasses guard');
});

test('#2575 Finding 5: bindCard/bindRunner extend expires_at past 300s and sweep/checkfix retries preserve prior owner', async () => {
  assert.equal(
    ownerFromRequester('human:Alice@Example.Test via mcp-axle'),
    'human:alice@example.test',
  );
  assert.equal(ownerFromRequester('tenant:maint-a/engineering'), 'tenant:maint-a/engineering');

  const h = makeHarness({
    reservationTtlSeconds: 300,
    claimTtlMs: 4 * 60 * 60 * 1000,
    comments: [
      {
        id: 1,
        body: '## Claim\n- Maintainer: alice\n',
        createdAt: '2026-12-20T11:30:00Z',
        author: 'alice',
      },
    ],
  });
  const aliceHuman = {
    kind: 'human',
    subject: 'oidc-alice',
    email: 'alice@example.test',
    role: 'hub-admin',
    binding: 'hub',
    client: 'mcp-axle',
  };
  const rivalSpoke = { kind: 'tenant', slug: 'maint-b', persona: 'main' };

  // 1. Reserve & bind card -> expires_at extends from 300s to claimTtlMs (4h).
  const res = await h.coord.reserve({
    slug: 'hub',
    canonicalIssue: ISSUE_KEY,
    expectedOwner: ownerIdentityForPrincipal(aliceHuman),
    principal: aliceHuman,
    listId: 'l-ready',
    execute: true,
  });
  await h.coord.bindCard('hub', ISSUE_KEY, res.generation, '5001');
  h.state.cards.set('5001', {
    id: '5001',
    boardId: 'b-maint',
    listId: 'l-ready',
    name: `Fix ${ISSUE_KEY}`,
    description: cardDesc(ISSUE_KEY, 'human:alice@example.test'),
  });

  // Advance clock +600s (well past 300s reservationTtlSeconds!) -> reservation MUST remain active!
  h.advanceMs(600 * 1000);
  await assert.rejects(
    h.coord.reserve({
      slug: 'maint-b',
      canonicalIssue: ISSUE_KEY,
      expectedOwner: ownerIdentityForPrincipal(rivalSpoke),
      principal: rivalSpoke,
      persona: 'main',
      execute: true,
    }),
    (e) => e.status === 409,
  );

  // 2. Dispatch runner under aliceHuman -> bindRunner extends expires_at past 300s (to >= 4h).
  const firstRun = await h.runners.dispatchCard(
    { card: 'https://boards.example.test/cards/5001' },
    aliceHuman,
    { slug: 'hub', route: 'hub' },
  );
  assert.ok(firstRun?.id);
  h.advanceMs(1200 * 1000); // +20 minutes total (> 300s!)
  const activeRow = h.pool.tables.issue_ownership_reservations.find(
    (r) => r.canonical_issue === ISSUE_KEY && r.status === 'active',
  );
  assert.ok(activeRow, 'runner-bound reservation remains active past 300s');
  assert.ok(new Date(activeRow.expires_at).getTime() > h.getNowMs());

  // 3. Fail runner (releases runner lock) -> sweep recovery (hub-agent:control-api) preserves aliceHuman's owner!
  await h.runners.complete(
    firstRun.id,
    { status: 'failed', error: 'transient timeout' },
    { kind: 'runner', runnerId: firstRun.id, slug: 'hub' },
  );
  const sweepPrincipal = { kind: 'hub-agent', slug: 'hub', persona: 'control-api' };
  const recovered = await h.runners.dispatchCard(
    { card: 'https://boards.example.test/cards/5001' },
    sweepPrincipal,
    {
      slug: 'hub',
      route: 'hub',
      previous: { id: firstRun.id, budgetUsd: 5 },
    },
  );
  assert.ok(recovered?.id, 'sweep recovery preserves prior human owner without self-blocking 409');
  await h.runners.complete(
    recovered.id,
    { status: 'failed', error: 'red checks' },
    { kind: 'runner', runnerId: recovered.id, slug: 'hub' },
  );

  // 4. CheckFixLoop automated correction retry (principal = null) preserves prior owner from lineage!
  const checkfix = new CheckFixLoop({
    pool: h.pool,
    audit: h.audit,
    runners: h.runners,
    cfg: { hubSlug: 'hub', enabled: true },
  });
  const fixed = await checkfix.dispatchCorrectionRunner({
    review: { id: 'rev-1', slug: 'hub', repo: REPO, prNumber: 77, runnerId: firstRun.id },
    lineage: {
      latestRunner: {
        id: firstRun.id,
        slug: 'hub',
        requester: 'human:alice@example.test via mcp-axle',
        branch: 'card/5001',
        card: 'https://boards.example.test/cards/5001',
        cardId: '5001',
        canonicalIssue: ISSUE_KEY,
        title: `Fix ${ISSUE_KEY}`,
        task: { kind: 'llm', brief: 'fix', paths: ['docs/**'] },
        owns: ['docs/**'],
      },
      runs: [],
      buildId: 'b-5001',
      target: 'hub',
    },
    branch: 'card/5001',
    headSha: 'a'.repeat(40),
    fixRound: 1,
    correctionContext: { text: 'Fix lint error on docs/a.md', generation: 2 },
    principal: null,
    track: 'quick',
  });
  assert.ok(fixed?.id, 'automated checkfix retry preserves prior human owner without 409');
});

test('#2575 Finding 6 & 7: schema.sql deduplicates before global unique index, cross-spoke Runners.create serializes, and PR commits refresh 4h claim window', async () => {
  // Finding 6a: schema.sql contains pre-index deduplication UPDATE before issue_ownership_global_active_idx.
  const schemaText = readFileSync(new URL('../src/schema.sql', import.meta.url), 'utf8');
  const dedupAt = schemaText.indexOf('UPDATE issue_ownership_reservations r');
  const globalIdxAt = schemaText.indexOf(
    'CREATE UNIQUE INDEX IF NOT EXISTS issue_ownership_global_active_idx',
  );
  assert.ok(dedupAt > 0 && globalIdxAt > dedupAt, 'dedup UPDATE must precede global unique index');

  // Finding 6b: concurrent cross-spoke Runners.create calls serialize globally on canonicalIssue.
  const h = makeHarness();
  const resA = { kind: 'tenant', slug: 'maint-a', persona: 'engineering' };
  const resB = { kind: 'tenant', slug: 'maint-b', persona: 'engineering' };
  h.state.cards.set('6001', {
    id: '6001',
    slug: 'maint-a',
    boardId: 'b-maint',
    listId: 'l-ready',
    name: `Spoke A ${ISSUE_KEY}`,
    description: cardDesc(ISSUE_KEY, 'maint-a'),
  });
  h.state.cards.set('6002', {
    id: '6002',
    slug: 'maint-b',
    boardId: 'b-maint',
    listId: 'l-ready',
    name: `Spoke B ${ISSUE_KEY}`,
    description: cardDesc(ISSUE_KEY, 'maint-b'),
  });
  const [dA, dB] = await Promise.allSettled([
    h.runners.dispatchCard({ card: 'https://boards.example.test/cards/6001' }, resA, {
      slug: 'maint-a',
      route: 'tenant',
    }),
    h.runners.dispatchCard({ card: 'https://boards.example.test/cards/6002' }, resB, {
      slug: 'maint-b',
      route: 'tenant',
    }),
  ]);
  assert.equal([dA, dB].filter((r) => r.status === 'fulfilled').length, 1);
  assert.equal(
    [dA, dB].filter((r) => r.status === 'rejected' && r.reason?.status === 409).length,
    1,
  );

  // Finding 7: readPullsEvidence calls github.pullRequestCommits to populate lastCommitAt and refresh 4h window!
  let commitCalls = 0;
  const h7 = makeHarness({
    nowIso: '2026-12-20T12:00:00Z',
    comments: [
      {
        id: 1,
        body: '## Claim\n- Maintainer: dana\n',
        createdAt: '2026-12-20T07:30:00Z', // 4.5h ago (> 4h TTL without commit refresh!)
        author: 'dana',
      },
    ],
    pulls: [
      {
        number: 99,
        state: 'open',
        draft: true,
        title: `WIP ${ISSUE_KEY}`,
        body: `Fixes ${ISSUE_KEY}`,
        createdAt: '2026-12-20T08:00:00Z',
        author: 'dana',
        url: `https://github.com/${REPO}/pull/99`,
      },
    ],
  });
  h7.coord.github.pullRequestCommits = async (_repo, prNumber) => {
    commitCalls++;
    assert.equal(prNumber, 99);
    return [{ sha: 'abc123', committedAt: '2026-12-20T10:30:00Z' }]; // 3h after claim -> refreshes window to 14:30!
  };
  const enrichedPulls = await h7.coord.readPullsEvidence({
    repo: REPO,
    number: 2575,
    key: ISSUE_KEY,
    url: `https://github.com/${REPO}/issues/2575`,
  });
  assert.equal(commitCalls, 1);
  assert.equal(enrichedPulls[0].lastCommitAt, '2026-12-20T10:30:00.000Z');
  const claim = evaluateIssueClaim({
    issueDoc: { number: 2575, state: 'open', labels: [], assignees: [] },
    comments: h7.state.comments,
    pulls: enrichedPulls,
    canonicalIssue: ISSUE_KEY,
    now: () => new Date('2026-12-20T12:00:00Z'),
  });
  assert.equal(claim.active, true, 'recent PR commit via pullRequestCommits refreshes 4h claim');
  assert.equal(claim.owner, 'dana');
});

test('#2575 Round-2 parser parity: STATE bounding and multi-line METADATA_ISSUE_LINE_RE matching', () => {
  // 1. Fenced JSON without ## STATE or in a later heading after an unfenced ## STATE returns null (matches mcp-planka).
  assert.equal(
    issueFromTrustedCardMetadata({
      name: 'Notes card',
      description: '```json\n{"canonical_issue":"example-org/platform-repo#2620"}\n```',
    }),
    null,
  );
  assert.equal(
    issueFromTrustedCardMetadata({
      name: 'Later heading card',
      description:
        '## STATE\nstatus: ready\n## NOTES\n```json\n{"canonical_issue":"example-org/platform-repo#2621"}\n```',
    }),
    null,
  );
  // Bounded ## STATE with blank line or ~~~ fence still parses cleanly.
  assert.equal(
    issueFromTrustedCardMetadata({
      name: 'Valid STATE card',
      description: '## STATE\n\n~~~json\n{"canonical_issue":"example-org/platform-repo#2622"}\n~~~',
    })?.key,
    'example-org/platform-repo#2622',
  );

  // 2. Non-issue `source:` metadata line above `issue:` must NOT mask the issue line!
  assert.equal(
    issueFromTrustedCardMetadata({
      name: 'Intake card',
      description: 'source: chat\nissue: example-org/platform-repo#2623',
    })?.key,
    'example-org/platform-repo#2623',
  );
  assert.equal(
    issueFromTrustedCardMetadata({
      name: 'Intake card with scope repo',
      description: 'source: intake\nissue: #2624\n## SCOPE\nrepo: example-org/platform-repo',
    })?.key,
    'example-org/platform-repo#2624',
  );
});
