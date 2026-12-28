// Read-only auditor for runner dispatch examples in documentation.
//
// It extracts dispatch examples from Markdown or plain text and classifies each one against the
// live parser (assertCardOnlyDispatch, isSitePreviewPushBody, assertSitePreviewPushBody). It also
// reports lines that state a size limit for the brief or the runner body. It is a report, not a
// gate: it reads the text it is given, writes no file, and opens no network connection.

import { assertCardOnlyDispatch, CARD_DISPATCH_BRIEF_KEYS } from './card-dispatch.js';
import {
  assertSitePreviewPushBody,
  isSitePreviewPushBody,
  MAX_BODY,
  RUNNER_BRIEF_MAX_BYTES,
} from './runners.js';

/**
 * `operator` is `POST /api/runners`, `hub` is `POST /api/hub/runners`, `tenant` is
 * `POST /api/tenants/<slug>/runners`.
 */
export const DISPATCH_ROUTES = Object.freeze(['operator', 'hub', 'tenant']);

const EXCERPT_MAX = 160;
const ROUTE_LOOKBACK_LINES = 3;
const BRIEF_KEYS = new Set(CARD_DISPATCH_BRIEF_KEYS);
const CARD_KEYS = new Set(['card', 'cardId']);

// A dispatch route ends at `/runners`. `/api/runners/<id>`, `/api/runners/<id>/ready`, a list
// query (`/api/runners?state=`) and a read (`GET /api/runners`, `get /api/runners`,
// `**GET** /api/runners`, `GET: /api/runners`) are runner routes that take no dispatch body: an
// example whose nearest route is one of them is skipped.
const RUNNER_ROUTE_RE = /\/api\/(tenants\/[^\s/]+\/runners|hub\/runners|runners)(?![\w-])/g;
// A method that takes no dispatch body, directly before a path. Between the two: spaces, Markdown
// or table markup, a colon, then anything joined to the path (a host, a quote, a backtick).
const NON_DISPATCH_METHODS = 'GET|HEAD|PUT|PATCH|DELETE|OPTIONS|TRACE|CONNECT';
const METHOD_BEFORE_PATH_RE = new RegExp(
  `(?:(?<![A-Za-z0-9])|(?<=(?:^|\\s)-X))(${NON_DISPATCH_METHODS})[\\s\`*_~:|"'()[\\]<>]+\\S*$`,
  'i',
);
// A method that ends the line before a path that starts its own line. Upper case only.
const METHOD_AT_LINE_END_RE = new RegExp(
  `(?<![A-Za-z0-9])(?:${NON_DISPATCH_METHODS})[\\s\`*_~:|"')\\]>]*$`,
);
const PATH_STARTS_LINE_RE = /^[\s`*_~"'([<]*\S*$/;
// `POST or GET /api/runners`: the route is named for a dispatch as well.
const DISPATCH_METHOD_ALSO_RE = /(?<![A-Za-z0-9])POST[`*_~]*\s*(?:\/|,|\bor\b|\band\b)\s*[`*_~]*$/i;
// Where a method that is not upper case still reads as a method: wrapped in markup, or at the
// start of a line, a list item, a quote or a table cell, or after `curl -X` or `--request`.
const METHOD_MARKUP_RE = /(?:^|[^\w`*])[`*_[]+$/;
const METHOD_OPENING_RE = /(?:^|\||(?:^|\s)(?:[-+>]|\d+[.)]|-X|--request))$/;
// The nearest route is a route that is not a dispatch route.
const NON_DISPATCH = 'non-dispatch';

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function splitLines(text) {
  return String(text ?? '')
    .replace(/\r\n?/g, '\n')
    .split('\n');
}

/** True when the text before a path names a method that takes no dispatch body. */
function nonDispatchMethodBefore(before, prev) {
  const match = METHOD_BEFORE_PATH_RE.exec(before);
  if (!match) return PATH_STARTS_LINE_RE.test(before) && METHOD_AT_LINE_END_RE.test(prev.trimEnd());
  const lead = before.slice(0, match.index);
  if (DISPATCH_METHOD_ALSO_RE.test(lead)) return false;
  if (match[1] === match[1].toUpperCase()) return true;
  // `To get /api/runners working` is prose, not a method.
  return METHOD_MARKUP_RE.test(lead) || METHOD_OPENING_RE.test(lead.replace(/[\s`*_~[("'<]+$/, ''));
}

/**
 * Runner route mentions on line `index`, in order: `[{ index, route }]`. `route` is the dispatch
 * route, or null for a runner route that is not a dispatch route.
 */
function routeMentions(lines, index) {
  const line = lines[index];
  const prev = index > 0 ? lines[index - 1] : '';
  const out = [];
  for (const match of line.matchAll(RUNNER_ROUTE_RE)) {
    const after = line[match.index + match[0].length];
    const tail = match[1];
    let route = tail.startsWith('tenants/')
      ? 'tenant'
      : tail === 'hub/runners'
        ? 'hub'
        : 'operator';
    if (after === '/' || after === '?') route = null;
    else if (nonDispatchMethodBefore(line.slice(0, match.index), prev)) route = null;
    out.push({ index: match.index, route });
  }
  return out;
}

/**
 * Every `/api/` path mention on one line, in order: `[{ index, route }]`. `route` is the dispatch
 * route, or null for any path that is not a dispatch route, runner route or not.
 */
function apiMentions(lines, index) {
  const byIndex = new Map(routeMentions(lines, index).map((mention) => [mention.index, mention]));
  const out = [];
  for (const match of lines[index].matchAll(/\/api\//g))
    out.push(byIndex.get(match.index) ?? { index: match.index, route: null });
  return out;
}

/**
 * The last `/api/` path mention on a line: its dispatch route, NON_DISPATCH for any other path,
 * or null when the line names no path.
 */
function lastRouteOn(lines, index) {
  const mentions = apiMentions(lines, index);
  if (!mentions.length) return null;
  return mentions[mentions.length - 1].route ?? NON_DISPATCH;
}

/**
 * Route named on the nearest of the 3 non-empty lines before `index`: a dispatch route,
 * NON_DISPATCH when the nearest `/api/` path is not a dispatch route, or null. The lookback
 * stops at the first line that names a path: it never walks past it to an earlier route.
 */
function precedingRoute(lines, index) {
  let seen = 0;
  for (let j = index - 1; j >= 0 && seen < ROUTE_LOOKBACK_LINES; j -= 1) {
    if (!lines[j].trim()) continue;
    seen += 1;
    const route = lastRouteOn(lines, j);
    if (route) return route;
  }
  return null;
}

/**
 * Route named on the same line as a shape at `at`. The nearest `/api/` path before the shape
 * decides: a dispatch route, or NON_DISPATCH for any other path. With no path before the shape,
 * the nearest `/api/` path after it decides. Null when the line names no path for the shape.
 */
function sameLineRoute(lines, index, at) {
  const mentions = apiMentions(lines, index);
  const nearest =
    mentions.findLast((mention) => mention.index < at) ??
    mentions.find((mention) => mention.index > at);
  if (!nearest) return null;
  return nearest.route ?? NON_DISPATCH;
}

/**
 * A fence opening line. As in CommonMark, the info string of a backtick fence holds no backtick,
 * so an inline code span that starts with three backticks does not open a fence.
 */
function fenceOpen(line) {
  const match = /^\s*(`{3,}|~{3,})(.*)$/.exec(line);
  if (!match) return null;
  if (match[1][0] === '`' && match[2].includes('`')) return null;
  const lang = /^\s*(\S*)/.exec(match[2])[1];
  return { marker: match[1], lang: lang.toLowerCase() };
}

function isFenceClose(line, marker) {
  const text = line.trim();
  if (text.length < marker.length) return false;
  for (const ch of text) if (ch !== marker[0]) return false;
  return true;
}

/** Index of the brace that closes the group opened at `start`, or -1. Double-quoted text is opaque. */
function closingIndex(text, start, open, close) {
  let depth = 0;
  let inString = false;
  for (let i = start; i < text.length; i += 1) {
    const ch = text[i];
    if (inString) {
      if (ch === '\\') i += 1;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === open) depth += 1;
    else if (ch === close) {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function looseScalar(word) {
  if (/^-?\d+(?:\.\d+)?$/.test(word)) return Number(word);
  if (word === 'true') return true;
  if (word === 'false') return false;
  if (word === 'null') return null;
  return word;
}

/**
 * Normalize an inline shape such as `{repo, title, body?, task: {kind: edit, ops: [...]}}` into a
 * candidate object. A bare key maps to the placeholder `<key>`, an optional key (`key?`) to
 * `<key?>`. A written value is kept: a quoted string, a number, a bare word, or a nested object.
 * An array that is not JSON becomes the placeholder `<key>`. `...` is skipped. Null when the text
 * is not a key list.
 */
function parseLooseObject(text) {
  let i = 0;
  const skipSpace = () => {
    while (i < text.length && /\s/.test(text[i])) i += 1;
  };
  const quoted = () => {
    const quote = text[i];
    let out = '';
    i += 1;
    while (i < text.length && text[i] !== quote) {
      if (text[i] === '\\' && i + 1 < text.length) i += 1;
      out += text[i];
      i += 1;
    }
    if (i >= text.length) return null;
    i += 1;
    return out;
  };
  const value = (key) => {
    if (text[i] === '{') {
      const nested = object();
      return nested === null ? undefined : nested;
    }
    if (text[i] === '[') {
      const end = closingIndex(text, i, '[', ']');
      if (end === -1) return undefined;
      const raw = text.slice(i, end + 1);
      i = end + 1;
      try {
        return JSON.parse(raw);
      } catch {
        return `<${key}>`;
      }
    }
    if (text[i] === '"' || text[i] === "'") {
      const str = quoted();
      return str === null ? undefined : str;
    }
    const start = i;
    while (i < text.length && text[i] !== ',' && text[i] !== '}') i += 1;
    const word = text.slice(start, i).trim();
    return word ? looseScalar(word) : undefined;
  };
  const object = () => {
    if (text[i] !== '{') return null;
    i += 1;
    const out = {};
    for (;;) {
      skipSpace();
      if (i >= text.length) return null;
      if (text[i] === '}') {
        i += 1;
        return out;
      }
      if (text.startsWith('...', i) || text[i] === '…') {
        i += text[i] === '…' ? 1 : 3;
        skipSpace();
        if (text[i] === ',') i += 1;
        continue;
      }
      let key = null;
      if (text[i] === '"' || text[i] === "'") {
        key = quoted();
      } else {
        const match = /^[A-Za-z_][\w.-]*/.exec(text.slice(i));
        if (match) {
          key = match[0];
          i += key.length;
        }
      }
      if (!key || key === '__proto__') return null;
      let optional = false;
      if (text[i] === '?') {
        optional = true;
        i += 1;
      }
      skipSpace();
      let val = optional ? `<${key}?>` : `<${key}>`;
      if (text[i] === ':') {
        i += 1;
        skipSpace();
        val = value(key);
        if (val === undefined) return null;
        skipSpace();
      }
      if (text[i] === ',') i += 1;
      else if (text[i] !== '}') return null;
      out[key] = val;
    }
  };
  const parsed = object();
  skipSpace();
  return parsed !== null && i === text.length ? parsed : null;
}

function parseJsonObject(text) {
  try {
    const value = JSON.parse(text);
    return { value: isPlainObject(value) ? value : null, error: null };
  } catch (err) {
    return { value: null, error: String(err?.message || err) };
  }
}

function hasDispatchKey(value) {
  return Object.keys(value).some((key) => CARD_KEYS.has(key) || BRIEF_KEYS.has(key));
}

/** Inline shapes on one line. A shape needs a dispatch route on its line, or just above it. */
function inlineExamples(lines, index, source) {
  const line = lines[index];
  const out = [];
  let from = 0;
  while (from < line.length) {
    const start = line.indexOf('{', from);
    if (start === -1) break;
    const end = closingIndex(line, start, '{', '}');
    if (end === -1) break;
    from = end + 1;
    // `/api/tenants/{slug}/runners` and `${VAR}` are not bodies.
    const before = start > 0 ? line[start - 1] : '';
    if (before === '/' || before === '$') continue;
    const raw = line.slice(start, end + 1);
    const value = parseJsonObject(raw).value ?? parseLooseObject(raw);
    if (!value || Object.keys(value).length === 0) continue;
    // A shape whose nearest path on its line is not a dispatch route belongs to that path.
    let route = sameLineRoute(lines, index, start);
    // A wrapped example (a route line, then the body) counts only when the body is dispatch-like.
    if (!route) route = hasDispatchKey(value) ? precedingRoute(lines, index) : null;
    if (!route || route === NON_DISPATCH) continue;
    out.push({ source, line: index + 1, kind: 'inline', route, raw, value, parseError: null });
  }
  return out;
}

/**
 * Examples from one fenced block labeled `json` or unlabeled. A block that is valid JSON but not
 * an object (an array, a string, a number) holds no example, and no line inside it is scanned.
 */
function fenceExamples(lines, openIndex, endIndex, lang, source) {
  const first = openIndex + 1;
  let start = first;
  while (start < endIndex && !lines[start].trim()) start += 1;
  if (start >= endIndex) return [];
  const example = (line, route, raw, value, parseError) => ({
    source,
    line: line + 1,
    kind: 'json',
    route,
    raw: raw.trim(),
    value,
    parseError,
  });

  const whole = lines.slice(first, endIndex).join('\n');
  const parsed = parseJsonObject(whole);
  if (parsed.value) {
    // A block whose nearest route is not a dispatch route is not a dispatch example.
    const route = precedingRoute(lines, openIndex);
    return route === NON_DISPATCH ? [] : [example(start, route, whole, parsed.value, null)];
  }
  if (!parsed.error) return [];
  let parseError = parsed.error;
  let errorLine = start;
  let errorRaw = whole;

  // `POST /api/runners` on its own line, then the JSON body. The nearest path above the body
  // decides: a path that is not a dispatch route means the body belongs to that path.
  let bodyStart = -1;
  for (let j = start; j < endIndex; j += 1) {
    if (lines[j].trim().startsWith('{')) {
      bodyStart = j;
      break;
    }
  }
  let headRoute = null;
  for (let j = bodyStart - 1; j >= start && !headRoute; j -= 1) headRoute = lastRouteOn(lines, j);
  if (headRoute === NON_DISPATCH) return [];
  if (headRoute) {
    // The body is the example, whether it parses or not: same line and raw either way.
    const rest = lines.slice(bodyStart, endIndex).join('\n');
    const body = parseJsonObject(rest);
    if (body.value) return [example(bodyStart, headRoute, rest, body.value, null)];
    if (body.error) parseError = body.error;
    errorLine = bodyStart;
    errorRaw = rest;
  }
  let contentRoute = null;
  for (let j = start; j < endIndex && !contentRoute; j += 1)
    contentRoute = routeMentions(lines, j).find((mention) => mention.route)?.route ?? null;

  const route = headRoute ?? contentRoute ?? precedingRoute(lines, openIndex);
  if (lang !== 'json') {
    // JSON that is broken only by a trailing comma is a broken body, not an inline shape.
    const strict = parseJsonObject(errorRaw.replace(/,(\s*[}\]])/g, '$1')).value;
    if (strict && route && route !== NON_DISPATCH)
      return [example(errorLine, route, errorRaw, null, parseError)];
    // An unlabeled block may hold inline shapes; those win over a parse error.
    const inline = [];
    for (let j = start; j < endIndex; j += 1) inline.push(...inlineExamples(lines, j, source));
    if (inline.length) return inline;
    if (bodyStart === -1) return [];
  }
  if (!route || route === NON_DISPATCH) return [];
  return [example(errorLine, route, errorRaw, null, parseError)];
}

/**
 * Extract runner dispatch examples from Markdown or plain text.
 * @returns {{ source: string, line: number, kind: 'json'|'inline', route: string|null,
 *   raw: string, value: object|null, parseError: string|null }[]}
 */
export function extractDispatchExamples(text, { source = '' } = {}) {
  const lines = splitLines(text);
  const out = [];
  for (let i = 0; i < lines.length; i += 1) {
    const open = fenceOpen(lines[i]);
    if (!open) {
      out.push(...inlineExamples(lines, i, source));
      continue;
    }
    let end = i + 1;
    while (end < lines.length && !isFenceClose(lines[end], open.marker)) end += 1;
    const found =
      open.lang === 'json' || open.lang === ''
        ? fenceExamples(lines, i, end, open.lang, source)
        : null;
    if (found) out.push(...found);
    else for (let j = i + 1; j < end; j += 1) out.push(...inlineExamples(lines, j, source));
    i = end;
  }
  return out;
}

/** Run a live parser function. Never throws: a refusal comes back as its message. */
function attempt(fn) {
  try {
    return { ok: true, value: fn(), message: null };
  } catch (err) {
    return { ok: false, value: undefined, message: String(err?.message || err) };
  }
}

function namesCard(value) {
  return (value.card != null && value.card !== '') || (value.cardId != null && value.cardId !== '');
}

function isPlaceholder(ref) {
  return typeof ref === 'string' && /^<[^<>]*>$/.test(ref.trim());
}

/**
 * The explicit route, else the example route, else `operator`. Fail closed: an explicit route
 * that is not a dispatch route reads as `operator`, never as the example route.
 */
function effectiveRoute(explicit, inferred) {
  const route = explicit ?? inferred;
  return DISPATCH_ROUTES.includes(route) ? route : 'operator';
}

function classifyValue(example, options) {
  const result = (verdict, reason, parserMessage = null, extraKeys = []) => ({
    verdict,
    reason,
    parserMessage,
    extraKeys,
  });
  if (isPlainObject(example) && example.parseError)
    return result('unparseable', `the example does not parse: ${example.parseError}`);
  const value = isPlainObject(example) ? example.value : null;
  if (!isPlainObject(value)) return result('not-dispatch', 'the example is not a JSON object');

  const explicit = isPlainObject(options) ? options : {};
  const route = effectiveRoute(explicit.route, example.route);
  const slug = explicit.slug ?? 'example';
  const contentRepo = explicit.contentRepo ?? null;
  const extraKeys = Object.keys(value).filter(
    (key) => !CARD_KEYS.has(key) && value[key] !== undefined,
  );

  // Fail closed: card-only only when the live parser accepts the whole body.
  const cardOnly = attempt(() => assertCardOnlyDispatch(value));
  if (cardOnly.ok) return result('card-only', 'the live parser accepts the body', null, extraKeys);

  if (namesCard(value)) {
    const ref = attempt(() => assertCardOnlyDispatch({ card: value.card, cardId: value.cardId }));
    if (!ref.ok) {
      const placeholder = isPlaceholder(value.card) || isPlaceholder(value.cardId);
      return result(
        'invalid-card-ref',
        placeholder
          ? 'the card reference is a placeholder the live parser refuses'
          : 'the live parser refuses the card reference',
        ref.message,
        extraKeys,
      );
    }
    return result(
      'card-with-extras',
      `the body names a card and also carries ${extraKeys.join(', ')}`,
      cardOnly.message,
      extraKeys,
    );
  }

  const previewShape = attempt(() => isSitePreviewPushBody(value));
  let parserMessage = cardOnly.message;
  let refusedPreview = false;
  if (previewShape.ok && previewShape.value === true) {
    if (route !== 'tenant')
      return result(
        'preview-on-wrong-route',
        `the cardless preview push is accepted only on the tenant route, not ${route}`,
        cardOnly.message,
        extraKeys,
      );
    const preview = attempt(() => assertSitePreviewPushBody(value, { slug, contentRepo }));
    if (preview.ok)
      return result(
        'site-preview-push',
        'the live parser accepts the tenant preview push',
        null,
        extraKeys,
      );
    parserMessage = preview.message;
    refusedPreview = true;
  }

  const briefKeys = extraKeys.filter((key) => BRIEF_KEYS.has(key));
  if (briefKeys.length)
    return result(
      'obsolete-inline',
      refusedPreview
        ? `the body has no card and the live parser refuses it as a preview push; it carries ${briefKeys.join(', ')}`
        : `the body has no card and carries ${briefKeys.join(', ')}`,
      parserMessage,
      extraKeys,
    );
  // An empty or null card key is card-like: the live parser refuses it, so it is reported.
  if (Object.keys(value).some((key) => CARD_KEYS.has(key) && value[key] !== undefined))
    return result('invalid-card-ref', 'the card reference is empty', cardOnly.message, extraKeys);
  return result('not-dispatch', 'the body names no card and no brief field', null, extraKeys);
}

/**
 * Classify one extracted example against the live parser. The effective route is the explicit
 * `route`, else `example.route`, else `operator` (the strictest reading). Never throws.
 * @returns {{ verdict: string, reason: string, parserMessage: string|null, extraKeys: string[] }}
 */
export function classifyDispatchExample(example, options = {}) {
  try {
    return classifyValue(example, options);
  } catch (err) {
    return {
      verdict: 'not-dispatch',
      reason: 'the example could not be read',
      parserMessage: String(err?.message || err),
      extraKeys: [],
    };
  }
}

const SIZE_RE =
  /(\d{1,3}(?:[,_]\d{3})+|\d+(?:\.\d+)?)[\s-]*(?:UTF-8[\s-]+)?(KiB|KB|bytes?)\b|(\d+)\s*\*\s*1024\b/gi;
const BRIEF_SUBJECT_RE = /\bbriefs?\b|RUNNER_BRIEF_MAX_BYTES/i;
const BODY_SUBJECT_RE = /\bbody\b|MAX_BODY/i;
// A bare integer assigned or compared to a byte-valued constant: `RUNNER_BRIEF_MAX_BYTES = 7500`,
// `MAX_BODY: 8192`, `"MAX_BODY": 8192`, `8192 === MAX_BODY`. The constant states the unit, so the
// number needs none. A number that starts a product or a shift (`2 * 4096`) is not the limit.
const BYTE_CONSTANT = '(?<!\\w)(?:RUNNER_BRIEF_MAX_BYTES|MAX_BODY)(?!\\w)';
const BARE_INTEGER = '(\\d{1,3}(?:[,_]\\d{3})+|\\d+)(?!\\w|\\.\\d|\\s*(?:\\*|<<|\\/(?![/*])))';
const CONSTANT_VALUE_RE = new RegExp(
  `${BYTE_CONSTANT}["'\`\\]]*\\s*(?:={1,3}|:)\\s*["'\`]?${BARE_INTEGER}` +
    `|(?<![\\w.,])${BARE_INTEGER}\\s*===?\\s*${BYTE_CONSTANT}`,
  'g',
);

/**
 * Lines that state a size limit for the brief or the runner body. A table row is one line.
 * `matches-brief-limit`: the stated limit is RUNNER_BRIEF_MAX_BYTES. `body-limit-stated-as-brief`:
 * a line about the brief states the body limit (8 KiB) and does not also state the brief limit.
 * `other-limit`: anything else. A size needs a unit, except a bare integer assigned or compared
 * to the constant `RUNNER_BRIEF_MAX_BYTES` or `MAX_BODY`, which is a number of bytes.
 * @returns {{ source: string, line: number, text: string, limitBytes: number, verdict: string }[]}
 */
export function checkBriefLimitMentions(text, { source = '' } = {}) {
  const out = [];
  splitLines(text).forEach((line, index) => {
    const aboutBrief = BRIEF_SUBJECT_RE.test(line);
    if (!aboutBrief && !BODY_SUBJECT_RE.test(line)) return;
    // Stated sizes by the index of their number, so a number with a unit is reported once.
    const stated = new Map();
    for (const match of line.matchAll(SIZE_RE)) {
      let bytes;
      if (match[3] !== undefined) bytes = Number(match[3]) * 1024;
      else {
        const amount = Number(match[1].replace(/[,_]/g, ''));
        // A decimal amount (7.3 KiB) rounds down to whole bytes.
        bytes = /^k/i.test(match[2]) ? Math.floor(amount * 1024) : amount;
      }
      stated.set(match.index, bytes);
    }
    for (const match of line.matchAll(CONSTANT_VALUE_RE)) {
      const digits = match[1] ?? match[2];
      const at =
        match[1] !== undefined ? match.index + match[0].length - digits.length : match.index;
      if (!stated.has(at)) stated.set(at, Number(digits.replace(/[,_]/g, '')));
    }
    const limits = [...stated.entries()]
      .sort(([a], [b]) => a - b)
      .map(([, bytes]) => bytes)
      .filter((bytes) => Number.isSafeInteger(bytes) && bytes > 0);
    const statesBriefLimit = limits.includes(RUNNER_BRIEF_MAX_BYTES);
    for (const limitBytes of limits) {
      let verdict = 'other-limit';
      if (limitBytes === RUNNER_BRIEF_MAX_BYTES) verdict = 'matches-brief-limit';
      else if (aboutBrief && limitBytes === MAX_BODY && !statesBriefLimit)
        verdict = 'body-limit-stated-as-brief';
      out.push({ source, line: index + 1, text: line.trim(), limitBytes, verdict });
    }
  });
  return out;
}

const REDACTED = '<redacted>';
// Names whose value is a credential. A name is split into words at `_`, `-`, `.`, an acronym
// boundary and a camelCase boundary, so `access_token`, `X-Amz-Security-Token`, `clientSecret`,
// `APIToken`, `_token` and `api-key` all match.
const SENSITIVE_NAMES = new Set(['key', 'code', 'session', 'sessionid']);
const SENSITIVE_WORDS = new Set([
  'token',
  'secret',
  'secrets',
  'password',
  'passwords',
  'passwd',
  'pwd',
  'passphrase',
  'sig',
  'signature',
  'credential',
  'credentials',
  'auth',
  'authorization',
  'bearer',
  'cookie',
  'cookies',
  'jwt',
  'apikey',
]);
const KEY_QUALIFIERS = new Set(['api', 'access', 'private', 'signing', 'client', 'master']);
const SESSION_QUALIFIERS = new Set(['id', 'key']);
// `tokens` is a credential list, unless the name counts tokens (`max_tokens`, `tokensUsed`).
const COUNT_WORDS = new Set([
  'max',
  'min',
  'num',
  'count',
  'total',
  'limit',
  'budget',
  'input',
  'output',
  'prompt',
  'completion',
  'used',
  'usage',
  'remaining',
]);
// A header whose whole value is a credential: `Authorization`, `Proxy-Authorization`, `Cookie`,
// `Set-Cookie`. The value has spaces, commas and quoted parameters, so it is taken as a whole.
const WHOLE_VALUE_WORDS = new Set(['authorization', 'cookie', 'cookies']);
// A value that is already a placeholder is kept: `<token>`, `$TOKEN`, `${TOKEN}`, `{{token}}`,
// `...`, `***`, and the bare words `null`, `true` and `false`.
const PLACEHOLDER =
  '<[^<>]*>|\\$\\{[^{}]*\\}|\\{\\{[^{}]*\\}\\}|\\$[A-Za-z_]\\w*|\\.{3}|…|\\*+|null|true|false';
const PLACEHOLDER_RE = new RegExp(`^(?:${PLACEHOLDER})$`);
// A value that is placeholders only, each up to a space or the end: `<scheme> <token>`.
const PLACEHOLDERS_ONLY_RE = new RegExp(`^(?:(?:${PLACEHOLDER})[.,;:)\\]}]*(?:\\s+|$))+$`);
// A placeholder that starts a header value, up to a space, a quote or the end.
const LEADING_PLACEHOLDER_RE = new RegExp(
  `^(?:${PLACEHOLDER})(?=[.,;:)\\]}]*(?:\\s|\\\\*["'\`]|$))`,
);
// Authentication scheme words. A scheme word stays; what follows it is the credential.
const AUTH_SCHEMES =
  'Bearer|Basic|Token|Digest|Negotiate|NTLM|ApiKey|Bot|SSWS|AWS4-HMAC-SHA256|AWS|OAuth|Hawk|HMAC|DPoP';
const AUTH_SCHEME_RE = new RegExp(`^(${AUTH_SCHEMES})\\s+(.*)$`, 'i');
// `name: value`: a JSON or loose-object field (quoted or bare key) and a header line. Group 2 is
// the quote that closes a quoted key.
const FIELD_NAME_RE = /(?<![\w.%-])([\w-][\w.-]*)(\\*["'])?\s*:=?\s*/g;
const FIELD_BARE_RE = new RegExp(
  `(?:(?:${AUTH_SCHEMES})\\s+)?(?:<[^<>]{0,80}>|[^\\s,;"'\`}\\])]+)`,
  'iy',
);
// `name=value`, `name = value`, `name => value`: a URL query or fragment parameter, a form field,
// an assignment. `==` is a comparison.
const ASSIGN_NAME_RE = /(?<![\w.%-])([\w-][\w.-]*)(?:\\*["']\]?)?\s*=(?!=)>?\s*/g;
const ASSIGN_BARE_RE = /[^\s&#"'`]+/y;
// `--name value`: a command-line option. The next option is not a value.
const OPTION_NAME_RE = /(?<![\w-])(--[A-Za-z][\w-]*)\s+(?=\\*["']?[^\s"'\\-])/g;
// `-u user:password`, `--user user:password`. In quotes, the password may hold spaces.
const USER_OPTION_RE =
  /(?<![\w-])(-u|--(?:proxy-)?user)(\s+|=)(\\*["']?)[^\s:"'`\\]*:([^\s"'`\\]+)/g;
const USER_OPTION_QUOTED_RE =
  /(?<![\w-])(-u|--(?:proxy-)?user)(\s+|=)(\\*["'])[^:"'`\\]*:([^"'`\\]+)/g;
const BARE_TAIL_RE = /[)\]}.,;:]+$/;
// A bare `Bearer <value>`, quoted or not. The value is a credential whatever it looks like, a
// short lower-case word too (`Bearer secret`), so prose after the word is replaced as well. Only
// an explicit placeholder stays: `<token>`, `$TOKEN`, `${TOKEN}` and `{{token}}` do not match
// here, and `...` is kept.
const BEARER_RE = /\b(Bearer)(\s+\\*["'`]?)([A-Za-z0-9._~+/=-]+)/gi;
const BEARER_PLACEHOLDER_RE = /^\.{3}[.,;:]?$/;
// Well-known credential shapes: a private key block (PGP too), GitHub tokens, `sk-` keys, Slack
// tokens, AWS access key ids, JWTs and Google API keys.
const CREDENTIAL_SHAPE_RES = [
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----.*?(?:-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----|$)/g,
  /(?<![A-Za-z0-9])(?:gh[pousr]_[A-Za-z0-9]{8,}|github_pat_[A-Za-z0-9_]{8,})/g,
  /(?<![A-Za-z0-9])sk-[A-Za-z0-9_-]{16,}/g,
  /(?<![A-Za-z0-9])(?:xox[a-z]|xapp)-[A-Za-z0-9-]{8,}/g,
  /(?<![A-Za-z0-9])(?:AKIA|ASIA)[0-9A-Z]{16}(?![A-Za-z0-9])/g,
  /(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}(?:\.[A-Za-z0-9_-]*)?/g,
  /(?<![A-Za-z0-9])AIza[0-9A-Za-z_-]{20,}/g,
];
// Generic scrubber: an unbroken run of 32 or more token characters that mixes digits with
// letters, either all hexadecimal or in both cases.
const LONG_RUN_RE = /(?<![A-Za-z0-9_-])[A-Za-z0-9_-]{32,}/g;
// `scheme://` and the authority after it: user information, host and port. A `<placeholder>` and
// a bracketed IPv6 address are part of the authority.
const URL_AUTHORITY_RE =
  /(?<![a-z0-9+.-])([a-z][a-z0-9+.-]*:\/\/)((?:<[^<>\s]*>|\[[0-9a-f:.]*\]|[^\s/?#"'`<>()[\]{}\\,])+)/gi;
const AUTHORITY_MORE_RE = /(?:<[^<>\s]*>|\[[0-9a-f:.]*\]|[^\s/?#"'`<>()[\]{}\\,])*/iy;
// `user:password` that is not `host:port`: the password may hold a character that ends a host.
const USERINFO_START_RE = /^[^@[]*:(?!\d{0,5}$)[^@]*$/;
const URL_REST_RE = /[^\s"'`]{0,2048}/y;

/** The words of a name, lower case: `AWSAccessKeyId` is `aws`, `access`, `key`, `id`. */
function nameWords(name) {
  return name
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

function isSensitiveName(name) {
  const words = nameWords(name);
  if (words.length === 1 && SENSITIVE_NAMES.has(words[0])) return true;
  return words.some((word, index) => {
    if (SENSITIVE_WORDS.has(word)) return true;
    if (word === 'tokens') return !words.some((other) => COUNT_WORDS.has(other));
    const before = words[index - 1];
    if (word === 'key') return KEY_QUALIFIERS.has(before);
    return before === 'session' && SESSION_QUALIFIERS.has(word);
  });
}

/** True for a header name whose whole value is a credential. */
function isWholeValueName(name) {
  return WHOLE_VALUE_WORDS.has(nameWords(name).at(-1));
}

/** The value with its credential replaced. An authentication scheme word stays. */
function redactValue(value) {
  if (value.trim() === '' || PLACEHOLDER_RE.test(value)) return value;
  const scheme = AUTH_SCHEME_RE.exec(value);
  if (!scheme) return REDACTED;
  return `${scheme[1]} ${PLACEHOLDER_RE.test(scheme[2]) ? scheme[2] : REDACTED}`;
}

/**
 * The end of the object or array that opens at `start`, or the end of the text. Text in double
 * or single quotes is opaque; an unterminated string runs to the end of the text.
 */
function balancedEnd(text, start) {
  let depth = 0;
  let quote = '';
  for (let index = start; index < text.length; index += 1) {
    const ch = text[index];
    if (quote) {
      if (ch === '\\') index += 1;
      else if (ch === quote) quote = '';
    } else if (ch === '"' || ch === "'") quote = ch;
    else if (ch === '{' || ch === '[') depth += 1;
    else if (ch === '}' || ch === ']') {
      depth -= 1;
      if (depth === 0) return index + 1;
    }
  }
  return text.length;
}

/**
 * The index where the quoted text around a header ends, or the end of the text. The closing
 * quote is the next `quote` behind exactly `escapes` backslashes, as the opening quote was.
 */
function quotedEnd(text, from, quote, escapes) {
  for (let at = text.indexOf(quote, from); at !== -1; at = text.indexOf(quote, at + 1)) {
    let slashes = 0;
    while (at - slashes - 1 >= from && text[at - slashes - 1] === '\\') slashes += 1;
    if (slashes === escapes) return at - slashes;
  }
  return text.length;
}

/**
 * The value of an `Authorization` or `Cookie` header that starts at `start`, replaced as a
 * whole: `{ end, text }`. The value runs to the quote that closes the text around the header
 * (`-H "Authorization: ..."`), else to the end of the text, so a scheme this file does not know,
 * a quoted token and `Digest` parameters all go. A known scheme word stays. A placeholder stays,
 * and ends the value; inside quotes it stays only when the whole value is placeholders, so
 * `<scheme> SECRET` goes. A header that no quote opens and whose value is a quoted string, an
 * object or an array is read as a field.
 */
function redactWholeValueAt(text, nameStart, start, bareRe) {
  const quote = /["'`]/.test(text[nameStart - 1] ?? '') ? text[nameStart - 1] : '';
  let escapes = 0;
  while (quote && text[nameStart - 2 - escapes] === '\\') escapes += 1;
  if (!quote && /[\\"'{[]/.test(text[start] ?? '')) return redactValueAt(text, start, bareRe);
  const end = quote ? quotedEnd(text, start, quote, escapes) : text.length;
  const value = text.slice(start, end);
  const scheme = /^\S+\s+/.exec(value)?.[0] ?? '';
  const lead = AUTH_SCHEME_RE.test(value) ? scheme : '';
  const rest = value.slice(lead.length);
  if (rest.trim() === '') return null;
  const placeholder = LEADING_PLACEHOLDER_RE.exec(rest);
  if (placeholder && (!quote || PLACEHOLDERS_ONLY_RE.test(rest.trim())))
    return { end: start + lead.length + placeholder[0].length, text: lead + placeholder[0] };
  return { end, text: lead + REDACTED };
}

/**
 * The value that starts at `start`: `{ end, text }` with the credential replaced, or null when
 * there is no value. A quoted string keeps its quotes; an unterminated string, object or array
 * runs to the end of the text, so a broken example fails closed.
 */
function redactValueAt(text, start, bareRe) {
  let escaped = 0;
  while (text[start + escaped] === '\\') escaped += 1;
  const quote = text[start + escaped];
  if (quote === '"' || quote === "'") {
    const open = start + escaped + 1;
    const closer = '\\'.repeat(escaped) + quote;
    let close = open;
    if (escaped) close = quotedEnd(text, open, quote, escaped);
    else while (close < text.length && text[close] !== quote) close += text[close] === '\\' ? 2 : 1;
    if (close >= text.length) {
      return { end: text.length, text: text.slice(start, open) + redactValue(text.slice(open)) };
    }
    return {
      end: close + closer.length,
      text: text.slice(start, open) + redactValue(text.slice(open, close)) + closer,
    };
  }
  if (quote === '{' || quote === '[') return { end: balancedEnd(text, start), text: REDACTED };
  bareRe.lastIndex = start;
  const bare = bareRe.exec(text);
  if (!bare) return null;
  let found = bare[0];
  // The backslash of an escaped closing quote (`SECRET\"`) belongs to the quote, not the value.
  if (/["'`]/.test(text[start + found.length] ?? '')) found = found.replace(/\\+$/, '');
  if (!found) return null;
  // Closing punctuation after the value stays, unless the whole value is a placeholder.
  const tail = PLACEHOLDER_RE.test(found) ? '' : (BARE_TAIL_RE.exec(found)?.[0] ?? '');
  const value = found.slice(0, found.length - tail.length);
  return { end: start + found.length, text: redactValue(value) + tail };
}

/**
 * Replace the value after every sensitive name that `nameRe` finds. With `headers`, the value of
 * an `Authorization` or `Cookie` header line is replaced as a whole.
 */
function redactNamedValues(text, nameRe, bareRe, headers = false) {
  let out = '';
  let last = 0;
  nameRe.lastIndex = 0;
  for (let match = nameRe.exec(text); match !== null; match = nameRe.exec(text)) {
    if (!isSensitiveName(match[1])) continue;
    const start = nameRe.lastIndex;
    // A quoted key (`"Authorization": "..."`) has a quoted value of its own.
    const whole = headers && !match[2] && isWholeValueName(match[1]);
    const value = whole
      ? redactWholeValueAt(text, match.index, start, bareRe)
      : redactValueAt(text, start, bareRe);
    if (!value) continue;
    out += text.slice(last, start) + value.text;
    last = value.end;
    nameRe.lastIndex = Math.max(value.end, start);
  }
  return out + text.slice(last);
}

/** Replace credentials in one line of text with `<redacted>`. The name of a value stays. */
function redactSecrets(text) {
  let out = text;
  for (const shape of CREDENTIAL_SHAPE_RES) out = out.replace(shape, REDACTED);
  out = redactNamedValues(out, FIELD_NAME_RE, FIELD_BARE_RE, true);
  out = redactNamedValues(out, ASSIGN_NAME_RE, ASSIGN_BARE_RE);
  out = redactNamedValues(out, OPTION_NAME_RE, ASSIGN_BARE_RE);
  for (const userOption of [USER_OPTION_QUOTED_RE, USER_OPTION_RE])
    out = out.replace(userOption, (whole, option, gap, quote, password) =>
      PLACEHOLDER_RE.test(password) ? whole : `${option}${gap}${quote}${REDACTED}`,
    );
  out = out.replace(BEARER_RE, (whole, scheme, gap, value) =>
    BEARER_PLACEHOLDER_RE.test(value) ? whole : `${scheme}${gap}${REDACTED}`,
  );
  return out.replace(LONG_RUN_RE, (run) => (isCredentialRun(run) ? REDACTED : run));
}

function isCredentialRun(run) {
  if (!/\d/.test(run)) return false;
  if (/^[0-9a-f]+$/i.test(run)) return /[a-f]/i.test(run);
  return /[a-z]/.test(run) && /[A-Z]/.test(run);
}

/**
 * Replace the authority of every `scheme://` URL (user information, host and port) with
 * `<host>`. An authority that is one placeholder (`https://<host>/x`) stays as written.
 */
function maskHosts(text) {
  let out = '';
  let last = 0;
  URL_AUTHORITY_RE.lastIndex = 0;
  for (
    let match = URL_AUTHORITY_RE.exec(text);
    match !== null;
    match = URL_AUTHORITY_RE.exec(text)
  ) {
    let end = URL_AUTHORITY_RE.lastIndex;
    let single = /^<[^<>]*>$/.test(match[2]);
    // `user:pa/ss@host`: the user information runs to the last `@` of the URL.
    if (USERINFO_START_RE.test(match[2])) {
      URL_REST_RE.lastIndex = end;
      const at = URL_REST_RE.exec(text)[0].lastIndexOf('@');
      if (at !== -1) {
        AUTHORITY_MORE_RE.lastIndex = end + at + 1;
        end = AUTHORITY_MORE_RE.lastIndex + AUTHORITY_MORE_RE.exec(text)[0].length;
        single = false;
      }
    }
    out += text.slice(last, match.index) + match[1] + (single ? match[2] : '<host>');
    last = end;
    URL_AUTHORITY_RE.lastIndex = end;
  }
  return out + text.slice(last);
}

/**
 * One line, any URL host replaced by `<host>`, credentials replaced by `<redacted>`, at most 160
 * characters. Hosts go first: user information in a URL goes with its host, and a `<redacted>`
 * never stands inside an authority, where it would end the host early and leave the rest of the
 * host name in the excerpt. Redaction runs on the whole line before the cut, so a credential that
 * straddles the cut does not leave a prefix behind.
 */
function excerptOf(raw) {
  const line = String(raw ?? '')
    .replace(/\s+/g, ' ')
    .trim();
  return redactSecrets(maskHosts(line)).slice(0, EXCERPT_MAX);
}

const LIMIT_REASONS = Object.freeze({
  'matches-brief-limit': `the stated limit is the brief limit (${RUNNER_BRIEF_MAX_BYTES} bytes)`,
  'body-limit-stated-as-brief': `the line is about the brief but states the body limit (${MAX_BODY} bytes); the brief limit is ${RUNNER_BRIEF_MAX_BYTES} bytes`,
  'other-limit':
    'the stated limit is neither the brief limit nor the body limit stated for a brief',
});

/**
 * Audit documents: `files` is `[{ path, text }]`. Returns `{ findings, summary }`. Each finding is
 * `{ path, line, kind, route, verdict, reason, excerpt }`; `summary` counts findings by verdict.
 * Findings are sorted by path, then line. A size limit line is a finding of kind `brief-limit`.
 * An example classified `not-dispatch` is left out unless `options.includeNotDispatch` is true.
 * `options.route`, `options.slug` and `options.contentRepo` pass through to the classifier.
 */
export function auditDispatchDocs(files, options = {}) {
  const opts = isPlainObject(options) ? options : {};
  const findings = [];
  for (const file of Array.isArray(files) ? files : []) {
    if (!isPlainObject(file)) continue;
    const path = String(file.path ?? '');
    const text = String(file.text ?? '');
    for (const example of extractDispatchExamples(text, { source: path })) {
      const { verdict, reason } = classifyDispatchExample(example, opts);
      if (verdict === 'not-dispatch' && opts.includeNotDispatch !== true) continue;
      findings.push({
        path,
        line: example.line,
        kind: example.kind,
        route: opts.route == null ? example.route : effectiveRoute(opts.route, null),
        verdict,
        reason,
        excerpt: excerptOf(example.raw),
      });
    }
    for (const mention of checkBriefLimitMentions(text, { source: path })) {
      findings.push({
        path,
        line: mention.line,
        kind: 'brief-limit',
        route: null,
        verdict: mention.verdict,
        reason: LIMIT_REASONS[mention.verdict],
        excerpt: excerptOf(mention.text),
      });
    }
  }
  findings.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : a.line - b.line));
  const summary = {};
  for (const finding of findings) summary[finding.verdict] = (summary[finding.verdict] || 0) + 1;
  return { findings, summary };
}
