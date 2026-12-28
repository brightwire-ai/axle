import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { inflateRawSync } from 'node:zlib';
import { repairDiagramXml } from '@drawio/mcp/src/repair-xml.js';
import { wellFormedError } from '@drawio/mcp/src/xml-check.js';

export const MAX_XML_BYTES = 1024 * 1024;
export const MAX_XML_DEPTH = 32;
export const MAX_DECOMPRESSED_BYTES = 2 * 1024 * 1024;
export const MAX_COMPRESSION_RATIO = 10;

const UNSAFE_PATTERNS: Array<[RegExp, string]> = [
  [/<!(?:DOCTYPE|ENTITY|ATTLIST|ELEMENT|NOTATION)\b/i, 'DTD/ENTITY declarations are refused'],
  [/<script[\s>/]/i, 'script elements are refused'],
  [/<(?:iframe|frame|embed|base|link|meta)\b/i, 'active HTML elements are refused'],
  [/\son[a-z]+\s*=/i, 'inline event handlers are refused'],
  [/(?:javascript|vbscript)\s*:/i, 'script URIs are refused'],
  [/data\s*:\s*text\/html/i, 'data:text/html URIs are refused'],
  [/\b(?:src|href)\s*=\s*["']?\s*(?:https?:)?\/\//i, 'external resource URLs are refused'],
];

export interface ShapeCatalogEntry {
  name: string;
  style: string;
  category: string;
  keywords: string[];
}

export const OFFLINE_SHAPES: readonly ShapeCatalogEntry[] = [
  {
    name: 'Rounded Box',
    style: 'rounded=1;whiteSpace=wrap;html=1;',
    category: 'general',
    keywords: ['box', 'service', 'node', 'component', 'card'],
  },
  {
    name: 'Container / Swimlane',
    style: 'swimlane;startSize=28;fillColor=#f8fafc;strokeColor=#334155;',
    category: 'container',
    keywords: ['swimlane', 'group', 'zone', 'cluster', 'boundary', 'vpc'],
  },
  {
    name: 'Database / Cylinder',
    style: 'shape=cylinder3;whiteSpace=wrap;html=1;boundedLbl=1;size=12;',
    category: 'storage',
    keywords: ['database', 'db', 'storage', 'cylinder', 'store', 'bucket'],
  },
  {
    name: 'Decision Diamond',
    style: 'rhombus;whiteSpace=wrap;html=1;',
    category: 'flowchart',
    keywords: ['decision', 'diamond', 'branch', 'condition', 'if'],
  },
  {
    name: 'Circle / Ellipse',
    style: 'ellipse;whiteSpace=wrap;html=1;',
    category: 'flowchart',
    keywords: ['start', 'end', 'circle', 'ellipse', 'state', 'event'],
  },
  {
    name: 'Hexagon',
    style: 'shape=hexagon;perimeter=hexagonPerimeter2;whiteSpace=wrap;html=1;',
    category: 'general',
    keywords: ['hexagon', 'prepare', 'worker', 'api', 'gateway'],
  },
  {
    name: 'Parallelogram',
    style: 'shape=parallelogram;perimeter=parallelogramPerimeter;whiteSpace=wrap;html=1;',
    category: 'flowchart',
    keywords: ['io', 'input', 'output', 'queue', 'stream', 'events'],
  },
  {
    name: 'Orthogonal Connector',
    style: 'edgeStyle=orthogonalEdgeStyle;rounded=0;orthogonalLoop=1;jettySize=auto;html=1;',
    category: 'edge',
    keywords: ['arrow', 'edge', 'line', 'connector', 'orthogonal', 'flow'],
  },
  {
    name: 'Dashed Connector',
    style: 'edgeStyle=orthogonalEdgeStyle;dashed=1;endArrow=open;html=1;',
    category: 'edge',
    keywords: ['dashed', 'async', 'optional', 'dependency', 'edge'],
  },
];

export function searchOfflineShapes(query: string, limit = 8): ShapeCatalogEntry[] {
  const q = query.trim().toLowerCase();
  const cap = Math.max(1, Math.min(20, limit));
  if (!q) return OFFLINE_SHAPES.slice(0, cap);
  const terms = q.split(/\s+/);
  return OFFLINE_SHAPES.filter((entry) => {
    const hay = `${entry.name} ${entry.category} ${entry.keywords.join(' ')}`.toLowerCase();
    return terms.every((t) => hay.includes(t));
  }).slice(0, cap);
}

const require = createRequire(import.meta.url);
function packageRoot(): string {
  const pkgPath = require.resolve('@drawio/mcp/package.json');
  return dirname(pkgPath);
}

export type ReferenceTopic = 'xml-essentials' | 'xml-reference' | 'mermaid-reference';

export function getOfflineReference(topic: ReferenceTopic): string {
  const file =
    topic === 'xml-essentials'
      ? 'xml-essentials.md'
      : topic === 'mermaid-reference'
        ? 'mermaid-reference.md'
        : 'xml-reference.md';
  return readFileSync(join(packageRoot(), 'src', file), 'utf8');
}

export function checkXmlDepth(xml: string, maxDepth = MAX_XML_DEPTH): void {
  let depth = 0;
  let i = 0;
  const len = xml.length;
  while (i < len) {
    const lt = xml.indexOf('<', i);
    if (lt === -1) break;
    if (xml.startsWith('<!--', lt)) {
      const end = xml.indexOf('-->', lt + 4);
      if (end === -1) throw new Error('unterminated XML comment');
      i = end + 3;
      continue;
    }
    if (xml.startsWith('<![CDATA[', lt)) {
      const end = xml.indexOf(']]>', lt + 9);
      if (end === -1) throw new Error('unterminated CDATA');
      i = end + 3;
      continue;
    }
    const gt = xml.indexOf('>', lt + 1);
    if (gt === -1) throw new Error('unterminated XML tag');
    const tag = xml.slice(lt + 1, gt);
    if (tag.startsWith('?')) {
      i = gt + 1;
      continue;
    }
    if (tag.startsWith('/')) {
      depth = Math.max(0, depth - 1);
    } else if (!tag.endsWith('/')) {
      depth += 1;
      if (depth > maxDepth) {
        throw new Error(`XML nesting depth exceeds ${maxDepth}`);
      }
    }
    i = gt + 1;
  }
}

export function checkCompressedDiagrams(xml: string): void {
  let idx = 0;
  while (idx < xml.length) {
    const start = xml.indexOf('<diagram', idx);
    if (start === -1) break;
    const gt = xml.indexOf('>', start);
    if (gt === -1) break;
    if (xml[gt - 1] === '/') {
      idx = gt + 1;
      continue;
    }
    const end = xml.indexOf('</diagram>', gt + 1);
    if (end === -1) break;
    const body = xml.slice(gt + 1, end).trim();
    if (body && !body.startsWith('<')) {
      const compact = body.replace(/\s+/g, '');
      const raw = Buffer.from(compact, 'base64');
      if (raw.length > 0) {
        let out: Buffer;
        try {
          out = inflateRawSync(raw, { maxOutputLength: MAX_DECOMPRESSED_BYTES });
        } catch {
          throw new Error('compressed diagram payload failed bounds check');
        }
        if (out.length > raw.length * MAX_COMPRESSION_RATIO && out.length > 64 * 1024) {
          throw new Error('compressed diagram expansion ratio exceeded');
        }
      }
    }
    idx = end + 10;
  }
}

export function assertSafeDrawioXml(xml: string): void {
  if (typeof xml !== 'string' || !xml.trim()) {
    throw new Error('XML input is required');
  }
  if (Buffer.byteLength(xml, 'utf8') > MAX_XML_BYTES) {
    throw new Error(`XML exceeds ${MAX_XML_BYTES} byte limit`);
  }
  for (const [re, message] of UNSAFE_PATTERNS) {
    if (re.test(xml)) throw new Error(message);
  }
  checkXmlDepth(xml, MAX_XML_DEPTH);
  checkCompressedDiagrams(xml);
}

export function validateAndRepairDrawioXml(xml: string): {
  ok: boolean;
  repaired: boolean;
  xml: string;
  error?: string;
} {
  assertSafeDrawioXml(xml);
  const res = repairDiagramXml(xml);
  const candidate = typeof res?.xml === 'string' ? res.xml : xml;
  assertSafeDrawioXml(candidate);
  const err = wellFormedError(candidate);
  if (err) {
    return { ok: false, repaired: candidate !== xml, xml: candidate, error: err };
  }
  return { ok: true, repaired: candidate !== xml, xml: candidate };
}
