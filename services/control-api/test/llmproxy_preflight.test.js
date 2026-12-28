import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  judgePreflight,
  PREFLIGHT_DEFAULTS,
  parseCatalogChains,
  planPreflight,
  runPreflight,
} from '../src/llmproxy-preflight.js';

const CATALOG_YAML = `
proxy_config:
  model_list:
    - model_name: alpha-large
      litellm_params:
        model: synthetic/alpha-large
    - model_name: alpha-small
      litellm_params:
        model: synthetic/alpha-small
    - model_name: beta-large
      litellm_params:
        model: synthetic/beta-large
    - model_name: shared-rung
      litellm_params:
        model: synthetic/shared-rung
  router_settings:
    fallbacks:
      - alpha-large:
          - alpha-small
          - shared-rung
      - beta-large:
          - shared-rung
`;

const CATALOG = ['alpha-large', 'alpha-small', 'beta-large', 'shared-rung'];
const CHAINS = new Map([
  ['alpha-large', ['alpha-small', 'shared-rung']],
  ['beta-large', ['shared-rung']],
]);
const pass = (latencyMs = 12) => ({ ok: true, status: 200, latencyMs, error: null });
const withFallbacks = (body) => `
proxy_config:
  model_list:
    - model_name: alpha-large
    - model_name: alpha-small
  router_settings:
${body}`;

test('defaults are frozen', () => {
  assert.deepEqual(PREFLIGHT_DEFAULTS, { maxProbes: 20, maxRungsPerChain: 8 });
  assert.ok(Object.isFrozen(PREFLIGHT_DEFAULTS));
});

// --- parse ---

test('parse: valid catalog with two chains', () => {
  const out = parseCatalogChains(CATALOG_YAML);
  assert.deepEqual(out.errors, []);
  assert.deepEqual(out.catalog, CATALOG);
  assert.deepEqual([...out.chains], [...CHAINS]);
});

test('parse: missing router_settings gives no chains and no error', () => {
  const out = parseCatalogChains(
    'proxy_config:\n  model_list:\n    - model_name: alpha-large\n    - model_name: alpha-large\n',
  );
  assert.deepEqual(out.errors, []);
  assert.deepEqual(out.catalog, ['alpha-large']);
  assert.equal(out.chains.size, 0);
});

test('parse: an item with two keys is an error and yields no chain', () => {
  const out = parseCatalogChains(
    withFallbacks(
      '    fallbacks:\n      - alpha-large:\n          - alpha-small\n        alpha-small:\n          - alpha-large\n',
    ),
  );
  assert.equal(out.errors.length, 1);
  assert.match(out.errors[0], /fallbacks\[0\]: each item is one/);
  assert.equal(out.chains.size, 0);
});

test('parse: an empty rung list is an error', () => {
  const out = parseCatalogChains(withFallbacks('    fallbacks:\n      - alpha-large: []\n'));
  assert.equal(out.errors.length, 1);
  assert.match(out.errors[0], /alpha-large must be a nonempty list/);
  assert.equal(out.chains.size, 0);
});

test('parse: fallbacks that is not a list is an error', () => {
  const out = parseCatalogChains(
    withFallbacks('    fallbacks:\n      alpha-large:\n        - alpha-small\n'),
  );
  assert.deepEqual(out.errors, [
    'router_settings.fallbacks must be a list of {alias: [rung, ...]}',
  ]);
  assert.equal(out.chains.size, 0);
});

test('parse: invalid names are errors and are never echoed', () => {
  const out = parseCatalogChains(
    withFallbacks(
      '    fallbacks:\n      - alpha-large:\n          - "bad name with spaces"\n      - bad!alias:\n          - alpha-small\n',
    ).replace('- model_name: alpha-small', '- model_name: "not valid!"'),
  );
  assert.equal(out.errors.length, 3);
  assert.match(out.errors[0], /^model_list\[1\]/);
  assert.match(out.errors[1], /^fallbacks\[0\]: .*rung that is not a valid model name/);
  assert.match(out.errors[2], /^fallbacks\[1\]: alias is not a valid model name/);
  assert.doesNotMatch(out.errors.join('\n'), /spaces|bad!alias|not valid/);
  assert.equal(out.chains.size, 0);
});

test('parse: a chain declared twice is an error', () => {
  const out = parseCatalogChains(
    withFallbacks(
      '    fallbacks:\n      - alpha-large:\n          - alpha-small\n      - alpha-large:\n          - alpha-small\n',
    ),
  );
  assert.match(out.errors[0], /declared twice/);
});

test('parse: unreadable YAML or a missing model_list fails closed', () => {
  const broken = parseCatalogChains('proxy_config:\n  model_list:\n  this line has no colon\n');
  assert.deepEqual(broken.errors, ['catalog unreadable']);
  assert.deepEqual(broken.catalog, []);
  assert.equal(broken.chains.size, 0);
  assert.deepEqual(parseCatalogChains(null).errors, ['catalog unreadable']);
  assert.deepEqual(parseCatalogChains('').errors, ['proxy_config.model_list must be a list']);
});

test('parse: non-mapping router_settings is an error', () => {
  for (const body of ['  router_settings: []\n', '  router_settings: invalid\n']) {
    const out = parseCatalogChains(
      `proxy_config:\n  model_list:\n    - model_name: alpha-large\n${body}`,
    );
    assert.deepEqual(out.errors, ['router_settings must be a mapping']);
    assert.equal(out.chains.size, 0);
  }
});

test('parse: a self-referencing-only chain is an error and yields no chain', () => {
  for (const rungs of [
    '          - alpha-large\n',
    '          - alpha-large\n          - alpha-large\n',
  ]) {
    const out = parseCatalogChains(withFallbacks(`    fallbacks:\n      - alpha-large:\n${rungs}`));
    assert.equal(out.errors.length, 1);
    assert.match(out.errors[0], /alpha-large must contain a distinct fallback rung/);
    assert.equal(out.chains.size, 0);
  }
});

// --- plan ---

test('plan: a healthy chain plans the primary plus its rungs', () => {
  const plan = planPreflight({ catalog: CATALOG, chains: CHAINS, aliases: ['alpha-large'] });
  assert.equal(plan.ok, true);
  assert.deepEqual(plan.probes, ['alpha-large', 'alpha-small', 'shared-rung']);
  assert.deepEqual(plan.targets, [
    { alias: 'alpha-large', rungs: ['alpha-small', 'shared-rung'], static: [] },
  ]);
  assert.deepEqual(plan.probeCost, { completions: 3, maxTokensEach: 1 });
});

test('plan: default targets are every chain alias; a shared rung is probed once', () => {
  const plan = planPreflight({ catalog: CATALOG, chains: Object.fromEntries(CHAINS) });
  assert.equal(plan.ok, true);
  assert.deepEqual(
    plan.targets.map((t) => t.alias),
    ['alpha-large', 'beta-large'],
  );
  assert.deepEqual(plan.probes, ['alpha-large', 'alpha-small', 'beta-large', 'shared-rung']);
  assert.equal(plan.probeCost.completions, 4);
});

test('plan: a requested alias without a chain is verified as a primary alone', () => {
  const plan = planPreflight({ catalog: CATALOG, chains: CHAINS, aliases: ['alpha-small'] });
  assert.deepEqual(plan.targets, [{ alias: 'alpha-small', rungs: [], static: [] }]);
  assert.deepEqual(plan.probes, ['alpha-small']);
});

test('plan: a rung absent from the catalog is missing-from-catalog and is not probed', () => {
  const plan = planPreflight({
    catalog: CATALOG,
    chains: new Map([['alpha-large', ['alpha-small', 'ghost-rung']]]),
  });
  assert.equal(plan.ok, true);
  assert.deepEqual(plan.targets[0].static, [
    { name: 'ghost-rung', role: 'rung', problem: 'missing-from-catalog' },
  ]);
  assert.deepEqual(plan.probes, ['alpha-large', 'alpha-small']);
});

test('plan: liveCatalog missing a rung or a primary is missing-from-proxy', () => {
  const plan = planPreflight({
    catalog: CATALOG,
    chains: CHAINS,
    liveCatalog: ['alpha-large', 'alpha-small'],
  });
  assert.deepEqual(plan.targets[0].static, [
    { name: 'shared-rung', role: 'rung', problem: 'missing-from-proxy' },
  ]);
  assert.deepEqual(plan.targets[1].static, [
    { name: 'beta-large', role: 'primary', problem: 'missing-from-proxy' },
    { name: 'shared-rung', role: 'rung', problem: 'missing-from-proxy' },
  ]);
  assert.deepEqual(plan.probes, ['alpha-large', 'alpha-small']);
});

test('plan: a chain longer than the cap is chain-too-long and is cut at the cap', () => {
  const rungs = Array.from({ length: 9 }, (_, i) => `rung-${i}`);
  const plan = planPreflight({
    catalog: ['alpha-large', ...rungs],
    chains: new Map([['alpha-large', [...rungs, 'rung-0', 'alpha-large']]]),
  });
  assert.equal(plan.ok, true);
  assert.deepEqual(plan.targets[0].static, [
    { name: 'alpha-large', role: 'primary', problem: 'chain-too-long' },
  ]);
  assert.deepEqual(plan.targets[0].rungs, rungs.slice(0, 8));
  assert.equal(plan.probes.length, 9);
});

test('plan: over budget refuses with no probes instead of truncating', () => {
  const plan = planPreflight({ catalog: CATALOG, chains: CHAINS, maxProbes: 3 });
  assert.deepEqual(plan, {
    ok: false,
    reason: 'probe-budget-exceeded',
    planned: 4,
    maxProbes: 3,
    probes: [],
    targets: [],
    probeCost: { completions: 0, maxTokensEach: 1 },
  });
  assert.equal(planPreflight({ catalog: CATALOG, chains: CHAINS, maxProbes: 4 }).ok, true);
});

test('plan: the alias filter is validated', () => {
  const base = { catalog: CATALOG, chains: CHAINS };
  for (const aliases of [
    'alpha-large',
    ['bad alias'],
    [42],
    Array.from({ length: 51 }, (_, i) => `alias-${i}`),
  ]) {
    const plan = planPreflight({ ...base, aliases });
    assert.equal(plan.ok, false);
    assert.equal(plan.reason, 'invalid-aliases');
    assert.deepEqual(plan.probes, []);
  }
  const unknown = planPreflight({ ...base, aliases: ['ghost-alias'] });
  assert.deepEqual(unknown.targets[0].static, [
    { name: 'ghost-alias', role: 'primary', problem: 'missing-from-catalog' },
  ]);
  assert.deepEqual(unknown.probes, []);
});

test('plan: parse errors, bad input and an empty target set are refusals', () => {
  const refused = (args, reason) => {
    const plan = planPreflight(args);
    assert.equal(plan.ok, false);
    assert.equal(plan.reason, reason);
    assert.deepEqual(plan.probes, []);
  };
  refused({ catalog: CATALOG, chains: CHAINS, errors: ['catalog unreadable'] }, 'catalog-invalid');
  refused({ catalog: 'alpha-large', chains: CHAINS }, 'invalid-input');
  refused({ catalog: CATALOG, chains: new Map([['alpha-large', []]]) }, 'invalid-input');
  refused({ catalog: CATALOG, chains: CHAINS, maxProbes: 0 }, 'invalid-input');
  refused({ catalog: CATALOG, chains: new Set(), aliases: ['alpha-large'] }, 'invalid-input');
  refused({ catalog: CATALOG, chains: new Date(), aliases: ['alpha-large'] }, 'invalid-input');
  refused(
    { catalog: CATALOG, chains: new Map([['alpha-large', ['alpha-large']]]) },
    'invalid-input',
  );
  refused({ catalog: CATALOG, chains: new Map() }, 'no-targets');
  refused({ catalog: CATALOG, chains: CHAINS, aliases: [] }, 'no-targets');
  refused(undefined, 'invalid-input');
});

test('plan and judge: simultaneous missing-from-catalog and missing-from-proxy are reported together', () => {
  const plan = planPreflight({
    catalog: ['alpha-large'],
    chains: new Map([['alpha-large', ['ghost-rung']]]),
    liveCatalog: ['alpha-large'],
  });
  assert.equal(plan.ok, true);
  assert.deepEqual(plan.probes, ['alpha-large']);
  assert.deepEqual(plan.targets[0].static, [
    { name: 'ghost-rung', role: 'rung', problem: 'missing-from-catalog' },
    { name: 'ghost-rung', role: 'rung', problem: 'missing-from-proxy' },
  ]);
  const out = judgePreflight({ plan, results: { 'alpha-large': pass() } });
  assert.equal(out.adoptable, false);
  assert.equal(out.aliases[0].verdict, 'degraded');
  assert.deepEqual(out.aliases[0].rungs[0], {
    name: 'ghost-rung',
    role: 'rung',
    ok: false,
    status: null,
    latencyMs: null,
    outcome: 'static-problem',
    error: 'missing-from-catalog, missing-from-proxy',
  });
});

// --- judge ---

const alphaPlan = () =>
  planPreflight({ catalog: CATALOG, chains: CHAINS, aliases: ['alpha-large'] });

test('judge: a healthy chain is adoptable', () => {
  const plan = planPreflight({ catalog: CATALOG, chains: CHAINS });
  const results = new Map(plan.probes.map((name) => [name, pass()]));
  const out = judgePreflight({ plan, results });
  assert.equal(out.adoptable, true);
  assert.deepEqual(out.summary, { pass: 2, degraded: 0, fail: 0, unknown: 0 });
  assert.deepEqual(out.probeCost, { completions: 4, maxTokensEach: 1 });
  assert.deepEqual(out.aliases[0], {
    alias: 'alpha-large',
    primary: {
      name: 'alpha-large',
      role: 'primary',
      ok: true,
      status: 200,
      latencyMs: 12,
      outcome: 'pass',
      error: null,
    },
    rungs: ['alpha-small', 'shared-rung'].map((name) => ({
      name,
      role: 'rung',
      ok: true,
      status: 200,
      latencyMs: 12,
      outcome: 'pass',
      error: null,
    })),
    verdict: 'pass',
  });
});

test('judge: a broken fallback rung with a healthy primary is degraded, not adoptable', () => {
  const out = judgePreflight({
    plan: alphaPlan(),
    results: {
      'alpha-large': pass(),
      'alpha-small': { ok: false, status: 404, latencyMs: 40, error: 'model not found' },
      'shared-rung': pass(),
    },
  });
  assert.equal(out.adoptable, false);
  assert.equal(out.aliases[0].verdict, 'degraded');
  assert.equal(out.aliases[0].primary.outcome, 'pass');
  assert.deepEqual(out.aliases[0].rungs[0], {
    name: 'alpha-small',
    role: 'rung',
    ok: false,
    status: 404,
    latencyMs: 40,
    outcome: 'fail',
    error: 'model not found',
  });
  assert.equal(out.aliases[0].rungs[1].outcome, 'pass');
  assert.deepEqual(out.summary, { pass: 0, degraded: 1, fail: 0, unknown: 0 });
});

test('judge: a broken primary is fail even when every rung answers', () => {
  const out = judgePreflight({
    plan: alphaPlan(),
    results: {
      'alpha-large': { ok: false, status: 500, latencyMs: 9, error: 'provider exploded' },
      'alpha-small': pass(),
      'shared-rung': pass(),
    },
  });
  assert.equal(out.adoptable, false);
  assert.equal(out.aliases[0].verdict, 'fail');
  assert.equal(out.aliases[0].primary.outcome, 'fail');
  assert.equal(out.aliases[0].primary.status, 500);
  assert.deepEqual(out.summary, { pass: 0, degraded: 0, fail: 1, unknown: 0 });
});

test('judge: timeout and unreachable outcomes fail closed', () => {
  const timedOut = judgePreflight({
    plan: alphaPlan(),
    results: {
      'alpha-large': { ok: false, status: null, latencyMs: 30000, error: 'llm-proxy timeout' },
      'alpha-small': pass(),
      'shared-rung': pass(),
    },
  });
  assert.equal(timedOut.aliases[0].primary.outcome, 'timeout');
  assert.equal(timedOut.aliases[0].verdict, 'fail');
  assert.equal(timedOut.adoptable, false);

  const out = judgePreflight({
    plan: alphaPlan(),
    results: {
      'alpha-large': pass(),
      'alpha-small': { ok: false, status: null, latencyMs: 3, error: 'llm-proxy unreachable' },
      'shared-rung': { ok: false, status: 504, latencyMs: 30000, error: 'gateway timeout' },
    },
  });
  assert.deepEqual(
    out.aliases[0].rungs.map((r) => r.outcome),
    ['unreachable', 'timeout'],
  );
  assert.equal(out.aliases[0].verdict, 'degraded');
  assert.equal(out.adoptable, false);

  const extraTimeouts = judgePreflight({
    plan: alphaPlan(),
    results: {
      'alpha-large': { ok: false, status: 408, latencyMs: 30000, error: 'request failed' },
      'alpha-small': { ok: false, status: null, latencyMs: 5, error: 'connect ETIMEDOUT' },
      'shared-rung': { ok: false, status: null, latencyMs: 5, error: 'upstream timedout' },
    },
  });
  assert.equal(extraTimeouts.aliases[0].primary.outcome, 'timeout');
  assert.deepEqual(
    extraTimeouts.aliases[0].rungs.map((r) => r.outcome),
    ['timeout', 'timeout'],
  );
  assert.equal(extraTimeouts.aliases[0].verdict, 'fail');
  assert.equal(extraTimeouts.adoptable, false);
});

test('judge: long statusless error ending with timeout is classified as timeout before capping', () => {
  const fakeKey = `sk-ant-${'F'.repeat(40)}`;
  const out = judgePreflight({
    plan: alphaPlan(),
    results: {
      'alpha-large': {
        ok: false,
        status: null,
        latencyMs: 30000,
        error: `${'x'.repeat(320)} timeout`,
      },
      'alpha-small': {
        ok: false,
        status: null,
        latencyMs: 30000,
        error: `key=${fakeKey} ${'y'.repeat(320)} timeout`,
      },
      'shared-rung': pass(),
    },
  });
  const { primary, rungs } = out.aliases[0];
  assert.equal(primary.outcome, 'timeout');
  assert.equal(primary.error.length, 300);
  assert.equal(rungs[0].outcome, 'timeout');
  assert.equal(rungs[0].error.length, 300);
  assert.match(rungs[0].error, /\[redacted:anthropic-key\]/);
  assert.doesNotMatch(JSON.stringify(out), /sk-ant-F/);
  assert.equal(out.aliases[0].verdict, 'fail');
  assert.equal(out.adoptable, false);
});

test('judge: malformed hand-built plans and non-plain results fail closed without throwing', () => {
  const badPlan = {
    ok: true,
    probes: [],
    targets: [
      null,
      { alias: 'alpha-large', rungs: [], static: [null] },
      { alias: 'alpha-large', rungs: 'bad', static: [] },
      { alias: 42, rungs: [], static: [] },
    ],
  };
  const out = judgePreflight({ plan: badPlan, results: { 'alpha-large': pass() } });
  assert.equal(out.adoptable, false);
  assert.equal(out.reason, 'invalid-plan');
  assert.deepEqual(
    out.aliases.map((a) => a.verdict),
    ['unknown', 'unknown', 'unknown', 'unknown'],
  );
  assert.equal(out.aliases[0].alias, null);
  assert.equal(out.aliases[3].alias, null);
  assert.deepEqual(out.summary, { pass: 0, degraded: 0, fail: 0, unknown: 4 });

  const nonPlainResults = judgePreflight({ plan: alphaPlan(), results: new Set() });
  assert.equal(nonPlainResults.adoptable, false);
  assert.equal(nonPlainResults.aliases[0].primary.outcome, 'not-probed');
  assert.equal(nonPlainResults.aliases[0].verdict, 'unknown');
});

test('judge: forged, mutated, uncovered, and over-budget ok:true plans fail closed', () => {
  const assertInvalid = (
    plan,
    results,
    expectedReason = 'invalid-plan',
    checkNotProbed = false,
  ) => {
    const out = judgePreflight({ plan, results });
    assert.equal(out.adoptable, false);
    assert.equal(out.reason, expectedReason);
    assert.equal(out.probeCost.completions, 0);
    for (const a of out.aliases) {
      assert.equal(a.verdict, 'unknown');
      if (checkNotProbed) assert.equal(a.primary.outcome, 'not-probed');
    }
  };

  // Exact repro: ok:true with empty probes and clean target.
  assertInvalid(
    { ok: true, probes: [], targets: [{ alias: 'alpha-large', rungs: [], static: [] }] },
    { 'alpha-large': pass() },
    'invalid-plan',
    true,
  );
  // Same object with probeCost added.
  assertInvalid(
    {
      ok: true,
      probes: [],
      targets: [{ alias: 'alpha-large', rungs: [], static: [] }],
      probeCost: { completions: 0, maxTokensEach: 1 },
    },
    { 'alpha-large': pass() },
  );
  // Primary in probes, required rung missing from probes.
  assertInvalid(
    {
      ok: true,
      probes: ['alpha-large'],
      targets: [{ alias: 'alpha-large', rungs: ['alpha-small'], static: [] }],
      probeCost: { completions: 1, maxTokensEach: 1 },
    },
    { 'alpha-large': pass(), 'alpha-small': pass() },
  );
  // Extra unplanned probe not required by targets.
  assertInvalid(
    {
      ok: true,
      probes: ['alpha-large', 'extra-model'],
      targets: [{ alias: 'alpha-large', rungs: [], static: [] }],
      probeCost: { completions: 2, maxTokensEach: 1 },
    },
    { 'alpha-large': pass(), 'extra-model': pass() },
  );
  // Valid plan mutated with mismatched probeCost.
  const basePlan = alphaPlan();
  const baseResults = {
    'alpha-large': pass(),
    'alpha-small': pass(),
    'shared-rung': pass(),
  };
  assertInvalid({ ...basePlan, probeCost: { completions: 2, maxTokensEach: 1 } }, baseResults);
  assertInvalid({ ...basePlan, probeCost: { completions: 3, maxTokensEach: 2 } }, baseResults);
  // Duplicate target aliases.
  assertInvalid(
    {
      ok: true,
      probes: ['alpha-large'],
      targets: [
        { alias: 'alpha-large', rungs: [], static: [] },
        { alias: 'alpha-large', rungs: [], static: [] },
      ],
      probeCost: { completions: 1, maxTokensEach: 1 },
    },
    { 'alpha-large': pass() },
  );
  // Duplicate rungs.
  assertInvalid(
    {
      ok: true,
      probes: ['alpha-large', 'alpha-small'],
      targets: [{ alias: 'alpha-large', rungs: ['alpha-small', 'alpha-small'], static: [] }],
      probeCost: { completions: 2, maxTokensEach: 1 },
    },
    { 'alpha-large': pass(), 'alpha-small': pass() },
  );
  // Self-referencing rung.
  assertInvalid(
    {
      ok: true,
      probes: ['alpha-large'],
      targets: [{ alias: 'alpha-large', rungs: ['alpha-large'], static: [] }],
      probeCost: { completions: 1, maxTokensEach: 1 },
    },
    { 'alpha-large': pass() },
  );
  // Unknown static problem name.
  assertInvalid(
    {
      ok: true,
      probes: [],
      targets: [
        {
          alias: 'alpha-large',
          rungs: [],
          static: [{ name: 'alpha-large', role: 'primary', problem: 'made-up' }],
        },
      ],
      probeCost: { completions: 0, maxTokensEach: 1 },
    },
    { 'alpha-large': pass() },
  );
  // chain-too-long on a rung.
  assertInvalid(
    {
      ok: true,
      probes: ['alpha-large', 'alpha-small'],
      targets: [
        {
          alias: 'alpha-large',
          rungs: ['alpha-small'],
          static: [{ name: 'alpha-small', role: 'rung', problem: 'chain-too-long' }],
        },
      ],
      probeCost: { completions: 2, maxTokensEach: 1 },
    },
    { 'alpha-large': pass(), 'alpha-small': pass() },
  );
  // Static problem referencing an unlisted rung.
  assertInvalid(
    {
      ok: true,
      probes: ['alpha-large'],
      targets: [
        {
          alias: 'alpha-large',
          rungs: [],
          static: [{ name: 'ghost-rung', role: 'rung', problem: 'missing-from-catalog' }],
        },
      ],
      probeCost: { completions: 1, maxTokensEach: 1 },
    },
    { 'alpha-large': pass() },
  );
  // Duplicate static problem entries.
  assertInvalid(
    {
      ok: true,
      probes: [],
      targets: [
        {
          alias: 'alpha-large',
          rungs: [],
          static: [
            { name: 'alpha-large', role: 'primary', problem: 'missing-from-catalog' },
            { name: 'alpha-large', role: 'primary', problem: 'missing-from-catalog' },
          ],
        },
      ],
      probeCost: { completions: 0, maxTokensEach: 1 },
    },
    { 'alpha-large': pass() },
  );
  // Name marked missing-from-catalog in one target and clean in another.
  assertInvalid(
    {
      ok: true,
      probes: ['alpha-large', 'alpha-small'],
      targets: [
        { alias: 'alpha-large', rungs: ['alpha-small'], static: [] },
        {
          alias: 'beta-large',
          rungs: ['alpha-small'],
          static: [
            { name: 'beta-large', role: 'primary', problem: 'missing-from-catalog' },
            { name: 'alpha-small', role: 'rung', problem: 'missing-from-catalog' },
          ],
        },
      ],
      probeCost: { completions: 2, maxTokensEach: 1 },
    },
    { 'alpha-large': pass(), 'alpha-small': pass() },
  );

  // Structurally valid plan exceeding default maxProbes (20).
  const manyModels = Array.from({ length: 21 }, (_, i) => `model-${i}`);
  const overBudgetPlan = planPreflight({
    catalog: manyModels,
    chains: new Map(),
    aliases: manyModels,
    maxProbes: 21,
  });
  assert.equal(overBudgetPlan.ok, true);
  assertInvalid(
    overBudgetPlan,
    new Map(manyModels.map((m) => [m, pass()])),
    'probe-budget-exceeded',
  );

  // Valid 4-probe plan judged with lower maxProbes.
  const fourPlan = planPreflight({ catalog: CATALOG, chains: CHAINS });
  const capped = judgePreflight({
    plan: fourPlan,
    results: new Map(fourPlan.probes.map((m) => [m, pass()])),
    maxProbes: 3,
  });
  assert.equal(capped.adoptable, false);
  assert.equal(capped.reason, 'probe-budget-exceeded');
  assert.equal(capped.probeCost.completions, 0);
  assert.ok(capped.aliases.every((a) => a.verdict === 'unknown'));

  // Invalid maxProbes values fail closed.
  for (const badMax of [0, -1, Number.NaN, '5']) {
    const out = judgePreflight({ plan: basePlan, results: baseResults, maxProbes: badMax });
    assert.equal(out.adoptable, false);
    assert.equal(out.reason, 'invalid-input');
  }

  // Legitimate all-static-problem plan with probes: [] is still valid and fails on static problem.
  const staticOnly = planPreflight({ catalog: CATALOG, chains: CHAINS, aliases: ['ghost-alias'] });
  const staticOut = judgePreflight({ plan: staticOnly, results: {} });
  assert.equal(staticOut.adoptable, false);
  assert.equal(staticOut.reason, undefined);
  assert.equal(staticOut.aliases[0].verdict, 'fail');
  assert.equal(staticOut.aliases[0].primary.outcome, 'static-problem');
});

test('judge: a missing result is unknown, never a pass', () => {
  const missingRung = judgePreflight({
    plan: alphaPlan(),
    results: new Map([
      ['alpha-large', pass()],
      ['alpha-small', pass()],
    ]),
  });
  assert.equal(missingRung.aliases[0].rungs[1].outcome, 'not-probed');
  assert.equal(missingRung.aliases[0].verdict, 'unknown');
  assert.equal(missingRung.adoptable, false);

  const nothing = judgePreflight({ plan: alphaPlan(), results: undefined });
  assert.equal(nothing.aliases[0].primary.outcome, 'not-probed');
  assert.deepEqual(nothing.summary, { pass: 0, degraded: 0, fail: 0, unknown: 1 });
  assert.equal(nothing.adoptable, false);

  // An inherited property is not a result, and a truthy `ok` is not a pass.
  const sneaky = judgePreflight({
    plan: planPreflight({ catalog: ['toString'], chains: new Map(), aliases: ['toString'] }),
    results: {},
  });
  assert.equal(sneaky.aliases[0].primary.outcome, 'not-probed');
  const truthy = judgePreflight({
    plan: alphaPlan(),
    results: { 'alpha-large': { ok: 'yes', status: 200 } },
  });
  assert.equal(truthy.aliases[0].primary.outcome, 'fail');
});

test('judge: a static problem is never adoptable, whatever the probes say', () => {
  const plan = planPreflight({
    catalog: CATALOG,
    chains: new Map([
      ['alpha-large', ['ghost-rung']],
      ['ghost-alias', ['alpha-small']],
    ]),
  });
  const out = judgePreflight({
    plan,
    results: {
      'alpha-large': pass(),
      'alpha-small': pass(),
      'ghost-rung': pass(),
      'ghost-alias': pass(),
    },
  });
  assert.equal(out.adoptable, false);
  assert.equal(out.aliases[0].verdict, 'degraded');
  assert.deepEqual(out.aliases[0].rungs[0], {
    name: 'ghost-rung',
    role: 'rung',
    ok: false,
    status: null,
    latencyMs: null,
    outcome: 'static-problem',
    error: 'missing-from-catalog',
  });
  assert.equal(out.aliases[1].verdict, 'fail');
  assert.equal(out.aliases[1].primary.outcome, 'static-problem');
});

test('judge: a chain too long to verify whole is unknown', () => {
  const rungs = Array.from({ length: 9 }, (_, i) => `rung-${i}`);
  const plan = planPreflight({
    catalog: ['alpha-large', ...rungs],
    chains: new Map([['alpha-large', rungs]]),
  });
  const out = judgePreflight({
    plan,
    results: new Map(plan.probes.map((name) => [name, pass()])),
  });
  assert.equal(out.aliases[0].primary.outcome, 'pass');
  assert.equal(out.aliases[0].verdict, 'unknown');
  assert.equal(out.adoptable, false);
});

test('judge: a refused or absent plan is not adoptable', () => {
  const plan = planPreflight({ catalog: CATALOG, chains: CHAINS, maxProbes: 1 });
  const out = judgePreflight({ plan, results: { 'alpha-large': pass() } });
  assert.deepEqual(out, {
    adoptable: false,
    aliases: [],
    summary: { pass: 0, degraded: 0, fail: 0, unknown: 0 },
    probeCost: { completions: 0, maxTokensEach: 1 },
    reason: 'probe-budget-exceeded',
  });
  assert.equal(judgePreflight().adoptable, false);
  assert.equal(judgePreflight().reason, 'plan-missing');
  // A hand-built plan that is not ok cannot be talked into a pass by its targets.
  const forged = judgePreflight({
    plan: { ok: false, targets: [{ alias: 'alpha-large', rungs: [], static: [] }] },
    results: { 'alpha-large': pass() },
  });
  assert.equal(forged.adoptable, false);
  assert.equal(forged.aliases[0].verdict, 'unknown');
});

test('judge: secret-shaped error text is redacted and capped', () => {
  const fakeKey = `sk-ant-${'F'.repeat(40)}`;
  const out = judgePreflight({
    plan: alphaPlan(),
    results: {
      'alpha-large': {
        ok: false,
        status: 401,
        latencyMs: 5,
        error: `invalid x-api-key ${fakeKey} ${'padding '.repeat(80)}`,
        headers: { authorization: `Bearer ${fakeKey}` },
        body: { raw: fakeKey },
      },
      'alpha-small': { ok: false, status: 500, latencyMs: 5, error: { nested: fakeKey } },
      'shared-rung': pass(),
    },
  });
  const { primary, rungs } = out.aliases[0];
  assert.match(primary.error, /\[redacted:anthropic-key\]/);
  assert.equal(primary.error.length, 300);
  assert.equal(rungs[0].error, 'upstream error');
  assert.doesNotMatch(JSON.stringify(out), /sk-ant-F/);
  assert.deepEqual(Object.keys(primary).sort(), [
    'error',
    'latencyMs',
    'name',
    'ok',
    'outcome',
    'role',
    'status',
  ]);
});

// --- run ---

test('run: probeOne is called once per planned model, at most 2 at a time', async () => {
  const plan = planPreflight({ catalog: CATALOG, chains: CHAINS });
  const calls = [];
  let inFlight = 0;
  let peak = 0;
  const results = await runPreflight({
    plan,
    probeOne: async (model) => {
      calls.push(model);
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      await new Promise((resolve) => setImmediate(resolve));
      inFlight -= 1;
      return pass();
    },
  });
  assert.deepEqual([...calls].sort(), plan.probes);
  assert.equal(peak, 2);
  assert.deepEqual([...results.keys()].sort(), plan.probes);
  assert.equal(judgePreflight({ plan, results }).adoptable, true);
});

test('run: a thrown error is unreachable and is never retried', async () => {
  const plan = alphaPlan();
  const calls = [];
  const results = await runPreflight({
    plan,
    probeOne: async (model) => {
      calls.push(model);
      if (model === 'alpha-small') throw new Error(`boom sk-ant-${'F'.repeat(40)}`);
      if (model === 'shared-rung') return null;
      return pass();
    },
    concurrency: 99,
  });
  assert.deepEqual([...calls].sort(), plan.probes);
  assert.deepEqual(results.get('alpha-small'), {
    ok: false,
    status: null,
    latencyMs: null,
    error: 'llm-proxy unreachable',
  });
  assert.equal(results.has('shared-rung'), false);
  const out = judgePreflight({ plan, results });
  assert.equal(out.aliases[0].rungs[0].outcome, 'unreachable');
  assert.equal(out.aliases[0].rungs[1].outcome, 'not-probed');
  assert.equal(out.aliases[0].verdict, 'degraded');
  assert.equal(out.adoptable, false);
});

test('run: concurrency is clamped to 1..4 and non-integer falls back to 2', async () => {
  const models = Array.from({ length: 6 }, (_, i) => `model-${i}`);
  const plan = planPreflight({ catalog: models, chains: new Map(), aliases: models });
  const measurePeak = async (concurrency) => {
    let inFlight = 0;
    let peak = 0;
    await runPreflight({
      plan,
      concurrency,
      probeOne: async () => {
        inFlight += 1;
        peak = Math.max(peak, inFlight);
        await new Promise((resolve) => setImmediate(resolve));
        inFlight -= 1;
        return pass();
      },
    });
    return peak;
  };
  assert.equal(await measurePeak(99), 4);
  assert.equal(await measurePeak(0), 1);
  assert.equal(await measurePeak(-1), 1);
  assert.equal(await measurePeak(2.5), 2);
  assert.equal(await measurePeak('fast'), 2);
});

test('run: probe answers are normalized to allowlisted fields and errors are redacted and capped', async () => {
  const plan = alphaPlan();
  const fakeKey = `sk-ant-${'F'.repeat(40)}`;
  const results = await runPreflight({
    plan,
    probeOne: async (model) => {
      if (model === 'alpha-large') {
        return {
          ok: true,
          status: 200,
          latencyMs: 12,
          error: `Bearer ${fakeKey}`,
          headers: { authorization: `Bearer ${fakeKey}` },
          body: { raw: fakeKey },
          usage: { totalTokens: 2 },
          extra: 'leak',
        };
      }
      if (model === 'alpha-small') {
        return {
          ok: false,
          status: 401,
          latencyMs: 5,
          error: `invalid x-api-key ${fakeKey} ${'padding '.repeat(80)}`,
          headers: { authorization: `Bearer ${fakeKey}` },
          body: { raw: fakeKey },
        };
      }
      return {
        ok: 'yes',
        status: '200',
        latencyMs: -5,
        error: { nested: fakeKey },
        headers: { cookie: fakeKey },
      };
    },
  });

  const primary = results.get('alpha-large');
  assert.deepEqual(Object.keys(primary).sort(), ['error', 'latencyMs', 'ok', 'status']);
  assert.deepEqual(primary, { ok: true, status: 200, latencyMs: 12, error: null });

  const firstRung = results.get('alpha-small');
  assert.deepEqual(Object.keys(firstRung).sort(), ['error', 'latencyMs', 'ok', 'status']);
  assert.equal(firstRung.ok, false);
  assert.equal(firstRung.status, 401);
  assert.equal(firstRung.latencyMs, 5);
  assert.match(firstRung.error, /\[redacted:anthropic-key\]/);
  assert.equal(firstRung.error.length, 300);

  assert.deepEqual(results.get('shared-rung'), {
    ok: false,
    status: null,
    latencyMs: null,
    error: 'upstream error',
  });

  const serialized = JSON.stringify(Object.fromEntries(results));
  assert.doesNotMatch(serialized, /sk-ant-F/);
  for (const forbidden of ['headers', 'body', 'usage', 'extra', 'nested']) {
    assert.equal(serialized.includes(forbidden), false);
  }

  // Null-prototype plain objects are normalized, and throwing getters become unreachable.
  const twoModelPlan = planPreflight({
    catalog: ['alpha-large', 'alpha-small'],
    chains: new Map([['alpha-large', ['alpha-small']]]),
    aliases: ['alpha-large'],
  });
  const edgeResults = await runPreflight({
    plan: twoModelPlan,
    probeOne: async (model) => {
      if (model === 'alpha-large') {
        return Object.assign(Object.create(null), {
          ok: true,
          status: 200,
          latencyMs: 0,
          headers: { x: 'drop' },
        });
      }
      return {
        get ok() {
          throw new Error(`secret ${fakeKey}`);
        },
      };
    },
  });
  assert.deepEqual(edgeResults.get('alpha-large'), {
    ok: true,
    status: 200,
    latencyMs: 0,
    error: null,
  });
  assert.deepEqual(edgeResults.get('alpha-small'), {
    ok: false,
    status: null,
    latencyMs: null,
    error: 'llm-proxy unreachable',
  });
  assert.doesNotMatch(JSON.stringify(Object.fromEntries(edgeResults)), /sk-ant-F/);
});

test('run -> judge: long statusless timeout error keeps timeout outcome after run normalization', async () => {
  const plan = alphaPlan();
  const fakeKey = `sk-ant-${'F'.repeat(40)}`;
  const results = await runPreflight({
    plan,
    probeOne: async (model) => {
      if (model === 'alpha-large') {
        return {
          ok: false,
          status: null,
          latencyMs: 30000,
          error: `${'x'.repeat(320)} timeout`,
          headers: { authorization: `Bearer ${fakeKey}` },
        };
      }
      if (model === 'alpha-small') {
        return {
          ok: false,
          status: null,
          latencyMs: 30000,
          error: `key=${fakeKey} ${'y'.repeat(320)} timeout`,
          body: { raw: fakeKey },
        };
      }
      return pass();
    },
  });

  const primary = results.get('alpha-large');
  const firstRung = results.get('alpha-small');
  assert.deepEqual(Object.keys(primary).sort(), ['error', 'latencyMs', 'ok', 'status']);
  assert.deepEqual(Object.keys(firstRung).sort(), ['error', 'latencyMs', 'ok', 'status']);
  assert.equal(primary.error.length, 300);
  assert.equal(firstRung.error.length, 300);
  assert.match(firstRung.error, /\[redacted:anthropic-key\]/);

  const serialized = JSON.stringify(Object.fromEntries(results));
  assert.doesNotMatch(serialized, /sk-ant-F/);

  for (const judgedResults of [results, JSON.parse(serialized)]) {
    const out = judgePreflight({ plan, results: judgedResults });
    assert.equal(out.aliases[0].primary.outcome, 'timeout');
    assert.equal(out.aliases[0].rungs[0].outcome, 'timeout');
    assert.equal(out.aliases[0].rungs[1].outcome, 'pass');
    assert.equal(out.aliases[0].verdict, 'fail');
    assert.equal(out.adoptable, false);
  }
});

test('run: non-plain object probe answers are dropped as not-probed', async () => {
  const plan = alphaPlan();
  const results = await runPreflight({
    plan,
    probeOne: async (model) => {
      if (model === 'alpha-small') return new Date();
      if (model === 'shared-rung') return new Error('not a mapping');
      return pass();
    },
  });
  assert.equal(results.has('alpha-small'), false);
  assert.equal(results.has('shared-rung'), false);
  const out = judgePreflight({ plan, results });
  assert.deepEqual(
    out.aliases[0].rungs.map((r) => r.outcome),
    ['not-probed', 'not-probed'],
  );
  assert.equal(out.aliases[0].verdict, 'unknown');
  assert.equal(out.adoptable, false);
});

test('run: a plan that is not ok probes nothing', async () => {
  let calls = 0;
  const probeOne = async () => {
    calls += 1;
    return pass();
  };
  const refused = planPreflight({ catalog: CATALOG, chains: CHAINS, maxProbes: 1 });
  assert.equal((await runPreflight({ plan: refused, probeOne })).size, 0);
  assert.equal((await runPreflight({ plan: null, probeOne })).size, 0);
  assert.equal(
    (await runPreflight({ plan: { ok: false, probes: ['alpha-large'] }, probeOne })).size,
    0,
  );
  assert.equal(calls, 0);
});

test('run: forged, mutated, and over-budget ok:true plans probe nothing', async () => {
  let calls = 0;
  const probeOne = async () => {
    calls += 1;
    return pass();
  };

  // Missing targets and probeCost.
  assert.equal(
    (await runPreflight({ plan: { ok: true, probes: ['alpha-large'] }, probeOne })).size,
    0,
  );

  // Extra probe appended (stale and bumped completions).
  const valid = alphaPlan();
  assert.equal(
    (
      await runPreflight({
        plan: { ...valid, probes: [...valid.probes, 'extra-model'] },
        probeOne,
      })
    ).size,
    0,
  );
  assert.equal(
    (
      await runPreflight({
        plan: {
          ...valid,
          probes: [...valid.probes, 'extra-model'],
          probeCost: { completions: valid.probes.length + 1, maxTokensEach: 1 },
        },
        probeOne,
      })
    ).size,
    0,
  );

  // Duplicate probe or mutated maxTokensEach.
  assert.equal(
    (
      await runPreflight({
        plan: {
          ...valid,
          probes: [...valid.probes, valid.probes[0]],
          probeCost: { completions: valid.probes.length + 1, maxTokensEach: 1 },
        },
        probeOne,
      })
    ).size,
    0,
  );
  assert.equal(
    (
      await runPreflight({
        plan: { ...valid, probeCost: { completions: valid.probes.length, maxTokensEach: 2 } },
        probeOne,
      })
    ).size,
    0,
  );

  // Structurally valid forged plan with 21 probes exceeding default maxProbes (20).
  const manyModels = Array.from({ length: 21 }, (_, i) => `model-${i}`);
  const overBudgetPlan = planPreflight({
    catalog: manyModels,
    chains: new Map(),
    aliases: manyModels,
    maxProbes: 21,
  });
  assert.equal((await runPreflight({ plan: overBudgetPlan, probeOne })).size, 0);

  // Valid 4-probe plan passed with lower maxProbes.
  const fourPlan = planPreflight({ catalog: CATALOG, chains: CHAINS });
  assert.equal((await runPreflight({ plan: fourPlan, probeOne, maxProbes: 3 })).size, 0);

  // Invalid maxProbes values.
  for (const badMax of [0, -1, 2.5, '5']) {
    assert.equal((await runPreflight({ plan: valid, probeOne, maxProbes: badMax })).size, 0);
  }
  assert.equal(calls, 0);
});

test('end to end: custom maxProbes above default works only when explicitly passed everywhere', async () => {
  const models = Array.from({ length: 22 }, (_, i) => `model-${i}`);
  const plan = planPreflight({
    catalog: models,
    chains: new Map(),
    aliases: models,
    maxProbes: 22,
  });
  assert.equal(plan.ok, true);
  assert.equal(plan.probes.length, 22);

  // Omitting maxProbes fails closed at the default 20.
  let defaultCalls = 0;
  const blocked = await runPreflight({
    plan,
    probeOne: async () => {
      defaultCalls += 1;
      return pass();
    },
  });
  assert.equal(blocked.size, 0);
  assert.equal(defaultCalls, 0);
  const blockedVerdict = judgePreflight({
    plan,
    results: new Map(models.map((m) => [m, pass()])),
  });
  assert.equal(blockedVerdict.adoptable, false);
  assert.equal(blockedVerdict.reason, 'probe-budget-exceeded');

  // Passing maxProbes: 22 to runPreflight and judgePreflight succeeds.
  const results = await runPreflight({
    plan,
    probeOne: async () => pass(),
    maxProbes: 22,
  });
  assert.equal(results.size, 22);
  const out = judgePreflight({ plan, results, maxProbes: 22 });
  assert.equal(out.adoptable, true);
  assert.deepEqual(out.summary, { pass: 22, degraded: 0, fail: 0, unknown: 0 });
});

test('end to end: parse, plan, run and judge a healthy catalog', async () => {
  const parsed = parseCatalogChains(CATALOG_YAML);
  const plan = planPreflight({ ...parsed, liveCatalog: CATALOG });
  const results = await runPreflight({ plan, probeOne: async () => pass(), concurrency: 1 });
  const out = judgePreflight({ plan, results });
  assert.equal(out.adoptable, true);
  assert.deepEqual(out.summary, { pass: 2, degraded: 0, fail: 0, unknown: 0 });
});
