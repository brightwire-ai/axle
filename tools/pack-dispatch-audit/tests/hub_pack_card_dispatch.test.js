// Parser checks for the hub pack card-only dispatch examples.
// Extracted POST /api/runners bodies must pass assertCardOnlyDispatch.
// Synthetic cards for the rewritten templates must pass parseCardBrief
// and dispatchGaps, with BRIEF under the 7,500-byte ceiling.

import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  assertCardOnlyDispatch,
  dispatchGaps,
  parseCardBrief,
  runnerBodyFromCard,
} from '../../../services/control-api/src/card-dispatch.js';
import { RUNNER_BRIEF_MAX_BYTES } from '../../../services/control-api/src/runners.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '../../..');
const PACKS = ['packs/hub', 'packs/hub-customer'];
const SCAN_SUFFIXES = new Set(['.md', '.yaml', '.yml', '.json', '.json5']);
const ROUTE_RE =
  /POST(?:\\?["'`])?[\s`]+(?:\\?["'`])?[^\s`'"]*?\/api\/(?:hub\/|tenants\/(?:<[^>\s]+>|\{[^}\s]+\}|[A-Za-z0-9][A-Za-z0-9._-]*)\/)?runners(?![A-Za-z0-9_/%~+@=-])/g;
const CARD_ID = '123456';
const CARD_URL = 'https://boards.example.test/cards/123456';

function walk(dir, files = []) {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    const st = statSync(path);
    if (st.isDirectory()) walk(path, files);
    else if (SCAN_SUFFIXES.has(name.slice(name.lastIndexOf('.')))) files.push(path);
  }
  return files;
}

function extractCardBodies(text) {
  const bodies = [];
  for (const match of text.matchAll(ROUTE_RE)) {
    const after = text.slice(match.index + match[0].length, match.index + match[0].length + 240);
    const json = after.match(/\{[^{}]*\}/);
    if (!json) continue;
    const raw = json[0];
    if (!/"cardId"|"card"/.test(raw) && !/\bcardId\b|\bcard\b/.test(raw)) continue;
    bodies.push(raw);
  }
  return bodies;
}

function materialize(raw) {
  const normalized = raw
    .replace(/'<id>'/g, `"${CARD_ID}"`)
    .replace(/"<id>"/g, `"${CARD_ID}"`)
    .replace(/'<card URL>'/g, `"${CARD_URL}"`)
    .replace(/"<card URL>"/g, `"${CARD_URL}"`);
  return JSON.parse(normalized);
}

function wikiCard() {
  return [
    '## BRIEF',
    'wiki: 2026-12-29 — 1 page from 1 merged change',
    'Product wiki upkeep. The runner writes each page from the cited sources.',
    'wiki/cost-management.md: example-org/platform#12 Cost tiers changed.',
    'wiki/whats-new.md: example-org/platform#12',
    'Not wiki material: pin bumps, CI, refactors.',
    'Deferred to tomorrow: none.',
    'Per-page budget: 12288 UTF-8 bytes.',
    '',
    '## SCOPE',
    'repo: example-org/docs',
    'ticket: wiki-2026-12-29',
    'owns:',
    '- wiki/cost-management.md',
    '- wiki/whats-new.md',
    '',
    '## VERIFY',
    '- wiki-validate passes: node scripts/wiki-validate.mjs wiki',
    '- wiki-index passes: node scripts/wiki-index.mjs wiki out',
    '',
    '## BUDGET',
    'runner: coding',
    'budget_usd: 5',
    'timeout_seconds: 1200',
    '',
  ].join('\n');
}

function lessonCard() {
  return [
    '## BRIEF',
    'lesson: retry the named fixture when the eval misses the symptom',
    'The lessons report a missed eval case. This change adds one fixture case.',
    'Source: example-org/packs#9',
    'Evidence: recurrence 2, spokes roster-canary, lessons 11,12.',
    'Dry run: draft until a human reads it.',
    'lesson: 11,12',
    '',
    '## SCOPE',
    'repo: example-org/packs',
    'ticket: lesson-eval-miss',
    'owns:',
    '- hub/skills/wiki-upkeep/SKILL.md',
    '- hub/fixtures/wiki-upkeep.eval.yaml',
    '',
    '## BUDGET',
    'runner: coding',
    'budget_usd: 5',
    'timeout_seconds: 1200',
    '',
  ].join('\n');
}

function seatCard() {
  return [
    '## BRIEF',
    'seat activation: compose the department pack',
    'compose, never copy: add the department to composes in pack.yaml.',
    'defaults/agents.local.json5: one entry per new seat.',
    'edit in place: keep every existing comment, history line and entry.',
    'tenant version bump; run the pack checks; push only when all pass.',
    '',
    '## SCOPE',
    'repo: example-org/agent-packs',
    'owns:',
    '- tenants/roster-canary/**',
    '',
    '## BUDGET',
    'runner: coding',
    'budget_usd: 5',
    'timeout_seconds: 1800',
    '',
  ].join('\n');
}

test('card-only dispatch bodies are accepted and extras are refused', () => {
  assert.deepEqual(assertCardOnlyDispatch({ cardId: CARD_ID }), {
    card: null,
    cardId: CARD_ID,
  });
  assert.throws(
    () => assertCardOnlyDispatch({ cardId: CARD_ID, review: true }),
    (err) => err.status === 400 && /review is not accepted/.test(err.message),
  );
  assert.throws(
    () => assertCardOnlyDispatch({ cardId: CARD_ID, draft: true }),
    (err) => err.status === 400 && /draft is not accepted/.test(err.message),
  );
});

test('extracted hub pack runner examples pass assertCardOnlyDispatch', () => {
  const extracted = [];
  for (const pack of PACKS) {
    for (const file of walk(join(ROOT, pack))) {
      const text = readFileSync(file, 'utf8');
      for (const raw of extractCardBodies(text)) {
        extracted.push({ file: relative(ROOT, file), raw });
      }
    }
  }
  assert.ok(extracted.length > 0, 'expected card-only runner examples in the hub packs');
  for (const item of extracted) {
    const body = materialize(item.raw);
    assert.doesNotThrow(
      () => assertCardOnlyDispatch(body),
      `${item.file} example ${item.raw} must pass assertCardOnlyDispatch`,
    );
  }
});

test('wiki-upkeep, lesson-distiller and seat-activation cards parse with no dispatch gaps', () => {
  for (const [name, description] of [
    ['wiki-upkeep', wikiCard()],
    ['lesson-distiller', lessonCard()],
    ['seat-activation', seatCard()],
  ]) {
    const spec = parseCardBrief(description, { cardId: CARD_ID });
    assert.equal(spec.runner, 'coding', name);
    assert.deepEqual(dispatchGaps(description), [], name);
    const briefBytes = Buffer.byteLength(spec.brief, 'utf8');
    assert.ok(
      briefBytes < RUNNER_BRIEF_MAX_BYTES,
      `${name} BRIEF is ${briefBytes} bytes; ceiling is ${RUNNER_BRIEF_MAX_BYTES}`,
    );
    const body = runnerBodyFromCard(spec, { card: null, cardId: CARD_ID });
    assert.equal(body.task.kind, 'llm', name);
  }
});
