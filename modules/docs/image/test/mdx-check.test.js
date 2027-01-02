// biome-ignore lint/suspicious/noRedundantUseStrict: CommonJS script; the directive keeps strict mode
'use strict';
// Content-safety check for docs MDX: parse with the MDX parser, report disallowed
// constructs in audit mode, and refuse them in require mode.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const siteDir = process.env.SITE_DIR || path.join(__dirname, '..', 'site');
const fixtureDir = path.join(__dirname, 'fixtures', 'mdx-disallowed');

test('checker flags an expression without an import', async () => {
  const { findMdxConstructs } = require('../mdx-check.js');
  const hits = await findMdxConstructs('Count is {1 + 2}\n', {
    file: 'wiki/probe.mdx',
    parserRoot: siteDir,
  });
  assert.ok(
    hits.some((h) => h.kind === 'expression'),
    hits,
  );
});

test('checker ignores frontmatter braces, fenced code and inline code', async () => {
  const { findMdxConstructs } = require('../mdx-check.js');
  const src = [
    '---',
    'title: Probe',
    'custom: { nested: true }',
    '---',
    '',
    'Use `{braces}` and `<Tag>` in text.',
    '',
    '```',
    'export const x = 1',
    '{1 + 2}',
    '<Callout />',
    '```',
    '',
  ].join('\n');
  const hits = await findMdxConstructs(src, { file: 'wiki/probe.mdx', parserRoot: siteDir });
  assert.deepStrictEqual(hits, []);
});

test('audit reports a fixture with a disallowed construct and require blocks it', async () => {
  const { applyMdxPolicy, scanMdxFiles } = require('../mdx-check.js');
  const file = 'wiki/probe.mdx';
  const body = fs.readFileSync(path.join(fixtureDir, file), 'utf8');
  const findings = await scanMdxFiles([{ file, body }], { parserRoot: siteDir });
  assert.ok(findings.length >= 1, findings);
  assert.strictEqual(findings[0].file, file);

  const auditLogs = [];
  await applyMdxPolicy(findings, { policy: 'audit', log: (m) => auditLogs.push(m) });
  assert.ok(
    auditLogs.some((m) => m.includes(file) && m.includes(String(findings[0].line))),
    auditLogs,
  );

  await assert.rejects(
    () => applyMdxPolicy(findings, { policy: 'require', log: () => {} }),
    (err) => err.message.includes(file) && err.message.includes(String(findings[0].line)),
  );
});

test('docusaurus child env contains only the allowlist even when storage credentials are set', () => {
  const { docusaurusChildEnv } = require('../build.js');
  const child = docusaurusChildEnv(
    {
      PATH: '/usr/bin',
      HOME: '/tmp',
      NODE_OPTIONS: '--max-old-space-size=1536',
      SITE_TITLE: 'Docs',
      SITE_URL: 'https://docs.example.invalid',
      SITE_VISIBILITY: 'private',
      GCS_ACCESS_TOKEN: 'gcs-secret',
      AZURE_CLIENT_ID: 'azure-client',
      AZURE_TENANT_ID: 'azure-tenant',
      AZURE_FEDERATED_TOKEN_FILE: '/var/run/secrets/token',
      DOCS_BUCKET: 'example-docs',
    },
    { visibility: 'private' },
  );
  assert.strictEqual(child.GCS_ACCESS_TOKEN, undefined);
  assert.strictEqual(child.AZURE_CLIENT_ID, undefined);
  assert.strictEqual(child.AZURE_TENANT_ID, undefined);
  assert.strictEqual(child.AZURE_FEDERATED_TOKEN_FILE, undefined);
  assert.strictEqual(child.DOCS_BUCKET, undefined);
  for (const key of Object.keys(child)) {
    assert.ok(
      [
        'PATH',
        'HOME',
        'NODE_OPTIONS',
        'NODE_ENV',
        'TMPDIR',
        'TMP',
        'TEMP',
        'LANG',
        'LC_ALL',
        'TZ',
        'SITE_TITLE',
        'SITE_URL',
        'SITE_BASE_URL',
        'SITE_VISIBILITY',
        'SITE_TAGLINE',
        'DOCUSAURUS_GENERATED_FILES_DIR_NAME',
        'SITE_DIR',
        'WORK_DIR',
      ].includes(key),
      key,
    );
  }
});

function copyDir(src, dest) {
  fs.mkdirSync(dest, { recursive: true });
  for (const name of fs.readdirSync(src)) {
    if (name === 'node_modules' || name === 'docs' || name === 'build' || name === '.docusaurus')
      continue;
    const from = path.join(src, name);
    const to = path.join(dest, name);
    if (fs.statSync(from).isDirectory()) copyDir(from, to);
    else fs.copyFileSync(from, to);
  }
}

async function buildFixture(policy) {
  const { checkDocsMdx } = require('../build.js');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'docs-mdx-'));
  const site = path.join(root, 'site');
  copyDir(siteDir, site);
  fs.symlinkSync(path.join(siteDir, 'node_modules'), path.join(site, 'node_modules'));
  const docsDir = path.join(site, 'docs');
  fs.mkdirSync(path.join(docsDir, 'wiki'), { recursive: true });
  fs.copyFileSync(path.join(fixtureDir, 'index.md'), path.join(docsDir, 'index.md'));
  fs.copyFileSync(path.join(fixtureDir, 'wiki/probe.mdx'), path.join(docsDir, 'wiki/probe.mdx'));
  const logs = [];
  await checkDocsMdx(docsDir, {
    policy,
    parserRoot: siteDir,
    log: (m) => logs.push(m),
  });
  return { root, site, docsDir, logs };
}

test('docs audit mode logs the fixture construct and still builds', async () => {
  const { root, site, logs } = await buildFixture('audit');
  try {
    assert.ok(
      logs.some((m) => /mdx-policy audit:/.test(m) && m.includes('wiki/probe.mdx')),
      logs,
    );
    const outDir = path.join(root, 'build');
    const r = spawnSync(
      process.execPath,
      [
        path.join(siteDir, 'node_modules/@docusaurus/core/bin/docusaurus.mjs'),
        'build',
        '--out-dir',
        outDir,
      ],
      {
        cwd: site,
        encoding: 'utf8',
        env: {
          PATH: process.env.PATH,
          HOME: process.env.HOME || '/tmp',
          SITE_TITLE: 'Docs',
          SITE_URL: 'https://docs.example.invalid',
          SITE_VISIBILITY: 'private',
          NODE_OPTIONS: '--max-old-space-size=1536',
        },
      },
    );
    assert.strictEqual(r.status, 0, `${r.stdout || ''}${r.stderr || ''}`);
    assert.ok(fs.existsSync(path.join(outDir, 'index.html')));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('docs require mode fails the fixture check and names the file and line', async () => {
  await assert.rejects(
    () => buildFixture('require'),
    (err) => /wiki\/probe\.mdx:\d+/.test(err.message),
  );
});

test('docs and site builders keep the same MDX checker source', () => {
  const docsChecker = path.join(__dirname, '..', 'mdx-check.js');
  const siteChecker = path.join(
    __dirname,
    '..',
    '..',
    '..',
    'services',
    'site-builder',
    'mdx-check.js',
  );
  if (!fs.existsSync(siteChecker)) return;
  assert.strictEqual(fs.readFileSync(docsChecker, 'utf8'), fs.readFileSync(siteChecker, 'utf8'));
});
