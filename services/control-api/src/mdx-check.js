// Content-safety check for MDX pages. Parses each body with the MDX parser and
// reports import, export, expression, and JSX constructs. Frontmatter and
// fenced or inline code stay text.

import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';

const FLAGGED = new Set([
  'mdxjsEsm',
  'mdxFlowExpression',
  'mdxTextExpression',
  'mdxJsxFlowElement',
  'mdxJsxTextElement',
]);

let processor;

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

async function processorFor() {
  if (!processor) {
    const resolved = createRequire(import.meta.url).resolve('@mdx-js/mdx');
    const mod = await import(pathToFileURL(resolved).href);
    processor = mod.createProcessor({ format: 'mdx' });
  }
  return processor;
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

export async function findMdxConstructs(text, { file = '' } = {}) {
  const { body, lineOffset } = splitFrontmatter(text);
  const proc = await processorFor();
  let tree;
  try {
    tree = proc.parse(body);
  } catch (err) {
    const line = (err.line || err.place?.line || 1) + lineOffset;
    return [{ file, line, kind: 'parse' }];
  }
  const hits = [];
  walk(tree, lineOffset, file, hits);
  return hits;
}
