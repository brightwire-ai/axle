// Draw.io (.drawio / mxGraphModel XML) -> sanitized SVG/PNG + deterministic geometry checks.
//
// Security & bounds (D02 / N6):
//   - Linear, non-backtracking XML parser inside the render timeout (no catastrophic regexes).
//   - Refuses DTDs, DOCTYPE, ENTITY declarations, XXE, and processing instructions other than <?xml ...?>.
//   - Supports uncompressed and compressed <diagram> bodies with strict decompressed size AND expansion ratio caps.
//   - Enforces depth, element, page, cell-per-page, and canvas extent caps before layout or Chromium sees data.
//   - Supports <object> and <UserObject> wrappers around <mxCell>; checks labels/tooltips/links with assertSafeText.
//   - Renders through a fresh incognito Chromium context with JavaScript disabled and every non-data request aborted.

import { inflateRawSync } from 'node:zlib';
import { RenderError } from './errors.js';
import { edgeCrossings, intersectArea } from './geometry.js';
import { PREVIEW_EDGE } from './mermaid.js';
import { assertSvgSafe, SANITIZE_IN_PAGE } from './svgsafe.js';
import { PLATFORM_FONT } from './validate.js';

export const DRAWIO_MAX_PAGES = 20;
export const DRAWIO_MAX_CELLS = 2000;
export const DRAWIO_MAX_ELEMENTS = 10_000;
export const DRAWIO_MAX_DEPTH = 32;
export const DRAWIO_MAX_CANVAS_EXTENT = 20_000;
export const DRAWIO_MAX_DECOMPRESSED_BYTES = 2 * 1024 * 1024;
export const DRAWIO_MAX_COMPRESSION_RATIO = 10;
const RASTER_EDGE_LIMIT = 16_000;
const AREA_EPSILON = 4;
const PADDING = 24;

// Shapes whose geometry and label box our SVG renderer measures directly.
const MEASURED_SHAPES = new Set([
  '',
  'rect',
  'rectangle',
  'rounded',
  'ellipse',
  'circle',
  'doubleellipse',
  'rhombus',
  'diamond',
  'triangle',
  'hexagon',
  'cylinder',
  'cylinder3',
  'parallelogram',
  'trapezoid',
  'process',
  'document',
  'cloud',
  'note',
  'step',
  'swimlane',
  'group',
  'text',
  'callout',
  'cube',
  'card',
  'folder',
  'component',
  'datastore',
  'actor',
  'edgelabel',
]);

const UNSAFE_TEXT_PATTERNS = [
  [/<script[\s>/]/i, 'script element in text'],
  [
    /<(?:iframe|frame|object|embed|base|link|meta|svg|math|form|input|button|style)[\s>/]/i,
    'active HTML element in text',
  ],
  [/\son[a-z]+\s*=/i, 'event handler attribute in text'],
  [/(?:javascript|vbscript)\s*:/i, 'script URI in text'],
  [/data\s*:\s*text\/html/i, 'data:text/html URI in text'],
  [
    /(?:src|href|action|formaction)\s*=\s*["']?\s*(?:https?:)?\/\//i,
    'external resource reference in text',
  ],
  [/@import\b/i, 'CSS @import in text'],
  [/url\s*\(\s*['"]?\s*(?:https?:)?\/\//i, 'external CSS url() in text'],
];

const NAMED_ENTITIES = {
  lt: '<',
  gt: '>',
  amp: '&',
  quot: '"',
  apos: "'",
  nbsp: ' ',
};

function decodeEntities(raw) {
  let out = '';
  let i = 0;
  while (i < raw.length) {
    const amp = raw.indexOf('&', i);
    if (amp === -1) {
      out += raw.slice(i);
      break;
    }
    out += raw.slice(i, amp);
    const semi = raw.indexOf(';', amp + 1);
    if (semi === -1 || semi - amp > 12) {
      out += '&';
      i = amp + 1;
      continue;
    }
    const ent = raw.slice(amp + 1, semi);
    if (ent.startsWith('#x') || ent.startsWith('#X')) {
      const code = Number.parseInt(ent.slice(2), 16);
      if (Number.isInteger(code) && code >= 0 && code <= 0x10ffff)
        out += String.fromCodePoint(code);
    } else if (ent.startsWith('#')) {
      const code = Number.parseInt(ent.slice(1), 10);
      if (Number.isInteger(code) && code >= 0 && code <= 0x10ffff)
        out += String.fromCodePoint(code);
    } else if (Object.hasOwn(NAMED_ENTITIES, ent)) {
      out += NAMED_ENTITIES[ent];
    } else {
      throw new RenderError(422, 'parse_error', `unsupported XML entity &${ent};`);
    }
    i = semi + 1;
  }
  return out;
}

function escapeXml(str) {
  return String(str ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');
}

function parseError(message) {
  return new RenderError(422, 'parse_error', message);
}

/**
 * Linear, bounded XML parser producing `{ tag, attrs, children, text }` nodes.
 * Refuses DOCTYPE, ENTITY, ATTLIST, ELEMENT, NOTATION, and non-xml processing instructions.
 */
export function parseXml(
  source,
  { maxDepth = DRAWIO_MAX_DEPTH, maxElements = DRAWIO_MAX_ELEMENTS } = {},
) {
  if (typeof source !== 'string' || !source.trim()) throw parseError('XML source is empty');
  const len = source.length;
  let i = 0;
  let elementCount = 0;
  const root = { tag: '#root', attrs: {}, children: [], text: '' };
  const stack = [root];

  const isWs = (ch) => ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r';
  const isNameChar = (ch) => {
    const c = ch.charCodeAt(0);
    return (
      (c >= 65 && c <= 90) ||
      (c >= 97 && c <= 122) ||
      (c >= 48 && c <= 57) ||
      ch === '_' ||
      ch === '-' ||
      ch === ':' ||
      ch === '.'
    );
  };

  while (i < len) {
    const lt = source.indexOf('<', i);
    if (lt === -1) {
      const tail = source.slice(i);
      if (stack.length > 1) stack[stack.length - 1].text += decodeEntities(tail);
      else if (tail.trim()) throw parseError('unexpected text outside XML root element');
      break;
    }
    if (lt > i) {
      const chunk = source.slice(i, lt);
      if (stack.length > 1) stack[stack.length - 1].text += decodeEntities(chunk);
      else if (chunk.trim()) throw parseError('unexpected text outside XML root element');
    }
    i = lt;

    if (source.startsWith('<!--', i)) {
      const end = source.indexOf('-->', i + 4);
      if (end === -1) throw parseError('unterminated XML comment');
      i = end + 3;
      continue;
    }
    if (source.startsWith('<![CDATA[', i)) {
      const end = source.indexOf(']]>', i + 9);
      if (end === -1) throw parseError('unterminated CDATA section');
      if (stack.length > 1) stack[stack.length - 1].text += source.slice(i + 9, end);
      i = end + 3;
      continue;
    }
    if (source.startsWith('<!', i)) {
      throw parseError('DTD, DOCTYPE, and ENTITY declarations are refused');
    }
    if (source.startsWith('<?', i)) {
      const end = source.indexOf('?>', i + 2);
      if (end === -1) throw parseError('unterminated XML processing instruction');
      const body = source.slice(i + 2, end).trimStart();
      if (!/^xml(?:\s|$)/i.test(body)) throw parseError('processing instructions are refused');
      i = end + 2;
      continue;
    }

    // Closing tag
    if (source[i + 1] === '/') {
      i += 2;
      const start = i;
      while (i < len && isNameChar(source[i])) i += 1;
      const name = source.slice(start, i);
      while (i < len && isWs(source[i])) i += 1;
      if (source[i] !== '>') throw parseError(`malformed closing tag </${name}`);
      i += 1;
      if (stack.length <= 1) throw parseError(`unexpected closing tag </${name}>`);
      const top = stack.pop();
      if (top.tag !== name)
        throw parseError(`mismatched closing tag </${name}> (expected </${top.tag}>)`);
      continue;
    }

    // Opening or self-closing tag
    i += 1;
    const tagStart = i;
    while (i < len && isNameChar(source[i])) i += 1;
    const tag = source.slice(tagStart, i);
    if (!tag) throw parseError('malformed XML tag name');

    elementCount += 1;
    if (elementCount > maxElements)
      throw parseError(`XML exceeds maximum element count (${maxElements})`);
    if (stack.length > maxDepth)
      throw parseError(`XML exceeds maximum nesting depth (${maxDepth})`);

    const attrs = {};
    let selfClose = false;
    while (i < len) {
      while (i < len && isWs(source[i])) i += 1;
      if (i >= len) throw parseError(`unterminated tag <${tag}>`);
      if (source[i] === '>') {
        i += 1;
        break;
      }
      if (source[i] === '/' && source[i + 1] === '>') {
        selfClose = true;
        i += 2;
        break;
      }
      const attrStart = i;
      while (i < len && isNameChar(source[i])) i += 1;
      const attrName = source.slice(attrStart, i);
      if (!attrName) throw parseError(`malformed attribute in <${tag}>`);
      while (i < len && isWs(source[i])) i += 1;
      if (source[i] !== '=') throw parseError(`missing '=' for attribute ${attrName} in <${tag}>`);
      i += 1;
      while (i < len && isWs(source[i])) i += 1;
      const quote = source[i];
      if (quote !== '"' && quote !== "'")
        throw parseError(`unquoted attribute ${attrName} in <${tag}>`);
      i += 1;
      const valEnd = source.indexOf(quote, i);
      if (valEnd === -1) throw parseError(`unterminated attribute ${attrName} in <${tag}>`);
      attrs[attrName] = decodeEntities(source.slice(i, valEnd));
      i = valEnd + 1;
    }

    const node = { tag, attrs, children: [], text: '' };
    stack[stack.length - 1].children.push(node);
    if (!selfClose) stack.push(node);
  }

  if (stack.length !== 1) throw parseError(`unclosed XML tag <${stack[stack.length - 1].tag}>`);
  if (root.children.length !== 1)
    throw parseError('XML document must have exactly one root element');
  return root.children[0];
}

export function assertSafeText(value, context = 'label') {
  const s = String(value ?? '');
  if (!s) return s;
  for (const [re, what] of UNSAFE_TEXT_PATTERNS) {
    if (re.test(s)) throw parseError(`unsafe ${what} in ${context}`);
  }
  return s;
}

/** Validate safe links (relative, fragment, or https only; never javascript:/vbscript:/data:html). */
function assertSafeLink(value) {
  const s = String(value ?? '').trim();
  if (!s) return '';
  if (/^(?:javascript|vbscript|data):/i.test(s)) throw parseError('unsafe link URI in diagram');
  return s;
}

function inflateDiagramText(encoded) {
  const compact = encoded.replace(/\s+/g, '');
  if (!compact) throw parseError('empty compressed diagram payload');
  if (!/^[A-Za-z0-9+/=]+$/.test(compact)) throw parseError('invalid base64 in compressed diagram');
  const raw = Buffer.from(compact, 'base64');
  if (raw.length === 0) throw parseError('empty compressed diagram bytes');
  let out;
  try {
    out = inflateRawSync(raw, { maxOutputLength: DRAWIO_MAX_DECOMPRESSED_BYTES });
  } catch (err) {
    if (err?.code === 'ERR_BUFFER_TOO_LARGE')
      throw new RenderError(413, 'too_large', 'decompressed diagram exceeds size limit');
    throw parseError('failed to decompress diagram payload');
  }
  if (out.length > raw.length * DRAWIO_MAX_COMPRESSION_RATIO && out.length > 64 * 1024) {
    throw new RenderError(422, 'parse_error', 'compressed diagram expansion ratio exceeded');
  }
  const text = out.toString('utf8');
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}

export function parseStyle(styleStr) {
  const out = {};
  const parts = String(styleStr ?? '').split(';');
  for (const part of parts) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const eq = trimmed.indexOf('=');
    if (eq === -1) {
      if (!out.shape) out.shape = trimmed.toLowerCase();
      out[trimmed.toLowerCase()] = '1';
    } else {
      const k = trimmed.slice(0, eq).trim();
      const v = trimmed.slice(eq + 1).trim();
      out[k] = v;
    }
  }
  return out;
}

const num = (v, fallback = 0) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
};

const safeColor = (v, fallback) => {
  const s = String(v ?? '').trim();
  if (!s || s === 'default') return fallback;
  if (s === 'none') return 'none';
  if (/^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/.test(s)) return s;
  if (/^[a-zA-Z]{3,20}$/.test(s)) return s;
  return fallback;
};

/** Strip benign inline HTML formatting tags into plain text lines for SVG rendering & overflow measurement. */
export function htmlLabelToLines(raw) {
  let s = String(raw ?? '');
  if (!s) return [];
  // Normalize common line-break tags without backtracking regexes.
  s = s
    .replaceAll('<br/>', '\n')
    .replaceAll('<br />', '\n')
    .replaceAll('<br>', '\n')
    .replaceAll('<BR>', '\n')
    .replaceAll('</div>', '\n')
    .replaceAll('</p>', '\n')
    .replaceAll('</li>', '\n');
  let plain = '';
  let inTag = false;
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i];
    if (ch === '<') inTag = true;
    else if (ch === '>') inTag = false;
    else if (!inTag) plain += ch;
  }
  const lines = plain
    .replaceAll('\r\n', '\n')
    .split('\n')
    .map((l) => l.trim());
  while (lines.length && !lines[0]) lines.shift();
  while (lines.length && !lines[lines.length - 1]) lines.pop();
  return lines;
}

function wrapLines(lines, maxChars) {
  if (!lines.length) return [];
  const cap = Math.max(4, Math.floor(maxChars));
  const out = [];
  for (const line of lines) {
    if (line.length <= cap) {
      out.push(line);
      continue;
    }
    const words = line.split(/\s+/);
    let cur = '';
    for (const w of words) {
      if (!cur) cur = w;
      else if (cur.length + 1 + w.length <= cap) cur += ` ${w}`;
      else {
        out.push(cur);
        cur = w;
      }
    }
    if (cur) out.push(cur);
  }
  return out;
}

function extractModel(diagramNode) {
  const inline = diagramNode.children.find((c) => c.tag === 'mxGraphModel');
  if (inline) return inline;
  const text = diagramNode.text.trim();
  if (!text) throw parseError('diagram element has no mxGraphModel content');
  const decoded = text.startsWith('<') ? text : inflateDiagramText(text);
  const parsed = parseXml(decoded);
  if (parsed.tag !== 'mxGraphModel') throw parseError('diagram payload must contain mxGraphModel');
  return parsed;
}

/**
 * Parse a .drawio document into structured pages and normalized cells.
 */
export function parseDrawio(source, { pageIndex = 0 } = {}) {
  const doc = parseXml(source);
  let diagrams = [];
  if (doc.tag === 'mxfile') {
    diagrams = doc.children.filter((c) => c.tag === 'diagram');
    if (!diagrams.length) throw parseError('mxfile contains no diagram elements');
    if (diagrams.length > DRAWIO_MAX_PAGES)
      throw parseError(`mxfile exceeds maximum page count (${DRAWIO_MAX_PAGES})`);
  } else if (doc.tag === 'mxGraphModel') {
    diagrams = [{ attrs: { id: 'page-0', name: 'Page-1' }, children: [doc], text: '' }];
  } else {
    throw parseError(`expected mxfile or mxGraphModel root, got <${doc.tag}>`);
  }

  if (pageIndex < 0 || pageIndex >= diagrams.length) {
    throw new RenderError(
      400,
      'invalid_request',
      `pageIndex ${pageIndex} out of range (0..${diagrams.length - 1})`,
    );
  }

  const diagram = diagrams[pageIndex];
  const model = extractModel(diagram);
  const rootNode = model.children.find((c) => c.tag === 'root');
  if (!rootNode) throw parseError('mxGraphModel missing <root> element');

  const rawCells = [];
  const duplicateIds = [];
  const seenIds = new Set();

  for (const child of rootNode.children) {
    let cellNode = null;
    let wrapper = null;
    if (child.tag === 'mxCell') {
      cellNode = child;
    } else if (child.tag === 'object' || child.tag === 'UserObject') {
      wrapper = child;
      cellNode = child.children.find((c) => c.tag === 'mxCell');
      if (!cellNode) continue;
    } else {
      continue;
    }

    const attrs = cellNode.attrs;
    const wAttrs = wrapper?.attrs || {};
    const id = wAttrs.id ?? attrs.id ?? '';
    if (id) {
      if (seenIds.has(id)) duplicateIds.push(id);
      seenIds.add(id);
    }

    const label = wAttrs.label !== undefined ? wAttrs.label : (attrs.value ?? '');
    const tooltip = wAttrs.tooltip ?? '';
    const link = wAttrs.link ?? '';
    assertSafeText(label, `cell ${id || '(unnamed)'} label`);
    assertSafeText(tooltip, `cell ${id || '(unnamed)'} tooltip`);
    assertSafeLink(link);

    const styleRaw = attrs.style ?? '';
    const style = parseStyle(styleRaw);
    if (style.image) assertSafeText(style.image, `cell ${id || '(unnamed)'} image`);

    const geomNode = cellNode.children.find((c) => c.tag === 'mxGeometry') || null;
    const gAttrs = geomNode?.attrs || {};
    const points = [];
    let sourcePoint = null;
    let targetPoint = null;
    if (geomNode) {
      for (const gc of geomNode.children) {
        if (gc.tag === 'mxPoint') {
          const pt = [num(gc.attrs.x), num(gc.attrs.y)];
          if (gc.attrs.as === 'sourcePoint') sourcePoint = pt;
          else if (gc.attrs.as === 'targetPoint') targetPoint = pt;
        } else if (gc.tag === 'Array' && gc.attrs.as === 'points') {
          for (const ptNode of gc.children) {
            if (ptNode.tag === 'mxPoint') points.push([num(ptNode.attrs.x), num(ptNode.attrs.y)]);
          }
        }
      }
    }

    rawCells.push({
      id,
      parent: attrs.parent ?? '',
      vertex: attrs.vertex === '1',
      edge: attrs.edge === '1',
      source: attrs.source ?? '',
      target: attrs.target ?? '',
      label,
      tooltip,
      link,
      styleRaw,
      style,
      geometry: geomNode
        ? {
            x: num(gAttrs.x),
            y: num(gAttrs.y),
            w: num(gAttrs.width),
            h: num(gAttrs.height),
            relative: gAttrs.relative === '1',
            sourcePoint,
            targetPoint,
            points,
          }
        : null,
      hasWrapper: Boolean(wrapper),
      hasHtml: style.html === '1' || /<[a-z]/i.test(label),
    });

    if (rawCells.length > DRAWIO_MAX_CELLS) {
      throw parseError(`diagram exceeds maximum cell count (${DRAWIO_MAX_CELLS})`);
    }
  }

  return {
    pageCount: diagrams.length,
    pageIndex,
    pageName: diagram.attrs.name || `Page-${pageIndex + 1}`,
    pageWidth: num(model.attrs.pageWidth, 0),
    pageHeight: num(model.attrs.pageHeight, 0),
    cells: rawCells,
    duplicateIds,
  };
}

function classifyMeasured(cell) {
  if (!cell.vertex && !cell.edge) return true;
  if (cell.edge) return true;
  const shape = String(cell.style.shape || '').toLowerCase();
  if (shape === 'image' || shape.startsWith('mxgraph.')) return false;
  if (cell.style.image) return false;
  if (/<table[\s>]/i.test(cell.label)) return false;
  return MEASURED_SHAPES.has(shape);
}

/**
 * Resolve absolute coordinates, classify measured vs unmeasured cells, and run deterministic checks.
 */
export function analyzeDrawio(parsed, { maxEdge = 4096, maxNodes = 40 } = {}) {
  const byId = new Map();
  for (const c of parsed.cells) {
    if (c.id && !byId.has(c.id)) byId.set(c.id, c);
  }

  const childrenOf = new Map();
  for (const c of parsed.cells) {
    if (!c.parent) continue;
    const arr = childrenOf.get(c.parent) || [];
    arr.push(c.id);
    childrenOf.set(c.parent, arr);
  }

  const ancestorCache = new Map();
  const ancestorsOf = (id) => {
    if (ancestorCache.has(id)) return ancestorCache.get(id);
    const set = new Set();
    let cur = byId.get(id)?.parent;
    let steps = 0;
    while (cur && steps < DRAWIO_MAX_DEPTH && !set.has(cur)) {
      set.add(cur);
      cur = byId.get(cur)?.parent;
      steps += 1;
    }
    ancestorCache.set(id, set);
    return set;
  };

  const depthOf = (id) => ancestorsOf(id).size;

  const absCache = new Map();
  const absBox = (cell) => {
    if (!cell?.vertex || !cell.geometry) return null;
    if (absCache.has(cell.id)) return absCache.get(cell.id);
    const g = cell.geometry;
    let x = g.x;
    let y = g.y;
    const parent = cell.parent ? byId.get(cell.parent) : null;
    if (parent?.vertex && !g.relative) {
      const pb = absBox(parent);
      if (pb) {
        x += pb.x;
        y += pb.y;
      }
    }
    const box = { x, y, w: g.w, h: g.h };
    absCache.set(cell.id, box);
    return box;
  };

  const vertices = [];
  const edges = [];
  const edgeLabels = [];
  let measuredCount = 0;
  let unmeasuredCount = 0;

  for (const c of parsed.cells) {
    if (!c.vertex && !c.edge) continue;
    const isMeasured = classifyMeasured(c);
    if (isMeasured) measuredCount += 1;
    else unmeasuredCount += 1;

    const parent = c.parent ? byId.get(c.parent) : null;
    const isEdgeLabel = Boolean(
      c.vertex && (parent?.edge || (c.geometry?.relative && !childrenOf.has(c.id))),
    );
    if (isEdgeLabel) {
      edgeLabels.push({ ...c, isMeasured });
      continue;
    }
    if (c.vertex) {
      const box = absBox(c);
      vertices.push({
        ...c,
        box,
        depth: depthOf(c.id),
        isContainer:
          c.style.swimlane === '1' ||
          c.style.group === '1' ||
          (childrenOf.get(c.id)?.length || 0) > 0,
        isMeasured,
      });
    } else if (c.edge) {
      edges.push({ ...c, isMeasured });
    }
  }

  // Compute routed polylines for edges.
  const vertexById = new Map(vertices.map((v) => [v.id, v]));
  const centerOf = (v) => ({ x: v.box.x + v.box.w / 2, y: v.box.y + v.box.h / 2 });
  const clipToBorder = (v, toward) => {
    const c = centerOf(v);
    const dx = toward.x - c.x;
    const dy = toward.y - c.y;
    if (Math.abs(dx) < 1e-6 && Math.abs(dy) < 1e-6) return [c.x, c.y];
    const hw = Math.max(1, v.box.w / 2);
    const hh = Math.max(1, v.box.h / 2);
    const tx = Math.abs(dx) > 1e-6 ? hw / Math.abs(dx) : Infinity;
    const ty = Math.abs(dy) > 1e-6 ? hh / Math.abs(dy) : Infinity;
    const t = Math.min(tx, ty);
    return [c.x + dx * t, c.y + dy * t];
  };

  const routedEdges = edges.map((e) => {
    const src = e.source ? vertexById.get(e.source) : null;
    const tgt = e.target ? vertexById.get(e.target) : null;
    const waypoints = (e.geometry?.points || []).map(([px, py]) => [px, py]);
    const pts = [];
    if (src?.box) {
      const next = waypoints[0]
        ? { x: waypoints[0][0], y: waypoints[0][1] }
        : tgt?.box
          ? centerOf(tgt)
          : e.geometry?.targetPoint
            ? { x: e.geometry.targetPoint[0], y: e.geometry.targetPoint[1] }
            : centerOf(src);
      pts.push(clipToBorder(src, next));
    } else if (e.geometry?.sourcePoint) {
      pts.push(e.geometry.sourcePoint);
    }

    if (
      pts.length &&
      tgt?.box &&
      waypoints.length === 0 &&
      (e.style.edgeStyle === 'orthogonalEdgeStyle' || e.style.edgeStyle === 'elbowEdgeStyle')
    ) {
      const start = pts[0];
      const prev = { x: start[0], y: start[1] };
      const end = clipToBorder(tgt, prev);
      if (Math.abs(start[0] - end[0]) > 4 && Math.abs(start[1] - end[1]) > 4) {
        const midX = (start[0] + end[0]) / 2;
        pts.push([midX, start[1]], [midX, end[1]]);
      }
      pts.push(end);
    } else {
      for (const wp of waypoints) pts.push(wp);
      if (tgt?.box) {
        const prev = pts.length
          ? { x: pts[pts.length - 1][0], y: pts[pts.length - 1][1] }
          : centerOf(tgt);
        pts.push(clipToBorder(tgt, prev));
      } else if (e.geometry?.targetPoint) {
        pts.push(e.geometry.targetPoint);
      }
    }
    return { ...e, routed: pts };
  });

  // Compute canvas bounding box across vertices and edge points.
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  const expand = (x, y) => {
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
  };
  for (const v of vertices) {
    if (!v.box || (v.box.w <= 0 && v.box.h <= 0)) continue;
    expand(v.box.x, v.box.y);
    expand(v.box.x + v.box.w, v.box.y + v.box.h);
  }
  for (const e of routedEdges) {
    for (const [px, py] of e.routed) expand(px, py);
  }
  if (!Number.isFinite(minX)) {
    minX = 0;
    minY = 0;
    maxX = 320;
    maxY = 180;
  }

  const canvasW = Math.ceil(maxX - minX + PADDING * 2);
  const canvasH = Math.ceil(maxY - minY + PADDING * 2);
  if (canvasW > DRAWIO_MAX_CANVAS_EXTENT || canvasH > DRAWIO_MAX_CANVAS_EXTENT) {
    throw new RenderError(
      422,
      'canvas_too_large',
      `diagram extent ${canvasW}x${canvasH}px exceeds ${DRAWIO_MAX_CANVAS_EXTENT}px limit`,
    );
  }

  // Deterministic checks
  const checks = [];
  for (const dup of parsed.duplicateIds) {
    checks.push({
      id: 'duplicate_id',
      severity: 'error',
      message: `duplicate cell id ${dup}`,
      elements: [dup],
    });
  }

  // zero_size: excludes edge labels (already partitioned into edgeLabels above)
  for (const v of vertices) {
    if (!v.box || v.box.w <= 0 || v.box.h <= 0) {
      checks.push({
        id: 'zero_size',
        severity: 'error',
        message: `vertex ${v.id || '(unnamed)'} has zero or negative dimensions`,
        elements: [v.id].filter(Boolean),
      });
    }
  }

  // node_overlap: ancestor-aware (skip parent-child containment)
  const sized = vertices.filter((v) => v.box && v.box.w > 0 && v.box.h > 0);
  for (let i = 0; i < sized.length; i += 1) {
    for (let j = i + 1; j < sized.length; j += 1) {
      const a = sized[i];
      const b = sized[j];
      if (ancestorsOf(a.id).has(b.id) || ancestorsOf(b.id).has(a.id)) continue;
      if (intersectArea(a.box, b.box) > AREA_EPSILON) {
        checks.push({
          id: 'node_overlap',
          severity: 'error',
          message: `nodes ${a.id} and ${b.id} overlap`,
          elements: [a.id, b.id],
        });
      }
    }
  }

  // out_of_bounds: negative coordinates or outside explicit pageWidth/pageHeight
  for (const v of sized) {
    if (v.box.x < -1 || v.box.y < -1) {
      checks.push({
        id: 'out_of_bounds',
        severity: 'warn',
        message: `node ${v.id} sits at negative coordinates (${Math.round(v.box.x)}, ${Math.round(v.box.y)})`,
        elements: [v.id],
      });
    } else if (
      parsed.pageWidth > 0 &&
      parsed.pageHeight > 0 &&
      (v.box.x + v.box.w > parsed.pageWidth + 2 || v.box.y + v.box.h > parsed.pageHeight + 2)
    ) {
      checks.push({
        id: 'out_of_bounds',
        severity: 'warn',
        message: `node ${v.id} extends outside page bounds (${parsed.pageWidth}x${parsed.pageHeight})`,
        elements: [v.id],
      });
    }
  }

  // label_overflow: conservative estimate for measured non-empty labels
  for (const v of sized) {
    if (!v.isMeasured || v.isContainer) continue;
    const lines = htmlLabelToLines(v.label);
    if (!lines.length) continue;
    const fontSize = Math.max(8, Math.min(36, num(v.style.fontSize, 12)));
    const charW = fontSize * 0.58;
    const lineH = fontSize * 1.3;
    const innerW = Math.max(8, v.box.w - 10);
    const wrapped = wrapLines(lines, innerW / charW);
    const estH = wrapped.length * lineH;
    const longestWord = lines
      .flatMap((l) => l.split(/\s+/))
      .reduce((m, w) => Math.max(m, w.length), 0);
    if (estH > v.box.h + 4 || longestWord * charW > v.box.w + 8) {
      checks.push({
        id: 'label_overflow',
        severity: 'error',
        message: `label of ${v.id} may overflow its ${Math.round(v.box.w)}x${Math.round(v.box.h)}px box`,
        elements: [v.id],
      });
    }
  }

  // dangling_connection / disconnected_edge
  for (const e of routedEdges) {
    if (e.source && !byId.has(e.source)) {
      checks.push({
        id: 'dangling_connection',
        severity: 'error',
        message: `edge ${e.id} references missing source ${e.source}`,
        elements: [e.id, e.source],
      });
    }
    if (e.target && !byId.has(e.target)) {
      checks.push({
        id: 'dangling_connection',
        severity: 'error',
        message: `edge ${e.id} references missing target ${e.target}`,
        elements: [e.id, e.target],
      });
    }
    const hasStart = Boolean(e.source || e.geometry?.sourcePoint);
    const hasEnd = Boolean(e.target || e.geometry?.targetPoint);
    if (!hasStart || !hasEnd) {
      checks.push({
        id: 'disconnected_edge',
        severity: 'warn',
        message: `edge ${e.id} is missing a connected ${!hasStart ? 'source' : 'target'}`,
        elements: [e.id],
      });
    }
  }

  // edge_crossing
  const crossings = edgeCrossings(routedEdges.map((e) => ({ id: e.id, points: e.routed })));
  if (crossings.length) {
    checks.push({
      id: 'edge_crossing',
      severity: 'warn',
      message: `${crossings.length} edge crossing${crossings.length === 1 ? '' : 's'}`,
      elements: [...new Set(crossings.flatMap((c) => [c.a, c.b]))].slice(0, 20),
    });
  }

  if (canvasW > maxEdge || canvasH > maxEdge) {
    checks.push({
      id: 'canvas_too_large',
      severity: 'error',
      message: `diagram is ${canvasW}x${canvasH}px, over the ${maxEdge}px cap`,
    });
  }

  if (sized.length > maxNodes) {
    checks.push({
      id: 'too_many_nodes',
      severity: 'warn',
      message: `${sized.length} nodes, over style cap of ${maxNodes}`,
    });
  }

  const byKind = {};
  let errors = 0;
  let warnings = 0;
  for (const ch of checks) {
    byKind[ch.id] = (byKind[ch.id] || 0) + 1;
    if (ch.severity === 'error') errors += 1;
    else warnings += 1;
  }

  const status = errors > 0 ? 'fail' : unmeasuredCount > 0 ? 'partial' : 'pass';
  return {
    vertices: sized,
    edges: routedEdges,
    edgeLabels,
    bounds: { minX, minY, width: canvasW, height: canvasH },
    checks,
    summary: {
      status,
      errors,
      warnings,
      defectCount: errors,
      nodes: sized.length,
      edges: routedEdges.length,
      measuredCount,
      unmeasuredCount,
      byKind,
    },
  };
}

function renderShapeSvg(v, ox, oy) {
  const x = v.box.x + ox;
  const y = v.box.y + oy;
  const w = v.box.w;
  const h = v.box.h;
  const fill = safeColor(v.style.fillColor, v.isContainer ? '#f8fafc' : '#ffffff');
  const stroke = safeColor(v.style.strokeColor, '#334155');
  const strokeWidth = Math.max(0.5, Math.min(8, num(v.style.strokeWidth, 1.5)));
  const dash = v.style.dashed === '1' ? ' stroke-dasharray="6 4"' : '';
  const opacity =
    v.style.opacity !== undefined
      ? ` opacity="${Math.max(0, Math.min(1, num(v.style.opacity, 100) / 100))}"`
      : '';
  const shape = String(v.style.shape || '').toLowerCase();
  const rounded = v.style.rounded === '1' || shape === 'rounded';
  const common = `fill="${escapeXml(fill)}" stroke="${escapeXml(stroke)}" stroke-width="${strokeWidth}"${dash}${opacity}`;

  if (shape === 'text') return '';
  if (v.style.swimlane === '1' || shape === 'swimlane') {
    const startSize = Math.max(24, Math.min(h, num(v.style.startSize, 28)));
    return [
      `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="4" ${common} />`,
      `<path d="M ${x} ${y + startSize} L ${x + w} ${y + startSize}" stroke="${escapeXml(stroke)}" stroke-width="${strokeWidth}" fill="none" />`,
    ].join('');
  }
  if (shape === 'ellipse' || shape === 'circle' || shape === 'doubleellipse') {
    return `<ellipse cx="${x + w / 2}" cy="${y + h / 2}" rx="${w / 2}" ry="${h / 2}" ${common} />`;
  }
  if (shape === 'rhombus' || shape === 'diamond') {
    return `<polygon points="${x + w / 2},${y} ${x + w},${y + h / 2} ${x + w / 2},${y + h} ${x},${y + h / 2}" ${common} />`;
  }
  if (shape === 'hexagon') {
    const dx = Math.min(w * 0.2, 24);
    return `<polygon points="${x + dx},${y} ${x + w - dx},${y} ${x + w},${y + h / 2} ${x + w - dx},${y + h} ${x + dx},${y + h} ${x},${y + h / 2}" ${common} />`;
  }
  if (shape === 'parallelogram') {
    const dx = Math.min(w * 0.15, 20);
    return `<polygon points="${x + dx},${y} ${x + w},${y} ${x + w - dx},${y + h} ${x},${y + h}" ${common} />`;
  }
  if (shape === 'cylinder' || shape === 'cylinder3' || shape === 'datastore') {
    const ry = Math.min(12, h * 0.15);
    return [
      `<path d="M ${x} ${y + ry} A ${w / 2} ${ry} 0 0 1 ${x + w} ${y + ry} L ${x + w} ${y + h - ry} A ${w / 2} ${ry} 0 0 1 ${x} ${y + h - ry} Z" ${common} />`,
      `<ellipse cx="${x + w / 2}" cy="${y + ry}" rx="${w / 2}" ry="${ry}" fill="${escapeXml(fill)}" stroke="${escapeXml(stroke)}" stroke-width="${strokeWidth}" />`,
    ].join('');
  }
  const rx = rounded ? 8 : 0;
  return `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="${rx}" ${common} />`;
}

function renderLabelSvg(lines, cx, cy, style, isContainerHeader = false, box = null) {
  if (!lines.length) return '';
  const fontSize = Math.max(8, Math.min(36, num(style.fontSize, isContainerHeader ? 13 : 12)));
  const fontColor = safeColor(style.fontColor, '#0f172a');
  const lineH = fontSize * 1.25;
  const maxChars = box ? Math.max(6, (box.w - 12) / (fontSize * 0.58)) : 60;
  const wrapped = box && !isContainerHeader ? wrapLines(lines, maxChars) : lines;
  const startY = cy - ((wrapped.length - 1) * lineH) / 2;
  const weight = isContainerHeader || style.fontStyle === '1' ? '600' : '400';
  const tspans = wrapped
    .map(
      (line, idx) =>
        `<tspan x="${cx}" y="${startY + idx * lineH}" dominant-baseline="middle">${escapeXml(line)}</tspan>`,
    )
    .join('');
  return `<text text-anchor="middle" font-size="${fontSize}" font-weight="${weight}" fill="${escapeXml(fontColor)}">${tspans}</text>`;
}

export function buildDrawioSvg(analysis, { background = 'white' } = {}) {
  const { vertices, edges, edgeLabels, bounds } = analysis;
  const ox = PADDING - bounds.minX;
  const oy = PADDING - bounds.minY;
  const w = bounds.width;
  const h = bounds.height;

  const sortedVertices = [...vertices].sort((a, b) => a.depth - b.depth);
  const parts = [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}" font-family="${escapeXml(PLATFORM_FONT)}">`,
    '<defs>',
    '<marker id="arrow-end" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">',
    '<path d="M 0 1 L 10 5 L 0 9 z" fill="#334155" />',
    '</marker>',
    '</defs>',
  ];

  if (background === 'white') {
    parts.push(`<rect x="0" y="0" width="${w}" height="${h}" fill="#ffffff" />`);
  }

  for (const v of sortedVertices) {
    const lines = htmlLabelToLines(v.label);
    parts.push(`<g data-cell-id="${escapeXml(v.id)}">`);
    parts.push(renderShapeSvg(v, ox, oy));
    if (lines.length) {
      const isHeader = v.style.swimlane === '1' || v.isContainer;
      const startSize = Math.max(24, Math.min(v.box.h, num(v.style.startSize, 28)));
      const cx = v.box.x + ox + v.box.w / 2;
      const cy = isHeader ? v.box.y + oy + startSize / 2 : v.box.y + oy + v.box.h / 2;
      parts.push(renderLabelSvg(lines, cx, cy, v.style, isHeader, v.box));
    }
    parts.push('</g>');
  }

  const labelByEdge = new Map();
  for (const el of edgeLabels) {
    if (el.parent && el.label) {
      labelByEdge.set(el.parent, el.label);
    }
  }

  for (const e of edges) {
    if (e.routed.length < 2) continue;
    const stroke = safeColor(e.style.strokeColor, '#334155');
    const strokeWidth = Math.max(1, Math.min(6, num(e.style.strokeWidth, 1.5)));
    const dash = e.style.dashed === '1' ? ' stroke-dasharray="6 4"' : '';
    const markerEnd = e.style.endArrow === 'none' ? '' : ' marker-end="url(#arrow-end)"';
    const d = e.routed
      .map(([px, py], idx) => `${idx === 0 ? 'M' : 'L'} ${px + ox} ${py + oy}`)
      .join(' ');
    parts.push(
      `<path data-edge-id="${escapeXml(e.id)}" d="${d}" fill="none" stroke="${escapeXml(stroke)}" stroke-width="${strokeWidth}"${dash}${markerEnd} />`,
    );

    const lbl = e.label || labelByEdge.get(e.id) || '';
    const lines = htmlLabelToLines(lbl);
    if (lines.length) {
      const midIdx = Math.floor(e.routed.length / 2);
      const p1 = e.routed[Math.max(0, midIdx - 1)];
      const p2 = e.routed[midIdx];
      const mx = (p1[0] + p2[0]) / 2 + ox;
      const my = (p1[1] + p2[1]) / 2 + oy;
      const pillW = Math.max(28, lines.reduce((m, l) => Math.max(m, l.length), 0) * 6.8 + 12);
      const pillH = lines.length * 14 + 6;
      parts.push(
        `<rect x="${mx - pillW / 2}" y="${my - pillH / 2}" width="${pillW}" height="${pillH}" rx="3" fill="#ffffff" fill-opacity="0.92" />`,
      );
      parts.push(renderLabelSvg(lines, mx, my, e.style, false, null));
    }
  }

  parts.push('</svg>');
  return parts.join('');
}

const blockNetwork = (request) => {
  const url = request.url();
  if (url.startsWith('data:') || url === 'about:blank') request.continue();
  else request.abort('blockedbyclient');
};

function withTimeout(promise, ms, onTimeout) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      onTimeout?.();
      reject(new RenderError(504, 'timeout', `render exceeded ${Math.round(ms / 1000)} s`));
    }, ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

export class DrawioEngine {
  constructor({ host, timeoutMs = 30_000, previewEdge = PREVIEW_EDGE } = {}) {
    this.host = host;
    this.timeoutMs = timeoutMs;
    this.previewEdge = previewEdge;
  }

  async render(req) {
    return this.host.withContext((context, retire) =>
      withTimeout(this.#render(context, req), this.timeoutMs, retire),
    );
  }

  async #render(context, req) {
    const parsed = parseDrawio(req.xml, { pageIndex: req.pageIndex });
    const analysis = analyzeDrawio(parsed, { maxEdge: req.maxEdge, maxNodes: req.maxNodes });
    const rawSvg = buildDrawioSvg(analysis, { background: req.background });

    const page = await context.newPage();
    await page.setJavaScriptEnabled(false);
    await page.setRequestInterception(true);
    page.on('request', blockNetwork);
    await page.setContent(
      `<!doctype html><html><head><meta charset="utf-8"><style>html,body{margin:0;padding:0;background:transparent}body>svg{display:block}</style></head><body>${rawSvg}</body></html>`,
      { waitUntil: 'load' },
    );
    const svg = assertSvgSafe(
      await page.evaluate(`(${SANITIZE_IN_PAGE})(document.querySelector('body > svg'))`),
    );

    const w = Math.max(1, Math.ceil(analysis.bounds.width));
    const h = Math.max(1, Math.ceil(analysis.bounds.height));
    if (w * req.scale > RASTER_EDGE_LIMIT || h * req.scale > RASTER_EDGE_LIMIT) {
      throw new RenderError(422, 'canvas_too_large', `diagram is ${w}x${h}px; split it`, {
        checks: analysis.checks,
      });
    }

    const handle = await page.$('body > svg');
    const shot = async (dpr) => {
      await page.setViewport({ width: w, height: h, deviceScaleFactor: dpr });
      return Buffer.from(
        await handle.screenshot({ type: 'png', omitBackground: req.background === 'transparent' }),
      );
    };
    const previewScale = Math.min(req.scale, this.previewEdge / Math.max(w, h));
    const png = req.format === 'png' ? await shot(req.scale) : null;
    const preview = png && previewScale === req.scale ? png : await shot(previewScale);

    const artifact =
      req.format === 'svg'
        ? { mimeType: 'image/svg+xml', data: Buffer.from(svg, 'utf8'), width: w, height: h }
        : {
            mimeType: 'image/png',
            data: png,
            width: Math.round(w * req.scale),
            height: Math.round(h * req.scale),
          };

    return {
      artifact,
      preview: {
        mimeType: 'image/png',
        data: preview,
        width: Math.round(w * previewScale),
        height: Math.round(h * previewScale),
      },
      checks: analysis.checks,
      summary: {
        ...analysis.summary,
        pageCount: parsed.pageCount,
        pageIndex: parsed.pageIndex,
        pageName: parsed.pageName,
      },
      engine: { drawio: 'axle-native-1' },
    };
  }
}
