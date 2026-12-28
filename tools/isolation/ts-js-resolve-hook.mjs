/**
 * Lets the five-user fixture import SharePoint TypeScript sources that use
 * NodeNext ".js" specifiers, resolves the OpenClaw dist's bare dependencies
 * from this folder's node_modules (the dist tree is read-only and has none),
 * and stops the native memory filter from opening a gateway transport.
 *
 * A bare package the isolation lock does not ship is loaded as a fixture
 * stub. Calling a stub throws, except HTML entity decoders, which return
 * the input text. Session admission stays in the native dist.
 */
import { readdirSync, readFileSync, realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const stubUrl = new URL('./gateway-bind-stub.mjs', import.meta.url);
const depsRequire = createRequire(new URL('./package.json', import.meta.url));

function distParent(parent) {
  const dist = process.env.OPENCLAW_DIST;
  if (!dist || !parent.startsWith('file:')) return false;
  let root = dist;
  try {
    root = realpathSync(dist);
  } catch {
    return false;
  }
  const href = pathToFileURL(root.endsWith('/') ? root : `${root}/`).href;
  return parent.startsWith(href);
}

export async function resolve(specifier, context, nextResolve) {
  const parent = context.parentURL ?? '';
  if (
    distParent(parent) &&
    (specifier.includes('in-process-gateway-CTzm-GZd.mjs') ||
      (parent.includes('session-visibility') && /in-process-gateway-[^/]+\.mjs$/.test(specifier)))
  ) {
    return { url: stubUrl.href, shortCircuit: true };
  }
  if (
    distParent(parent) &&
    !specifier.startsWith('.') &&
    !specifier.startsWith('/') &&
    !specifier.startsWith('node:') &&
    !specifier.startsWith('file:')
  ) {
    try {
      return { url: pathToFileURL(depsRequire.resolve(specifier)).href, shortCircuit: true };
    } catch {
      const stub = new URL('./fixture-stub.mjs', import.meta.url);
      stub.searchParams.set('axleStub', specifier);
      return { url: stub.href, shortCircuit: true };
    }
  }
  if ((specifier.startsWith('./') || specifier.startsWith('../')) && specifier.endsWith('.js')) {
    try {
      return await nextResolve(`${specifier.slice(0, -3)}.ts`, context);
    } catch {
      /* a real .js sibling */
    }
  }
  return nextResolve(specifier, context);
}

const stubSourceCache = new Map();
let exportIndex;

function exportIndexFor(specifier) {
  if (!exportIndex) exportIndex = buildExportIndex();
  return exportIndex.get(specifier) ?? new Set();
}

function buildExportIndex() {
  const dist = process.env.OPENCLAW_DIST;
  const index = new Map();
  if (!dist) return index;
  const importRe = /(?:import|export)\s+(?:type\s+)?([^'"\n]*?)\s+from\s+["']([^"']+)["']/g;
  const files = [];
  const pending = [dist];
  while (pending.length > 0) {
    const dir = pending.pop();
    for (const name of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, name.name);
      if (name.isDirectory()) pending.push(full);
      else if (name.name.endsWith('.mjs')) files.push(full);
    }
  }
  for (const file of files) {
    const src = readFileSync(file, 'utf8');
    for (const match of src.matchAll(importRe)) addBinding(index, match[2], match[1]);
  }
  return index;
}

function addBinding(index, specifier, clause) {
  if (
    !specifier ||
    specifier.startsWith('.') ||
    specifier.startsWith('node:') ||
    specifier.startsWith('file:')
  )
    return;
  const names = index.get(specifier) ?? new Set();
  index.set(specifier, names);
  const trimmed = clause.trim();
  if (!trimmed || trimmed.startsWith('*')) return;
  const parts = trimmed.split(',');
  const named = trimmed.includes('{')
    ? trimmed.slice(trimmed.indexOf('{') + 1, trimmed.lastIndexOf('}'))
    : '';
  if (!trimmed.startsWith('{') && parts[0] && !parts[0].includes('{')) names.add('default');
  for (const item of named.split(',')) {
    const token = item.trim().replace(/^type\s+/, '');
    if (!token) continue;
    const exported = token.split(/\s+as\s+/)[0].trim();
    if (/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(exported)) names.add(exported);
  }
}

function stubSource(specifier) {
  const cached = stubSourceCache.get(specifier);
  if (cached) return cached;
  const names = new Set(exportIndexFor(specifier));
  if (specifier === 'entities') {
    names.add('decodeHTMLAttribute');
    names.add('decodeHTMLStrict');
  }
  if (specifier === 'p-limit') {
    const source = `export default function pLimit(concurrency) {
  let active = 0;
  const queue = [];
  const next = () => {
    if (active >= concurrency || queue.length === 0) return;
    active += 1;
    const job = queue.shift();
    Promise.resolve().then(job).finally(() => { active -= 1; next(); });
  };
  const limit = (fn, ...args) => new Promise((resolve, reject) => {
    queue.push(() => Promise.resolve().then(() => fn(...args)).then(resolve, reject));
    next();
  });
  Object.defineProperties(limit, {
    activeCount: { get: () => active },
    pendingCount: { get: () => queue.length },
    clearQueue: { value: () => { queue.length = 0; } }
  });
  return limit;
}
`;
    stubSourceCache.set(specifier, source);
    return source;
  }
  const lines = [];
  const passthrough = specifier === 'entities';
  for (const name of names) {
    if (name === 'default') continue;
    if (passthrough && (name === 'decodeHTMLAttribute' || name === 'decodeHTMLStrict')) {
      lines.push(
        `export function ${name}(value) { return typeof value === "string" ? value : ""; }`,
      );
      continue;
    }
    lines.push(
      `export function ${name}() { throw new Error(${JSON.stringify(`fixture-stub ${specifier} ${name}`)}); }`,
    );
  }
  lines.push(
    `export default function axleFixtureStub() { throw new Error(${JSON.stringify(`fixture-stub ${specifier} default`)}); }`,
  );
  // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
  const source = lines.join('\n') + '\n';
  stubSourceCache.set(specifier, source);
  return source;
}

export async function load(url, context, nextLoad) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return nextLoad(url, context);
  }
  const specifier = parsed.searchParams.get('axleStub');
  if (!specifier || fileURLToPath(parsed).endsWith('fixture-stub.mjs') === false)
    return nextLoad(url, context);
  return {
    format: 'module',
    source: stubSource(specifier),
    shortCircuit: true,
  };
}
