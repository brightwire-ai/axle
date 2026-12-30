import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { assertCardOnlyDispatch } from '../src/card-dispatch.js';
import {
  auditDispatchDocs,
  classifyDispatchExample,
  extractDispatchExamples,
} from '../src/runner-dispatch-example-audit.js';
import { assertSitePreviewPushBody } from '../src/runners.js';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, '../../..');

const ACTIVE_DOC_PATHS = [
  'docs/operations/fleet-operations-guide.md',
  'docs/plan/site-module-plan.md',
  'docs/prd/spoke-project-workflow-prd.md',
  'README.md',
  'services/control-api/README.md',
  'services/control-api/openapi.yaml',
  ...readdirSync(resolve(repoRoot, 'docs/runbooks'))
    .filter((name) => name.endsWith('.md'))
    .map((name) => `docs/runbooks/${name}`),
];

function readActiveDocs() {
  return ACTIVE_DOC_PATHS.map((path) => ({
    path,
    text: readFileSync(resolve(repoRoot, path), 'utf8'),
  }));
}

test('pack auditor reports no obsolete-inline dispatch examples in active docs', () => {
  const args = [
    resolve(repoRoot, 'tools/pack-dispatch-audit/card_only_dispatch_audit.py'),
    '--json',
    resolve(repoRoot, 'docs'),
    resolve(repoRoot, 'README.md'),
    resolve(repoRoot, 'services/control-api/README.md'),
    resolve(repoRoot, 'services/control-api/openapi.yaml'),
  ];
  const result = spawnSync('python3', args, { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const payload = JSON.parse(result.stdout);
  const obsolete = payload.findings.filter((finding) => finding.verdict === 'obsolete-inline');
  assert.deepEqual(
    obsolete.map((finding) => `${finding.path}:${finding.line}`),
    [],
    `obsolete inline dispatch examples remain:\n${obsolete
      .map((finding) => `${finding.path}:${finding.line} ${finding.excerpt}`)
      .join('\n')}`,
  );
});

test('active docs dispatch examples are card-only or the tenant preview exception', () => {
  const files = readActiveDocs();
  const { findings } = auditDispatchDocs(files);
  const allowed = new Set(['card-only', 'site-preview-push']);
  const bad = findings.filter(
    (finding) =>
      finding.kind !== 'brief-limit' &&
      finding.route &&
      finding.verdict !== 'not-dispatch' &&
      !allowed.has(finding.verdict),
  );
  assert.deepEqual(
    bad.map((finding) => `${finding.path}:${finding.line} ${finding.verdict}`),
    [],
    `dispatch examples that the live parser would refuse:\n${bad
      .map((finding) => `${finding.path}:${finding.line} ${finding.verdict} ${finding.excerpt}`)
      .join('\n')}`,
  );
});

test('fleet operations guide dispatch examples pass the live parser', () => {
  const path = 'docs/operations/fleet-operations-guide.md';
  const text = readFileSync(resolve(repoRoot, path), 'utf8');
  const examples = extractDispatchExamples(text, { source: path });
  assert.ok(examples.length > 0, 'the guide must show at least one dispatch example');
  for (const example of examples) {
    const { verdict } = classifyDispatchExample(example);
    if (verdict === 'site-preview-push') {
      assert.equal(example.route, 'tenant');
      assertSitePreviewPushBody(example.value, { slug: 'example' });
      continue;
    }
    assert.equal(verdict, 'card-only', `${path}:${example.line} ${example.raw}`);
    assertCardOnlyDispatch(example.value);
  }
});

test('documented card dispatch JSON bodies pass assertCardOnlyDispatch', () => {
  const bodies = [
    { cardId: '123' },
    { card: 'https://boards.example.com/cards/123' },
    { card: 'https://boards.example.com/cards/123', cardId: '123' },
  ];
  for (const body of bodies) assertCardOnlyDispatch(body);
});
