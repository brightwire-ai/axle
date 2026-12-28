/**
 * Compaction hops when an auth-profile cooldown is unclassified.
 * Run: node --test services/gateway-image/patches/preflight-compaction-fallback/preflight-fallback.test.mjs
 *
 * Check/apply uses fixtures/compact-B2DBvubY.mjs (openclaw@2026.10.35).
 * Behavior loads coerceToFailoverError from that package's failover-error module
 * (OPENCLAW_DIST, or a packed tarball when the env is unset).
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { cp, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { register } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

const FIXTURE_NAME = 'compact-B2DBvubY.mjs';
const FIXTURE_SHA256 = 'a401bc08184e2cc7bc5119090a8b3eeef14fee5f3e0c452a908e2b6a43f5d0c7';
const MARKER = '/* axle preflight-compaction-fallback */';
const COOLDOWN =
  'Auth profile "xai:casey@brightwire.ai" is temporarily unavailable for xai/grok-4.7.';
const XAI_USAGE_WINDOW =
  "You've used all the included free usage for model grok-4.7 for now. Usage resets over a rolling 24-hour window — tokens (actual/limit): 833207/600000. Upgrade to a Grok subscription to continue.";
const here = path.dirname(new URL(import.meta.url).pathname);
const fixturePath = path.join(here, 'fixtures', FIXTURE_NAME);
const patchPy = path.join(here, 'patch.py');

function runPatch(dist, mode) {
  return spawnSync('python3', [patchPy, '--dist', dist, '--root', dist, '--mode', mode], {
    encoding: 'utf8',
  });
}

async function stageFixture() {
  const dist = await mkdtemp(path.join(tmpdir(), 'preflight-compact-'));
  const file = path.join(dist, FIXTURE_NAME);
  await cp(fixturePath, file);
  return { dist, file };
}

function classifyResultSource(src) {
  const anchor = 'classifyResult: ({ result, provider, model }) => {';
  const start = src.indexOf(anchor);
  assert.ok(start >= 0, 'classifyResult callback');
  const open = src.indexOf('{', start + 'classifyResult: ({ result, provider, model }) =>'.length);
  let depth = 0;
  for (let i = open; i < src.length; i += 1) {
    if (src[i] === '{') depth += 1;
    else if (src[i] === '}' && --depth === 0) {
      return src.slice(start + 'classifyResult: '.length, i + 1);
    }
  }
  throw new Error('unterminated classifyResult');
}

test('fixture is the openclaw@2026.10.35 compact module', async () => {
  const buf = await readFile(fixturePath);
  assert.equal(createHash('sha256').update(buf).digest('hex'), FIXTURE_SHA256);
  assert.match(buf.toString('utf8'), /classifyResult: \(\{ result, provider, model \}\) => \{/);
  assert.equal(buf.toString('utf8').includes(MARKER), false);
});

test('check and apply on compact-B2DBvubY.mjs, then the marker is idempotent', async () => {
  const { dist, file } = await stageFixture();
  try {
    const before = await readFile(file, 'utf8');
    const check = runPatch(dist, 'check');
    assert.equal(check.status, 0, check.stderr || check.stdout);
    assert.match(check.stdout, /anchor ok: compact-B2DBvubY\.mjs/);
    assert.equal(await readFile(file, 'utf8'), before, 'check does not write');

    const applied = runPatch(dist, 'apply');
    assert.equal(applied.status, 0, applied.stderr || applied.stdout);
    assert.match(applied.stdout, /patched: compact-B2DBvubY\.mjs/);
    const patched = await readFile(file, 'utf8');
    assert.equal(patched.split(MARKER).length - 1, 1);
    assert.match(patched, /cause=auth_profile_cooldown/);
    assert.doesNotMatch(patched, /return failoverError \? \{ error: failoverError \} : null;/);

    const again = runPatch(dist, 'apply');
    assert.equal(again.status, 0, again.stderr || again.stdout);
    assert.match(again.stdout, /already applied: compact-B2DBvubY\.mjs/);
    assert.equal(await readFile(file, 'utf8'), patched, 'second apply is a no-op');

    const recheck = runPatch(dist, 'check');
    assert.equal(recheck.status, 0, recheck.stderr || recheck.stdout);
    assert.match(recheck.stdout, /already applied: compact-B2DBvubY\.mjs/);

    const syntax = spawnSync(process.execPath, ['--check', file], { encoding: 'utf8' });
    assert.equal(syntax.status, 0, syntax.stderr);
  } finally {
    await rm(dist, { recursive: true, force: true });
  }
});

test('a missing or repeated anchor fails', async () => {
  const missing = await stageFixture();
  try {
    const src = await readFile(missing.file, 'utf8');
    await writeFile(
      missing.file,
      src.replace(
        '\t\t\t\t\t\treturn failoverError ? { error: failoverError } : null;\n',
        '\t\t\t\t\t\treturn null;\n',
      ),
    );
    const check = runPatch(missing.dist, 'check');
    assert.notEqual(check.status, 0);
    assert.match(check.stderr, /anchor not found/);
  } finally {
    await rm(missing.dist, { recursive: true, force: true });
  }

  const repeated = await stageFixture();
  try {
    const src = await readFile(repeated.file, 'utf8');
    const cb = `classifyResult: ${classifyResultSource(src)}`;
    const at = src.indexOf(cb);
    assert.ok(at >= 0);
    await writeFile(repeated.file, `${src.slice(0, at) + cb},\n${src.slice(at)}`);
    const check = runPatch(repeated.dist, 'check');
    assert.notEqual(check.status, 0);
    assert.match(check.stderr, /anchor not unique \(2x\)/);
  } finally {
    await rm(repeated.dist, { recursive: true, force: true });
  }
});

function moduleSpecs(src) {
  const specs = [];
  const re = /import\s*(?:[^'";]*?from\s*)?["']([^"']+)["']/g;
  for (const match of src.matchAll(re)) specs.push(match[1]);
  const reExport = /export\s+\*\s+from\s+["']([^"']+)["']/g;
  for (const match of src.matchAll(reExport)) specs.push(match[1]);
  return specs.filter(
    (spec) => spec.startsWith('.') || spec.startsWith('@') || spec.startsWith('node:'),
  );
}

function patchedXaiClassifySource(dist) {
  const srcFile = path.join(dist, 'extensions', 'xai', 'index.js');
  assert.equal(existsSync(srcFile), true, srcFile);
  const dir = mkdtempSync(path.join(tmpdir(), 'xai-classify-'));
  const dest = path.join(dir, 'extensions', 'xai');
  mkdirSync(dest, { recursive: true });
  writeFileSync(path.join(dest, 'index.js'), readFileSync(srcFile));
  const signal = readdirSync(dist).find(
    (name) =>
      /^assistant-message-failures-.*\.mjs$/.test(name) &&
      readFileSync(path.join(dist, name), 'utf8').includes('function buildAssistantFailoverSignal'),
  );
  assert.ok(signal, 'assistant-message-failures module');
  writeFileSync(path.join(dir, signal), readFileSync(path.join(dist, signal)));
  const script = path.resolve(here, '../xai-usage-failover/patch.py');
  const run = spawnSync('python3', [script, '--dist', dir, '--root', dir, '--mode', 'apply'], {
    encoding: 'utf8',
  });
  assert.equal(run.status, 0, run.stderr || run.stdout);
  const src = readFileSync(path.join(dest, 'index.js'), 'utf8');
  const start = src.indexOf('const XAI_CREDIT_OR_SPENDING_LIMIT_RE');
  const fnAt = src.indexOf('function classifyXaiFailoverReason(');
  assert.ok(start >= 0 && fnAt > start, 'xAI classify function');
  let depth = 0;
  let end = -1;
  const open = src.indexOf('{', src.indexOf(')', fnAt));
  for (let i = open; i < src.length; i += 1) {
    if (src[i] === '{') depth += 1;
    else if (src[i] === '}' && --depth === 0) {
      end = i + 1;
      break;
    }
  }
  assert.ok(end > fnAt);
  const headerEnd = src.indexOf('\nconst loadCodeExecutionModule');
  assert.ok(headerEnd > start, 'xAI regex block');
  const usageAt = src.lastIndexOf('const XAI_USAGE_WINDOW_RE', fnAt);
  assert.ok(usageAt > headerEnd, 'usage-window regex');
  const body = `${src.slice(start, headerEnd + 1)}${src.slice(usageAt, end)}\n`;
  assert.match(body, /axle xai-usage-failover/);
  assert.doesNotMatch(body, /createLazyRuntimeModule/);
  return body;
}

function findDistFile(dist, re) {
  const hit = readdirSync(dist).find((name) => re.test(name));
  assert.ok(hit, `module matching ${re}`);
  return hit;
}

function copyFailoverSlice(dist, dest, xaiClassifySource) {
  const hookFile = findDistFile(dist, /^provider-hook-runtime-.*\.mjs$/);
  const failoverFile = findDistFile(dist, /^failover-error-.*\.mjs$/);
  const cut = new Set([hookFile]);
  const seen = new Set();
  const queue = [failoverFile];
  while (queue.length) {
    const rel = queue.pop();
    const base = path.posix.basename(rel);
    if (seen.has(rel) || cut.has(base)) continue;
    seen.add(rel);
    const srcPath = path.join(dist, rel);
    assert.equal(existsSync(srcPath), true, srcPath);
    const src = readFileSync(srcPath, 'utf8');
    for (const spec of moduleSpecs(src)) {
      if (!spec.startsWith('.')) continue;
      let next = spec;
      if (!/\.(mjs|js|cjs|json)$/.test(next)) next += '.mjs';
      queue.push(path.posix.normalize(path.posix.join(path.posix.dirname(rel), next)));
    }
    const out = path.join(dest, rel);
    mkdirSync(path.dirname(out), { recursive: true });
    writeFileSync(out, src);
  }
  const hookPath = path.join(dist, hookFile);
  const hook = readFileSync(hookPath, 'utf8');
  const exported = hook.match(/export \{([\s\S]*?)\};/);
  assert.ok(exported, 'provider-hook-runtime export');
  const pluginAlias = hook.match(/resolveLoadedProviderRuntimePlugin as ([A-Za-z_$][\w$]*)/);
  assert.ok(pluginAlias, 'resolveLoadedProviderRuntimePlugin export');
  const names = exported[1]
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean)
    .map((part) =>
      part
        .split(/\s+as\s+/)
        .pop()
        .trim(),
    );
  const stubs = names.map((name) => {
    if (name !== pluginAlias[1]) return `export function ${name}() { return undefined; }\n`;
    return (
      `export function ${name}(params) {\n` +
      `\tconst provider = String(params?.provider ?? "").toLowerCase();\n` +
      `\tif (provider !== "xai") return undefined;\n` +
      `\treturn { id: "xai", classifyFailoverReason: classifyXaiFailoverReason };\n` +
      `}\n`
    );
  });
  writeFileSync(path.join(dest, hookFile), `${xaiClassifySource}\n${stubs.join('')}`);
  return { count: seen.size, failoverFile };
}

function externalPackageNames(src) {
  const names = new Set();
  const re = /import\s*([^;]*?)\s+from\s+["']([^"'./][^"']*)["']/g;
  for (const match of src.matchAll(re)) {
    const spec = match[2];
    if (spec.startsWith('node:')) continue;
    const clause = match[1];
    const brace = clause.lastIndexOf('{');
    if (brace !== -1) {
      const inner = clause.slice(brace + 1, clause.lastIndexOf('}'));
      if (!inner.includes('import')) {
        for (const part of inner.split(',')) {
          const bit = part.trim();
          if (!bit) continue;
          const name = bit.split(/\s+as\s+/)[0].trim();
          if (/^[A-Za-z_$][\w$]*$/.test(name)) names.add(name);
        }
      }
    }
  }
  return names;
}

let hooksReady = false;
function installPackageHooks(shimPath) {
  if (hooksReady) return;
  const loader = path.join(path.dirname(shimPath), 'openclaw-package-loader.mjs');
  writeFileSync(
    loader,
    `const shim = ${JSON.stringify(pathToFileURL(shimPath).href)};\n` +
      'export async function resolve(specifier, context, nextResolve) {\n' +
      '  if (!specifier.startsWith(".") && !specifier.startsWith("/") && !specifier.startsWith("file:") && !specifier.startsWith("node:")) {\n' +
      '    return { url: shim, shortCircuit: true };\n' +
      '  }\n' +
      '  return nextResolve(specifier, context);\n' +
      '}\n',
  );
  register(pathToFileURL(loader).href);
  hooksReady = true;
}

function writePackageShim(slice) {
  const names = new Set();
  for (const name of readdirSync(slice)) {
    if (!name.endsWith('.mjs')) continue;
    for (const imported of externalPackageNames(readFileSync(path.join(slice, name), 'utf8')))
      names.add(imported);
  }
  const special = new Map([
    [
      'matchesContextOverflowMessage',
      'export function matchesContextOverflowMessage() { return false; }',
    ],
    ['inspectTlsCertificateError', 'export function inspectTlsCertificateError() { return null; }'],
    ['isTransientNetworkError', 'export function isTransientNetworkError() { return false; }'],
    [
      'hasRetryableConnectionErrorCode',
      'export function hasRetryableConnectionErrorCode() { return false; }',
    ],
    ['Logger', 'export class Logger { constructor() {} getSubLogger() { return this; } }'],
    [
      'Type',
      'export const Type = new Proxy({}, { get: (_t, k) => k === "Object" ? (p) => ({ properties: p ?? {}, anyOf: [] }) : k === "Union" ? (a) => ({ anyOf: a ?? [], properties: {} }) : () => ({ properties: {}, anyOf: [] }) });',
    ],
  ]);
  const lines = [];
  for (const name of [...names].sort()) {
    if (special.has(name)) lines.push(special.get(name));
    else if (/Error$/.test(name)) lines.push(`export class ${name} extends Error {}`);
    else lines.push(`export function ${name}() { return undefined; }`);
  }
  lines.push('export default {};');
  const shim = path.join(slice, 'openclaw-package-shim.mjs');
  // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
  writeFileSync(shim, lines.join('\n') + '\n');
  installPackageHooks(shim);
}

async function ensureOpenclawDist() {
  if (process.env.OPENCLAW_DIST) return process.env.OPENCLAW_DIST;
  const cached = '/tmp/openclaw-2026.10.35-package/package/dist';
  if (existsSync(cached) && readdirSync(cached).some((n) => /^failover-error-.*\.mjs$/.test(n))) {
    return cached;
  }
  const packDir = '/tmp/openclaw-2026.10.35-package';
  await rm(packDir, { recursive: true, force: true });
  await mkdir(packDir, { recursive: true });
  const packed = spawnSync('npm', ['pack', 'openclaw@2026.10.35'], {
    cwd: packDir,
    encoding: 'utf8',
  });
  assert.equal(packed.status, 0, packed.stderr || packed.stdout);
  const tarball = (await readdir(packDir)).find((name) => name.endsWith('.tgz'));
  assert.ok(tarball, 'openclaw tarball');
  const extracted = spawnSync('tar', ['xzf', tarball], { cwd: packDir, encoding: 'utf8' });
  assert.equal(extracted.status, 0, extracted.stderr || extracted.stdout);
  assert.equal(
    readdirSync(cached).some((n) => /^failover-error-.*\.mjs$/.test(n)),
    true,
  );
  return cached;
}

let classifierPromise;
function loadClassifier() {
  classifierPromise ??= loadClassifierOnce();
  return classifierPromise;
}

async function loadClassifierOnce() {
  // The real failover-error module. @openclaw/* package entrypoints are linked
  // so the module can evaluate. The provider registry returns the patched xAI
  // classifyFailoverReason for provider xai, and no plugin otherwise.
  const dist = await ensureOpenclawDist();
  const { dist: compactDist, file } = await stageFixture();
  const applied = runPatch(compactDist, 'apply');
  assert.equal(applied.status, 0, applied.stderr || applied.stdout);
  const slice = await mkdtemp(path.join(tmpdir(), 'failover-error-'));
  const { count: copied, failoverFile } = copyFailoverSlice(
    dist,
    slice,
    patchedXaiClassifySource(dist),
  );
  assert.ok(copied > 1, 'failover-error closure');
  writePackageShim(slice);
  const failover = await import(pathToFileURL(path.join(slice, failoverFile)).href);
  const coerceToFailoverError = failover.r;
  assert.equal(typeof coerceToFailoverError, 'function');
  const calls = [];
  const spy = (err, ctx) => {
    const out = coerceToFailoverError(err, ctx);
    calls.push(out);
    return out;
  };
  const src = await readFile(file, 'utf8');
  const classifyObj = new Function(
    'coerceToFailoverError',
    `return (${classifyResultSource(src)});`,
  )(spy);
  const classify = (result, provider, model) => classifyObj({ result, provider, model });
  return { classify, calls, slice, compactDist };
}

function failed(reason, failure) {
  return {
    ok: false,
    compacted: false,
    reason,
    failure: { rawError: reason, ...failure },
  };
}

// resolveResultClassificationError continues the candidate loop only when the
// classification carries `error`. Null keeps the failed result and stops.
function chainContinues(classification) {
  return Boolean(classification && Object.hasOwn(classification, 'error') && classification.error);
}

test('cooldown becomes rate_limit; other unclassified errors stay null; classified errors stay put', async () => {
  const { classify, calls } = await loadClassifier();
  const warnings = [];
  const originalWarn = console.warn;
  console.warn = (...args) => {
    warnings.push(args.map(String).join(' '));
  };
  try {
    calls.length = 0;
    warnings.length = 0;
    const cooldown = classify(failed(COOLDOWN), 'xai', 'grok-4.7');
    assert.equal(calls[0], null, 'the shared classifier does not know this sentence');
    assert.equal(calls.length, 2, 'the patch re-asks with status 429');
    assert.equal(cooldown.error.name, 'FailoverError');
    assert.equal(cooldown.error.reason, 'rate_limit');
    assert.equal(cooldown.error.status, 429);
    assert.equal(cooldown.error.provider, 'xai');
    assert.equal(cooldown.error.model, 'grok-4.7');
    assert.equal(cooldown.error, calls[1]);
    assert.equal(chainContinues(cooldown), true);
    assert.deepEqual(warnings, [
      '[compaction] model_fallback_hop callKind=compaction reason=rate_limit from=xai/grok-4.7 cause=auth_profile_cooldown',
    ]);

    calls.length = 0;
    warnings.length = 0;
    const unrelated = classify(failed('the widget exploded for no reason'), 'xai', 'grok-4.7');
    assert.equal(unrelated, null);
    assert.equal(calls.length, 1);
    assert.equal(calls[0], null);
    assert.equal(chainContinues(unrelated), false);
    assert.deepEqual(warnings, []);

    calls.length = 0;
    warnings.length = 0;
    const billing = classify(failed('used all available credits'), 'openai', 'gpt-5.6-sol');
    assert.equal(calls.length, 1, 'an already classified error does not take the cooldown path');
    assert.equal(billing.error, calls[0]);
    assert.equal(billing.error.name, 'FailoverError');
    assert.equal(billing.error.reason, 'billing');
    assert.equal(billing.error.status, 402);
    assert.equal(chainContinues(billing), true);
    assert.deepEqual(warnings, []);

    calls.length = 0;
    warnings.length = 0;
    const usage = classify(failed(XAI_USAGE_WINDOW), 'xai', 'grok-4.7');
    assert.equal(
      calls.length,
      1,
      'the patched xAI hook classifies the usage window; the cooldown path does not',
    );
    assert.equal(usage.error, calls[0]);
    assert.equal(usage.error.name, 'FailoverError');
    assert.equal(usage.error.reason, 'rate_limit');
    assert.equal(chainContinues(usage), true);
    assert.deepEqual(warnings, []);
    calls.length = 0;
    const usageOther = classify(failed(XAI_USAGE_WINDOW), 'openai', 'gpt-5.6-sol');
    assert.equal(
      usageOther,
      null,
      'the usage window is not a shared phrase; only the xAI hook owns it',
    );
    assert.equal(calls.length, 1);
    assert.equal(calls[0], null);

    calls.length = 0;
    const rated = classify(
      failed('rate limit exceeded', { status: 429, rawError: 'rate limit exceeded' }),
      'openai',
      'gpt-5.6-sol',
    );
    assert.equal(calls.length, 1);
    assert.equal(rated.error, calls[0]);
    assert.equal(rated.error.reason, 'rate_limit');
    assert.equal(rated.error.status, 429);
    assert.deepEqual(warnings, []);
  } finally {
    console.warn = originalWarn;
  }
});

import '../housekeeping-fallback-coverage/housekeeping-fallback.test.mjs';
