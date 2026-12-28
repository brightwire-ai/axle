// Cloud cost review unit CC3 (docs/plan/cloud-cost-review-plan.md 5 CC3, docs/prd/
// cloud-cost-review-prd.md F1, 6.1 `models` and `ledger_gap`, 6.2 query 3, 6.3 Models, Q3, decision 9):
// the models section of `cloud-cost-report.v1`. Three sources, all reads:
//
//   by_family_sku / daily  Vertex spend bucketed into SKU tiers (the above-200k input step included)
//                          and by family and day, with the long-context share — from the billing
//                          export rows CC1 already produces (`modelsFromSpendRows` takes CC1's spend
//                          rows or the narrower `vertex-by-tier` SELECT the models collector runs
//                          through the same `jobs.query` adapter, the join point gcp-cost.js names).
//   pins                   the key map's pin files, read through the existing repos proxy, scanned for
//                          `litellm/<model>` strings with repo, file and key path; `tier_billed`
//                          resolves from the LiteLLM catalog (llm/models.yaml, or llmproxy.models()
//                          through `catalogFromModelInfo`).
//   ledger_gap             the existing LiteLLM spend-log read (src/spend.js SpendClient, unchanged)
//                          re-priced through the catalog and set against the invoice LLM lines, with
//                          cause classes: `unpriced_tier` (the catalog lacks a tier the invoice bills —
//                          the missing above-200k price, PRD decision 9), `unpriced_model`,
//                          `untagged_key`, `unknown` (off-ledger calls and under-list blends).
//
// The re-pricing is the point of the gap (PRD Q3): LiteLLM books tokens at the catalog price, so a
// catalog without the above-200k tier under-records exactly the long-context spend the invoice bills;
// adding the tier to the catalog lifts the ledger value and drops both the cause and the gap. Ledger
// pages are folded into per model x tier token aggregates and dropped (the CTRL-OOM discipline of
// spend.js); prompts are never read.
//
// Collector wiring: `createModelsCollectors({ repos, keyMap, ref, ledger, catalog })` returns the
// `models` and `ledger` collectors in registry shape for `CloudCostReport`'s collector list (they run
// in order; the ledger collector reads the invoice totals the models collector just computed). It also
// registers the `model` row kind (plan 4.8) through cloudcost.js's `registerCloudCostRowKind` point.
// Registration is deferred to that factory, not the module top level, so a later wiring unit can
// import this module from cloudcost.js without a partially initialized cycle. cloudcost.js, gcp-cost.js
// and spend.js are CC1's files and are not edited here (plan CC3's `cloudcost.js` edit is the wiring
// unit's). Read-only by construction: one fixed SELECT through `jobs.query`, GETs through the SpendClient
// and the repos proxy, nothing else (PRD F2, N1; the negative test pins it). No secret, key or token
// value reaches a section, a reason or a log line (spend.js's rule, kept).

import { registerCloudCostRowKind } from '../cloudcost.js';
import { pickColumns } from '../fleetread.js';
import { HttpError } from '../http.js';
import { humanOfRow, jobOfRow, keyAliasOfRow, normaliseRow, personaOfRow } from '../spend.js';
import { bqRows } from './gcp-cost.js';

/** The billing-export service description that carries the LLM lines (a setting, `llmService`). */
export const DEFAULT_LLM_SERVICE = 'Vertex AI';
/** The long-context price step: prompts above this many tokens bill in the `input-above-200k` tier. */
export const LONG_CONTEXT_TOKEN_STEP = 200_000;
/** Cause classes of `ledger_gap.causes` (PRD 6.1). */
export const LEDGER_GAP_CAUSES = Object.freeze([
  'unpriced_tier',
  'unpriced_model',
  'untagged_key',
  'unknown',
]);

const TABLE_REF_RE = /^[A-Za-z0-9_.-]{3,200}$/;
const PIN_RE = /litellm\/([A-Za-z0-9][A-Za-z0-9._:-]{0,120})/g;
const DML_RE = /\b(INSERT|UPDATE|DELETE|MERGE|CREATE|DROP|TRUNCATE|ALTER|GRANT|REVOKE)\b/i;

const round2 = (n) => Math.round(Number(n) * 100) / 100;
const num = (v) => {
  const n = typeof v === 'number' ? v : Number(v);
  return Number.isFinite(n) && n >= 0 ? n : null;
};
const pinModelName = (model) => String(model || '').replace(/^litellm\//, '');

// ---------------------------------------------------------------------------
// SKU tier buckets

/**
 * One billing-export SKU description -> `{ family, sku_tier }`, or null when it is not a description
 * at all. Family is the SKU words minus the tier qualifiers (the 200k parenthetical, Input, Output,
 * Context Caching, Batch), slugified to the catalog's model naming (`Gemini 2.5 Pro Input (over 200k)`
 * -> `gemini-2.5-pro` / `input-above-200k`). Embeddings keep their family (`text-embedding-004`).
 */
export function classifyVertexSku(skuGroup) {
  const desc = String(skuGroup || '').trim();
  if (!desc) return null;
  const over = /(?:over|above)\s*200\s*k/i.test(desc);
  let sku_tier = 'other';
  if (/\binput\b/i.test(desc)) sku_tier = over ? 'input-above-200k' : 'input';
  else if (/\boutput\b/i.test(desc)) sku_tier = over ? 'output-above-200k' : 'output';
  else if (/embedding/i.test(desc)) sku_tier = 'embedding';
  else if (/caching/i.test(desc)) sku_tier = 'context-caching';
  else if (/\bbatch\b/i.test(desc)) sku_tier = 'batch';
  const family = desc
    .replace(/\([^)]*\)/g, ' ')
    .replace(/\b(input|output|context caching|batch)\b/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9.]+/g, '-')
    .replace(/^[-.]+|[-.]+$/g, '');
  return family ? { family, sku_tier } : null;
}

/**
 * The fixed Vertex-by-tier SELECT (PRD 6.2 query 3): day x SKU description x cost over the window,
 * one LLM service, parameterized. A plain SELECT over a validated table ref, the only statement this
 * module can build, so no DML is possible (the negative test walks it).
 */
export function gcpVertexTierSql(tableRef) {
  const ref = String(tableRef || '');
  if (!TABLE_REF_RE.test(ref) || ref.includes('`'))
    throw new Error(`billing export table ref is not a plain dataset.table name: ${ref}`);
  return `-- axle-cloud-cost: vertex-by-tier
SELECT
  DATE(usage_start_time) AS day,
  sku.description AS sku_group,
  SUM(cost) + COALESCE(SUM((SELECT SUM(c.amount) FROM UNNEST(credits) AS c)), 0) AS cost_usd
FROM \`${ref}\`
WHERE usage_start_time >= @since AND usage_start_time < @until
  AND service.description = @llm_service
GROUP BY day, sku_group
ORDER BY day ASC, cost_usd DESC`;
}

const scalarParam = (name, type, value) => ({
  name,
  parameterType: { type },
  parameterValue: { value: String(value) },
});

/**
 * Billing-export spend rows -> the `models` split (PRD 6.1): `by_family_sku` (30-day totals and share
 * of the LLM lines), `daily` (day x family) and `totals` (the invoice LLM total and the long-context
 * share the summary patch carries — above-200k input spend over the families that bill that tier, the
 * LM-COST "60 percent of the Gemini Pro line"). Rows carry `service` when they come from CC1's spend
 * section (non-LLM services are skipped) or no `service` at all when they come from the
 * `vertex-by-tier` SELECT.
 */
export function modelsFromSpendRows(rows, { llmService = DEFAULT_LLM_SERVICE } = {}) {
  const svcRe = llmService instanceof RegExp ? llmService : new RegExp(String(llmService), 'i');
  const byFamilySku = new Map();
  const byDayFamily = new Map();
  const byFamily = new Map();
  for (const r of rows || []) {
    if (r.service !== undefined && r.service !== null && !svcRe.test(String(r.service))) continue;
    const cls = classifyVertexSku(r.sku_group);
    if (!cls) continue;
    const usd = Number(r.cost_usd) || 0;
    const fk = `${cls.family}\u0001${cls.sku_tier}`;
    byFamilySku.set(fk, (byFamilySku.get(fk) || 0) + usd);
    byFamily.set(cls.family, (byFamily.get(cls.family) || 0) + usd);
    const day = String(r.day || '');
    if (day) {
      const dk = `${day}\u0001${cls.family}`;
      byDayFamily.set(dk, (byDayFamily.get(dk) || 0) + usd);
    }
  }
  const invoiceUsd = round2([...byFamilySku.values()].reduce((s, v) => s + v, 0));
  const by_family_sku = [...byFamilySku.entries()]
    .map(([k, usd]) => {
      const [family, sku_tier] = k.split('\u0001');
      return {
        family,
        sku_tier,
        spend_30d_usd: round2(usd),
        share_pct: invoiceUsd > 0 ? round2((usd / invoiceUsd) * 100) : null,
      };
    })
    .sort(
      (a, b) =>
        b.spend_30d_usd - a.spend_30d_usd ||
        a.family.localeCompare(b.family) ||
        a.sku_tier.localeCompare(b.sku_tier),
    );
  const daily = [...byDayFamily.entries()]
    .map(([k, usd]) => {
      const [day, family] = k.split('\u0001');
      return { day, family, cost_usd: round2(usd) };
    })
    .sort((a, b) => a.day.localeCompare(b.day) || a.family.localeCompare(b.family));
  // Long-context share: the above-200k input tier over the families that bill it (PRD 6.3 Models).
  const longContextUsd = round2(
    by_family_sku
      .filter((r) => r.sku_tier === 'input-above-200k')
      .reduce((s, r) => s + r.spend_30d_usd, 0),
  );
  const premiumFamilies = new Set(
    by_family_sku
      .filter((r) => r.sku_tier === 'input-above-200k' && r.spend_30d_usd > 0)
      .map((r) => r.family),
  );
  const premiumUsd = round2([...premiumFamilies].reduce((s, f) => s + (byFamily.get(f) || 0), 0));
  return {
    by_family_sku,
    daily,
    totals: {
      invoice_usd: invoiceUsd,
      long_context_usd: longContextUsd,
      long_context_share_pct: premiumUsd > 0 ? round2((longContextUsd / premiumUsd) * 100) : null,
      families: [...byFamily.entries()]
        .map(([family, usd]) => ({ family, spend_30d_usd: round2(usd) }))
        .sort((a, b) => b.spend_30d_usd - a.spend_30d_usd),
    },
  };
}

// ---------------------------------------------------------------------------
// The LiteLLM catalog (llm/models.yaml, or llmproxy.models() through catalogFromModelInfo)

// The catalog and the key map are a fixed, small block-style YAML subset (nested mappings, lists of
// flat mappings, scalar leaves). It is parsed here rather than through the `yaml` package so the
// module carries no dependency at all (the model-tiers.js precedent: a file that must load anywhere
// parses its own subset). Flow style (`[` / `{`) is refused, not guessed at.
function parseScalar(v) {
  const s = String(v).trim();
  if (s.startsWith('[') || s.startsWith('{')) throw new Error('flow-style YAML is not supported');
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'")))
    return s.slice(1, -1);
  if (s === '' || s === 'null' || s === '~') return null;
  if (s === 'true') return true;
  if (s === 'false') return false;
  const n = Number(s);
  return Number.isFinite(n) && /^-?[\d.]+(e-?\d+)?$/i.test(s) ? n : s;
}

function parseYamlSubset(text) {
  const lines = [];
  String(text || '')
    .split('\n')
    .forEach((raw, i) => {
      const line = raw.replace(/\r$/, '');
      if (!line.trim() || /^\s*#/.test(line) || /^\s*(---|\.\.\.)\s*$/.test(line)) return;
      lines.push({ indent: line.length - line.trimStart().length, text: line.trim(), no: i + 1 });
    });
  if (!lines.length) return null;
  let at = 0;
  const value = (raw) => parseScalar(String(raw).replace(/\s+#.*$/, ''));
  const child = (keyColumn) => {
    if (at >= lines.length || lines[at].indent <= keyColumn) return null;
    if (lines[at].text.startsWith('- ')) return list(lines[at].indent);
    return mapping(lines[at].indent);
  };
  const mapping = (indent) => {
    const out = {};
    while (at < lines.length && lines[at].indent >= indent && !lines[at].text.startsWith('- ')) {
      const m = /^([A-Za-z_][\w-]*)\s*:\s*(.*)$/.exec(lines[at].text);
      if (!m) throw new Error(`line ${lines[at].no} is not a key: value mapping`);
      at++;
      out[m[1]] = m[2].trim() === '' ? child(indent) : value(m[2]);
    }
    return out;
  };
  const list = (indent) => {
    const out = [];
    while (at < lines.length && lines[at].indent === indent && lines[at].text.startsWith('- ')) {
      const rest = lines[at].text.slice(2).trim();
      at++;
      if (rest === '') {
        out.push(child(indent));
        continue;
      }
      const kv = /^([A-Za-z_][\w-]*)\s*:\s*(.*)$/.exec(rest);
      if (!kv) {
        out.push(value(rest));
        continue;
      }
      const item = { [kv[1]]: kv[2].trim() === '' ? child(indent + 2) : value(kv[2]) };
      while (at < lines.length && lines[at].indent > indent && !lines[at].text.startsWith('- '))
        Object.assign(item, mapping(lines[at].indent));
      out.push(item);
    }
    return out;
  };
  if (lines[0].text.startsWith('- ')) return list(lines[0].indent);
  if (/^([A-Za-z_][\w-]*)\s*:/.test(lines[0].text)) return mapping(lines[0].indent);
  return value(lines[0].text);
}

/**
 * The catalog file: `models:` entries with `name`, optional `family`, base USD-per-million input and
 * output prices and an optional `tiers:` list whose prices override the base for that tier id.
 */
export function parseCatalogYaml(text) {
  let doc;
  try {
    doc = parseYamlSubset(text);
  } catch (err) {
    throw new HttpError(502, 'the LiteLLM catalog is not valid YAML', {
      reason: String(err?.message || err).slice(0, 200),
    });
  }
  const list =
    doc && typeof doc === 'object' && !Array.isArray(doc) && Array.isArray(doc.models)
      ? doc.models
      : [];
  const models = list
    .filter((m) => m && typeof m === 'object' && typeof m.name === 'string' && m.name)
    .map((m) => {
      const base = { input: num(m.input_usd_per_million), output: num(m.output_usd_per_million) };
      const tiers = {};
      for (const t of Array.isArray(m.tiers) ? m.tiers : []) {
        if (t && typeof t === 'object' && typeof t.id === 'string' && t.id) {
          tiers[t.id] = {
            input: num(t.input_usd_per_million) ?? base.input,
            output: num(t.output_usd_per_million) ?? base.output,
          };
        }
      }
      return {
        name: m.name,
        family: typeof m.family === 'string' && m.family ? m.family : m.name,
        base,
        tiers,
      };
    });
  return { models };
}

/**
 * llmproxy.js `models()` output (the catalog read the Control API already has, `/model/info` stripped
 * to name and per-token costs) -> the same catalog shape: per-token prices x 1e6, one flat price per
 * model, no tiers.
 */
export function catalogFromModelInfo(json) {
  const list = json && typeof json === 'object' && Array.isArray(json.models) ? json.models : [];
  return {
    models: list
      .filter((m) => m && typeof m === 'object' && typeof m.name === 'string' && m.name)
      .map((m) => ({
        name: m.name,
        family: m.name,
        base: {
          input: num(m.costs?.inputPerToken) != null ? round2(m.costs.inputPerToken * 1e6) : null,
          output:
            num(m.costs?.outputPerToken) != null ? round2(m.costs.outputPerToken * 1e6) : null,
        },
        tiers: {},
      })),
  };
}

/** Catalog entry by model name or family, or null. */
export function catalogLookup(catalog, name) {
  const n = String(name || '');
  if (!n || !catalog || !Array.isArray(catalog.models)) return null;
  return catalog.models.find((m) => m.name === n || m.family === n) || null;
}

/** True when the catalog prices that tier of the entry (`input` / `output` ride the base prices). */
function tierPriced(entry, tier) {
  if (!entry) return false;
  if (Object.hasOwn(entry.tiers, tier)) return true;
  if (tier === 'input') return entry.base.input != null;
  if (tier === 'output') return entry.base.output != null;
  return false;
}

/**
 * The per-million input price the ledger bills a tier at. A tier the catalog does not price falls
 * back to the flat base price — exactly the underpricing CC3 measures, and what LiteLLM itself does
 * with a tier-less llm/models.yaml (PRD Q3, decision 9).
 */
function tierInputPrice(entry, tier) {
  if (!entry) return null;
  if (Object.hasOwn(entry.tiers, tier)) return entry.tiers[tier].input;
  return entry.base.input;
}

/** The billing tier a pin's model resolves to from the catalog: the above-200k tier when the catalog prices it, the flat `input` tier otherwise, null when the model or price is absent. */
export function tierBilledFor(catalog, model) {
  const entry = catalogLookup(catalog, pinModelName(model));
  if (!entry) return null;
  if (Object.hasOwn(entry.tiers, 'input-above-200k')) return 'input-above-200k';
  return entry.base.input != null ? 'input' : null;
}

// ---------------------------------------------------------------------------
// Pin scan (the key map's pin files, through the repos proxy)

/**
 * The key map (PRD F14, `hub/cost-review-keymap.yaml`): `pin_files:` entries of `{ repo, file }` the
 * scan reads. Only the pin-file list is parsed here; workload selectors are CC5's.
 */
export function parseKeyMap(text) {
  let doc;
  try {
    doc = parseYamlSubset(text);
  } catch (err) {
    throw new HttpError(502, 'the cost-review key map is not valid YAML', {
      reason: String(err?.message || err).slice(0, 200),
    });
  }
  const raw =
    doc && typeof doc === 'object' && !Array.isArray(doc)
      ? Array.isArray(doc.pin_files)
        ? doc.pin_files
        : Array.isArray(doc.pinFiles)
          ? doc.pinFiles
          : []
      : [];
  const pinFiles = raw
    .map((e) =>
      e && typeof e === 'object'
        ? { repo: String(e.repo || '').trim(), file: String(e.file || e.path || '').trim() }
        : null,
    )
    // biome-ignore lint/complexity/useOptionalChain: rewrite can change short-circuit behavior
    .filter((e) => e && e.repo && e.file);
  return { pinFiles };
}

/**
 * One file's text -> its `litellm/<model>` pins with the YAML/JSON key path each string sits at
 * (`seats.review.model`, `models[0].upstream`); `line N` when the line does not parse. Pure.
 */
export function scanPinText({ text, repo, file }) {
  const out = [];
  const pinsOn = (value, keyPath) => {
    for (const m of String(value || '').matchAll(PIN_RE))
      out.push({ repo, file, key_path: keyPath, model: m[0] });
  };
  // The stack carries full key paths (`seats.review`, `models[0]`), so a list item and its
  // continuation keys name the same path without the list's parent repeating.
  const stack = []; // { indent, path, listIndex }
  const under = (prefix, key) => (prefix ? `${prefix}.${key}` : key);
  String(text || '')
    .split('\n')
    .forEach((raw, i) => {
      const line = raw.replace(/\r$/, '');
      if (!line.trim() || /^\s*#/.test(line) || /^\s*(---|\.\.\.)\s*$/.test(line)) return;
      const kv = /^(\s*)([A-Za-z_][\w-]*)\s*:\s*(.*)$/.exec(line);
      const li = /^(\s*)-\s+(.*)$/.exec(line);
      if (kv) {
        const indent = kv[1].length;
        while (stack.length && stack[stack.length - 1].indent >= indent) stack.pop();
        const keyPath = under(stack[stack.length - 1]?.path || '', kv[2]);
        if (kv[3].trim()) pinsOn(kv[3], keyPath);
        else stack.push({ indent, path: keyPath, listIndex: -1 });
        return;
      }
      if (li) {
        const indent = li[1].length;
        while (stack.length && stack[stack.length - 1].indent >= indent) stack.pop();
        const parent = stack[stack.length - 1];
        if (!parent) {
          pinsOn(li[2], `line ${i + 1}`);
          return;
        }
        parent.listIndex += 1;
        const itemPath = `${parent.path}[${parent.listIndex}]`;
        const itemKv = /^([A-Za-z_][\w-]*)\s*:\s*(.*)$/.exec(li[2]);
        if (itemKv) pinsOn(itemKv[2], under(itemPath, itemKv[1]));
        else pinsOn(li[2], itemPath);
        stack.push({ indent, path: itemPath, listIndex: -1 });
        return;
      }
      if (line.includes('litellm/')) pinsOn(line.trim(), `line ${i + 1}`);
    });
  return out;
}

/**
 * The pin scan: every pin file read through the existing repos proxy (`repos.file`, the same read the
 * hub routes use), scanned, `tier_billed` resolved from the catalog. A file the proxy cannot read is
 * one `not_verified` row ({ what, reason }, the report's F15 shape), never a failed scan.
 */
export async function scanPins({ repos, ref = 'main', files, catalog = null } = {}) {
  const pins = [];
  const not_verified = [];
  for (const f of files || []) {
    const repo = String(f?.repo || '');
    const file = String(f?.file || f?.path || '');
    if (!repo || !file) continue;
    try {
      const out = await repos.file({ repo, path: file, ref });
      for (const p of scanPinText({ text: out?.text || '', repo, file }))
        pins.push({ ...p, tier_billed: tierBilledFor(catalog, p.model) });
    } catch (err) {
      not_verified.push({
        what: `pin scan ${repo}/${file}`,
        reason: String(err?.message || err).slice(0, 200),
      });
    }
  }
  pins.sort(
    (a, b) =>
      a.repo.localeCompare(b.repo) ||
      a.file.localeCompare(b.file) ||
      a.key_path.localeCompare(b.key_path) ||
      a.model.localeCompare(b.model),
  );
  return { pins, not_verified: not_verified.sort((a, b) => a.what.localeCompare(b.what)) };
}

// ---------------------------------------------------------------------------
// The ledger read and the gap

/**
 * The window's spend-log pages through the existing SpendClient (`fetchPage`, one page held at a
 * time), folded into per model x tier token aggregates and dropped: prompt tokens above the step land
 * in `input-above-200k`, everything else in `input`; `recorded_usd` keeps what LiteLLM booked and
 * `untagged_usd` the part with no key alias, persona, job or human tag. The tier split is per row, so
 * it survives the fold; prompts and responses are never read.
 */
export async function readLedgerByModel(
  ledger,
  { sinceMs, untilMs, step = LONG_CONTEXT_TOKEN_STEP } = {},
) {
  if (!ledger || typeof ledger.fetchPage !== 'function')
    throw new HttpError(503, 'the LiteLLM spend ledger is not configured');
  const maxPages = Math.max(Number(ledger.cfg?.maxPages) || 250, 1);
  const byKey = new Map();
  let truncated = false;
  let pages = 0;
  let rowsInWindow = 0;
  for (let page = 1; ; page++) {
    if (page > maxPages) {
      truncated = true;
      break;
    }
    const { rows, totalPages } = await ledger.fetchPage(sinceMs, untilMs, page);
    pages++;
    for (const raw of rows || []) {
      const row = normaliseRow(raw);
      if (row.startMs !== null && (row.startMs < sinceMs || row.startMs > untilMs)) continue;
      if (!row.model) continue;
      rowsInWindow++;
      const tier = row.promptTokens > step ? 'input-above-200k' : 'input';
      const key = `${row.model}\u0001${tier}`;
      const agg = byKey.get(key) || {
        model: row.model,
        tier,
        prompt_tokens: 0,
        completion_tokens: 0,
        recorded_usd: 0,
        untagged_usd: 0,
      };
      agg.prompt_tokens += row.promptTokens;
      agg.completion_tokens += row.completionTokens;
      agg.recorded_usd += row.spend;
      if (!keyAliasOfRow(row) && !personaOfRow(row) && !jobOfRow(row) && !humanOfRow(row))
        agg.untagged_usd += row.spend;
      byKey.set(key, agg);
    }
    if (page >= totalPages || !(rows || []).length) break;
  }
  return {
    models: [...byKey.values()].map((m) => ({
      ...m,
      recorded_usd: round2(m.recorded_usd),
      untagged_usd: round2(m.untagged_usd),
    })),
    pages,
    rowsInWindow,
    truncated,
  };
}

/**
 * The ledger vs the invoice (PRD 6.1 `ledger_gap`): the ledger side re-priced through the catalog
 * (what LiteLLM books with that catalog), the invoice side the models totals, and the gap classified.
 * `unpriced_tier` rows carry the amount the missing tier explains — the invoice's spend in that tier
 * minus what the ledger priced at the flat rate — so the causes and the gap move together: add the
 * tier to the catalog and both drop. `unpriced_model` and `untagged_key` amounts are ledger-side
 * facts (a model with no catalog entry keeps its recorded spend; untagged spend cannot be tied to a
 * key); what no cause explains is `unknown` (off-ledger direct model calls, under-list blends).
 */
export function ledgerGap({ invoice, ledger, catalog, windowDays = 30 } = {}) {
  const byFamilySku = invoice?.by_family_sku || [];
  const invoiceUsd = Number(invoice?.totals?.invoice_usd) || 0;
  const causes = [];
  let ledgerUsd = 0;
  const pricedByFamilyTier = new Map();
  for (const m of ledger?.models || []) {
    const entry = catalogLookup(catalog, m.model);
    if (!entry || entry.base.input == null) {
      ledgerUsd += m.recorded_usd;
      causes.push({
        kind: 'unpriced_model',
        model: m.model,
        detail: entry
          ? `the catalog entry for ${m.model} carries no input price; its recorded ${round2(m.recorded_usd)} USD is kept as recorded`
          : `${m.model} is not in the catalog; its recorded ${round2(m.recorded_usd)} USD cannot be checked against the invoice`,
        amount_usd: round2(m.recorded_usd),
      });
      continue;
    }
    const inputPrice = tierInputPrice(entry, m.tier);
    const outputPrice = Object.hasOwn(entry.tiers, m.tier)
      ? entry.tiers[m.tier].output
      : entry.base.output;
    const priced =
      (m.prompt_tokens / 1e6) * (inputPrice ?? 0) +
      (m.completion_tokens / 1e6) * (outputPrice ?? 0);
    ledgerUsd += priced;
    const fk = `${entry.family}\u0001${m.tier}`;
    pricedByFamilyTier.set(fk, round2((pricedByFamilyTier.get(fk) || 0) + priced));
  }
  for (const r of byFamilySku) {
    if (!(r.spend_30d_usd > 0)) continue;
    const entry = catalogLookup(catalog, r.family);
    if (!entry || tierPriced(entry, r.sku_tier)) continue;
    const ledgerFlat = pricedByFamilyTier.get(`${r.family}\u0001${r.sku_tier}`) || 0;
    const amount = round2(r.spend_30d_usd - ledgerFlat);
    if (amount > 0.005) {
      causes.push({
        kind: 'unpriced_tier',
        model: r.family,
        detail: `the invoice bills ${r.sku_tier} (${round2(r.spend_30d_usd)} USD in 30d) and the catalog prices ${r.family} without that tier; the ledger recorded ${ledgerFlat} USD of it at the flat price`,
        amount_usd: amount,
      });
    }
  }
  const untagged = round2((ledger?.models || []).reduce((s, m) => s + (m.untagged_usd || 0), 0));
  if (untagged > 0.005) {
    causes.push({
      kind: 'untagged_key',
      model: 'ledger',
      detail: `${untagged} USD of ledger spend carries no key alias, persona, job or human tag, so it cannot be tied to a payer`,
      amount_usd: untagged,
    });
  }
  const gapUsd = round2(invoiceUsd - ledgerUsd);
  const explained = round2(
    causes.filter((c) => c.kind === 'unpriced_tier').reduce((s, c) => s + c.amount_usd, 0),
  );
  const residual = round2(gapUsd - explained);
  if (Math.abs(residual) > 0.005) {
    causes.push({
      kind: 'unknown',
      model: 'ledger',
      detail: `${Math.abs(residual)} USD of the gap is explained by no catalog tier or model: off-ledger direct model calls and catalog prices below list`,
      amount_usd: residual,
    });
  }
  causes.sort(
    (a, b) => (a.kind === 'unknown') - (b.kind === 'unknown') || b.amount_usd - a.amount_usd,
  );
  return {
    window_days: windowDays,
    ledger_usd: round2(ledgerUsd),
    invoice_usd: round2(invoiceUsd),
    gap_usd: gapUsd,
    gap_pct: invoiceUsd > 0 ? round2((gapUsd / invoiceUsd) * 100) : null,
    causes,
  };
}

/** The summary's `ledger_gap_cause`: the first named cause (`kind:model`), `unknown:ledger` when only the residual remains, null when there is no gap to explain. */
export function primaryLedgerGapCause(gap) {
  const causes = gap?.causes || [];
  const named = causes.find((c) => c.kind !== 'unknown');
  return named ? `${named.kind}:${named.model}` : causes.length ? 'unknown:ledger' : null;
}

// ---------------------------------------------------------------------------
// Row kind and collectors

/** `model` row kind columns (plan 4.8) beyond row_kind / provider / snapshot_at. */
export const CLOUD_COST_MODEL_COLUMNS = Object.freeze([
  'family',
  'sku_tier',
  'day',
  'spend_usd',
  'share_pct',
  'pins_count',
]);

let modelsRowKindRegistered = false;

/**
 * The `model` row kind on cloudcost.js's registry: one row per family x SKU tier (30-day total, share,
 * pin count of that family) plus the daily rows. Idempotent; called by `createModelsCollectors`.
 */
export function registerModelsRowKind() {
  if (modelsRowKindRegistered) return;
  registerCloudCostRowKind({
    kind: 'model',
    columns: Object.freeze(['row_kind', 'provider', 'snapshot_at', ...CLOUD_COST_MODEL_COLUMNS]),
    rows: (report) => {
      const m = report.models;
      if (!m) return [];
      const cols = ['row_kind', 'provider', 'snapshot_at', ...CLOUD_COST_MODEL_COLUMNS];
      const at = report.source?.generated_at;
      const pinCount = (family) =>
        (m.pins || []).filter((p) => pinModelName(p.model) === family).length;
      const out = (m.by_family_sku || []).map((r) =>
        pickColumns(
          {
            row_kind: 'model',
            provider: report.provider,
            snapshot_at: at,
            family: r.family,
            sku_tier: r.sku_tier,
            day: null,
            spend_usd: r.spend_30d_usd,
            share_pct: r.share_pct,
            pins_count: pinCount(r.family),
          },
          cols,
        ),
      );
      for (const d of m.daily || []) {
        out.push(
          pickColumns(
            {
              row_kind: 'model',
              provider: report.provider,
              snapshot_at: at,
              family: d.family,
              sku_tier: null,
              day: d.day,
              spend_usd: d.cost_usd,
              share_pct: null,
              pins_count: null,
            },
            cols,
          ),
        );
      }
      return out;
    },
  });
  modelsRowKindRegistered = true;
}

/**
 * The CC3 collectors, in registry shape for a `CloudCostReport` collector list, in run order:
 *
 *   models   the `vertex-by-tier` SELECT through the billing adapter (the same `jobs.query` read
 *            CC1 uses; absent export refs or a failed read answer `unavailable.models`), the pin
 *            scan through the repos proxy when `keyMap` names the fleet's cost-review key map (an
 *            unreadable key map means no pin scan, not a failed section), and the summary patch's
 *            `llm_long_context_share_pct`.
 *   ledger   the SpendClient window walk re-priced through the catalog against the invoice LLM lines
 *            the models collector just computed (the shared closure is why the collectors run in
 *            order). A missing ledger key answers `unavailable.ledger` (PRD 6.1), and so do a missing
 *            catalog and a missing invoice: the gap cannot be classified without them.
 *
 * `ledger` is a SpendClient (any object with `enabled` and `fetchPage`); `catalog` a parsed catalog
 * (parseCatalogYaml / catalogFromModelInfo); `repos` the Repos proxy; `keyMap` `{ repo, path }`.
 */
export function createModelsCollectors({
  repos = null,
  keyMap = null,
  ref = 'main',
  ledger = null,
  catalog = null,
} = {}) {
  registerModelsRowKind();
  const shared = { invoice: null };
  const models = {
    key: 'models',
    async run(ctx) {
      const settings = ctx.settings || {};
      const refs = Array.isArray(settings.exportTableRefs)
        ? settings.exportTableRefs.filter(Boolean)
        : [];
      if (!refs.length || !ctx.adapter?.project) {
        return {
          unavailable:
            'the billing export is not configured, so the Vertex SKU tier split is unavailable (GCP_BILLING_EXPORT_TABLE_REFS)',
        };
      }
      const llmService = settings.llmService || DEFAULT_LLM_SERVICE;
      const params = [
        scalarParam('since', 'TIMESTAMP', new Date(ctx.sinceMs).toISOString()),
        scalarParam('until', 'TIMESTAMP', new Date(ctx.untilMs).toISOString()),
        scalarParam('llm_service', 'STRING', llmService),
      ];
      const rows = [];
      for (const tableRef of refs) {
        try {
          rows.push(...bqRows(await ctx.adapter.query(gcpVertexTierSql(tableRef), params)));
        } catch (err) {
          throw new HttpError(502, 'vertex tier detail unreadable', {
            reason: String(err?.message || err),
          });
        }
      }
      const section = modelsFromSpendRows(rows, { llmService });
      shared.invoice = section;
      let pins = [];
      // biome-ignore lint/complexity/useOptionalChain: rewrite can change short-circuit behavior
      if (repos && keyMap && keyMap.repo && keyMap.path) {
        try {
          const map = await repos.file({ repo: keyMap.repo, path: keyMap.path, ref });
          const scan = await scanPins({
            repos,
            ref,
            files: parseKeyMap(map?.text || '').pinFiles,
            catalog,
          });
          pins = scan.pins;
          // a file the proxy cannot read is scanPins' not_verified, reported through the section once
          // CC5 assembles not_verified from every source (plan CC3 edits cloudcost.js for the wiring;
          // this card does not).
        } catch {
          pins = []; // the key map itself is unreadable: no pin scan, never a failed models section
        }
      }
      return {
        models: { by_family_sku: section.by_family_sku, daily: section.daily, pins },
        summaryPatch: { llm_long_context_share_pct: section.totals.long_context_share_pct },
      };
    },
  };
  const ledgerCollector = {
    key: 'ledger',
    async run(ctx) {
      if (!ledger || typeof ledger.fetchPage !== 'function' || ledger.enabled === false) {
        return { unavailable: 'the LiteLLM spend ledger is not configured (LITELLM_SPEND_KEY)' };
      }
      if (!catalog || !Array.isArray(catalog.models)) {
        return {
          unavailable:
            'the LiteLLM model catalog is not configured, so the ledger gap cannot be classified',
        };
      }
      const invoice = shared.invoice;
      if (!invoice) {
        return {
          unavailable:
            'the invoice LLM lines are unavailable, so the ledger gap cannot be classified',
        };
      }
      const settings = ctx.settings || {};
      const read = await readLedgerByModel(ledger, {
        sinceMs: ctx.sinceMs,
        untilMs: ctx.untilMs,
        step:
          Number(settings.longContextTokenStep) > 0
            ? Number(settings.longContextTokenStep)
            : LONG_CONTEXT_TOKEN_STEP,
      });
      const gap = ledgerGap({ invoice, ledger: read, catalog });
      return {
        ledger_gap: gap,
        summaryPatch: {
          ledger_gap_usd: gap.gap_usd,
          ledger_gap_pct: gap.gap_pct,
          ledger_gap_cause: primaryLedgerGapCause(gap),
        },
      };
    },
  };
  return [models, ledgerCollector];
}

/** True when the SQL this module can build is a plain read-only SELECT (the negative test's guard). */
export function isReadOnlyVertexSql(sql) {
  const body = String(sql || '')
    .replace(/^--[^\n]*\n/, '')
    .trim();
  return /^SELECT\b/i.test(body) && !DML_RE.test(body);
}
