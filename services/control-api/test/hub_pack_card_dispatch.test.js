// Parser checks for the hub pack card-only dispatch examples.
// Extracted POST /api/runners bodies must pass assertCardOnlyDispatch.
// Card templates extracted from the pack skills must pass parseCardBrief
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
} from '../src/card-dispatch.js';
import { Router } from '../src/http.js';
import { RUNNER_BRIEF_MAX_BYTES } from '../src/runners.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '../../..');
const PACKS = ['packs/hub', 'packs/hub-customer'];
const SCAN_SUFFIXES = new Set(['.md', '.yaml', '.yml', '.json', '.json5']);
const ROUTE_RE =
  /POST(?:\\?["'`])?[\s`]+(?:\\?["'`])?[^\s`'"]*?\/api\/(?:hub\/|tenants\/(?:<[^>\s]+>|\{[^}\s]+\}|[A-Za-z0-9][A-Za-z0-9._-]*)\/)?runners(?![A-Za-z0-9_/%~+@=-])/g;
const CARD_ID = '123456';
const CARD_URL = 'https://boards.example.test/cards/123456';
const TEMPLATE_SKILLS = [
  'skills/wiki-upkeep/SKILL.md',
  'skills/lesson-distiller/SKILL.md',
  'skills/plan-document/SKILL.md',
  'skills/seat-activation/SKILL.md',
];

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

function materializeDispatch(raw) {
  const normalized = raw
    .replace(/'<id>'/g, `"${CARD_ID}"`)
    .replace(/"<id>"/g, `"${CARD_ID}"`)
    .replace(/'<card URL>'/g, `"${CARD_URL}"`)
    .replace(/"<card URL>"/g, `"${CARD_URL}"`);
  return JSON.parse(normalized);
}

function extractCardTemplates(text) {
  const templates = [];
  const fence = /```[^\n]*\n([\s\S]*?)```/g;
  for (const match of text.matchAll(fence)) {
    const body = match[1];
    if (body.includes('## BRIEF') && body.includes('## SCOPE') && body.includes('## BUDGET')) {
      templates.push(body);
    }
  }
  return templates;
}

function materializeTemplate(text) {
  return text
    .replaceAll('<docs repo>', 'example-org/docs')
    .replaceAll('<packs repo>', 'example-org/packs')
    .replaceAll('<agent-packs repo>', 'example-org/agent-packs')
    .replaceAll('<platform repo>', 'example-org/platform')
    .replaceAll('<page>', 'cost-management')
    .replaceAll('<slug>', 'roster-canary')
    .replaceAll('<YYYY-MM-DD>', '2026-12-29')
    .replaceAll('<card n>', '1')
    .replaceAll('<n>', '5')
    .replaceAll('<m>', '1')
    .replaceAll('<since>', '2026-12-28')
    .replaceAll('<until>', '2026-12-29')
    .replaceAll('<skill>', 'wiki-upkeep')
    .replaceAll('<the symptom in one line>', 'eval misses the symptom')
    .replaceAll('<what the lessons report, and what this changes>', 'Add one fixture case.')
    .replaceAll('<owner/repo>#<n>', 'example-org/platform#12')
    .replaceAll('<owner/repo>', 'example-org/platform')
    .replaceAll('<title>', 'Cost tiers changed')
    .replaceAll('<short user-visible facts from that source>', 'Cost tiers changed for customers.')
    .replaceAll('<one line per change>', 'Cost tiers changed.')
    .replaceAll('<one line: pins, CI, refactors, count>', 'pins, CI, refactors: 3')
    .replaceAll('<pages, or none>', 'none')
    .replaceAll('<dedupeKey>', 'eval-miss')
    .replaceAll('<one artefact>', 'hub/skills/wiki-upkeep/SKILL.md')
    .replaceAll('<one eval fixture>', 'hub/fixtures/wiki-upkeep.eval.yaml')
    .replaceAll('<ids>', '11,12')
    .replaceAll('<id>', '11')
    .replaceAll('<slugs>', 'roster-canary')
    .replaceAll('<topic>', 'site-plan')
    .replaceAll('<change>', 'replace the site module')
    .replaceAll('<human>', 'operator')
    .replaceAll('<date>-<note>', '2026-12-29-eval-miss')
    .replaceAll('<date>', '2026-12-29')
    .replaceAll('<three lines>', 'Replace the site module.')
    .replaceAll('<short facts>', 'The current site module is documented.')
    .replaceAll('<list or none>', 'none')
    .replaceAll('owner/repo:path', 'example-org/platform:docs/status/note.md')
    .replaceAll('owner/repo#N', 'example-org/platform#12')
    .replaceAll('ADR-00N', 'ADR-006')
    .replaceAll('(basis)', '(runner minutes)');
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
    const body = materializeDispatch(item.raw);
    assert.doesNotThrow(
      () => assertCardOnlyDispatch(body),
      `${item.file} example ${item.raw} must pass assertCardOnlyDispatch`,
    );
  }
});

test('card templates extracted from the hub packs parse with no dispatch gaps', () => {
  const extracted = [];
  for (const pack of PACKS) {
    for (const skill of TEMPLATE_SKILLS) {
      const file = join(ROOT, pack, skill);
      let text;
      try {
        text = readFileSync(file, 'utf8');
      } catch (err) {
        if (err && err.code === 'ENOENT') continue;
        throw err;
      }
      const templates = extractCardTemplates(text);
      assert.ok(templates.length > 0, `${pack}/${skill} must contain a card template`);
      for (const template of templates) {
        extracted.push({
          file: `${pack}/${skill}`,
          description: materializeTemplate(template),
        });
      }
    }
  }
  assert.equal(extracted.length, 11, 'expected every card template in both hub packs');
  for (const item of extracted) {
    const spec = parseCardBrief(item.description, { cardId: CARD_ID });
    assert.equal(spec.runner, 'coding', item.file);
    assert.deepEqual(dispatchGaps(item.description), [], item.file);
    const briefBytes = Buffer.byteLength(spec.brief, 'utf8');
    assert.ok(
      briefBytes < RUNNER_BRIEF_MAX_BYTES,
      `${item.file} BRIEF is ${briefBytes} bytes; ceiling is ${RUNNER_BRIEF_MAX_BYTES}`,
    );
    const body = runnerBodyFromCard(spec, { card: null, cardId: CARD_ID });
    assert.equal(body.task.kind, 'llm', item.file);
    assert.match(spec.brief, /^\s*Source: /m, `${item.file} BRIEF must carry a Source line`);
    assert.match(spec.brief, /^\s*Class: /m, `${item.file} BRIEF must carry a Class line`);
    assert.match(
      spec.brief,
      /^\s*Playbook: (bug-fix|feature|refactor|babysit)\s*$/m,
      `${item.file} BRIEF must carry a Playbook line`,
    );
  }
});

test('lesson-distiller owns one artefact and one eval fixture', () => {
  const text = readFileSync(join(ROOT, 'packs/hub/skills/lesson-distiller/SKILL.md'), 'utf8');
  assert.match(text, /owns one artefact path and one eval fixture path/);
  assert.doesNotMatch(text, /\*\*One artefact\.\*\*/);
  const templates = extractCardTemplates(text);
  assert.equal(templates.length, 1);
  const spec = parseCardBrief(materializeTemplate(templates[0]), { cardId: CARD_ID });
  assert.deepEqual(spec.owns, [
    'hub/skills/wiki-upkeep/SKILL.md',
    'hub/fixtures/wiki-upkeep.eval.yaml',
  ]);
});

test('wiki-upkeep non-final and final cards own different paths', () => {
  for (const pack of PACKS) {
    const text = readFileSync(join(ROOT, pack, 'skills/wiki-upkeep/SKILL.md'), 'utf8');
    const templates = extractCardTemplates(text).map((template) => materializeTemplate(template));
    assert.equal(templates.length, 2, `${pack} must contain non-final and final wiki cards`);
    const specs = templates.map((template) => parseCardBrief(template, { cardId: CARD_ID }));
    const nonFinal = specs.find((spec) => !spec.owns.includes('wiki/whats-new.md'));
    const finalCard = specs.find((spec) => spec.owns.includes('wiki/whats-new.md'));
    assert.ok(nonFinal, `${pack} non-final card must not own wiki/whats-new.md`);
    assert.ok(finalCard, `${pack} final card must own wiki/whats-new.md`);
    assert.match(nonFinal.brief, /Do not touch wiki\/whats-new\.md/);
    assert.doesNotMatch(nonFinal.brief, /wiki\/whats-new\.md:/);
    assert.match(finalCard.brief, /every functional pull request from this run/);
  }
});

test('seat-activation card is parsed from the skill template', () => {
  for (const pack of PACKS) {
    const text = readFileSync(join(ROOT, pack, 'skills/seat-activation/SKILL.md'), 'utf8');
    const templates = extractCardTemplates(text);
    assert.equal(
      templates.length,
      2,
      `${pack} seat-activation must contain default and spawnable cards`,
    );
    const specs = templates.map((template) =>
      parseCardBrief(materializeTemplate(template), { cardId: CARD_ID }),
    );
    const plain = specs.find((spec) => spec.owns.length === 2);
    const spawnable = specs.find((spec) =>
      spec.owns.includes('tenants/roster-canary/defaults/personas/main/AGENTS.md'),
    );
    assert.ok(plain, `${pack} default seat-activation card must own the two pack files`);
    assert.ok(spawnable, `${pack} spawnable seat-activation card must own main AGENTS.md`);
    assert.equal(plain.repo, 'example-org/agent-packs');
    assert.deepEqual(plain.owns, [
      'tenants/roster-canary/pack.yaml',
      'tenants/roster-canary/defaults/agents.local.json5',
    ]);
    assert.deepEqual(spawnable.owns, [
      'tenants/roster-canary/pack.yaml',
      'tenants/roster-canary/defaults/agents.local.json5',
      'tenants/roster-canary/defaults/personas/main/AGENTS.md',
    ]);
    assert.equal(plain.budgetUsd, 5);
    assert.equal(plain.timeoutSeconds, 1800);
    assert.match(plain.brief, /compose, never copy/);
    assert.match(text, /spawnable:/);
    for (const template of templates) {
      assert.deepEqual(dispatchGaps(materializeTemplate(template)), []);
      assert.doesNotMatch(template, /\/\*\*/);
      const spec = parseCardBrief(materializeTemplate(template), { cardId: CARD_ID });
      for (const glob of spec.owns) {
        assert.doesNotMatch(glob, /\*/, `${pack} seat-activation owns must be exact files`);
      }
    }
  }
});

test('plan-document checks draft policy before dispatch', () => {
  for (const pack of PACKS) {
    const text = readFileSync(join(ROOT, pack, 'skills/plan-document/SKILL.md'), 'utf8');
    const step = text.slice(text.indexOf('5. **Brief ONE runner**'));
    const policy = step.indexOf('hub/values.yaml');
    const post = step.indexOf('POST /api/runners');
    const blocked = step.indexOf('## REPORT blocked');
    assert.ok(policy >= 0, `${pack} plan-document must read fleet hub/values.yaml`);
    assert.ok(post >= 0, `${pack} plan-document must dispatch with POST /api/runners`);
    assert.ok(policy < post, `${pack} plan-document must read the runner policy before the POST`);
    assert.ok(
      blocked >= 0 && blocked < post,
      `${pack} plan-document must block on the card before the POST`,
    );
    assert.match(step.slice(0, post), /runners\.repoPolicies/);
    assert.match(step.slice(0, post), /RUNNER_REPO_POLICIES/);
    assert.match(step.slice(0, post), /draft: true/);
    assert.match(step.slice(0, post), /do not POST/);
    assert.match(step.slice(0, post), /cannot be read/);
    assert.doesNotMatch(
      text,
      /POST \/api\/runners\/<id>\/ready/,
      `${pack} plan-document must leave draft readiness to a human`,
    );
    assert.match(text, /human marks it ready/);
    assert.match(text, /timeout_seconds: 1200/);
    assert.match(text, /reads several sources/);
    const templates = extractCardTemplates(text);
    const spec = parseCardBrief(materializeTemplate(templates[0]), { cardId: CARD_ID });
    assert.equal(
      spec.timeoutSeconds,
      1200,
      `${pack} plan-document timeout is the multi-source budget`,
    );
  }
});

test('extracted card templates do not own a subtree glob', () => {
  for (const pack of PACKS) {
    for (const skill of TEMPLATE_SKILLS) {
      const file = join(ROOT, pack, skill);
      let text;
      try {
        text = readFileSync(file, 'utf8');
      } catch (err) {
        if (err && err.code === 'ENOENT') continue;
        throw err;
      }
      for (const template of extractCardTemplates(text)) {
        const spec = parseCardBrief(materializeTemplate(template), { cardId: CARD_ID });
        for (const glob of spec.owns) {
          assert.doesNotMatch(
            glob,
            /\/\*\*/,
            `${pack}/${skill} owns ${glob} must not be a subtree glob`,
          );
        }
      }
    }
  }
});

test('repo pull route matches a short name or an encoded owner/name', () => {
  const router = new Router();
  router.add('GET', '/api/repos/:repo/pulls/:number', async () => {});
  const encoded = router.match('GET', '/api/repos/example-org%2Fdocs/pulls/42');
  const shortName = router.match('GET', '/api/repos/docs/pulls/42');
  const unencoded = router.match('GET', '/api/repos/example-org/docs/pulls/42');
  assert.equal(encoded.params.repo, 'example-org/docs');
  assert.equal(shortName.params.repo, 'docs');
  assert.equal(unencoded.route, null);
  assert.equal(unencoded.pathMatched, false);
});
