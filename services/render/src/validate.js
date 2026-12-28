// Request validation for both capabilities (fleet-rendering PRD F1, F4, N1). Unknown keys are refused, every option
// has a closed set or a numeric range, and the size caps are checked in bytes before any engine sees the input.

import { invalid, RenderError } from './errors.js';

export const MERMAID_MAX_BYTES = 64 * 1024;
export const DRAWIO_MAX_BYTES = 1024 * 1024;
export const HTML_MAX_BYTES = 10 * 1024 * 1024;
export const MAX_PREVIEW_PAGES = 10;

// The curated families baked into the image (Dockerfile). A brand kit may pick one of these; it cannot upload a font.
export const FONT_FAMILIES = Object.freeze([
  'Inter',
  'Open Sans',
  'Noto Sans',
  'Liberation Sans',
  'DejaVu Sans',
  'Noto Serif',
  'Liberation Serif',
]);
export const PLATFORM_FONT = '"Inter", "Noto Sans", "Liberation Sans", sans-serif';

// brand.json `diagram` block (pageforge-collateral contract) keys this service maps to mermaid themeVariables.
const BRAND_COLOURS = Object.freeze([
  'primaryColor',
  'primaryTextColor',
  'primaryBorderColor',
  'secondaryColor',
  'tertiaryColor',
  'lineColor',
  'textColor',
  'background',
  'clusterBkg',
  'clusterBorder',
  'edgeLabelBackground',
]);
const COLOUR_RE = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/;

// Mermaid `%%{init: ...}%%` directives may restyle a diagram; they may not touch the sandbox or inject CSS.
const FORBIDDEN_DIRECTIVE_KEYS =
  /\b(securityLevel|secure|startOnLoad|maxTextSize|maxEdges|dompurifyConfig|themeCSS|htmlLabels|fontFamily)\b/;

const MERMAID_KEYS = new Set([
  'tenant',
  'source',
  'format',
  'scale',
  'theme',
  'brand',
  'layout',
  'background',
  'maxEdge',
  'maxNodes',
]);
const DRAWIO_KEYS = new Set([
  'tenant',
  'xml',
  'format',
  'scale',
  'background',
  'pageIndex',
  'maxEdge',
  'maxNodes',
]);
const HTML_KEYS = new Set([
  'tenant',
  'html',
  'paper',
  'landscape',
  'marginsIn',
  'printBackground',
  'preferCssPageSize',
  'scale',
  'previews',
]);
export const PAPER_INCHES = Object.freeze({
  A4: [8.27, 11.69],
  Letter: [8.5, 11],
  Legal: [8.5, 14],
  A5: [5.83, 8.27],
});

function rejectUnknown(body, allowed) {
  for (const key of Object.keys(body))
    if (!allowed.has(key)) throw invalid(`unexpected field ${key}`);
}

function oneOf(value, allowed, fallback, name) {
  if (value === undefined || value === null) return fallback;
  if (!allowed.includes(value)) throw invalid(`${name} must be one of ${allowed.join(', ')}`);
  return value;
}

function intIn(value, lo, hi, fallback, name) {
  if (value === undefined || value === null) return fallback;
  if (!Number.isInteger(value) || value < lo || value > hi)
    throw invalid(`${name} must be an integer from ${lo} to ${hi}`);
  return value;
}

function numIn(value, lo, hi, fallback, name) {
  if (value === undefined || value === null) return fallback;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < lo || value > hi)
    throw invalid(`${name} must be a number from ${lo} to ${hi}`);
  return value;
}

function bool(value, fallback, name) {
  if (value === undefined || value === null) return fallback;
  if (typeof value !== 'boolean') throw invalid(`${name} must be a boolean`);
  return value;
}

export function brandThemeVariables(brand) {
  if (!brand || typeof brand !== 'object' || Array.isArray(brand))
    throw invalid('theme brand needs a brand object (the brand.json diagram block)');
  const out = {};
  for (const [key, value] of Object.entries(brand)) {
    if (key === 'fontFamily') {
      if (!FONT_FAMILIES.includes(value))
        throw invalid(`brand.fontFamily must be one of ${FONT_FAMILIES.join(', ')}`);
      out.fontFamily = `"${value}", ${PLATFORM_FONT}`;
      continue;
    }
    if (!BRAND_COLOURS.includes(key)) throw invalid(`brand.${key} is not a supported diagram key`);
    if (typeof value !== 'string' || !COLOUR_RE.test(value))
      throw invalid(`brand.${key} must be a hex colour`);
    out[key] = value;
  }
  return out;
}

/** @returns the normalised mermaid request (source untouched; options defaulted). */
export function mermaidRequest(body) {
  rejectUnknown(body, MERMAID_KEYS);
  const source = body.source;
  if (typeof source !== 'string' || !source.trim())
    throw invalid('source is required (Mermaid text)');
  if (Buffer.byteLength(source, 'utf8') > MERMAID_MAX_BYTES)
    throw new RenderError(413, 'too_large', `source exceeds ${MERMAID_MAX_BYTES} bytes`);
  const directives = source.match(/%%\{[\s\S]*?\}%%/g) || [];
  for (const d of directives) {
    const hit = d.match(FORBIDDEN_DIRECTIVE_KEYS);
    if (hit) throw invalid(`init directive may not set ${hit[1]} (the renderer owns it)`);
  }
  const theme = oneOf(body.theme, ['default', 'neutral', 'brand'], 'default', 'theme');
  if (theme !== 'brand' && body.brand !== undefined)
    throw invalid('brand is only used with theme brand');
  return {
    source,
    format: oneOf(body.format, ['png', 'svg'], 'png', 'format'),
    scale: oneOf(body.scale, [1, 2], 2, 'scale'),
    theme,
    themeVariables: theme === 'brand' ? brandThemeVariables(body.brand) : {},
    layout: oneOf(body.layout, ['dagre', 'elk'], 'dagre', 'layout'),
    background: oneOf(body.background, ['white', 'transparent'], 'white', 'background'),
    maxEdge: intIn(body.maxEdge, 512, 8192, 4096, 'maxEdge'),
    maxNodes: intIn(body.maxNodes, 1, 200, 20, 'maxNodes'),
  };
}

export function drawioRequest(body) {
  rejectUnknown(body, DRAWIO_KEYS);
  const xml = body.xml;
  if (typeof xml !== 'string' || !xml.trim())
    throw invalid('xml is required (draw.io mxfile or mxGraphModel XML)');
  if (Buffer.byteLength(xml, 'utf8') > DRAWIO_MAX_BYTES)
    throw new RenderError(413, 'too_large', `xml exceeds ${DRAWIO_MAX_BYTES} bytes`);
  return {
    xml,
    format: oneOf(body.format, ['png', 'svg'], 'png', 'format'),
    scale: oneOf(body.scale, [1, 2], 2, 'scale'),
    background: oneOf(body.background, ['white', 'transparent'], 'white', 'background'),
    pageIndex: intIn(body.pageIndex, 0, 19, 0, 'pageIndex'),
    maxEdge: intIn(body.maxEdge, 512, 8192, 4096, 'maxEdge'),
    maxNodes: intIn(body.maxNodes, 1, 2000, 40, 'maxNodes'),
  };
}

export function htmlRequest(body, { maxPreviewPages = MAX_PREVIEW_PAGES } = {}) {
  rejectUnknown(body, HTML_KEYS);
  const html = body.html;
  if (typeof html !== 'string' || !html.trim())
    throw invalid('html is required (one self-contained HTML document)');
  if (Buffer.byteLength(html, 'utf8') > HTML_MAX_BYTES)
    throw new RenderError(413, 'too_large', `html exceeds ${HTML_MAX_BYTES} bytes`);
  const margins = { top: 0.4, right: 0.4, bottom: 0.4, left: 0.4 };
  if (body.marginsIn !== undefined) {
    if (!body.marginsIn || typeof body.marginsIn !== 'object' || Array.isArray(body.marginsIn))
      throw invalid('marginsIn must be an object');
    for (const [side, value] of Object.entries(body.marginsIn)) {
      if (!Object.hasOwn(margins, side)) throw invalid(`marginsIn.${side} is not a page side`);
      margins[side] = numIn(value, 0, 3, margins[side], `marginsIn.${side}`);
    }
  }
  return {
    html,
    paper: oneOf(body.paper, Object.keys(PAPER_INCHES), 'A4', 'paper'),
    landscape: bool(body.landscape, false, 'landscape'),
    margins,
    printBackground: bool(body.printBackground, true, 'printBackground'),
    preferCssPageSize: bool(body.preferCssPageSize, false, 'preferCssPageSize'),
    scale: numIn(body.scale, 0.1, 2, 1, 'scale'),
    previews: intIn(body.previews, 0, maxPreviewPages, Math.min(3, maxPreviewPages), 'previews'),
  };
}
