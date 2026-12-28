// Cloud cost review unit CC3 (docs/plan/cloud-cost-review-plan.md 5 CC3, docs/prd/
// cloud-cost-review-prd.md F1, F14, F15, 6.1 `models` / `ledger_gap`, 6.3 Models, Q3, decision 9):
// the models section — Vertex spend by SKU tier and day with the long-context share, the pin scan
// over the key map's pin files through the repos proxy, and the LiteLLM ledger vs invoice gap with
// cause classes. The billing half replays the CC1 October fixture (Gemini Pro above-200k 6 USD/day,
// at-or-under 4, Flash 5: the LM-COST "60 percent of the Pro line is the above-200k tier"); the
// ledger half ships its own October fixture here (the plan's ledger / catalog / pins fixtures are
// this card's two-file scope): a flat catalog without the above-200k tier reproduces the report's
// two-thirds gap with cause `unpriced_tier`, and adding the tier to the catalog drops the cause and
// the gap. Placeholder identifiers only (PRD N2, N4): no real project, table ref, key or tenant
// content; the spend key below is a fixture value, never a secret.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { bqRows, GCP_COST_COLLECTORS, GcpCostAdapter } from '../src/cloud/gcp-cost.js';
import {
  CLOUD_COST_MODEL_COLUMNS,
  catalogFromModelInfo,
  catalogLookup,
  classifyVertexSku,
  createModelsCollectors,
  DEFAULT_LLM_SERVICE,
  gcpVertexTierSql,
  isReadOnlyVertexSql,
  LEDGER_GAP_CAUSES,
  ledgerGap,
  modelsFromSpendRows,
  parseCatalogYaml,
  parseKeyMap,
  primaryLedgerGapCause,
  readLedgerByModel,
  scanPins,
  scanPinText,
  tierBilledFor,
} from '../src/cloud/gcp-models.js';
import { CloudCostReport, validateCloudCostReport } from '../src/cloudcost.js';
import { SpendClient } from '../src/spend.js';

const NOW = Date.parse('2026-11-01T00:00:00Z');
const SINCE = Date.parse('2026-10-02T00:00:00Z');
const FIXTURE = JSON.parse(
  readFileSync(
    new URL('./fixtures/cloud-cost/2026-10/expected-spend.json', import.meta.url),
    'utf8',
  ),
);
const CLOSE = 0.01;
const DML_RE = /\b(INSERT|UPDATE|DELETE|MERGE|CREATE|DROP|TRUNCATE|ALTER|GRANT|REVOKE)\b/i;

const close = (a, b, tol = CLOSE) => Math.abs(a - b) <= tol;

// ---- the card's own fixtures (the plan's ledger / catalog / pins files, inlined) ----

// The LiteLLM catalog (llm/models.yaml shape): the Gemini Pro family priced flat — no above-200k
// tier (the PRD Q3 finding) — and a blended under-list Flash price.
const CATALOG_FLAT = `
models:
  - name: gemini-2.5-pro
    family: gemini-2.5-pro
    input_usd_per_million: 1.25
    output_usd_per_million: 10
  - name: gemini-2.5-flash
    family: gemini-2.5-flash
    input_usd_per_million: 0.12
    output_usd_per_million: 0.6
`;

// The same catalog with PRD decision 9 applied: the above-200k input tier priced.
const CATALOG_TIERED = `
models:
  - name: gemini-2.5-pro
    family: gemini-2.5-pro
    input_usd_per_million: 1.25
    output_usd_per_million: 10
    tiers:
      - id: input-above-200k
        input_usd_per_million: 2.5
        output_usd_per_million: 10
  - name: gemini-2.5-flash
    family: gemini-2.5-flash
    input_usd_per_million: 0.12
    output_usd_per_million: 0.6
`;

// The cost-review key map (PRD F14, the fleet's hub/cost-review-keymap.yaml): the pin files to scan.
const KEYMAP = `
pin_files:
  - repo: axle
    file: hub/values.yaml
  - repo: axle
    file: modules/open-webui/values.yaml
  - repo: axle
    file: hub/missing-values.yaml
`;

const HUB_VALUES = `
seats:
  review:
    model: litellm/gemini-2.5-pro
  main:
    model: litellm/default
routines:
  thread-follow:
    model: litellm/gemini-2.5-pro
`;

const OPENWEBUI_VALUES = `
models:
  - name: gemini-pro
    upstream: litellm/gemini-2.5-pro
  - name: flash
    upstream: litellm/gemini-2.5-flash
`;

// The LiteLLM spend-log window (October 2026, placeholder ids only): the long-context Gemini Pro
// turns (800k-token prompts, above the 200k step), the proxied Flash traffic (short prompts at or
// under the step, the catalog's blended price booking 0.024 a row), five Flash rows with no key or
// persona tags, and one preview model the catalog does not carry. The short-context Pro traffic is
// off-ledger (the direct pins), as found.
const day = (i) => `2026-10-${String(2 + (i % 28)).padStart(2, '0')}`;
const LEDGER_ROWS = [
  ...Array.from({ length: 90 }, (_, i) => ({
    request_id: `pro-${i}`,
    spend: 1,
    prompt_tokens: 800_000,
    completion_tokens: 0,
    startTime: `${day(i)}T12:00:00Z`,
    model: 'gemini-2.5-pro',
    user: 'hub',
    end_user: 'agent:main',
    request_tags: ['agent:main'],
    metadata: { user_api_key_alias: 'seat-review' },
  })),
  ...Array.from({ length: 2400 }, (_, i) => {
    const tagged = i >= 5;
    return {
      request_id: `flash-${i}`,
      spend: 0.024,
      prompt_tokens: 200_000,
      completion_tokens: 0,
      startTime: `${day(i)}T09:00:00Z`,
      model: 'gemini-2.5-flash',
      user: tagged ? 'hub' : '',
      end_user: tagged ? 'agent:sophia-marketing' : '',
      request_tags: tagged ? ['agent:sophia-marketing'] : [],
      metadata: tagged ? { user_api_key_alias: 'seat-chat' } : {},
    };
  }),
  {
    request_id: 'preview-1',
    spend: 2,
    prompt_tokens: 1_000_000,
    completion_tokens: 0,
    startTime: '2026-10-18T12:00:00Z',
    model: 'vertex/gemini-2.5-pro-preview',
    user: 'hub',
    end_user: 'agent:main',
    request_tags: ['agent:main'],
    metadata: { user_api_key_alias: 'seat-review' },
  },
];

const LEDGER_URL = 'http://llm-proxy.example';
const LEDGER_KEY = 'test-spend-key';

// The `vertex-by-tier` jobs.query answer, derived from the CC1 fixture: its Vertex AI rows reshaped
// to the SELECT's three columns, so the split replays the same October numbers.
function vertexResponse() {
  const fields = [
    { name: 'day', type: 'DATE' },
    { name: 'sku_group', type: 'STRING' },
    { name: 'cost_usd', type: 'NUMERIC' },
  ];
  const rows = FIXTURE.bigquery.spendByDay.rows
    .filter((r) => r.f[2].v === 'Vertex AI')
    .map((r) => ({ f: [{ v: r.f[0].v }, { v: r.f[3].v }, { v: r.f[5].v }] }));
  return { kind: 'bigquery#queryResponse', jobComplete: true, schema: { fields }, rows };
}

const BQ_LABELS = {
  'spend-by-day': 'spendByDay',
  'day-totals': 'dayTotals',
  'gke-by-namespace': 'gkeByNamespace',
  'other-lines': 'otherLines',
  'legacy-project': 'legacyProject',
};

/** One transport for a full build: BigQuery jobs.query by SQL label, the LiteLLM spend logs by URL. */
function transport(calls = [], { bqStatus = 200, ledgerStatus = 200 } = {}) {
  return async (url, init = {}) => {
    const u = String(url);
    calls.push({ url: u, method: init.method || 'GET', headers: init.headers || {} });
    if (u.startsWith(LEDGER_URL)) {
      if (ledgerStatus !== 200)
        return {
          ok: false,
          status: ledgerStatus,
          text: async () => JSON.stringify({ error: 'llm proxy down' }),
        };
      const pu = new URL(u);
      const page = Number(pu.searchParams.get('page')) || 1;
      const size = Number(pu.searchParams.get('page_size')) || 20;
      const body = {
        data: LEDGER_ROWS.slice((page - 1) * size, page * size),
        total: LEDGER_ROWS.length,
        page,
        page_size: size,
        total_pages: Math.ceil(LEDGER_ROWS.length / size),
      };
      return { ok: true, status: 200, text: async () => JSON.stringify(body) };
    }
    const body = init.body ? JSON.parse(init.body) : {};
    const label = /^-- axle-cloud-cost: ([a-z-]+)/.exec(String(body.query || ''))?.[1];
    if (bqStatus !== 200)
      return { ok: false, status: bqStatus, json: async () => ({ error: 'bigquery is down' }) };
    if (label === 'vertex-by-tier')
      return { ok: true, status: 200, json: async () => vertexResponse() };
    const key = BQ_LABELS[label];
    if (!key)
      return {
        ok: false,
        status: 500,
        json: async () => ({ error: `unexpected query label ${label}` }),
      };
    return { ok: true, status: 200, json: async () => FIXTURE.bigquery[key] };
  };
}

/** The repos proxy fake: `file()` answers text or refuses, in the proxy's own shapes. */
function fakeRepos(files, calls = []) {
  return {
    async file({ repo, path, ref }) {
      calls.push({ repo, path, ref });
      const text = files[`${repo}/${path}`];
      if (text === undefined) {
        const err = new Error('no such file at that ref');
        err.status = 404;
        throw err;
      }
      return { repo, path, ref, text, size: text.length, redactions: 0 };
    },
  };
}

/** A composed report over the CC1 fixture plus the CC3 collectors (flat catalog unless told otherwise). */
function rig({
  catalog = parseCatalogYaml(CATALOG_FLAT),
  bqStatus = 200,
  ledgerStatus = 200,
  ledgerKey = LEDGER_KEY,
  withPins = true,
  settings = FIXTURE.settings,
} = {}) {
  const calls = [];
  const reposCalls = [];
  const fetchImpl = transport(calls, { bqStatus, ledgerStatus });
  const ledger = new SpendClient({
    url: LEDGER_URL,
    key: ledgerKey,
    fetch: fetchImpl,
    now: () => NOW,
  });
  const repos = withPins
    ? fakeRepos(
        {
          'axle/hub/cost-review-keymap.yaml': KEYMAP,
          'axle/hub/values.yaml': HUB_VALUES,
          'axle/modules/open-webui/values.yaml': OPENWEBUI_VALUES,
        },
        reposCalls,
      )
    : null;
  const keyMap = withPins ? { repo: 'axle', path: 'hub/cost-review-keymap.yaml' } : null;
  const report = new CloudCostReport({
    adapter: new GcpCostAdapter({
      project: FIXTURE.settings.project,
      fetchImpl,
      tokenSource: async () => 'test-token',
    }),
    settings,
    collectors: [
      ...GCP_COST_COLLECTORS,
      ...createModelsCollectors({ repos, keyMap, ledger, catalog }),
    ],
    now: () => NOW,
  });
  return { calls, reposCalls, report };
}

// ---- SKU tier buckets ----

test('classifyVertexSku: the 200k step, input/output, embeddings and caching families', () => {
  assert.deepEqual(classifyVertexSku('Gemini 2.5 Pro Input (over 200k)'), {
    family: 'gemini-2.5-pro',
    sku_tier: 'input-above-200k',
  });
  assert.deepEqual(classifyVertexSku('Gemini 2.5 Pro Input (at or under 200k)'), {
    family: 'gemini-2.5-pro',
    sku_tier: 'input',
  });
  assert.deepEqual(classifyVertexSku('Gemini 2.5 Flash Input'), {
    family: 'gemini-2.5-flash',
    sku_tier: 'input',
  });
  assert.deepEqual(classifyVertexSku('Text Embedding 004'), {
    family: 'text-embedding-004',
    sku_tier: 'embedding',
  });
  assert.deepEqual(classifyVertexSku('Gemini 2.5 Pro Output'), {
    family: 'gemini-2.5-pro',
    sku_tier: 'output',
  });
  assert.deepEqual(classifyVertexSku('Gemini 2.5 Pro Context Caching'), {
    family: 'gemini-2.5-pro',
    sku_tier: 'context-caching',
  });
  assert.equal(classifyVertexSku(''), null);
  assert.equal(classifyVertexSku(null), null);
});

// ---- the models split (acceptance 1: the fixture rows) ----

test('modelsFromSpendRows: the CC1 fixture rows give by_family_sku, daily and the 60 percent long-context share', () => {
  const rows = bqRows(FIXTURE.bigquery.spendByDay);
  assert.ok(
    rows.some((r) => r.service === 'Kubernetes Engine'),
    'the fixture carries non-LLM rows to skip',
  );
  const out = modelsFromSpendRows(rows, { llmService: DEFAULT_LLM_SERVICE });
  // the LM-COST split: Pro 300 (180 above-200k + 120 at-or-under), Flash 150, each within 5 percent
  assert.deepEqual(out.by_family_sku, [
    { family: 'gemini-2.5-pro', sku_tier: 'input-above-200k', spend_30d_usd: 180, share_pct: 40 },
    { family: 'gemini-2.5-flash', sku_tier: 'input', spend_30d_usd: 150, share_pct: 33.33 },
    { family: 'gemini-2.5-pro', sku_tier: 'input', spend_30d_usd: 120, share_pct: 26.67 },
  ]);
  assert.equal(out.totals.invoice_usd, 450, 'only the LLM lines count, not the whole bill');
  assert.equal(out.totals.long_context_usd, 180);
  assert.equal(
    out.totals.long_context_share_pct,
    60,
    '60 percent of the Gemini Pro line is the above-200k input tier',
  );
  // daily: 30 days x 2 families, the Pro line 10 USD/day (6 above-200k + 4 at-or-under), Flash 5
  assert.equal(out.daily.length, 60);
  assert.ok(out.daily.every((d) => d.day >= '2026-10-02' && d.day <= '2026-10-31'));
  const proDay = out.daily.filter((d) => d.family === 'gemini-2.5-pro');
  const flashDay = out.daily.filter((d) => d.family === 'gemini-2.5-flash');
  assert.equal(proDay.length, 30);
  assert.ok(proDay.every((d) => close(d.cost_usd, 10)));
  assert.ok(flashDay.every((d) => close(d.cost_usd, 5)));
});

test('modelsFromSpendRows: embeddings land in their own family and tier; shares follow the total', () => {
  const rows = [
    ...bqRows(FIXTURE.bigquery.spendByDay),
    {
      day: '2026-10-02',
      service: 'Vertex AI',
      sku_group: 'Text Embedding 004',
      namespace: null,
      cost_usd: 30,
    },
  ];
  const out = modelsFromSpendRows(rows);
  assert.equal(out.totals.invoice_usd, 480);
  assert.deepEqual(
    out.by_family_sku.find((r) => r.family === 'text-embedding-004'),
    { family: 'text-embedding-004', sku_tier: 'embedding', spend_30d_usd: 30, share_pct: 6.25 },
  );
  assert.equal(out.by_family_sku.find((r) => r.sku_tier === 'input-above-200k').share_pct, 37.5);
  assert.equal(
    out.totals.long_context_share_pct,
    60,
    'the share is over the families that bill the tier, unchanged by embeddings',
  );
});

test('modelsFromSpendRows: a window with no LLM lines answers empty, not null shares', () => {
  const out = modelsFromSpendRows([
    {
      day: '2026-10-02',
      service: 'Kubernetes Engine',
      sku_group: 'Autopilot Pod CPU',
      cost_usd: 8.43,
    },
  ]);
  assert.deepEqual(out.by_family_sku, []);
  assert.deepEqual(out.daily, []);
  assert.equal(out.totals.invoice_usd, 0);
  assert.equal(out.totals.long_context_share_pct, null);
});

// ---- the catalog ----

test('parseCatalogYaml and catalogFromModelInfo: base prices, tiers, lookup and tier_billed', () => {
  const flat = parseCatalogYaml(CATALOG_FLAT);
  const tiered = parseCatalogYaml(CATALOG_TIERED);
  assert.equal(flat.models.length, 2);
  assert.deepEqual(flat.models[0], {
    name: 'gemini-2.5-pro',
    family: 'gemini-2.5-pro',
    base: { input: 1.25, output: 10 },
    tiers: {},
  });
  assert.deepEqual(tiered.models[0].tiers['input-above-200k'], { input: 2.5, output: 10 });
  assert.equal(catalogLookup(flat, 'gemini-2.5-flash')?.base.input, 0.12);
  assert.equal(catalogLookup(flat, 'no-such-model'), null);
  // tier_billed resolves from the catalog: flat without the tier, the tier when it is priced
  assert.equal(tierBilledFor(flat, 'litellm/gemini-2.5-pro'), 'input');
  assert.equal(tierBilledFor(tiered, 'litellm/gemini-2.5-pro'), 'input-above-200k');
  assert.equal(tierBilledFor(flat, 'litellm/gemini-2.5-flash'), 'input');
  assert.equal(
    tierBilledFor(flat, 'litellm/claude-fable-5'),
    null,
    'a model the catalog does not carry',
  );
  // llmproxy.models() output normalizes to the same shape (per-token x 1e6, one flat price)
  const fromInfo = catalogFromModelInfo({
    models: [
      { name: 'gemini-2.5-flash', costs: { inputPerToken: 0.0000003, outputPerToken: 0.0000025 } },
      { name: 'unpriced' },
    ],
  });
  assert.deepEqual(fromInfo.models[0], {
    name: 'gemini-2.5-flash',
    family: 'gemini-2.5-flash',
    base: { input: 0.3, output: 2.5 },
    tiers: {},
  });
  assert.equal(fromInfo.models[1].base.input, null);
  assert.equal(tierBilledFor(fromInfo, 'litellm/gemini-2.5-flash'), 'input');
  assert.throws(
    () => parseCatalogYaml('models: [oops'),
    (e) => e.status === 502,
  );
});

// ---- the pin scan (acceptance 3) ----

test('parseKeyMap and scanPinText: the key map lists the pin files; key paths come out of the YAML', () => {
  const map = parseKeyMap(KEYMAP);
  assert.deepEqual(map.pinFiles, [
    { repo: 'axle', file: 'hub/values.yaml' },
    { repo: 'axle', file: 'modules/open-webui/values.yaml' },
    { repo: 'axle', file: 'hub/missing-values.yaml' },
  ]);
  assert.deepEqual(parseKeyMap('nothing here'), { pinFiles: [] });
  const hub = scanPinText({ text: HUB_VALUES, repo: 'axle', file: 'hub/values.yaml' });
  assert.deepEqual(
    hub.map((p) => [p.key_path, p.model]),
    [
      ['seats.review.model', 'litellm/gemini-2.5-pro'],
      ['seats.main.model', 'litellm/default'],
      ['routines.thread-follow.model', 'litellm/gemini-2.5-pro'],
    ],
  );
  const openwebui = scanPinText({
    text: OPENWEBUI_VALUES,
    repo: 'axle',
    file: 'modules/open-webui/values.yaml',
  });
  assert.deepEqual(
    openwebui.map((p) => [p.key_path, p.model]),
    [
      ['models[0].upstream', 'litellm/gemini-2.5-pro'],
      ['models[1].upstream', 'litellm/gemini-2.5-flash'],
    ],
  );
  // a bare line with no parseable mapping still reports its pin, by line
  const loose = scanPinText({
    text: 'welcome to the docs\nuse litellm/gemini-2.5-pro directly',
    repo: 'axle',
    file: 'README.md',
  });
  assert.deepEqual(
    loose.map((p) => [p.key_path, p.model]),
    [['line 2', 'litellm/gemini-2.5-pro']],
  );
});

test('scanPins: every litellm/gemini-2.5-pro string with repo, file and key path; unreadable files are not_verified', async () => {
  const repos = fakeRepos({
    'axle/hub/values.yaml': HUB_VALUES,
    'axle/modules/open-webui/values.yaml': OPENWEBUI_VALUES,
  });
  const out = await scanPins({
    repos,
    ref: 'main',
    files: parseKeyMap(KEYMAP).pinFiles,
    catalog: parseCatalogYaml(CATALOG_TIERED),
  });
  assert.deepEqual(out.pins, [
    {
      repo: 'axle',
      file: 'hub/values.yaml',
      key_path: 'routines.thread-follow.model',
      model: 'litellm/gemini-2.5-pro',
      tier_billed: 'input-above-200k',
    },
    {
      repo: 'axle',
      file: 'hub/values.yaml',
      key_path: 'seats.main.model',
      model: 'litellm/default',
      tier_billed: null,
    },
    {
      repo: 'axle',
      file: 'hub/values.yaml',
      key_path: 'seats.review.model',
      model: 'litellm/gemini-2.5-pro',
      tier_billed: 'input-above-200k',
    },
    {
      repo: 'axle',
      file: 'modules/open-webui/values.yaml',
      key_path: 'models[0].upstream',
      model: 'litellm/gemini-2.5-pro',
      tier_billed: 'input-above-200k',
    },
    {
      repo: 'axle',
      file: 'modules/open-webui/values.yaml',
      key_path: 'models[1].upstream',
      model: 'litellm/gemini-2.5-flash',
      tier_billed: 'input',
    },
  ]);
  // the file the proxy cannot read is one not_verified row (F15), never a failed scan
  assert.equal(out.not_verified.length, 1);
  assert.equal(out.not_verified[0].what, 'pin scan axle/hub/missing-values.yaml');
  assert.match(out.not_verified[0].reason, /no such file/);
  // without a catalog the tier cannot resolve; the pin still lists
  const noCatalog = await scanPins({ repos, files: [{ repo: 'axle', file: 'hub/values.yaml' }] });
  assert.equal(noCatalog.pins[0].tier_billed, null);
  assert.deepEqual(noCatalog.not_verified, []);
});

// ---- the ledger read and the gap (acceptance 2 and 4) ----

async function ledgerRead() {
  const calls = [];
  const ledger = new SpendClient({
    url: LEDGER_URL,
    key: LEDGER_KEY,
    fetch: transport(calls),
    now: () => NOW,
  });
  const read = await readLedgerByModel(ledger, { sinceMs: SINCE, untilMs: NOW });
  return { read, calls };
}

test('readLedgerByModel: every page walked once, rows folded per model x tier, untagged spend named', async () => {
  const { read, calls } = await ledgerRead();
  assert.equal(read.rowsInWindow, 2491);
  assert.equal(read.pages, Math.ceil(2491 / 20));
  assert.equal(read.truncated, false);
  const pro = read.models.find((m) => m.model === 'gemini-2.5-pro');
  assert.equal(pro.tier, 'input-above-200k', '800k-token prompts bill in the above-200k tier');
  assert.equal(pro.prompt_tokens, 72_000_000);
  assert.equal(pro.recorded_usd, 90, 'the flat catalog books 72M tokens at 1.25/M');
  assert.equal(pro.untagged_usd, 0);
  const flash = read.models.find((m) => m.model === 'gemini-2.5-flash');
  assert.equal(flash.tier, 'input', 'the Flash prompts sit at the step, not above it');
  assert.equal(flash.prompt_tokens, 480_000_000);
  assert.equal(flash.recorded_usd, 57.6);
  assert.equal(
    flash.untagged_usd,
    0.12,
    'five 0.024 rows carry no key alias, persona, job or human tag',
  );
  const preview = read.models.find((m) => m.model === 'vertex/gemini-2.5-pro-preview');
  assert.equal(preview.recorded_usd, 2);
  // read-only: GETs on the spend-log path, the bearer key in the header, never in the URL
  assert.equal(calls.length, read.pages);
  for (const c of calls) {
    assert.equal(c.method, 'GET');
    assert.ok(c.url.startsWith(`${LEDGER_URL}/spend/logs/ui?`));
    assert.doesNotMatch(c.url, /test-spend-key/);
    assert.equal(c.headers.authorization, `Bearer ${LEDGER_KEY}`);
  }
});

test('ledger gap: the flat catalog reproduces the two-thirds gap with cause unpriced_tier naming the family', async () => {
  const { read } = await ledgerRead();
  const invoice = modelsFromSpendRows(bqRows(FIXTURE.bigquery.spendByDay));
  const gap = ledgerGap({ invoice, ledger: read, catalog: parseCatalogYaml(CATALOG_FLAT) });
  assert.equal(gap.window_days, 30);
  assert.equal(gap.invoice_usd, 450);
  assert.ok(
    close(gap.ledger_usd, 149.6),
    `ledger ${gap.ledger_usd} is about a third of the invoice`,
  );
  assert.ok(close(gap.gap_usd, 300.4));
  assert.ok(gap.gap_pct >= 65 && gap.gap_pct <= 70, `gap_pct ${gap.gap_pct} is about two thirds`);
  // cause classes: the tier the catalog does not price, the model it does not carry, the untagged key
  assert.deepEqual(
    [...new Set(gap.causes.map((c) => c.kind))].sort(),
    [...LEDGER_GAP_CAUSES].sort(),
    'every cause class appears on the fixture',
  );
  const tier = gap.causes.find((c) => c.kind === 'unpriced_tier');
  assert.equal(tier.model, 'gemini-2.5-pro', 'the cause names the family');
  assert.ok(
    close(tier.amount_usd, 90),
    `the missing tier explains ${tier.amount_usd}: the 180 USD tier line minus the 90 USD booked flat`,
  );
  assert.match(tier.detail, /input-above-200k/);
  const model = gap.causes.find((c) => c.kind === 'unpriced_model');
  assert.equal(model.model, 'vertex/gemini-2.5-pro-preview');
  assert.ok(close(model.amount_usd, 2));
  const untagged = gap.causes.find((c) => c.kind === 'untagged_key');
  assert.ok(close(untagged.amount_usd, 0.12));
  const unknown = gap.causes.find((c) => c.kind === 'unknown');
  assert.ok(
    close(unknown.amount_usd, 210.4),
    'the residual: off-ledger direct calls and the under-list Flash blend',
  );
  assert.equal(primaryLedgerGapCause(gap), 'unpriced_tier:gemini-2.5-pro');
  // the causes explain the gap: the tier amount plus the residual
  assert.ok(close(tier.amount_usd + Math.abs(unknown.amount_usd), gap.gap_usd));
});

test('ledger gap: adding the above-200k tier to the fixture catalog drops the cause and the gap', async () => {
  const { read } = await ledgerRead();
  const invoice = modelsFromSpendRows(bqRows(FIXTURE.bigquery.spendByDay));
  const flat = ledgerGap({ invoice, ledger: read, catalog: parseCatalogYaml(CATALOG_FLAT) });
  const tiered = ledgerGap({ invoice, ledger: read, catalog: parseCatalogYaml(CATALOG_TIERED) });
  assert.equal(
    tiered.causes.some((c) => c.kind === 'unpriced_tier'),
    false,
    'the cause is gone',
  );
  assert.ok(
    close(tiered.ledger_usd, 239.6),
    'the ledger now books the long prompts at the tier price',
  );
  assert.ok(close(tiered.gap_usd, 210.4));
  assert.ok(tiered.gap_usd < flat.gap_usd && tiered.gap_pct < flat.gap_pct, 'the gap dropped');
  assert.equal(
    primaryLedgerGapCause(tiered),
    'unpriced_model:vertex/gemini-2.5-pro-preview',
    'the tier fixed, the next named cause is the unpriced preview model',
  );
  assert.ok(
    tiered.causes.some((c) => c.kind === 'unpriced_model') &&
      tiered.causes.some((c) => c.kind === 'untagged_key'),
    'the ledger-side causes persist',
  );
});

test('ledger gap: an empty ledger is a full gap with no named cause; no invoice is a null share', () => {
  const invoice = modelsFromSpendRows(bqRows(FIXTURE.bigquery.spendByDay));
  const empty = ledgerGap({
    invoice,
    ledger: { models: [] },
    catalog: parseCatalogYaml(CATALOG_TIERED),
  });
  assert.equal(empty.ledger_usd, 0);
  assert.ok(close(empty.gap_usd, 450));
  assert.equal(empty.causes.length, 1);
  assert.equal(empty.causes[0].kind, 'unknown');
  const noInvoice = ledgerGap({
    invoice: modelsFromSpendRows([]),
    ledger: { models: [] },
    catalog: parseCatalogYaml(CATALOG_TIERED),
  });
  assert.equal(noInvoice.gap_pct, null);
  assert.equal(primaryLedgerGapCause(noInvoice), null);
});

// ---- the composed report (the CC1 fixture + the CC3 collectors) ----

test('composed: the collectors fill models, ledger_gap and the summary patch on the CC1 fixture replay', async () => {
  const { report } = rig();
  const out = await report.read('30d');
  assert.deepEqual(validateCloudCostReport(out).errors, []);
  assert.deepEqual(out.unavailable, {});
  // models: the split, the daily series and the pin scan through the repos proxy
  assert.deepEqual(
    out.models.by_family_sku.map((r) => [r.family, r.sku_tier, r.spend_30d_usd]),
    [
      ['gemini-2.5-pro', 'input-above-200k', 180],
      ['gemini-2.5-flash', 'input', 150],
      ['gemini-2.5-pro', 'input', 120],
    ],
  );
  assert.equal(out.models.daily.length, 60);
  assert.equal(out.models.pins.length, 5);
  assert.equal(out.models.pins.filter((p) => p.model === 'litellm/gemini-2.5-pro').length, 3);
  assert.ok(
    out.models.pins
      .filter((p) => p.model === 'litellm/gemini-2.5-pro')
      .every((p) => p.tier_billed === 'input'),
    'the flat fixture catalog resolves the family pins to the flat tier',
  );
  assert.equal(
    out.models.pins.find((p) => p.model === 'litellm/default').tier_billed,
    null,
    'an alias the catalog does not carry resolves no tier',
  );
  // summary patch: the long-context share and the gap columns (CC1 leaves them null)
  assert.equal(out.summary.llm_long_context_share_pct, 60);
  assert.ok(close(out.summary.ledger_gap_usd, 300.4));
  assert.ok(out.summary.ledger_gap_pct >= 65 && out.summary.ledger_gap_pct <= 70);
  assert.equal(out.summary.ledger_gap_cause, 'unpriced_tier:gemini-2.5-pro');
  // ledger_gap section: same numbers as the pure functions
  assert.ok(close(out.ledger_gap.ledger_usd, 149.6));
  assert.equal(out.ledger_gap.invoice_usd, 450);
  assert.equal(
    out.ledger_gap.causes.find((c) => c.kind === 'unpriced_tier')?.model,
    'gemini-2.5-pro',
  );
});

test('composed: shape=rows gains the model row kind, closed columns, pins_count per family', async () => {
  const { report } = rig();
  const out = await report.read('30d');
  const rows = report.rows(out);
  assert.deepEqual([...new Set(rows.map((r) => r.row_kind))], ['spend', 'summary', 'model']);
  const model = rows.filter((r) => r.row_kind === 'model');
  assert.equal(model.length, 63, '3 family x SKU tier rows plus 60 daily rows');
  for (const r of model)
    assert.deepEqual(Object.keys(r), [
      'row_kind',
      'provider',
      'snapshot_at',
      ...CLOUD_COST_MODEL_COLUMNS,
    ]);
  const proTier = model.find(
    (r) => r.family === 'gemini-2.5-pro' && r.sku_tier === 'input-above-200k',
  );
  assert.deepEqual(proTier, {
    row_kind: 'model',
    provider: 'gcp',
    snapshot_at: out.source.generated_at,
    family: 'gemini-2.5-pro',
    sku_tier: 'input-above-200k',
    day: null,
    spend_usd: 180,
    share_pct: 40,
    pins_count: 3,
  });
  const daily = model.find((r) => r.day === '2026-10-04' && r.family === 'gemini-2.5-pro');
  assert.equal(daily.spend_usd, 10);
  assert.equal(daily.pins_count, null);
  for (const r of rows)
    for (const v of Object.values(r))
      assert.ok(
        v === null || ['string', 'number', 'boolean'].includes(typeof v),
        'scalar columns only',
      );
});

test('composed: the tiered catalog drops the unpriced_tier cause end to end', async () => {
  const { report } = rig({ catalog: parseCatalogYaml(CATALOG_TIERED) });
  const out = await report.read('30d');
  assert.equal(
    out.models.pins.find((p) => p.model === 'litellm/gemini-2.5-pro').tier_billed,
    'input-above-200k',
  );
  assert.equal(
    out.ledger_gap.causes.some((c) => c.kind === 'unpriced_tier'),
    false,
  );
  assert.ok(close(out.ledger_gap.gap_usd, 210.4));
  assert.equal(out.summary.ledger_gap_cause, 'unpriced_model:vertex/gemini-2.5-pro-preview');
  assert.equal(out.summary.llm_long_context_share_pct, 60);
});

test('composed: no repos proxy and no key map means pins [] and the section still answers', async () => {
  const { report } = rig({ withPins: false });
  const out = await report.read('30d');
  assert.deepEqual(out.models.pins, []);
  assert.equal(out.models.by_family_sku.length, 3);
  assert.ok(close(out.summary.ledger_gap_usd, 300.4));
});

// ---- read-only by construction (PRD F2, N1) ----

test('negative: a full build makes no mutating request — one more SELECT, spend logs and repos reads only', async () => {
  const { calls, reposCalls, report } = rig();
  const out = await report.read('30d');
  assert.ok(out.models.by_family_sku.length > 0, 'the build really ran');
  const bq = calls.filter((c) => c.url.startsWith('https://bigquery.googleapis.com/'));
  const ledger = calls.filter((c) => c.url.startsWith(LEDGER_URL));
  assert.equal(calls.length, bq.length + ledger.length, 'no other endpoint is called');
  assert.equal(bq.length, 6, 'the five CC1 SELECTs plus vertex-by-tier');
  assert.ok(
    bq.every(
      (c) =>
        c.method === 'POST' &&
        c.url ===
          'https://bigquery.googleapis.com/bigquery/v2/projects/example-hub-project/queries',
    ),
    'jobs.query is the only BigQuery verb',
  );
  assert.ok(ledger.every((c) => c.method === 'GET'));
  assert.deepEqual(
    reposCalls.map((r) => `${r.repo}/${r.path}`),
    [
      'axle/hub/cost-review-keymap.yaml',
      'axle/hub/values.yaml',
      'axle/modules/open-webui/values.yaml',
      'axle/hub/missing-values.yaml',
    ],
    'the key map and its pin files, through the repos proxy',
  );
  // the statement this module can build is a plain SELECT over a validated ref
  const sql = gcpVertexTierSql(FIXTURE.settings.exportTableRefs[0]);
  assert.ok(isReadOnlyVertexSql(sql));
  assert.match(sql.replace(/^--[^\n]*\n/, ''), /^SELECT\b/i);
  assert.doesNotMatch(sql, DML_RE);
  assert.match(sql, /@since|@until|@llm_service/);
  assert.throws(() => gcpVertexTierSql('p.d.t`; DELETE FROM x'), /table ref/);
  assert.throws(() => gcpVertexTierSql(''), /table ref/);
});

// ---- degradation (PRD F1, F4: reasons, never crashes) ----

test('a missing ledger key is unavailable.ledger; the models section still answers', async () => {
  const { report } = rig({ ledgerKey: '' });
  const out = await report.read('30d');
  assert.match(out.unavailable.ledger, /LITELLM_SPEND_KEY/);
  assert.equal(out.ledger_gap, null);
  assert.equal(out.models.by_family_sku.length, 3);
  assert.equal(out.summary.ledger_gap_usd, null);
  assert.equal(out.summary.llm_long_context_share_pct, 60);
  assert.deepEqual(validateCloudCostReport(out).errors, []);
});

test('a failed ledger read is unavailable.ledger with the reason; the models section still answers', async () => {
  const { report } = rig({ ledgerStatus: 500 });
  const out = await report.read('30d');
  assert.match(out.unavailable.ledger, /spend logs/);
  assert.equal(out.ledger_gap, null);
  assert.equal(out.models.pins.length, 5);
  assert.deepEqual(validateCloudCostReport(out).errors, []);
});

test('a failed billing read degrades models and the ledger gap together, never a 500', async () => {
  const { report } = rig({ bqStatus: 500 });
  const out = await report.read('30d');
  assert.match(out.unavailable.billingExport, /jobs\.query/);
  assert.match(out.unavailable.models, /vertex tier detail/);
  assert.match(out.unavailable.ledger, /invoice LLM lines/);
  assert.equal(out.models, null);
  assert.equal(out.ledger_gap, null);
  assert.equal(out.summary, null);
  assert.deepEqual(validateCloudCostReport(out).errors, []);
});

test('absent export settings: the CC3 collectors add their reasons to the CC1 ones and the report stays valid', async () => {
  const { calls, report } = rig({ settings: {} });
  const out = await report.read('30d');
  assert.deepEqual(Object.keys(out.unavailable).sort(), ['billingExport', 'ledger', 'models']);
  assert.match(out.unavailable.models, /GCP_BILLING_EXPORT_TABLE_REFS/);
  assert.match(out.unavailable.ledger, /invoice LLM lines/);
  assert.equal(out.models, null);
  assert.equal(calls.length, 0, 'no request is built without settings');
  assert.deepEqual(validateCloudCostReport(out).errors, []);
});

test('the collector pair is registry-shaped and the model row kind registers once', () => {
  const [models, ledger] = createModelsCollectors({});
  assert.equal(models.key, 'models');
  assert.equal(typeof models.run, 'function');
  assert.equal(ledger.key, 'ledger');
  assert.equal(typeof ledger.run, 'function');
  // idempotent: a second factory call does not double-register the row kind (the cloudcost.js
  // registry throws on duplicates, so this pins the guard)
  assert.doesNotThrow(() => createModelsCollectors({}));
});
