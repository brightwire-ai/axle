// biome-ignore lint/suspicious/noRedundantUseStrict: CommonJS script; the directive keeps strict mode
'use strict';

// Content-safety check for MDX pages. Parses each body with the MDX parser and
// reports import, export, expression, and JSX constructs. Frontmatter and
// fenced or inline code stay text. Policy: off | audit | require (default audit).

const fs = require('node:fs');
const path = require('node:path');
const { createRequire } = require('node:module');
const { pathToFileURL } = require('node:url');

const POLICIES = new Set(['off', 'audit', 'require']);
const FLAGGED = new Set([
  'mdxjsEsm',
  'mdxFlowExpression',
  'mdxTextExpression',
  'mdxJsxFlowElement',
  'mdxJsxTextElement',
]);

const processors = new Map();

function readMdxPolicy(raw) {
  if (raw === undefined || raw === null || raw === '') return 'audit';
  const value = String(raw).trim().toLowerCase();
  if (!POLICIES.has(value)) throw new Error('MDX policy must be off, audit, or require');
  return value;
}

function splitFrontmatter(text) {
  const src = String(text || '');
  if (!(src.startsWith('---\n') || src.startsWith('---\r\n'))) return { body: src, lineOffset: 0 };
  const start = src.startsWith('---\r\n') ? 5 : 4;
  const fence = src.indexOf('\n---', start - 1);
  if (fence < 0) return { body: src, lineOffset: 0 };
  let after = fence + 4;
  if (src[after] === '\r') after += 1;
  if (src[after] === '\n') after += 1;
  const lineOffset = src.slice(0, after).split('\n').length - 1;
  return { body: src.slice(after), lineOffset };
}

function resolveParser(parserRoot) {
  const roots = [];
  if (parserRoot) roots.push(parserRoot);
  roots.push(__dirname);
  for (const root of roots) {
    const pkg = path.join(root, 'package.json');
    if (!fs.existsSync(pkg)) continue;
    try {
      return createRequire(pkg).resolve('@mdx-js/mdx');
    } catch {
      /* try the next root */
    }
  }
  throw new Error('MDX parser is not available');
}

async function processorFor(parserRoot) {
  const resolved = resolveParser(parserRoot);
  if (!processors.has(resolved)) {
    const mod = await import(pathToFileURL(resolved).href);
    processors.set(resolved, mod.createProcessor({ format: 'mdx' }));
  }
  return processors.get(resolved);
}

function kindOf(node) {
  if (node.type === 'mdxjsEsm') {
    const value = String(node.value || '').trimStart();
    if (value.startsWith('import')) return 'import';
    if (value.startsWith('export')) return 'export';
    return 'esm';
  }
  if (node.type === 'mdxFlowExpression' || node.type === 'mdxTextExpression') return 'expression';
  return 'jsx';
}

function walk(node, lineOffset, file, hits) {
  if (!node || typeof node !== 'object') return;
  if (FLAGGED.has(node.type)) {
    const line = node.position?.start?.line || 1;
    hits.push({ file, line: line + lineOffset, kind: kindOf(node) });
  }
  if (Array.isArray(node.children)) {
    for (const child of node.children) walk(child, lineOffset, file, hits);
  }
}

async function findMdxConstructs(text, { file = '', parserRoot } = {}) {
  const { body, lineOffset } = splitFrontmatter(text);
  const processor = await processorFor(parserRoot);
  let tree;
  try {
    tree = processor.parse(body);
  } catch (err) {
    const line = (err.line || err.place?.line || 1) + lineOffset;
    return [{ file, line, kind: 'parse' }];
  }
  const hits = [];
  walk(tree, lineOffset, file, hits);
  return hits;
}

async function scanMdxFiles(files, { parserRoot } = {}) {
  const findings = [];
  for (const item of files) {
    const hits = await findMdxConstructs(item.body, { file: item.file, parserRoot });
    findings.push(...hits);
  }
  return findings;
}

function formatFinding(finding, policy) {
  return `mdx-policy ${policy}: ${finding.file}:${finding.line} ${finding.kind}`;
}

async function applyMdxPolicy(findings, { policy, log }) {
  const mode = readMdxPolicy(policy);
  if (mode === 'off' || !findings.length) return findings;
  for (const finding of findings) log(formatFinding(finding, mode));
  if (mode === 'require') {
    const first = findings[0];
    throw new Error(
      `MDX policy require: ${first.file}:${first.line} ${first.kind} is not allowed in MDX content`,
    );
  }
  return findings;
}

function walkMdxFiles(dir, prefix = '') {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  for (const name of fs.readdirSync(dir)) {
    const rel = prefix ? `${prefix}/${name}` : name;
    const full = path.join(dir, name);
    const st = fs.statSync(full);
    if (st.isDirectory()) out.push(...walkMdxFiles(full, rel));
    else if (/\.mdx$/i.test(name)) out.push(rel);
  }
  return out;
}

async function checkMdxTree(dir, { policy, parserRoot, log, filePrefix = '' } = {}) {
  const mode = readMdxPolicy(policy);
  if (mode === 'off') return [];
  const files = walkMdxFiles(dir).map((rel) => ({
    file: filePrefix ? `${filePrefix}${rel}` : rel,
    body: fs.readFileSync(path.join(dir, rel), 'utf8'),
  }));
  const findings = await scanMdxFiles(files, { parserRoot });
  return applyMdxPolicy(findings, { policy: mode, log });
}

module.exports = {
  readMdxPolicy,
  findMdxConstructs,
  scanMdxFiles,
  applyMdxPolicy,
  checkMdxTree,
  formatFinding,
};
