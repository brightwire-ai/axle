// Independent cross-review of the filtered issue list (`from` / `affects`) that merges the legacy
// label stream (`from:<caller>` / `affects:<id>`) with the neutral `src:hub` stream.
//
// The claim under test: an issue present in both streams that fills the final slot of a response
// is returned again on the next cursor request. Every traversal here asserts the contract that
// each matching issue is returned exactly once, and no non-matching issue is returned.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MemIssueCallerLinkStore } from '../src/issue-caller-links.js';
import { NEUTRAL_CALLER_LABEL, Repos } from '../src/repos.js';
import { FakeAudit } from './fakes.js';

const REPO = 'example-org/axle';
const ACTOR = 'hub-agent:main';

/** GitHub fake: label filter is AND, order is updated-desc then number-desc, like the client. */
function makeGitHub(rows) {
  const issues = new Map();
  for (const row of rows) {
    issues.set(row.number, {
      title: `issue ${row.number}`,
      body: 'body',
      state: 'open',
      pullRequest: false,
      author: 'bot',
      url: `https://github.com/${REPO}/issues/${row.number}`,
      ...row,
      labels: [...(row.labels || [])],
    });
  }
  const calls = [];
  return {
    calls,
    issues,
    async listIssues(repo, query = {}) {
      calls.push({ name: 'listIssues', repo, ...query });
      const wantState = query.state || 'open';
      const wantLabels = (Array.isArray(query.labels) ? query.labels : []).map((l) =>
        String(l).toLowerCase(),
      );
      const sorted = [...issues.values()]
        .filter((r) => wantState === 'all' || r.state === wantState)
        .filter((r) => {
          const have = new Set(r.labels.map((l) => String(l).toLowerCase()));
          return wantLabels.every((l) => have.has(l));
        })
        .sort((a, b) => {
          const at = a.updatedAt ? Date.parse(a.updatedAt) : 0;
          const bt = b.updatedAt ? Date.parse(b.updatedAt) : 0;
          if (at !== bt) return bt - at;
          return b.number - a.number;
        });
      const page = Number(query.page) || 1;
      const perPage = Number(query.perPage) || 30;
      const start = (page - 1) * perPage;
      return sorted.slice(start, start + perPage).map((r) => ({ ...r, labels: [...r.labels] }));
    },
  };
}

function makeRepos(rows, links) {
  const github = makeGitHub(rows);
  const repos = new Repos({
    github,
    audit: new FakeAudit(),
    issueCallerLinks: links,
    config: {
      org: 'example-org',
      allowlist: ['axle'],
      issueAllowlist: [REPO],
      issueFrom: 'hub',
      hubSlug: 'hub',
      platformCallers: { 101: 'acme', 102: 'alpha', 103: 'beta' },
      issueCommentCallers: ['hub', 'acme', 'alpha', 'beta'],
    },
  });
  return { repos, github };
}

/**
 * Build a fixture from compact specs. Each spec: { n, labels, from?, affects?, migrated?, updatedAt? }
 * `from` / `affects` are private link callers (arrays).
 */
async function build(specs) {
  const links = new MemIssueCallerLinkStore();
  const rows = [];
  for (const s of specs) {
    rows.push({
      number: s.n,
      labels: s.labels || [],
      ...(s.updatedAt ? { updatedAt: s.updatedAt } : {}),
      ...(s.state ? { state: s.state } : {}),
    });
    for (const caller of s.from || []) {
      await links.link({ repo: REPO, issueNumber: s.n, caller, relation: 'from', source: 'filed' });
    }
    for (const caller of s.affects || []) {
      await links.link({
        repo: REPO,
        issueNumber: s.n,
        caller,
        relation: 'affects',
        source: 'filed',
      });
    }
    if (s.migrated) await links.markMigrated(REPO, s.n);
  }
  return { ...makeRepos(rows, links), links };
}

/** Follow nextCursor to the end. Returns every issue number in the order returned. */
async function traverseCursor(repos, filter, perPage, { maxSteps = 5000 } = {}) {
  const out = [];
  const sizes = [];
  let cursor = null;
  const seenCursors = new Set();
  for (let step = 0; ; step++) {
    assert.ok(step < maxSteps, `cursor traversal did not terminate in ${maxSteps} requests`);
    const res = await repos.issues({
      repo: 'axle',
      perPage,
      ...(cursor ? { cursor } : { page: 1 }),
      actor: ACTOR,
      forcePlatform: true,
      ...filter,
    });
    assert.ok(res.issues.length <= perPage, 'a response never exceeds perPage');
    assert.equal(res.count, res.issues.length);
    sizes.push(res.issues.length);
    out.push(...res.issues.map((i) => i.number));
    if (!res.hasNext) {
      assert.equal(res.nextCursor, null, 'no cursor once hasNext is false');
      break;
    }
    assert.equal(typeof res.nextCursor, 'string');
    assert.ok(!seenCursors.has(res.nextCursor), 'cursor repeated: traversal would loop');
    seenCursors.add(res.nextCursor);
    cursor = res.nextCursor;
  }
  return { numbers: out, sizes };
}

/** Follow page=1,2,3... (no cursor) to the end. */
async function traversePages(repos, filter, perPage, { maxSteps = 2000 } = {}) {
  const out = [];
  for (let page = 1; ; page++) {
    assert.ok(page <= maxSteps, `page traversal did not terminate in ${maxSteps} requests`);
    const res = await repos.issues({
      repo: 'axle',
      perPage,
      page,
      actor: ACTOR,
      forcePlatform: true,
      ...filter,
    });
    out.push(...res.issues.map((i) => i.number));
    if (!res.hasNext) break;
  }
  return out;
}

function assertExactlyOnce(actual, expected, what) {
  const counts = new Map();
  for (const n of actual) counts.set(n, (counts.get(n) || 0) + 1);
  const dups = [...counts.entries()].filter(([, c]) => c > 1).map(([n, c]) => `#${n}x${c}`);
  assert.deepEqual(dups, [], `${what}: duplicated issues ${dups.join(', ')}`);
  const want = [...expected].sort((a, b) => a - b);
  const got = [...actual].sort((a, b) => a - b);
  assert.deepEqual(got, want, `${what}: returned set differs from expected set`);
}

// --------------------------------------------------------------------------------------------
// 1. The exact case in the claim: one dual-labeled issue, perPage=1.
// --------------------------------------------------------------------------------------------

test('claim repro: one dual-labeled issue with perPage=1 is returned exactly once (from filter)', async () => {
  for (const migrated of [false, true]) {
    const { repos, github } = await build([
      { n: 7, labels: ['from:acme', NEUTRAL_CALLER_LABEL], from: ['acme'], migrated },
    ]);
    const first = await repos.issues({
      repo: 'axle',
      from: 'acme',
      perPage: 1,
      page: 1,
      actor: ACTOR,
      forcePlatform: true,
    });
    assert.deepEqual(
      first.issues.map((i) => i.number),
      [7],
    );
    // Both streams were actually read, so the issue really was a candidate in each of them.
    const streams = github.calls.filter((c) => c.name === 'listIssues').map((c) => c.labels.join());
    assert.ok(streams.includes('from:acme'), 'legacy stream fetched');
    assert.ok(streams.includes(NEUTRAL_CALLER_LABEL), 'neutral stream fetched');
    // Whatever the first response says about continuation, following it must not repeat #7.
    const all = [...first.issues.map((i) => i.number)];
    let res = first;
    let steps = 0;
    while (res.hasNext) {
      assert.ok(++steps < 10, 'must terminate');
      res = await repos.issues({
        repo: 'axle',
        from: 'acme',
        perPage: 1,
        cursor: res.nextCursor,
        actor: ACTOR,
        forcePlatform: true,
      });
      all.push(...res.issues.map((i) => i.number));
    }
    assertExactlyOnce(all, [7], `dual-labeled perPage=1 migrated=${migrated}`);
  }
});

test('claim repro: one dual-labeled issue with perPage=1 is returned exactly once (affects filter)', async () => {
  for (const migrated of [false, true]) {
    const { repos } = await build([
      { n: 9, labels: ['affects:alpha', NEUTRAL_CALLER_LABEL], affects: ['alpha'], migrated },
    ]);
    const { numbers } = await traverseCursor(repos, { affects: 'alpha' }, 1);
    assertExactlyOnce(numbers, [9], `dual-labeled affects perPage=1 migrated=${migrated}`);
    assertExactlyOnce(
      await traversePages(repos, { affects: 'alpha' }, 1),
      [9],
      `dual-labeled affects page traversal migrated=${migrated}`,
    );
  }
});

test('claim repro: dual-labeled issue in the final slot, with more items behind it in each stream', async () => {
  // For every perPage, some dual-labeled issue lands on the final slot of some response while the
  // other stream still has items queued behind it.
  const specs = [];
  const expected = [];
  for (let n = 1; n <= 24; n++) {
    const kind = n % 4;
    if (kind === 0) specs.push({ n, labels: ['from:acme'] });
    else if (kind === 1)
      specs.push({ n, labels: [NEUTRAL_CALLER_LABEL], from: ['acme'], migrated: true });
    else if (kind === 2)
      specs.push({ n, labels: ['from:acme', NEUTRAL_CALLER_LABEL], from: ['acme'] });
    else
      specs.push({
        n,
        labels: ['from:acme', NEUTRAL_CALLER_LABEL],
        from: ['acme'],
        migrated: true,
      });
    expected.push(n);
  }
  for (const perPage of [1, 2, 3, 4, 5, 7, 11, 23, 24, 25, 100]) {
    const { repos } = await build(specs);
    const { numbers } = await traverseCursor(repos, { from: 'acme' }, perPage);
    assertExactlyOnce(numbers, expected, `cursor perPage=${perPage}`);
    assert.deepEqual(
      numbers,
      [...expected].sort((a, b) => b - a),
      `cursor perPage=${perPage} keeps newest-first order`,
    );
    const { repos: repos2 } = await build(specs);
    assertExactlyOnce(
      await traversePages(repos2, { from: 'acme' }, perPage),
      expected,
      `page perPage=${perPage}`,
    );
  }
});

// --------------------------------------------------------------------------------------------
// 2. Combined filters. The legacy stream asks GitHub for both labels, so an issue that carries
//    only one of the two legacy labels must come from the neutral stream, and one that carries
//    both must not also come from the neutral stream.
// --------------------------------------------------------------------------------------------

test('combined from+affects filter returns each matching shape exactly once', async () => {
  const N = NEUTRAL_CALLER_LABEL;
  const specs = [
    // matches
    { n: 40, labels: ['from:acme', 'affects:alpha'] }, // legacy only
    { n: 39, labels: ['from:acme', 'affects:alpha', N], from: ['acme'], affects: ['alpha'] }, // dual, both labels
    { n: 38, labels: [N], from: ['acme'], affects: ['alpha'], migrated: true }, // neutral only
    { n: 37, labels: ['from:acme', N], from: ['acme'], affects: ['alpha'] }, // one label, both links
    { n: 36, labels: ['affects:alpha', N], from: ['acme'], affects: ['alpha'] }, // other label, both links
    { n: 35, labels: ['from:acme', N], affects: ['alpha'] }, // from by label (unmigrated), affects by link
    {
      n: 34,
      labels: ['from:acme', 'affects:alpha', N],
      from: ['acme'],
      affects: ['alpha'],
      migrated: true,
    },
    // non-matches
    { n: 33, labels: ['from:acme'] }, // wrong: no affects
    { n: 32, labels: ['affects:alpha'] }, // wrong: no from
    { n: 31, labels: [N], from: ['acme'], migrated: true }, // link for from only
    { n: 30, labels: [N], from: ['beta'], affects: ['alpha'], migrated: true }, // other caller
    { n: 29, labels: ['from:beta', 'affects:alpha', N], from: ['beta'], affects: ['alpha'] },
    { n: 28, labels: ['from:acme', 'affects:alpha'], migrated: true }, // locked out
  ];
  const expected = [40, 39, 38, 37, 36, 35, 34];
  for (const perPage of [1, 2, 3, 5, 7, 30]) {
    const { repos } = await build(specs);
    const { numbers } = await traverseCursor(repos, { from: 'acme', affects: 'alpha' }, perPage);
    assertExactlyOnce(numbers, expected, `combined cursor perPage=${perPage}`);
    const { repos: repos2 } = await build(specs);
    assertExactlyOnce(
      await traversePages(repos2, { from: 'acme', affects: 'alpha' }, perPage),
      expected,
      `combined page perPage=${perPage}`,
    );
  }
});

test('combined filter: a single issue with one legacy label plus src:hub, perPage=1', async () => {
  const { repos } = await build([
    {
      n: 5,
      labels: ['from:acme', NEUTRAL_CALLER_LABEL],
      from: ['acme'],
      affects: ['alpha'],
    },
  ]);
  const { numbers } = await traverseCursor(repos, { from: 'acme', affects: 'alpha' }, 1);
  assertExactlyOnce(numbers, [5], 'combined, one legacy label');
  // The same issue under each single filter.
  assertExactlyOnce(
    (await traverseCursor(repos, { from: 'acme' }, 1)).numbers,
    [5],
    'from only on the same issue',
  );
  assertExactlyOnce(
    (await traverseCursor(repos, { affects: 'alpha' }, 1)).numbers,
    [5],
    'affects only on the same issue',
  );
});

// --------------------------------------------------------------------------------------------
// 3. Migrated versus unmigrated, including lockout, across every perPage.
// --------------------------------------------------------------------------------------------

test('migrated and unmigrated issues: exactly once, and lockout holds while paginating', async () => {
  const N = NEUTRAL_CALLER_LABEL;
  const specs = [
    { n: 20, labels: ['from:acme'] }, // unmigrated legacy: visible
    { n: 19, labels: ['from:acme'], migrated: true }, // migrated, label re-added, no src:hub: hidden
    { n: 18, labels: [N], from: ['acme'], migrated: true }, // neutral: visible
    { n: 17, labels: [N], from: ['acme'] }, // neutral, migration row missing: visible via link
    { n: 16, labels: ['from:acme', N], from: ['acme'], migrated: true }, // dual migrated: visible once
    { n: 15, labels: ['from:acme', N], from: ['beta'], migrated: true }, // label re-added on other caller's migrated issue: hidden
    { n: 14, labels: ['from:acme', N] }, // dual unmigrated, no link yet: visible once (lazy seed)
    { n: 13, labels: [N], from: ['beta'], migrated: true }, // other caller: hidden
    { n: 12, labels: [N] }, // src:hub with no link: hidden
    { n: 11, labels: ['from:acme', N], from: ['acme'] }, // dual unmigrated with link: visible once
    { n: 10, labels: ['from:beta'] }, // other legacy caller: hidden
  ];
  const expected = [20, 18, 17, 16, 14, 11];
  for (const perPage of [1, 2, 3, 4, 6, 50]) {
    const { repos } = await build(specs);
    const { numbers } = await traverseCursor(repos, { from: 'acme' }, perPage);
    assertExactlyOnce(numbers, expected, `migration mix cursor perPage=${perPage}`);
    // A second full traversal on the same store (lazy seeding has now run) is identical.
    const again = await traverseCursor(repos, { from: 'acme' }, perPage);
    assertExactlyOnce(again.numbers, expected, `migration mix second pass perPage=${perPage}`);
    assertExactlyOnce(
      await traversePages(repos, { from: 'acme' }, perPage),
      expected,
      `migration mix page perPage=${perPage}`,
    );
  }
});

// --------------------------------------------------------------------------------------------
// 4. Across the 100-item GitHub fetch page boundary, and past the 5-fetch per-request budget.
// --------------------------------------------------------------------------------------------

function bigSpecs(total, { withTimes = false } = {}) {
  const specs = [];
  const expected = [];
  for (let n = 1; n <= total; n++) {
    const kind = n % 6;
    let spec;
    if (kind === 0) spec = { n, labels: ['from:acme'] };
    else if (kind === 1)
      spec = { n, labels: [NEUTRAL_CALLER_LABEL], from: ['acme'], migrated: true };
    else if (kind === 2) spec = { n, labels: ['from:acme', NEUTRAL_CALLER_LABEL], from: ['acme'] };
    else if (kind === 3)
      spec = {
        n,
        labels: ['from:acme', NEUTRAL_CALLER_LABEL],
        from: ['acme'],
        migrated: true,
      };
    else if (kind === 4)
      spec = { n, labels: [NEUTRAL_CALLER_LABEL], from: ['beta'], migrated: true }; // noise
    else spec = { n, labels: ['from:acme'], migrated: true }; // locked out
    if (withTimes) {
      // Update order deliberately differs from number order.
      const minute = (n * 7919) % 100000;
      spec.updatedAt = new Date(Date.UTC(2026, 0, 1) + minute * 60000).toISOString();
    }
    specs.push(spec);
    if (kind <= 3) expected.push(n);
  }
  return { specs, expected };
}

test('traversal across the 100-item GitHub page boundary returns each issue exactly once', async () => {
  // 330 issues -> legacy stream has 220 rows (3 fetch pages), neutral stream 220 rows.
  const { specs, expected } = bigSpecs(330);
  for (const perPage of [1, 7, 33, 50, 99, 100]) {
    const { repos } = await build(specs);
    const { numbers } = await traverseCursor(repos, { from: 'acme' }, perPage);
    assertExactlyOnce(numbers, expected, `boundary cursor perPage=${perPage}`);
    assert.deepEqual(
      numbers,
      [...expected].sort((a, b) => b - a),
      `boundary cursor perPage=${perPage} order`,
    );
  }
});

test('a dual-labeled issue sitting exactly on a 100-row fetch boundary is returned exactly once', async () => {
  // Legacy stream rows are exactly the dual-labeled issues; rows 100 and 101 straddle the
  // fetch boundary. Neutral stream holds the same rows plus neutral-only ones.
  const specs = [];
  const expected = [];
  for (let n = 1; n <= 205; n++) {
    specs.push({ n, labels: ['from:acme', NEUTRAL_CALLER_LABEL], from: ['acme'], migrated: n % 2 });
    expected.push(n);
  }
  for (let n = 206; n <= 215; n++) {
    specs.push({ n, labels: [NEUTRAL_CALLER_LABEL], from: ['acme'], migrated: true });
    expected.push(n);
  }
  for (const perPage of [1, 10, 100]) {
    const { repos } = await build(specs);
    const { numbers, sizes } = await traverseCursor(repos, { from: 'acme' }, perPage);
    assertExactlyOnce(numbers, expected, `fetch-boundary cursor perPage=${perPage}`);
    if (perPage === 10) {
      // 215 items / 10 -> the 11th response ends exactly on legacy row 100.
      assert.equal(sizes[10], 10);
    }
  }
});

test('updatedAt ordering that differs from number ordering still yields exactly once', async () => {
  const { specs, expected } = bigSpecs(260, { withTimes: true });
  for (const perPage of [1, 13, 100]) {
    const { repos } = await build(specs);
    const { numbers } = await traverseCursor(repos, { from: 'acme' }, perPage);
    assertExactlyOnce(numbers, expected, `updatedAt cursor perPage=${perPage}`);
  }
});

test('traversal past the per-request fetch budget (more than 500 rows per stream)', async () => {
  const { specs, expected } = bigSpecs(1300);
  const { repos } = await build(specs);
  const { numbers } = await traverseCursor(repos, { from: 'acme' }, 100);
  assertExactlyOnce(numbers, expected, 'budget cursor perPage=100');
  const { repos: repos2 } = await build(specs);
  const small = await traverseCursor(repos2, { from: 'acme' }, 9);
  assertExactlyOnce(small.numbers, expected, 'budget cursor perPage=9');
});

test('affects filter across the fetch boundary with interleaved shapes', async () => {
  const specs = [];
  const expected = [];
  for (let n = 1; n <= 240; n++) {
    const kind = n % 5;
    if (kind === 0) specs.push({ n, labels: ['affects:alpha'] });
    else if (kind === 1)
      specs.push({ n, labels: [NEUTRAL_CALLER_LABEL], affects: ['alpha'], migrated: true });
    else if (kind === 2)
      specs.push({ n, labels: ['affects:alpha', NEUTRAL_CALLER_LABEL], affects: ['alpha'] });
    else if (kind === 3)
      specs.push({ n, labels: ['from:alpha', NEUTRAL_CALLER_LABEL], from: ['alpha'] }); // from, not affects
    else
      specs.push({
        n,
        labels: ['affects:alpha', NEUTRAL_CALLER_LABEL],
        from: ['beta'],
        affects: ['alpha'],
        migrated: true,
      });
    if (kind !== 3) expected.push(n);
  }
  for (const perPage of [1, 17, 100]) {
    const { repos } = await build(specs);
    const { numbers } = await traverseCursor(repos, { affects: 'alpha' }, perPage);
    assertExactlyOnce(numbers, expected, `affects boundary perPage=${perPage}`);
  }
});

// --------------------------------------------------------------------------------------------
// 5. Other pagination paths.
// --------------------------------------------------------------------------------------------

test('page-number traversal (no cursor) across the fetch boundary returns each issue exactly once', async () => {
  const { specs, expected } = bigSpecs(330);
  for (const perPage of [20, 50, 100]) {
    const { repos } = await build(specs);
    assertExactlyOnce(
      await traversePages(repos, { from: 'acme' }, perPage),
      expected,
      `page traversal perPage=${perPage}`,
    );
  }
});

test('page-number traversal past the per-request fetch budget terminates and loses nothing', async () => {
  // 1300 issues -> 866 legacy rows and 866 neutral rows; a request reads at most 500 rows per
  // stream, so a deep page number cannot be reached by skipping from the start.
  const { specs, expected } = bigSpecs(1300);
  const { repos } = await build(specs);
  const got = await traversePages(repos, { from: 'acme' }, 100, { maxSteps: 60 });
  assertExactlyOnce(got, expected, 'deep page traversal perPage=100');
});

test('mixing: page=1 then cursor, and restarting from a saved cursor, never repeats an issue', async () => {
  const { specs, expected } = bigSpecs(120);
  const { repos } = await build(specs);
  const first = await repos.issues({
    repo: 'axle',
    from: 'acme',
    perPage: 10,
    page: 1,
    actor: ACTOR,
    forcePlatform: true,
  });
  const second = await repos.issues({
    repo: 'axle',
    from: 'acme',
    perPage: 10,
    cursor: first.nextCursor,
    actor: ACTOR,
    forcePlatform: true,
  });
  // Replaying the same cursor is idempotent.
  const replay = await repos.issues({
    repo: 'axle',
    from: 'acme',
    perPage: 10,
    cursor: first.nextCursor,
    actor: ACTOR,
    forcePlatform: true,
  });
  assert.deepEqual(
    replay.issues.map((i) => i.number),
    second.issues.map((i) => i.number),
  );
  assert.equal(replay.nextCursor, second.nextCursor);
  // Changing perPage mid-traversal keeps the exactly-once contract.
  const rest = [];
  let cursor = second.nextCursor;
  let per = 3;
  while (cursor) {
    const res = await repos.issues({
      repo: 'axle',
      from: 'acme',
      perPage: per,
      cursor,
      actor: ACTOR,
      forcePlatform: true,
    });
    rest.push(...res.issues.map((i) => i.number));
    cursor = res.hasNext ? res.nextCursor : null;
    per = per === 3 ? 17 : 3;
  }
  assertExactlyOnce(
    [...first.issues, ...second.issues].map((i) => i.number).concat(rest),
    expected,
    'mixed page/cursor traversal',
  );
});

test('a cursor from one filter is refused for another filter, and store failure mid-traversal is 503', async () => {
  const { specs } = bigSpecs(60);
  const { repos, links } = await build(specs);
  const first = await repos.issues({
    repo: 'axle',
    from: 'acme',
    perPage: 5,
    page: 1,
    actor: ACTOR,
    forcePlatform: true,
  });
  assert.ok(first.nextCursor);
  for (const other of [{ from: 'beta' }, { affects: 'acme' }, { from: 'acme', affects: 'alpha' }]) {
    await assert.rejects(
      repos.issues({
        repo: 'axle',
        perPage: 5,
        cursor: first.nextCursor,
        actor: ACTOR,
        forcePlatform: true,
        ...other,
      }),
      (err) => err.status === 400,
    );
  }
  await assert.rejects(
    repos.issues({
      repo: 'axle',
      from: 'acme',
      perPage: 5,
      page: 2,
      cursor: first.nextCursor,
      actor: ACTOR,
      forcePlatform: true,
    }),
    (err) => err.status === 400,
  );
  // Store breaks between requests: the continuation fails closed rather than returning rows.
  links.isMigrated = async () => {
    throw new Error('store down');
  };
  await assert.rejects(
    repos.issues({
      repo: 'axle',
      from: 'acme',
      perPage: 5,
      cursor: first.nextCursor,
      actor: ACTOR,
      forcePlatform: true,
    }),
    (err) => err.status === 503,
  );
  links.issuesForCaller = async () => {
    throw new Error('store down');
  };
  await assert.rejects(
    repos.issues({
      repo: 'axle',
      from: 'acme',
      perPage: 5,
      cursor: first.nextCursor,
      actor: ACTOR,
      forcePlatform: true,
    }),
    (err) => err.status === 503,
  );
});

test('page-number traversal returns every sparse match exactly once', async () => {
  const specs = [];
  const expected = [];
  for (let n = 1200; n >= 1; n--) {
    const match = n % 100 === 0;
    specs.push({
      n,
      labels: [NEUTRAL_CALLER_LABEL],
      from: [match ? 'acme' : 'beta'],
      migrated: true,
    });
    if (match) expected.push(n);
  }
  const { repos } = await build(specs);
  const first = await repos.issues({
    repo: 'axle',
    from: 'acme',
    perPage: 10,
    page: 1,
    actor: ACTOR,
    forcePlatform: true,
  });
  assert.deepEqual(
    first.issues.map((i) => i.number),
    expected.slice(0, 10),
  );
  assert.equal(first.hasNext, true);
  const got = await traversePages(repos, { from: 'acme' }, 10, { maxSteps: 10 });
  assertExactlyOnce(got, expected, 'sparse numeric traversal');
});
