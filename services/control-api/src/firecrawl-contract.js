// Hub Firecrawl pilot (card FIRECRAWL-HUB). Pure module: no I/O.
//
// The Control API is the authority. It proxies to an unmodified self-hosted
// Firecrawl (FIRECRAWL_URL) only when FIRECRAWL_ENABLED=true. The Axle MCP edge
// advertises the same tools only when MCP_AXLE_FIRECRAWL_ENABLED=true, and only
// to a spoke principal. The slug comes from the principal or the tenant path,
// never from the tool arguments. Usage is metered on that slug.
//
// Public pages may be cached and shared. A request with auth headers, cookies,
// an uploaded document, or a non-public URL is never cached. Private and
// internal addresses are refused before any upstream call.

import { createHash } from 'node:crypto';

export const FIRECRAWL_POLICY_VERSION = '2026-11-24';
export const WEB_SCRAPE_TOOL = 'web_scrape';
export const WEB_MAP_TOOL = 'web_map';
export const WEB_CRAWL_TOOL = 'web_crawl';
export const WEB_EXTRACT_TOOL = 'web_extract';
export const WEB_CRAWL_STATUS_TOOL = 'web_crawl_status';
export const WEB_CRAWL_SCHEDULE_TOOL = 'web_crawl_schedule';
export const WEB_USAGE_TOOL = 'web_usage';
export const FIRECRAWL_TOOLS = Object.freeze([
  WEB_SCRAPE_TOOL,
  WEB_MAP_TOOL,
  WEB_CRAWL_TOOL,
  WEB_EXTRACT_TOOL,
  WEB_CRAWL_STATUS_TOOL,
  WEB_CRAWL_SCHEDULE_TOOL,
  WEB_USAGE_TOOL,
]);

export const FIRECRAWL_FORMATS = Object.freeze(['markdown', 'links', 'html']);
export const DEFAULT_CACHE_TTL_SECONDS = 3600;
export const DEFAULT_RATE_PER_MINUTE = 20;
export const DEFAULT_PAGES_PER_DAY = 200;
export const DEFAULT_MAX_CRAWL_PAGES = 25;
export const DEFAULT_API_PREFIX = '/v2';
export const FIRECRAWL_USER_AGENT = 'AxleBot';
export const MARKDOWN_MAX_CHARS = 80_000;
export const DEFAULT_SCHEDULE_CONCURRENCY = 1;
export const SCHEDULE_TODO =
  "The control-api sweep runs this crawl when it is due, through the Firecrawl proxy, and stores the pages as this spoke's reference material. The schedule and the pages are process memory and are lost on restart. Nothing is shared with another spoke.";

const SLUG_RE = /^[a-z][a-z0-9-]{1,30}[a-z0-9]$/;
const PERSONA_RE = /^[a-z][a-z0-9-]{0,40}$/;
const CRAWL_ID_RE = /^[A-Za-z0-9_-]{1,80}$/;
const NAMED_CRON = new Set(['@hourly', '@daily', '@weekly']);
const AUTH_QUERY_KEYS = new Set([
  'token',
  'access_token',
  'api_key',
  'apikey',
  'key',
  'auth',
  'signature',
  'sig',
  'jwt',
  'password',
  'secret',
  'cookie',
]);
const UPLOAD_KEYS = ['document', 'html', 'file', 'upload', 'rawHtml', 'raw_html'];

const PRIVATE_V4 = Object.freeze([
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
]);

function invalid(message) {
  return Object.assign(new Error(message), { code: 'invalid_params' });
}

function intIn(value, name, min, max) {
  const n = Number(value);
  if (!Number.isInteger(n) || n < min || n > max)
    throw invalid(`${name} must be an integer from ${min} to ${max}`);
  return n;
}

/** Same audience as spoke issue tools: a spoke, not a hub admin and not a hub agent. */
export function spokeWebPrincipal(principal) {
  if (!principal) return false;
  if (principal.kind === 'tenant' || principal.kind === 'runner') return true;
  if (principal.role === 'spoke-admin' || principal.role === 'spoke-user') return true;
  if (typeof principal.binding === 'string' && principal.binding.startsWith('tenant:')) return true;
  return false;
}

export function spokeWebSlug(principal) {
  if (!spokeWebPrincipal(principal)) return null;
  if (typeof principal.slug === 'string' && SLUG_RE.test(principal.slug)) return principal.slug;
  const binding =
    typeof principal.binding === 'string' && principal.binding.startsWith('tenant:')
      ? principal.binding.slice('tenant:'.length)
      : '';
  return SLUG_RE.test(binding) ? binding : null;
}

export function spokeWebPersona(value) {
  const persona = String(value || '')
    .trim()
    .toLowerCase();
  return PERSONA_RE.test(persona) ? persona : '';
}

function validateBaseUrl(url) {
  let u;
  try {
    u = new URL(url);
  } catch {
    throw new Error('FIRECRAWL_URL is not a URL');
  }
  if (u.username || u.password || u.search || u.hash)
    throw new Error('FIRECRAWL_URL must not carry userinfo, a query, or a fragment');
  if (u.protocol === 'https:') return url;
  if (u.protocol !== 'http:') throw new Error('FIRECRAWL_URL must be http(s)');
  const host = u.hostname.toLowerCase();
  const inCluster =
    host.endsWith('.svc') ||
    host.endsWith('.svc.cluster.local') ||
    host === 'localhost' ||
    host === '127.0.0.1';
  if (!inCluster)
    throw new Error('FIRECRAWL_URL may use http only for localhost or an in-cluster service');
  return url;
}

/** True when the configured Firecrawl API prefix targets a deprecated/removed legacy surface (/v0 or /v1). */
export function isDeprecatedFirecrawlPrefix(prefix) {
  const clean = String(prefix || '')
    .trim()
    .replace(/\/+$/, '');
  return /(?:^|\/)v[01]$/i.test(clean);
}

/**
 * Control API config. Enabled only when FIRECRAWL_ENABLED=true and FIRECRAWL_URL
 * is set. The API key is optional (self-hosted with USE_DB_AUTHENTICATION=false
 * needs none). The key is never logged.
 */
export function parseFirecrawlEnv(env = {}) {
  const enabled = env.FIRECRAWL_ENABLED === 'true';
  const url = String(env.FIRECRAWL_URL || '')
    .trim()
    .replace(/\/$/, '');
  if (enabled && !url) throw new Error('FIRECRAWL_URL is required when FIRECRAWL_ENABLED=true');
  if (url) validateBaseUrl(url);
  const prefix = String(env.FIRECRAWL_API_PREFIX || DEFAULT_API_PREFIX).trim();
  if (!prefix.startsWith('/') || prefix.includes('..') || prefix.length > 16)
    throw new Error('FIRECRAWL_API_PREFIX must be a short absolute path');
  const num = (name, dflt, min, max) => {
    const raw = env[name];
    if (raw === undefined || raw === '') return dflt;
    const n = Number(raw);
    if (!Number.isInteger(n) || n < min || n > max)
      throw new Error(`${name} must be an integer from ${min} to ${max}`);
    return n;
  };
  return {
    enabled,
    url,
    apiPrefix: prefix.replace(/\/+$/, '') || DEFAULT_API_PREFIX,
    apiKey: String(env.FIRECRAWL_API_KEY || ''),
    cacheTtlSeconds: num('FIRECRAWL_CACHE_TTL_SECONDS', DEFAULT_CACHE_TTL_SECONDS, 0, 86_400),
    ratePerMinute: num('FIRECRAWL_RATE_PER_MINUTE', DEFAULT_RATE_PER_MINUTE, 1, 600),
    pagesPerDay: num('FIRECRAWL_PAGES_PER_DAY', DEFAULT_PAGES_PER_DAY, 1, 100_000),
    maxCrawlPages: num('FIRECRAWL_MAX_CRAWL_PAGES', DEFAULT_MAX_CRAWL_PAGES, 1, 500),
    respectRobots: env.FIRECRAWL_RESPECT_ROBOTS !== 'false',
    userAgent: FIRECRAWL_USER_AGENT,
    scheduleEnabled: env.FIRECRAWL_SCHEDULE_ENABLED !== 'false',
    scheduleConcurrency: num('FIRECRAWL_SCHEDULE_CONCURRENCY', DEFAULT_SCHEDULE_CONCURRENCY, 1, 8),
  };
}

export function firecrawlEdgeEnabled(env = {}) {
  return env.MCP_AXLE_FIRECRAWL_ENABLED === 'true';
}

function tool(name, description, properties, required = []) {
  return {
    name,
    description,
    inputSchema: { type: 'object', properties, required, additionalProperties: false },
  };
}

export function firecrawlToolDefs() {
  return [
    tool(
      WEB_SCRAPE_TOOL,
      'Scrape one public or spoke-authorized http(s) URL through the hub Firecrawl service. Returns markdown by default. Supplements web_fetch; it does not replace web_fetch, web_search, or browser. Auth headers and cookies are sent only for this call and are never cached or shared with another spoke. Private and internal addresses are refused. robots.txt is respected.',
      {
        url: { type: 'string', description: 'http(s) URL. No userinfo.' },
        formats: {
          type: 'array',
          items: { type: 'string', enum: [...FIRECRAWL_FORMATS] },
          description: 'markdown, links, html. Default markdown.',
        },
        onlyMainContent: { type: 'boolean', description: 'Drop nav and footer. Default true.' },
        headers: {
          type: 'object',
          description:
            'Optional request headers. Their presence makes the result private: not cached, not shared.',
        },
        cookies: {
          type: 'string',
          description: 'Optional Cookie header value. Private: not cached, not shared.',
        },
        timeoutMs: {
          type: 'integer',
          description: 'Upstream timeout, 1000 to 60000. Default 30000.',
        },
      },
      ['url'],
    ),
    tool(
      WEB_MAP_TOOL,
      'List links on one public site through the hub Firecrawl service. One page-unit. Private addresses are refused. A map of a public URL may be cached and shared. Auth material is never cached.',
      {
        url: { type: 'string' },
        limit: { type: 'integer', description: 'Maximum links to return, 1 to 200. Default 50.' },
        search: { type: 'string', description: 'Optional filter string, at most 200 characters.' },
      },
      ['url'],
    ),
    tool(
      WEB_CRAWL_TOOL,
      'Start a crawl of one public site through the hub Firecrawl service. Returns a job id. Read it with web_crawl_status. The page budget is reserved up front and capped by FIRECRAWL_MAX_CRAWL_PAGES. The job id belongs to this spoke. Another spoke cannot read it.',
      {
        url: { type: 'string' },
        limit: {
          type: 'integer',
          description: 'Maximum pages. Default 10. Clamped to the hub cap.',
        },
        maxDepth: { type: 'integer', description: 'Link depth, 1 to 5. Default 2.' },
      },
      ['url'],
    ),
    tool(
      WEB_EXTRACT_TOOL,
      'Extract structured fields from one or more public URLs through the hub Firecrawl service. At most 5 URLs. A prompt is required. Auth material and uploaded documents are refused from the shared cache; document bodies are not accepted on this pilot.',
      {
        urls: { type: 'array', items: { type: 'string' }, description: '1 to 5 http(s) URLs.' },
        prompt: { type: 'string', description: 'What to extract, at most 4000 characters.' },
        schema: { type: 'object', description: 'Optional JSON schema for the extract.' },
        headers: { type: 'object' },
        cookies: { type: 'string' },
      },
      ['urls', 'prompt'],
    ),
    tool(
      WEB_CRAWL_STATUS_TOOL,
      "Read one crawl job this spoke started. The id is the one web_crawl returned. Another spoke's id is not found.",
      { id: { type: 'string', description: 'Crawl job id.' } },
      ['id'],
    ),
    tool(
      WEB_CRAWL_SCHEDULE_TOOL,
      `Register a periodic crawl for this spoke. ${SCHEDULE_TODO} The sweep is deterministic and does not call a model. Cron must be no faster than hourly (@hourly, @daily, @weekly, or a five-field cron whose minute field is not *). A run waits for the next cron slot. Failures back off from one hour and do not run faster than that.`,
      {
        url: { type: 'string' },
        cron: {
          type: 'string',
          description: '@hourly, @daily, @weekly, or a five-field cron no faster than hourly.',
        },
        limit: {
          type: 'integer',
          description: 'Pages per run. Default 10. Clamped to the hub cap.',
        },
      },
      ['url', 'cron'],
    ),
    tool(
      WEB_USAGE_TOOL,
      "This spoke's Firecrawl usage for the current UTC day: requests, page-units, cache hits, and the remaining page budget. Read-only. Does not call Firecrawl.",
      {},
      [],
    ),
  ];
}

export function firecrawlCatalog(env = {}, principal = null) {
  if (!firecrawlEdgeEnabled(env) || !spokeWebPrincipal(principal)) return [];
  return firecrawlToolDefs();
}

export function firecrawlCapability(env = {}, principal = null) {
  const enabled = firecrawlEdgeEnabled(env);
  const spoke = spokeWebPrincipal(principal);
  return {
    enabled,
    tools: FIRECRAWL_TOOLS.map((name) => ({
      name,
      advertised: enabled && spoke,
    })),
  };
}

export function assertFirecrawlArguments(name, args, limits = {}) {
  if (name === WEB_USAGE_TOOL) {
    if (
      args != null &&
      (typeof args !== 'object' || Array.isArray(args) || Object.keys(args).length)
    ) {
      throw invalid('web_usage takes no arguments');
    }
    return {};
  }
  if (!args || typeof args !== 'object' || Array.isArray(args))
    throw invalid('arguments must be an object');
  const maxCrawl = limits.maxCrawlPages || DEFAULT_MAX_CRAWL_PAGES;
  if (name === WEB_CRAWL_STATUS_TOOL) {
    if (Object.keys(args).some((key) => key !== 'id')) throw invalid('unexpected argument');
    if (typeof args.id !== 'string' || !CRAWL_ID_RE.test(args.id))
      throw invalid('id must be the crawl job id');
    return { id: args.id };
  }
  const upload = UPLOAD_KEYS.find((key) => args[key] != null && args[key] !== '');
  if (upload)
    throw invalid(
      `uploaded documents are not accepted (${upload}); a document body is never sent to the shared scraper or cached`,
    );
  if (name === WEB_SCRAPE_TOOL) return scrapeArgs(args);
  if (name === WEB_MAP_TOOL) return mapArgs(args);
  if (name === WEB_CRAWL_TOOL) return crawlArgs(args, maxCrawl);
  if (name === WEB_EXTRACT_TOOL) return extractArgs(args);
  if (name === WEB_CRAWL_SCHEDULE_TOOL) return scheduleArgs(args, maxCrawl);
  throw invalid(`unknown firecrawl tool ${name}`);
}

function unexpected(args, allowed) {
  for (const key of Object.keys(args)) {
    if (!allowed.has(key)) throw invalid(`unexpected argument ${key}`);
  }
}

function scrapeArgs(args) {
  unexpected(
    args,
    new Set(['url', 'formats', 'onlyMainContent', 'headers', 'cookies', 'timeoutMs']),
  );
  const url = requireUrl(args.url);
  const out = { url, onlyMainContent: args.onlyMainContent !== false };
  if (args.formats != null) out.formats = formatsOf(args.formats);
  if (args.timeoutMs != null) out.timeoutMs = intIn(args.timeoutMs, 'timeoutMs', 1000, 60_000);
  const privacy = privacyOf(args, url);
  if (privacy.headers) out.headers = privacy.headers;
  if (privacy.cookies) out.cookies = privacy.cookies;
  out.private = privacy.private;
  return out;
}

function mapArgs(args) {
  unexpected(args, new Set(['url', 'limit', 'search', 'headers', 'cookies']));
  const url = requireUrl(args.url);
  const out = { url };
  if (args.limit != null) out.limit = intIn(args.limit, 'limit', 1, 200);
  if (args.search != null) {
    if (typeof args.search !== 'string' || args.search.length > 200)
      throw invalid('search must be a string of at most 200 characters');
    out.search = args.search;
  }
  const privacy = privacyOf(args, url);
  if (privacy.headers) out.headers = privacy.headers;
  if (privacy.cookies) out.cookies = privacy.cookies;
  out.private = privacy.private;
  return out;
}

function crawlArgs(args, maxCrawl) {
  unexpected(args, new Set(['url', 'limit', 'maxDepth', 'headers', 'cookies']));
  const url = requireUrl(args.url);
  const requested = args.limit == null ? 10 : intIn(args.limit, 'limit', 1, 500);
  const out = { url, limit: Math.min(requested, maxCrawl) };
  if (args.maxDepth != null) out.maxDepth = intIn(args.maxDepth, 'maxDepth', 1, 5);
  const privacy = privacyOf(args, url);
  if (privacy.headers) out.headers = privacy.headers;
  if (privacy.cookies) out.cookies = privacy.cookies;
  out.private = privacy.private;
  return out;
}

function extractArgs(args) {
  unexpected(args, new Set(['urls', 'prompt', 'schema', 'headers', 'cookies']));
  if (!Array.isArray(args.urls) || args.urls.length < 1 || args.urls.length > 5)
    throw invalid('urls must be 1 to 5 URLs');
  const urls = args.urls.map((url) => requireUrl(url));
  if (typeof args.prompt !== 'string' || !args.prompt.trim() || args.prompt.length > 4000)
    throw invalid('prompt is required and at most 4000 characters');
  const out = { urls, prompt: args.prompt };
  if (args.schema != null) {
    if (!args.schema || typeof args.schema !== 'object' || Array.isArray(args.schema))
      throw invalid('schema must be an object');
    if (JSON.stringify(args.schema).length > 8000) throw invalid('schema is too large');
    out.schema = args.schema;
  }
  const privacy = privacyOf(args, urls[0]);
  if (urls.some((url) => urlHasAuthQuery(url))) privacy.private = true;
  if (privacy.headers) out.headers = privacy.headers;
  if (privacy.cookies) out.cookies = privacy.cookies;
  out.private = privacy.private;
  return out;
}

function scheduleArgs(args, maxCrawl) {
  unexpected(args, new Set(['url', 'cron', 'limit']));
  const url = requireUrl(args.url);
  if (typeof args.cron !== 'string' || !cronAllowed(args.cron.trim())) {
    throw invalid(
      'cron must be @hourly, @daily, @weekly, or a five-field cron no faster than hourly',
    );
  }
  const requested = args.limit == null ? 10 : intIn(args.limit, 'limit', 1, 500);
  return {
    url,
    cron: args.cron.trim(),
    limit: Math.min(requested, maxCrawl),
    private: urlHasAuthQuery(url),
  };
}

function formatsOf(formats) {
  if (!Array.isArray(formats) || !formats.length || formats.length > FIRECRAWL_FORMATS.length)
    throw invalid('formats must list markdown, links, or html');
  const out = [];
  for (const format of formats) {
    if (!FIRECRAWL_FORMATS.includes(format) || out.includes(format))
      throw invalid('formats must list markdown, links, or html');
    out.push(format);
  }
  return out;
}

function requireUrl(value) {
  if (typeof value !== 'string' || !value.trim()) throw invalid('url is required');
  const classified = classifyTarget(value.trim());
  if (!classified.ok) throw invalid(classified.reason);
  return classified.href;
}

const HEADER_CONTROL_RE = /[\r\n\0]/;
const COOKIE_MAX_LEN = 2000;

function cleanCookies(cookies) {
  if (cookies == null) return '';
  if (typeof cookies !== 'string') throw invalid('cookies must be a string');
  if (cookies.length > COOKIE_MAX_LEN) throw invalid('cookies is too long');
  if (HEADER_CONTROL_RE.test(cookies))
    throw invalid('cookies must not contain CR, LF, or NUL characters');
  return cookies.trim();
}

function privacyOf(args, url) {
  const headers = cleanHeaders(args.headers);
  const cookies = cleanCookies(args.cookies);
  if (cookies && headers && Object.keys(headers).some((key) => key.toLowerCase() === 'cookie')) {
    throw invalid('pass either cookies or a Cookie header, not both');
  }
  return {
    headers,
    cookies,
    private: Boolean(headers || cookies || urlHasAuthQuery(url)),
  };
}

function cleanHeaders(headers) {
  if (headers == null) return null;
  if (!headers || typeof headers !== 'object' || Array.isArray(headers))
    throw invalid('headers must be an object');
  const out = {};
  for (const [key, value] of Object.entries(headers)) {
    if (!/^[A-Za-z0-9-]{1,40}$/.test(key)) throw invalid('header name is not accepted');
    if (typeof value !== 'string' || value.length > 2000 || HEADER_CONTROL_RE.test(value))
      throw invalid('header values must be single-line strings');
    if (/^(host|content-length|transfer-encoding|connection|x-axle)/i.test(key))
      throw invalid(`header ${key} is not accepted`);
    out[key] = value;
  }
  return Object.keys(out).length ? out : null;
}

export function urlHasAuthQuery(urlString) {
  const u = new URL(urlString);
  for (const key of u.searchParams.keys()) {
    if (AUTH_QUERY_KEYS.has(key.toLowerCase())) return true;
  }
  return false;
}

/** Control API path for one tool. The slug is the spoke, never an argument. */
export function firecrawlControlPath(slug, name, args = {}) {
  const root = `/api/tenants/${encodeURIComponent(slug)}/web`;
  if (name === WEB_SCRAPE_TOOL) return { method: 'POST', path: `${root}/scrape` };
  if (name === WEB_MAP_TOOL) return { method: 'POST', path: `${root}/map` };
  if (name === WEB_CRAWL_TOOL) return { method: 'POST', path: `${root}/crawl` };
  if (name === WEB_CRAWL_STATUS_TOOL)
    return { method: 'GET', path: `${root}/crawl/${encodeURIComponent(args.id)}` };
  if (name === WEB_EXTRACT_TOOL) return { method: 'POST', path: `${root}/extract` };
  if (name === WEB_CRAWL_SCHEDULE_TOOL) return { method: 'POST', path: `${root}/schedules` };
  if (name === WEB_USAGE_TOOL) return { method: 'GET', path: `${root}/usage` };
  throw invalid(`unknown firecrawl tool ${name}`);
}

export function ipv4ToInt(ip) {
  const parts = String(ip).split('.');
  if (parts.length !== 4) return null;
  if (parts.some((part) => part.length > 1 && part.startsWith('0'))) return null;
  const nums = parts.map((part) => Number(part));
  if (nums.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
  return (((nums[0] * 256 + nums[1]) * 256 + nums[2]) * 256 + nums[3]) >>> 0;
}

function inCidr(ip, base, bits) {
  const a = ipv4ToInt(ip);
  const b = ipv4ToInt(base);
  if (a == null || b == null) return false;
  const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
  return (a & mask) === (b & mask);
}

export function isPrivateIp(ip) {
  const raw = String(ip || '')
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, '');
  if (!raw) return true;
  if (raw.includes('.')) {
    if (ipv4ToInt(raw) == null) return true;
    return PRIVATE_V4.some(([base, bits]) => inCidr(raw, base, bits));
  }
  return isPrivateIpv6(raw);
}

function isPrivateIpv6(raw) {
  const ip = raw.split('%')[0];
  if (ip === '::' || ip === '::1') return true;
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip);
  if (mapped) return isPrivateIp(mapped[1]);
  const expanded = expandIpv6(ip);
  if (!expanded) return true;
  const head = Number.parseInt(expanded.slice(0, 4), 16);
  if ((head & 0xfe00) === 0xfc00) return true; // fc00::/7
  if ((head & 0xffc0) === 0xfe80) return true; // fe80::/10
  if ((head & 0xff00) === 0xff00) return true; // multicast
  return false;
}

function expandIpv6(ip) {
  if (!/^[0-9a-f:]+$/i.test(ip) || (ip.match(/::/g) || []).length > 1) return null;
  const [left, right] = ip.split('::');
  const l = left ? left.split(':') : [];
  const r = right ? right.split(':') : [];
  if (ip.includes('::')) {
    const missing = 8 - (l.length + r.length);
    if (missing < 1) return null;
    const full = [...l, ...Array(missing).fill('0'), ...r];
    if (full.length !== 8 || full.some((part) => !/^[0-9a-f]{1,4}$/i.test(part))) return null;
    return full.map((part) => part.padStart(4, '0')).join('');
  }
  const parts = ip.split(':');
  if (parts.length !== 8 || parts.some((part) => !/^[0-9a-f]{1,4}$/i.test(part))) return null;
  return parts.map((part) => part.padStart(4, '0')).join('');
}

const BLOCKED_HOSTS = new Set([
  'localhost',
  'localhost.localdomain',
  'metadata',
  'metadata.google.internal',
  'metadata.google.com',
]);
const BLOCKED_SUFFIXES = [
  '.local',
  '.internal',
  '.localhost',
  '.localdomain',
  '.cluster.local',
  '.svc',
];

/**
 * Classify a URL before DNS. ok means the shape is a public http(s) candidate.
 * The proxy still resolves DNS and refuses a private answer.
 */
export function classifyTarget(urlString) {
  let u;
  try {
    u = new URL(urlString);
  } catch {
    return { ok: false, public: false, reason: 'url is not a URL' };
  }
  if (u.username || u.password)
    return { ok: false, public: false, reason: 'url must not carry userinfo' };
  if (u.protocol !== 'http:' && u.protocol !== 'https:')
    return { ok: false, public: false, reason: 'url must be http(s)' };
  const host = u.hostname.toLowerCase().replace(/\.$/, '');
  if (!host) return { ok: false, public: false, reason: 'url has no host' };
  if (BLOCKED_HOSTS.has(host) || BLOCKED_SUFFIXES.some((suffix) => host.endsWith(suffix))) {
    return { ok: false, public: false, reason: 'host is internal' };
  }
  if (/^\d+$/.test(host) || /^0x[0-9a-f]+$/i.test(host))
    return { ok: false, public: false, reason: 'numeric host is refused' };
  const ipLiteral = host.includes(':') || /^\d+\.\d+\.\d+\.\d+$/.test(host);
  if (ipLiteral && isPrivateIp(host))
    return { ok: false, public: false, reason: 'address is private or internal' };
  u.hash = '';
  return { ok: true, public: true, href: u.toString(), host, ipLiteral };
}

export function canonicalUrl(urlString) {
  const u = new URL(urlString);
  u.hash = '';
  u.hostname = u.hostname.toLowerCase();
  if ((u.protocol === 'https:' && u.port === '443') || (u.protocol === 'http:' && u.port === '80'))
    u.port = '';
  const pairs = [...u.searchParams.entries()].sort((a, b) =>
    a[0] === b[0] ? a[1].localeCompare(b[1]) : a[0].localeCompare(b[0]),
  );
  u.search = '';
  for (const [key, value] of pairs) u.searchParams.append(key, value);
  return u.toString();
}

export function publicCacheOptions(tool, args) {
  if (tool === WEB_SCRAPE_TOOL) {
    return {
      formats: args.formats || ['markdown'],
      onlyMainContent: args.onlyMainContent !== false,
    };
  }
  if (tool === WEB_MAP_TOOL) return { limit: args.limit || 50, search: args.search || '' };
  if (tool === WEB_EXTRACT_TOOL)
    return {
      urls: args.urls.map((url) => canonicalUrl(url)),
      prompt: args.prompt,
      schema: args.schema || null,
    };
  return null;
}

/** Shared cache only for public scrape, map, and extract calls with no auth material. */
export function cacheEligible(tool, args) {
  if (tool !== WEB_SCRAPE_TOOL && tool !== WEB_MAP_TOOL && tool !== WEB_EXTRACT_TOOL) return false;
  if (!args || args.private) return false;
  return true;
}

export function cacheKey(tool, args) {
  const options = publicCacheOptions(tool, args);
  const url = tool === WEB_EXTRACT_TOOL ? options.urls : canonicalUrl(args.url);
  return createHash('sha256').update(JSON.stringify({ tool, url, options })).digest('hex');
}

export function assessFirecrawlBudget(state, { now, perMinute, perDay, pages = 0 }) {
  const minute = Math.floor(now / 60_000);
  const day = new Date(now).toISOString().slice(0, 10);
  const fresh =
    !state || state.minute !== minute ? { ...state, minute, minuteCount: 0 } : { ...state };
  const today =
    !state || state.day !== day ? { ...fresh, day, pages: 0, requests: 0, cachedHits: 0 } : fresh;
  if (today.minuteCount >= perMinute) {
    return {
      ok: false,
      reason: `rate limit ${perMinute} requests per minute for this spoke`,
      state: today,
    };
  }
  if ((today.pages || 0) + pages > perDay) {
    return { ok: false, reason: `page budget ${perDay} per UTC day for this spoke`, state: today };
  }
  return { ok: true, state: today };
}

function cronAllowed(cron) {
  if (NAMED_CRON.has(cron)) return true;
  const fields = cron.split(/\s+/);
  if (fields.length !== 5) return false;
  if (fields.some((field) => !/^[-*0-9,/]+$/.test(field))) return false;
  return fields[0] !== '*';
}

export function parseRobots(text) {
  const groups = [];
  let current = null;
  for (const raw of String(text || '').split(/\r?\n/)) {
    const line = raw.replace(/#.*$/, '').trim();
    if (!line) continue;
    const idx = line.indexOf(':');
    if (idx < 0) continue;
    const field = line.slice(0, idx).trim().toLowerCase();
    const value = line.slice(idx + 1).trim();
    if (field === 'user-agent') {
      if (!current || current.rules.length) {
        current = { agents: [], rules: [] };
        groups.push(current);
      }
      current.agents.push(value.toLowerCase());
    } else if ((field === 'allow' || field === 'disallow') && current) {
      current.rules.push({ type: field, path: value });
    }
  }
  return groups;
}

function robotsPattern(pattern) {
  let re = '^';
  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i];
    if (ch === '*') re += '.*';
    else if (ch === '$' && i === pattern.length - 1) re += '$';
    else re += ch.replace(/[.+?^${}()|[\]\\]/g, '\\$&');
  }
  if (!pattern.endsWith('$')) re += '.*';
  return new RegExp(re);
}

/** True when AxleBot (or *) may fetch this URL. Empty or missing rules allow. */
export function robotsAllows(text, urlString, userAgent = FIRECRAWL_USER_AGENT) {
  let path;
  try {
    path = new URL(urlString).pathname || '/';
  } catch {
    return false;
  }
  const groups = parseRobots(text);
  const ua = userAgent.toLowerCase();
  let chosen = groups.filter((group) => group.agents.includes(ua));
  if (!chosen.length) chosen = groups.filter((group) => group.agents.includes('*'));
  if (!chosen.length) return true;
  let best = null;
  for (const rule of chosen.flatMap((group) => group.rules)) {
    if (!rule.path) continue;
    if (!robotsPattern(rule.path).test(path)) continue;
    if (
      !best ||
      rule.path.length > best.len ||
      (rule.path.length === best.len && rule.type === 'allow')
    ) {
      best = { len: rule.path.length, type: rule.type };
    }
  }
  return !best || best.type === 'allow';
}

export const FIRECRAWL_RESULT_KEYS = Object.freeze([
  'tool',
  'slug',
  'url',
  'urls',
  'host',
  'cached',
  'pages',
  'markdown',
  'links',
  'title',
  'statusCode',
  'id',
  'status',
  'completed',
  'total',
  'data',
  'truncated',
  'limit',
  'cron',
  'executed',
  'todo',
  'nextRunAt',
  'lastRunAt',
  'lastReferenceId',
  'failures',
  'lastError',
  'requests',
  'cachedHits',
  'day',
  'remainingPages',
  'ratePerMinute',
  'pagesPerDay',
  'count',
  'items',
  'formats',
  'onlyMainContent',
  'private',
  'robots',
]);
