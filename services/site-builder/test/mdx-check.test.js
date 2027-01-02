// biome-ignore lint/suspicious/noRedundantUseStrict: CommonJS script; the directive keeps strict mode
'use strict';
// Content-safety check for site MDX: parse with the MDX parser, report disallowed
// constructs in audit mode, and refuse them in require mode.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

process.env.KIT_DIR = process.env.KIT_DIR || path.join(__dirname, '..', 'kit');

const kitDir = process.env.KIT_DIR;
const fixtureDir = path.join(__dirname, 'fixtures', 'mdx-disallowed');

test('checker flags import, export, expression and JSX', async () => {
  const { findMdxConstructs } = require('../mdx-check.js');
  const cases = [
    ['import', 'import Foo from "./Foo.astro"\n\nHi\n'],
    ['export', 'Hello\n\nexport const x = 1\n'],
    ['expression', 'Value is {1 + 2}\n'],
    ['expression', '{console.log(1)}\n'],
    ['jsx', '<Callout>Hi</Callout>\n'],
    ['jsx', '<>Hi</>\n'],
  ];
  for (const [kind, src] of cases) {
    const hits = await findMdxConstructs(src, { file: 'pages/probe.mdx', parserRoot: kitDir });
    assert.ok(
      hits.some((h) => h.kind === kind),
      `${kind} not flagged in ${JSON.stringify(src)}: ${JSON.stringify(hits)}`,
    );
    assert.ok(hits[0].line >= 1, hits);
  }
});

test('checker ignores frontmatter braces, fenced code and inline code', async () => {
  const { findMdxConstructs } = require('../mdx-check.js');
  const src = [
    '---',
    'title: Home',
    'hero: { title: Hello, eyebrow: Smoke }',
    '---',
    '',
    'Use `{braces}` and `<Tag>` in text.',
    '',
    '```js',
    'export const x = 1',
    'import Foo from "./Foo"',
    '{1 + 2}',
    '<Callout />',
    '```',
    '',
  ].join('\n');
  const hits = await findMdxConstructs(src, { file: 'pages/home.mdx', parserRoot: kitDir });
  assert.deepStrictEqual(hits, []);
});

test('sample overlay MDX stays clean', async () => {
  const { findMdxConstructs } = require('../mdx-check.js');
  const sample = path.join(__dirname, 'sample');
  const walk = (dir, prefix = '') => {
    const out = [];
    for (const name of fs.readdirSync(dir)) {
      const rel = prefix ? `${prefix}/${name}` : name;
      const full = path.join(dir, name);
      if (fs.statSync(full).isDirectory()) out.push(...walk(full, rel));
      else if (/\.mdx$/i.test(name)) out.push(rel);
    }
    return out;
  };
  for (const rel of walk(sample)) {
    const hits = await findMdxConstructs(fs.readFileSync(path.join(sample, rel), 'utf8'), {
      file: rel,
      parserRoot: kitDir,
    });
    assert.deepStrictEqual(hits, [], rel);
  }
});

test('audit reports a fixture with a disallowed construct and require blocks it', async () => {
  const { applyMdxPolicy, scanMdxFiles } = require('../mdx-check.js');
  const file = 'pages/home.mdx';
  const body = fs.readFileSync(path.join(fixtureDir, file), 'utf8');
  const findings = await scanMdxFiles([{ file, body }], { parserRoot: kitDir });
  assert.ok(findings.length >= 1, findings);
  assert.strictEqual(findings[0].file, file);
  assert.ok(findings[0].line >= 1);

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

test('astro child env contains only the allowlist even when storage credentials are set', () => {
  const { astroChildEnv } = require('../build.js');
  const child = astroChildEnv(
    {
      PATH: '/usr/bin',
      HOME: '/tmp',
      NODE_OPTIONS: '--max-old-space-size=1536',
      SITE_URL: 'https://www.example.invalid',
      NOINDEX: 'off',
      SITE_TARGET: 'prod',
      SITE_BUILD_NOW: '2026-01-01T00:00:00.000Z',
      ASTRO_TELEMETRY_DISABLED: '1',
      KIT_DIR: kitDir,
      WORK_DIR: '/work',
      GCS_ACCESS_TOKEN: 'gcs-secret',
      AZURE_CLIENT_ID: 'azure-client',
      AZURE_TENANT_ID: 'azure-tenant',
      AZURE_FEDERATED_TOKEN_FILE: '/var/run/secrets/token',
      AZURE_CLIENT_SECRET: 'azure-secret',
      SITE_BUCKET: 'example-docs',
    },
    { now: new Date('2026-01-01T00:00:00.000Z') },
  );
  assert.strictEqual(child.GCS_ACCESS_TOKEN, undefined);
  assert.strictEqual(child.AZURE_CLIENT_ID, undefined);
  assert.strictEqual(child.AZURE_TENANT_ID, undefined);
  assert.strictEqual(child.AZURE_FEDERATED_TOKEN_FILE, undefined);
  assert.strictEqual(child.AZURE_CLIENT_SECRET, undefined);
  assert.strictEqual(child.SITE_BUCKET, undefined);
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
        'SITE_URL',
        'NOINDEX',
        'SITE_TARGET',
        'SITE_BUILD_NOW',
        'ASTRO_TELEMETRY_DISABLED',
        'KIT_DIR',
        'WORK_DIR',
      ].includes(key),
      key,
    );
  }
});

async function stageFixture(policy, extraFiles = []) {
  const { stage } = require('../build.js');
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mdx-policy-'));
  const files = [
    {
      rel: 'site.yaml',
      read: async () => fs.readFileSync(path.join(fixtureDir, 'site.yaml')),
    },
    {
      rel: 'pages/home.mdx',
      read: async () => fs.readFileSync(path.join(fixtureDir, 'pages/home.mdx')),
    },
    ...extraFiles,
  ];
  const logs = [];
  const orig = console.log;
  console.log = (m) => {
    logs.push(String(m));
    orig(m);
  };
  try {
    const result = await stage({
      files,
      workDir,
      kitDir,
      env: {
        PATH: process.env.PATH,
        HOME: process.env.HOME || '/tmp',
        SITE_MDX_POLICY: policy,
        SITE_URL: 'https://www.example.invalid',
        SITE_TARGET: 'prod',
        NOINDEX: 'off',
      },
      title: 'Probe',
      brand: null,
    });
    return { result, logs, workDir };
  } catch (err) {
    err.logs = logs;
    err.workDir = workDir;
    throw err;
  } finally {
    console.log = orig;
  }
}

test('audit mode logs the fixture construct and still builds', async () => {
  const { result, logs, workDir } = await stageFixture('audit');
  try {
    assert.ok(fs.existsSync(path.join(result.outDir, 'index.html')));
    assert.ok(
      logs.some((m) => /mdx-policy audit:/.test(m) && m.includes('pages/home.mdx')),
      logs,
    );
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});

test('require mode fails the fixture build and names the file and line', async () => {
  await assert.rejects(
    () => stageFixture('require'),
    (err) => {
      if (err.workDir) fs.rmSync(err.workDir, { recursive: true, force: true });
      return /pages\/home\.mdx:\d+/.test(err.message);
    },
  );
});
