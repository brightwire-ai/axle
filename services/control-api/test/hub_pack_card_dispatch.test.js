// Hub pack dispatch examples and card templates against the live parser.
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { assertCardOnlyDispatch, dispatchGaps, parseCardBrief } from '../src/card-dispatch.js';
import { RUNNER_BRIEF_MAX_BYTES } from '../src/runners.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '../../..');
const PACKS = ['packs/hub', 'packs/hub-customer'];
const SCAN_SUFFIXES = new Set(['.md', '.yaml', '.yml', '.json', '.json5']);
const ROUTE_RE = /POST\s+\/api\/(?:tenants\/[^/\s]+\/)?runners\b/;
const JSON_AFTER_ROUTE_RE =
  /POST\s+\/api\/(?:tenants\/[^/\s]+\/)?runners\b[\s\S]{0,80}?(\{[^{}]*\})/g;

function walk(dir, files = []) {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    const st = statSync(path);
    if (st.isDirectory()) walk(path, files);
    else if (SCAN_SUFFIXES.has(path.slice(path.lastIndexOf('.')))) files.push(path);
  }
  return files;
}

function packFiles() {
  return PACKS.flatMap((pack) => walk(join(ROOT, pack)));
}

function fillCardPlaceholders(text) {
  return text
    .replaceAll('{"cardId": "<id>"}', '{"cardId": "123456"}')
    .replaceAll('"<id>"', '"123456"');
}

test('card-only dispatch bodies pass the live parser and extras fail', () => {
  assert.deepEqual(assertCardOnlyDispatch({ cardId: '123456' }), {
    card: null,
    cardId: '123456',
  });
  assert.throws(
    () => assertCardOnlyDispatch({ cardId: '123456', review: true }),
    /dispatch carries only a card; review is not accepted/,
  );
  assert.throws(
    () => assertCardOnlyDispatch({ cardId: '123456', draft: true }),
    /dispatch carries only a card; draft is not accepted/,
  );
});

test('every hub pack JSON example after POST /api/runners is card-only', () => {
  const failures = [];
  for (const path of packFiles()) {
    const text = readFileSync(path, 'utf8');
    if (!ROUTE_RE.test(text)) continue;
    const rel = relative(ROOT, path);
    for (const match of text.matchAll(JSON_AFTER_ROUTE_RE)) {
      let raw = match[1];
      raw = raw.replaceAll('"<id>"', '"123456"').replaceAll("'<id>'", '"123456"');
      let body;
      try {
        body = JSON.parse(raw);
      } catch {
        continue;
      }
      try {
        assertCardOnlyDispatch(body);
      } catch (err) {
        failures.push(`${rel}: ${err.message} :: ${raw}`);
      }
    }
  }
  assert.deepEqual(failures, []);
});

const CARD_TEMPLATES = {
  'wiki-upkeep': `## BRIEF
wiki: 2026-12-30 — cost-management, whats-new

Source: example-org/example-docs#12
Class: a. Reviewer merges on approve plus green checks.

Rewrite the owned wiki pages in full from the cited sources. Style: wiki/README.md.
Each capability page stays at most 12288 UTF-8 bytes, including front matter and history.

- wiki/cost-management.md: fold the merged budget rule into What it does (source: example-org/example-platform#12).
- wiki/whats-new.md: prepend the 2026-12-30 heading with that same source.

## SCOPE
repo: example-org/example-docs
base: main
ticket: wiki-2026-12-30
owns:
- wiki/cost-management.md
- wiki/whats-new.md

## VERIFY
Only wiki pages changed
Each rewritten page cites at least one source
Capability pages stay within the byte budget

## BUDGET
budget_usd: 2
timeout_seconds: 1200
runner: coding
`,
  'lesson-distiller': `## BRIEF
skill-name: the symptom in one line

Source: example-org/example-packs#8
Class: a. Draft until a human reads it.

Change one artefact and add one eval fixture case for the clustered lesson.
Cite the source. End the pull request body with the trailer lesson: 11,12.

## SCOPE
repo: example-org/example-packs
base: main
ticket: lesson-example-key
owns:
- hub/skills/example/SKILL.md
- hub/fixtures/example.eval.yaml

## VERIFY
One artefact changed
One eval fixture case added
Pull request body ends with the lesson trailer

## BUDGET
budget_usd: 2
timeout_seconds: 1200
runner: coding
`,
  'seat-activation': `## BRIEF
seat activation: compose department seats into the tenant pack

Source: example-org/example-packs
Class: a. Reviewer merges on approve plus green checks.

compose, never copy: add the department to composes in pack.yaml.
Do not copy the department skills, fixtures or persona files into the tenant.

## SCOPE
repo: example-org/example-packs
base: main
owns:
- tenants/example/pack.yaml
- tenants/example/defaults/agents.local.json5

## VERIFY
Department listed in composes
No tenants/example/skills path in the pull request

## BUDGET
budget_usd: 5
timeout_seconds: 1800
runner: coding
`,
  'plan-document': `## BRIEF
docs(plan): example topic — draft plan

Source: example-org/example-platform:docs/templates/plan-template.md
Class: b. A human marks the draft ready and merges.

Write the plan from the cited sources. Keep the template headings, the P0 research
section, a cost estimate, and a Sources section.

## SCOPE
repo: example-org/example-platform
base: main
ticket: plan-2026-12-30-example
owns:
- docs/plan/example-plan.md

## VERIFY
Template headings present
Every current-state claim cites a source
Pull request is a draft

## BUDGET
budget_usd: 3
timeout_seconds: 1200
runner: coding
`,
};

test('synthetic hub card templates parse and stay under the brief ceiling', () => {
  for (const [name, description] of Object.entries(CARD_TEMPLATES)) {
    const spec = parseCardBrief(description, { cardId: '123456' });
    assert.equal(spec.runner, 'coding', name);
    assert.ok(spec.repo, name);
    assert.deepEqual(dispatchGaps(description), [], name);
    const bytes = Buffer.byteLength(spec.brief, 'utf8');
    assert.ok(bytes < RUNNER_BRIEF_MAX_BYTES, `${name} BRIEF is ${bytes} bytes`);
  }
});

test('hub pack skills that dispatch a runner name the card route', () => {
  const skills = [
    'packs/hub/skills/wiki-upkeep/SKILL.md',
    'packs/hub-customer/skills/wiki-upkeep/SKILL.md',
    'packs/hub/skills/lesson-distiller/SKILL.md',
    'packs/hub/skills/seat-activation/SKILL.md',
    'packs/hub-customer/skills/seat-activation/SKILL.md',
    'packs/hub/skills/plan-document/SKILL.md',
    'packs/hub-customer/skills/plan-document/SKILL.md',
    'packs/hub/skills/hub-operating-reference/SKILL.md',
    'packs/hub-customer/skills/hub-operating-reference/SKILL.md',
  ];
  for (const rel of skills) {
    const text = fillCardPlaceholders(readFileSync(join(ROOT, rel), 'utf8'));
    assert.match(text, /\{"cardId": "123456"\}/, rel);
    assert.doesNotMatch(text, /"kind":\s*"(edit|llm)"/, rel);
    assert.doesNotMatch(text, /"op":\s*"write"/, rel);
    assert.doesNotMatch(text, /review: true/, rel);
  }
});
