// Hub Firecrawl proxy. Calls an unmodified self-hosted Firecrawl at cfg.url.
// Spoke attribution, the per-spoke rate limit, the shared public-page cache,
// robots.txt, and the SSRF guard live here. The upstream image is not vendored.
//
// Scheduled crawls are registered here and executed by FirecrawlScheduler.
// Results stay on the spoke that registered the job. See SCHEDULE_TODO.

import { randomUUID } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import { actorOf } from './auth.js';
import {
  assertFirecrawlArguments,
  assessFirecrawlBudget,
  cacheEligible,
  cacheKey,
  canonicalUrl,
  classifyTarget,
  DEFAULT_API_PREFIX,
  isDeprecatedFirecrawlPrefix,
  isPrivateIp,
  MARKDOWN_MAX_CHARS,
  robotsAllows,
  SCHEDULE_TODO,
  spokeWebPersona,
  WEB_CRAWL_SCHEDULE_TOOL,
  WEB_CRAWL_STATUS_TOOL,
  WEB_CRAWL_TOOL,
  WEB_EXTRACT_TOOL,
  WEB_MAP_TOOL,
  WEB_SCRAPE_TOOL,
  WEB_USAGE_TOOL,
} from './firecrawl-contract.js';
import { nextCronAt } from './firecrawl-schedule.js';
import { HttpError } from './http.js';

const ROBOTS_TTL_MS = 10 * 60 * 1000;
const JOB_ID_RE = /^[A-Za-z0-9_-]{1,80}$/;
const DEFAULT_EXTRACT_POLL_INTERVAL_MS = 500;
const DEFAULT_EXTRACT_MAX_POLLS = 40;
const DEFAULT_EXTRACT_TIMEOUT_MS = 60_000;
const JOB_STATUS_PATH_RE = /^\/(?:crawl|extract)\/[^/]+$/;

function scrub(message, apiKey) {
  let text = String(message || 'upstream failed');
  if (apiKey) text = text.split(apiKey).join('[redacted]');
  return text.replace(/Bearer\s+\S+/gi, 'Bearer [redacted]').slice(0, 300);
}

function requestHeaders(args) {
  const out = args?.headers ? { ...args.headers } : {};
  const cookieVal = typeof args?.cookies === 'string' ? args.cookies.trim() : '';
  if (cookieVal) {
    const existingKey = Object.keys(out).find((key) => key.toLowerCase() === 'cookie');
    if (existingKey) {
      const existing = String(out[existingKey] || '').trim();
      out[existingKey] = existing ? `${existing}; ${cookieVal}` : cookieVal;
    } else {
      out.Cookie = cookieVal;
    }
  }
  return Object.keys(out).length ? out : null;
}

function normalizeLinks(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const item of raw) {
    const url =
      typeof item === 'string'
        ? item.trim()
        : item && typeof item === 'object' && typeof item.url === 'string'
          ? item.url.trim()
          : '';
    if (url) out.push(url);
  }
  return out;
}

function detectUpstreamDeprecation({ status, parsed, apiPrefix, path }) {
  const rawDetail = String(parsed?.error || parsed?.message || parsed?.detail || '');
  const replacement = typeof parsed?.replacement === 'string' ? parsed.replacement.trim() : '';
  const code = typeof parsed?.code === 'string' ? parsed.code.trim() : '';
  if (!isDeprecatedFirecrawlPrefix(apiPrefix)) {
    return { deprecated: false, replacement, rawDetail };
  }
  if (status === 410) {
    return { deprecated: true, replacement, rawDetail };
  }
  if (status === 404) {
    if (!JOB_STATUS_PATH_RE.test(String(path || ''))) {
      return { deprecated: true, replacement, rawDetail };
    }
    const routeRemoved =
      code === 'ENDPOINT_REMOVED' ||
      replacement.startsWith('/v2/') ||
      /is not a Firecrawl API endpoint|Cannot (?:GET|POST)\s+\/v[01]\b|\bdeprecated\b|\bsunset\b|migrate-to-v2|use\s+\/v2\b/i.test(
        rawDetail,
      );
    return { deprecated: routeRemoved, replacement, rawDetail };
  }
  if (
    (status === 400 || status === 502) &&
    (code === 'ENDPOINT_REMOVED' ||
      replacement.startsWith('/v2/') ||
      /\bdeprecated\b|\bsunset\b|migrate-to-v2|use\s+\/v2\b/i.test(rawDetail))
  ) {
    return { deprecated: true, replacement, rawDetail };
  }
  return { deprecated: false, replacement, rawDetail };
}

async function defaultResolve(host) {
  const rows = await lookup(host, { all: true, verbatim: true });
  return rows.map((row) => row.address);
}

export class FirecrawlProxy {
  constructor({
    config,
    fetchImpl = fetch,
    audit = null,
    now = () => Date.now(),
    resolveHost = defaultResolve,
    sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    extractPollIntervalMs = DEFAULT_EXTRACT_POLL_INTERVAL_MS,
    extractMaxPolls = DEFAULT_EXTRACT_MAX_POLLS,
    extractTimeoutMs = DEFAULT_EXTRACT_TIMEOUT_MS,
  }) {
    this.cfg = config;
    this.fetch = fetchImpl;
    this.audit = audit;
    this.now = now;
    this.resolveHost = resolveHost;
    this.sleep = sleep;
    this.extractPollIntervalMs =
      Number.isFinite(extractPollIntervalMs) && extractPollIntervalMs >= 0
        ? extractPollIntervalMs
        : DEFAULT_EXTRACT_POLL_INTERVAL_MS;
    this.extractMaxPolls =
      Number.isInteger(extractMaxPolls) && extractMaxPolls >= 1
        ? extractMaxPolls
        : DEFAULT_EXTRACT_MAX_POLLS;
    this.extractTimeoutMs =
      Number.isFinite(extractTimeoutMs) && extractTimeoutMs > 0
        ? extractTimeoutMs
        : DEFAULT_EXTRACT_TIMEOUT_MS;
    this.cache = new Map();
    this.robots = new Map();
    this.usage = new Map();
    this.jobs = new Map();
    this.schedules = new Map();
    this.references = new Map();
    this.maxReferences = Number(config?.maxReferences) > 0 ? Number(config.maxReferences) : 20;
  }

  get enabled() {
    return Boolean(this.cfg?.enabled && this.cfg.url);
  }

  get apiPrefixDeprecated() {
    return isDeprecatedFirecrawlPrefix(this.cfg?.apiPrefix);
  }

  requireEnabled() {
    if (!this.enabled)
      throw new HttpError(
        503,
        'Firecrawl is off (FIRECRAWL_ENABLED is not true, or FIRECRAWL_URL is unset)',
      );
  }

  usageView(slug) {
    const now = this.now();
    const day = new Date(now).toISOString().slice(0, 10);
    const row = this.usage.get(slug);
    const today = row && row.day === day ? row : { day, pages: 0, requests: 0, cachedHits: 0 };
    return {
      tool: WEB_USAGE_TOOL,
      slug,
      day: today.day,
      requests: today.requests || 0,
      pages: today.pages || 0,
      cachedHits: today.cachedHits || 0,
      remainingPages: Math.max(0, this.cfg.pagesPerDay - (today.pages || 0)),
      ratePerMinute: this.cfg.ratePerMinute,
      pagesPerDay: this.cfg.pagesPerDay,
    };
  }

  async handle({ tool, slug, args, principal, persona }) {
    this.requireEnabled();
    let parsed;
    try {
      parsed = assertFirecrawlArguments(tool, args, { maxCrawlPages: this.cfg.maxCrawlPages });
    } catch (err) {
      throw new HttpError(400, err.message);
    }
    const who = spokeWebPersona(persona || principal?.persona);
    if (tool === WEB_USAGE_TOOL) return this.usageView(slug);
    if (tool === WEB_CRAWL_STATUS_TOOL)
      return this.crawlStatus({ slug, id: parsed.id, principal, persona: who });
    if (tool === WEB_CRAWL_SCHEDULE_TOOL)
      return this.registerSchedule({ slug, args: parsed, principal, persona: who });
    const pages = pageCost(tool, parsed);
    this.takeRequest(slug);
    const urls = tool === WEB_EXTRACT_TOOL ? parsed.urls : [parsed.url];
    for (const url of urls) await this.assertReachable(url);
    if (this.cfg.respectRobots) {
      for (const url of urls) await this.assertRobots(url);
    }
    if (cacheEligible(tool, parsed)) {
      const hit = this.readCache(cacheKey(tool, parsed));
      if (hit) {
        this.noteCacheHit(slug);
        const body = { ...hit, slug, cached: true, private: false };
        await this.record(slug, tool, principal, who, body, urls[0]);
        return body;
      }
    }
    this.reservePages(slug, pages);
    const body = await this.dispatch(tool, slug, parsed);
    if (cacheEligible(tool, parsed)) this.writeCache(cacheKey(tool, parsed), body);
    this.chargePages(slug, body.pages || 0);
    await this.record(slug, tool, principal, who, body, urls[0]);
    return { ...body, slug, cached: false };
  }

  takeRequest(slug) {
    const now = this.now();
    const gate = assessFirecrawlBudget(this.usage.get(slug), {
      now,
      perMinute: this.cfg.ratePerMinute,
      perDay: this.cfg.pagesPerDay,
      pages: 0,
    });
    if (!gate.ok) throw new HttpError(429, gate.reason);
    const next = {
      ...gate.state,
      minuteCount: (gate.state.minuteCount || 0) + 1,
      requests: (gate.state.requests || 0) + 1,
    };
    this.usage.set(slug, next);
  }

  reservePages(slug, pages) {
    if (pages <= 0) return;
    const row = this.usage.get(slug);
    if ((row?.pages || 0) + pages > this.cfg.pagesPerDay) {
      throw new HttpError(429, `page budget ${this.cfg.pagesPerDay} per UTC day for this spoke`);
    }
  }

  noteCacheHit(slug) {
    const row = this.usage.get(slug);
    if (row) row.cachedHits = (row.cachedHits || 0) + 1;
  }

  chargePages(slug, pages) {
    const row = this.usage.get(slug);
    if (row && pages > 0) row.pages = (row.pages || 0) + pages;
  }

  async assertReachable(url) {
    const classified = classifyTarget(url);
    if (!classified.ok) throw new HttpError(400, classified.reason);
    const addresses = classified.ipLiteral
      ? [classified.host]
      : await this.safeResolve(classified.host);
    if (!addresses.length || addresses.some((address) => isPrivateIp(address))) {
      throw new HttpError(400, 'address is private or internal');
    }
  }

  async safeResolve(host) {
    try {
      const addresses = await this.resolveHost(host);
      return Array.isArray(addresses) ? addresses : [];
    } catch {
      throw new HttpError(400, 'host did not resolve');
    }
  }

  async assertRobots(url) {
    const origin = new URL(url).origin;
    const text = await this.robotsText(origin);
    if (!robotsAllows(text, url, this.cfg.userAgent))
      throw new HttpError(403, 'robots.txt disallows this URL');
  }

  async robotsText(origin) {
    const cached = this.robots.get(origin);
    if (cached && cached.expires > this.now()) return cached.text;
    const target = `${origin}/robots.txt`;
    await this.assertReachable(target);
    let res;
    try {
      res = await this.fetch(target, {
        method: 'GET',
        redirect: 'manual',
        headers: { 'user-agent': this.cfg.userAgent, accept: 'text/plain' },
        signal: AbortSignal.timeout(5000),
      });
    } catch {
      return '';
    }
    if (res.status === 401 || res.status === 403) return `User-agent: *\nDisallow: /\n`;
    if (res.status !== 200) return '';
    const text = await res.text();
    const body = String(text || '').slice(0, 256 * 1024);
    this.robots.set(origin, { text: body, expires: this.now() + ROBOTS_TTL_MS });
    return body;
  }

  readCache(key) {
    const row = this.cache.get(key);
    if (!row) return null;
    if (row.expires <= this.now()) {
      this.cache.delete(key);
      return null;
    }
    return row.body;
  }

  writeCache(key, body) {
    if (!this.cfg.cacheTtlSeconds) return;
    const stored = { ...body };
    delete stored.slug;
    delete stored.cached;
    this.cache.set(key, { body: stored, expires: this.now() + this.cfg.cacheTtlSeconds * 1000 });
  }

  async dispatch(tool, slug, args) {
    if (tool === WEB_SCRAPE_TOOL) return this.scrape(args);
    if (tool === WEB_MAP_TOOL) return this.map(args);
    if (tool === WEB_CRAWL_TOOL) return this.crawl(slug, args);
    if (tool === WEB_EXTRACT_TOOL) return this.extract(args);
    throw new HttpError(400, `unknown firecrawl tool ${tool}`);
  }

  async scrape(args) {
    const payload = {
      url: args.url,
      formats: args.formats || ['markdown'],
      onlyMainContent: args.onlyMainContent !== false,
      timeout: args.timeoutMs || 30_000,
    };
    if (args.private) payload.maxAge = 0;
    const headers = requestHeaders(args);
    if (headers) payload.headers = headers;
    const data = await this.upstream('POST', '/scrape', payload);
    const page = data?.data && typeof data.data === 'object' ? data.data : data;
    const markdown = clip(page?.markdown || page?.content || '');
    const result = {
      tool: WEB_SCRAPE_TOOL,
      url: canonicalUrl(args.url),
      host: new URL(args.url).host,
      title: typeof page?.metadata?.title === 'string' ? page.metadata.title.slice(0, 300) : '',
      statusCode: Number(page?.metadata?.statusCode) || null,
      markdown: markdown.text,
      truncated: markdown.truncated,
      formats: payload.formats,
      onlyMainContent: payload.onlyMainContent,
      pages: 1,
      private: Boolean(args.private),
      robots: this.cfg.respectRobots ? 'allowed' : 'unchecked',
    };
    if (payload.formats.includes('links') && Array.isArray(page?.links)) {
      result.links = normalizeLinks(page.links);
    }
    return result;
  }

  async map(args) {
    const payload = { url: args.url, limit: args.limit || 50 };
    if (args.search) payload.search = args.search;
    const headers = requestHeaders(args);
    if (args.private) {
      if (this.apiPrefixDeprecated) {
        payload.maxAge = 0;
      } else {
        payload.ignoreCache = true;
        payload.useIndex = false;
      }
    }
    if (headers) payload.headers = headers;
    const data = await this.upstream('POST', '/map', payload);
    const rawLinks = Array.isArray(data?.links)
      ? data.links
      : Array.isArray(data?.data?.links)
        ? data.data.links
        : [];
    const links = normalizeLinks(rawLinks).slice(0, payload.limit);
    return {
      tool: WEB_MAP_TOOL,
      url: canonicalUrl(args.url),
      host: new URL(args.url).host,
      links,
      count: links.length,
      pages: 1,
      private: Boolean(args.private),
      robots: this.cfg.respectRobots ? 'allowed' : 'unchecked',
    };
  }

  async crawl(slug, args) {
    const scrapeOptions = { formats: ['markdown'], onlyMainContent: true };
    const headers = requestHeaders(args);
    const payload = {
      url: args.url,
      limit: args.limit,
      scrapeOptions,
    };
    if (this.apiPrefixDeprecated) {
      if (args.maxDepth) payload.maxDepth = args.maxDepth;
      if (args.private) payload.maxAge = 0;
      if (headers) payload.scrapeOptions.headers = headers;
    } else {
      if (args.maxDepth) payload.maxDiscoveryDepth = args.maxDepth;
      if (args.private) payload.scrapeOptions.maxAge = 0;
      if (headers) payload.scrapeOptions.headers = headers;
    }
    const data = await this.upstream('POST', '/crawl', payload);
    const id = String(data?.id || data?.jobId || '');
    if (!JOB_ID_RE.test(id)) throw new HttpError(502, 'Firecrawl did not return a crawl id');
    this.jobs.set(id, {
      slug,
      url: canonicalUrl(args.url),
      limit: args.limit,
      createdAt: this.now(),
    });
    return {
      tool: WEB_CRAWL_TOOL,
      id,
      url: canonicalUrl(args.url),
      host: new URL(args.url).host,
      status: 'started',
      limit: args.limit,
      pages: args.limit,
      private: Boolean(args.private),
      robots: this.cfg.respectRobots ? 'allowed' : 'unchecked',
    };
  }

  async crawlStatus({ slug, id, principal, persona }) {
    this.takeRequest(slug);
    const job = this.jobs.get(id);
    if (!job || job.slug !== slug) throw new HttpError(404, 'crawl job not found');
    const data = await this.upstream('GET', `/crawl/${encodeURIComponent(id)}`);
    const rows = Array.isArray(data?.data) ? data.data.slice(0, job.limit) : [];
    const items = rows.map((row) => {
      const markdown = clip(row?.markdown || '');
      const sourceUrl =
        typeof row?.metadata?.sourceURL === 'string'
          ? row.metadata.sourceURL
          : typeof row?.metadata?.url === 'string'
            ? row.metadata.url
            : typeof row?.url === 'string'
              ? row.url
              : '';
      return {
        url: sourceUrl.slice(0, 500),
        title: typeof row?.metadata?.title === 'string' ? row.metadata.title.slice(0, 300) : '',
        markdown: markdown.text,
        truncated: markdown.truncated,
      };
    });
    const body = {
      tool: WEB_CRAWL_STATUS_TOOL,
      slug,
      id,
      status: typeof data?.status === 'string' ? data.status.slice(0, 40) : 'unknown',
      completed: Number(data?.completed) || items.length,
      total: Number(data?.total) || items.length,
      items,
      pages: 0,
      private: false,
    };
    await this.record(slug, WEB_CRAWL_STATUS_TOOL, principal, persona, body, job.url);
    return body;
  }

  async extract(args) {
    const payload = { urls: args.urls, prompt: args.prompt };
    if (args.schema) payload.schema = args.schema;
    const headers = requestHeaders(args);
    if (this.apiPrefixDeprecated) {
      if (args.private) payload.maxAge = 0;
      if (headers) payload.headers = headers;
    } else if (args.private || headers) {
      payload.scrapeOptions = {
        ...(args.private ? { maxAge: 0 } : {}),
        ...(headers ? { headers } : {}),
      };
    }
    let data = null;
    let fallbackToScrapeJson = false;
    try {
      data = await this.upstream('POST', '/extract', payload);
    } catch (err) {
      const removedOnV2 =
        err instanceof HttpError &&
        !this.apiPrefixDeprecated &&
        err.details?.code !== 'firecrawl_api_deprecated' &&
        (err.details?.upstreamStatus === 404 || err.details?.upstreamStatus === 410);
      if (!removedOnV2) throw err;
      fallbackToScrapeJson = true;
    }
    let extracted;
    if (fallbackToScrapeJson) {
      extracted = await this.extractViaScrapeJson(args, headers);
    } else {
      const id = String(data?.id || data?.jobId || '');
      const status = typeof data?.status === 'string' ? data.status.toLowerCase() : '';
      const hasSyncData =
        Object.hasOwn(data, 'data') &&
        data.data !== undefined &&
        data.data !== null &&
        status !== 'processing' &&
        status !== 'pending' &&
        status !== 'scraping';
      if (hasSyncData) {
        extracted = data.data;
      } else if (JOB_ID_RE.test(id)) {
        extracted = await this.pollExtract(id);
      } else {
        extracted = data?.data ?? null;
      }
    }
    const text = clip(JSON.stringify(extracted ?? ''));
    return {
      tool: WEB_EXTRACT_TOOL,
      urls: args.urls.map((url) => canonicalUrl(url)),
      host: new URL(args.urls[0]).host,
      data: text.truncated ? text.text : extracted,
      truncated: text.truncated,
      pages: args.urls.length,
      private: Boolean(args.private),
      robots: this.cfg.respectRobots ? 'allowed' : 'unchecked',
    };
  }

  async pollExtract(id) {
    const deadline = this.now() + this.extractTimeoutMs;
    for (let attempt = 0; attempt < this.extractMaxPolls; attempt += 1) {
      if (attempt > 0 && this.now() >= deadline) {
        throw new HttpError(502, 'Firecrawl extract timed out');
      }
      const polled = await this.upstream('GET', `/extract/${encodeURIComponent(id)}`);
      const status = typeof polled?.status === 'string' ? polled.status.toLowerCase() : '';
      if (status === 'completed' || (!status && Object.hasOwn(polled, 'data'))) {
        return polled?.data ?? null;
      }
      if (status === 'failed' || status === 'cancelled') {
        throw new HttpError(
          502,
          scrub(polled?.error || `Firecrawl extract ${status}`, this.cfg.apiKey),
        );
      }
      if (attempt + 1 < this.extractMaxPolls) {
        const remaining = deadline - this.now();
        if (remaining <= 0) throw new HttpError(502, 'Firecrawl extract timed out');
        if (this.extractPollIntervalMs > 0) {
          await this.sleep(Math.min(this.extractPollIntervalMs, remaining));
        }
        if (this.now() >= deadline) throw new HttpError(502, 'Firecrawl extract timed out');
      }
    }
    throw new HttpError(502, 'Firecrawl extract timed out');
  }

  async extractViaScrapeJson(args, headers) {
    const jsonFormat = {
      type: 'json',
      prompt: args.prompt,
      ...(args.schema ? { schema: args.schema } : {}),
    };
    const results = [];
    for (const url of args.urls) {
      const scrapePayload = {
        url,
        formats: [jsonFormat],
        onlyMainContent: true,
        timeout: 30_000,
      };
      if (args.private) scrapePayload.maxAge = 0;
      if (headers) scrapePayload.headers = headers;
      const res = await this.upstream('POST', '/scrape', scrapePayload);
      const page = res?.data && typeof res.data === 'object' ? res.data : res;
      results.push({ url: canonicalUrl(url), data: page?.json ?? page?.extract ?? null });
    }
    return results.length === 1 ? results[0].data : results;
  }

  /**
   * Record a schedule. The sweep (FirecrawlScheduler) runs it when nextRunAt
   * is due. Registration itself does not crawl. The row is process memory.
   */
  async registerSchedule({ slug, args, principal, persona }) {
    if (args.private || urlLooksPrivate(args.url))
      throw new HttpError(400, 'a scheduled crawl must name a public URL');
    await this.assertReachable(args.url);
    if (this.cfg.respectRobots) await this.assertRobots(args.url);
    this.takeRequest(slug);
    let nextRunAt;
    try {
      nextRunAt = nextCronAt(args.cron, this.now());
    } catch (err) {
      throw new HttpError(400, err.message);
    }
    const id = randomUUID();
    const row = {
      id,
      slug,
      url: canonicalUrl(args.url),
      cron: args.cron,
      limit: args.limit,
      status: 'scheduled',
      executed: false,
      failures: 0,
      nextRunAt,
      lastRunAt: null,
      lastReferenceId: null,
      lastError: null,
      crawlId: null,
      claimedAt: null,
      todo: SCHEDULE_TODO,
      createdAt: new Date(this.now()).toISOString(),
    };
    this.schedules.set(id, row);
    const body = scheduleView(row);
    await this.record(slug, WEB_CRAWL_SCHEDULE_TOOL, principal, persona, body, row.url);
    return body;
  }

  listSchedules(slug) {
    this.requireEnabled();
    const items = [...this.schedules.values()].filter((row) => row.slug === slug).map(scheduleView);
    return { slug, count: items.length, items, todo: SCHEDULE_TODO };
  }

  scheduleRows() {
    return [...this.schedules.values()];
  }

  scheduleById(id) {
    return this.schedules.get(id) || null;
  }

  finishSchedule(id, patch) {
    const row = this.schedules.get(id);
    if (!row) return null;
    const allowed = [
      'status',
      'executed',
      'failures',
      'lastRunAt',
      'lastReferenceId',
      'crawlId',
      'claimedAt',
      'nextRunAt',
      'lastError',
    ];
    for (const key of allowed) {
      if (Object.hasOwn(patch, key)) row[key] = patch[key];
    }
    return row;
  }

  /**
   * Pages from a scheduled crawl, kept for this spoke only. Not written to the
   * shared public cache. Another spoke's id is not found.
   */
  saveReference(row, items) {
    const pages = (Array.isArray(items) ? items : []).slice(0, row.limit || 0).map((item) => ({
      url: typeof item?.url === 'string' ? item.url.slice(0, 500) : '',
      title: typeof item?.title === 'string' ? item.title.slice(0, 300) : '',
      markdown: typeof item?.markdown === 'string' ? item.markdown : '',
      truncated: Boolean(item?.truncated),
    }));
    let host = '';
    try {
      host = new URL(row.url).host;
    } catch {
      host = '';
    }
    const ref = {
      id: randomUUID(),
      slug: row.slug,
      scheduleId: row.id,
      url: row.url,
      host,
      storedAt: new Date(this.now()).toISOString(),
      pageCount: pages.length,
      pages,
      private: false,
    };
    this.references.set(ref.id, ref);
    const mine = [...this.references.values()]
      .filter((item) => item.slug === row.slug)
      .sort((a, b) => String(a.storedAt).localeCompare(String(b.storedAt)));
    while (mine.length > this.maxReferences) {
      const drop = mine.shift();
      this.references.delete(drop.id);
    }
    return ref;
  }

  listReferences(slug) {
    this.requireEnabled();
    const items = [...this.references.values()]
      .filter((row) => row.slug === slug)
      .map(referenceSummary);
    return { slug, count: items.length, items };
  }

  getReference(slug, id) {
    this.requireEnabled();
    const row = this.references.get(id);
    if (!row || row.slug !== slug) throw new HttpError(404, 'reference not found');
    return {
      ...referenceSummary(row),
      pages: row.pages.map((page) => ({ ...page })),
    };
  }

  async upstream(method, path, body) {
    const headers = { accept: 'application/json', 'user-agent': this.cfg.userAgent };
    if (body) headers['content-type'] = 'application/json';
    if (this.cfg.apiKey) headers.authorization = `Bearer ${this.cfg.apiKey}`;
    let res;
    try {
      res = await this.fetch(`${this.cfg.url}${this.cfg.apiPrefix}${path}`, {
        method,
        headers,
        body: body ? JSON.stringify(body) : undefined,
        redirect: 'manual',
        signal: AbortSignal.timeout(60_000),
      });
    } catch (err) {
      throw new HttpError(502, `Firecrawl unreachable: ${scrub(err?.message, this.cfg.apiKey)}`);
    }
    if (res.status >= 300 && res.status < 400)
      throw new HttpError(502, 'Firecrawl redirected; the hub does not follow it');
    const text = await res.text();
    let parsed = null;
    if (text) {
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = null;
      }
    }
    if (!res.ok || parsed?.success === false) {
      const dep = detectUpstreamDeprecation({
        status: res.status,
        parsed,
        apiPrefix: this.cfg.apiPrefix,
        path,
      });
      if (dep.deprecated) {
        const message = scrub(
          `Firecrawl API prefix ${this.cfg.apiPrefix} is deprecated upstream (HTTP ${res.status}); set hubFirecrawl.apiPrefix or FIRECRAWL_API_PREFIX to ${DEFAULT_API_PREFIX}`,
          this.cfg.apiKey,
        );
        throw new HttpError(502, message, {
          code: 'firecrawl_api_deprecated',
          configuredApiPrefix: this.cfg.apiPrefix,
          recommendedApiPrefix: DEFAULT_API_PREFIX,
          upstreamStatus: res.status,
          ...(dep.replacement ? { replacement: scrub(dep.replacement, this.cfg.apiKey) } : {}),
          hint: `Update hubFirecrawl.apiPrefix (or FIRECRAWL_API_PREFIX) to ${DEFAULT_API_PREFIX} and remove any fleet override pinning ${this.cfg.apiPrefix}.`,
          ...(dep.rawDetail ? { upstreamError: scrub(dep.rawDetail, this.cfg.apiKey) } : {}),
        });
      }
      const detail = parsed?.error || parsed?.message || `Firecrawl ${res.status}`;
      throw new HttpError(res.status === 429 ? 429 : 502, scrub(detail, this.cfg.apiKey), {
        upstreamStatus: res.status,
      });
    }
    return parsed || {};
  }

  async record(slug, tool, principal, persona, body, url) {
    if (!this.audit?.append) return;
    let host = '';
    try {
      host = new URL(url).host;
    } catch {
      host = '';
    }
    await this.audit.append({
      slug,
      event: 'web.firecrawl',
      actor: actorOf(principal),
      subject: tool,
      data: {
        tool,
        persona: persona || null,
        host,
        pages: body.pages || 0,
        cached: Boolean(body.cached),
        private: Boolean(body.private),
        status: body.status || 'ok',
      },
    });
  }
}

function pageCost(tool, args) {
  if (tool === WEB_SCRAPE_TOOL || tool === WEB_MAP_TOOL) return 1;
  if (tool === WEB_CRAWL_TOOL) return args.limit;
  if (tool === WEB_EXTRACT_TOOL) return args.urls.length;
  return 0;
}

function clip(text) {
  const value = String(text || '');
  if (value.length <= MARKDOWN_MAX_CHARS) return { text: value, truncated: false };
  return { text: value.slice(0, MARKDOWN_MAX_CHARS), truncated: true };
}

function urlLooksPrivate(url) {
  return classifyTarget(url).ok === false;
}

function scheduleView(row) {
  return {
    tool: WEB_CRAWL_SCHEDULE_TOOL,
    slug: row.slug,
    id: row.id,
    url: row.url,
    cron: row.cron,
    limit: row.limit,
    status: row.status,
    executed: Boolean(row.executed),
    failures: row.failures || 0,
    nextRunAt: Number.isFinite(row.nextRunAt) ? new Date(row.nextRunAt).toISOString() : null,
    lastRunAt: row.lastRunAt || null,
    lastReferenceId: row.lastReferenceId || null,
    lastError: row.lastError || null,
    todo: SCHEDULE_TODO,
    pages: 0,
    private: false,
  };
}

function referenceSummary(row) {
  return {
    id: row.id,
    slug: row.slug,
    scheduleId: row.scheduleId,
    url: row.url,
    host: row.host,
    storedAt: row.storedAt,
    pageCount: row.pageCount,
    private: false,
  };
}
