// Deterministic crawl schedule sweep. No model calls. Due rows run through
// FirecrawlProxy (rate limit, page budget, SSRF, robots) and the pages are
// stored on that spoke only. A failure waits on exponential backoff, no faster
// than hourly. One spoke runs at most scheduleConcurrency crawls at once.

import { WEB_CRAWL_STATUS_TOOL, WEB_CRAWL_TOOL } from './firecrawl-contract.js';
import { HttpError } from './http.js';

const FIELD_RANGES = [
  [0, 59],
  [0, 23],
  [1, 31],
  [1, 12],
  [0, 7],
];
const NAMED_CRON = Object.freeze({
  '@hourly': '0 * * * *',
  '@daily': '0 0 * * *',
  '@weekly': '0 0 * * 0',
});

export const SCHEDULE_BACKOFF_BASE_MS = 60 * 60 * 1000;
export const SCHEDULE_BACKOFF_MAX_MS = 24 * 60 * 60 * 1000;
export const SCHEDULE_STALE_MS = 15 * 60 * 1000;

function cronField(text, [lo, hi]) {
  const out = new Set();
  for (const part of String(text).split(',')) {
    const m = /^(\*|(\d+)(?:-(\d+))?)(?:\/(\d+))?$/.exec(part);
    if (!m) throw new Error(`bad cron field ${text}`);
    const step = m[4] ? Number(m[4]) : 1;
    const from = m[1] === '*' ? lo : Number(m[2]);
    const to = m[1] === '*' ? hi : m[3] != null ? Number(m[3]) : m[4] ? hi : from;
    if (step < 1 || from < lo || to > hi || from > to) throw new Error(`bad cron field ${text}`);
    for (let v = from; v <= to; v += step) out.add(v);
  }
  return out;
}

function parseCron(expr) {
  const fields = String(expr || '')
    .trim()
    .split(/\s+/);
  if (fields.length !== 5) throw new Error(`cron needs five fields: ${expr}`);
  const [minute, hour, dom, month, dow] = fields.map((field, i) =>
    cronField(field, FIELD_RANGES[i]),
  );
  if (dow.has(7)) dow.add(0);
  return { minute, hour, dom, month, dow, domAny: fields[2] === '*', dowAny: fields[4] === '*' };
}

function cronMatches(cron, parts) {
  if (!cron.minute.has(parts.minute) || !cron.hour.has(parts.hour) || !cron.month.has(parts.month))
    return false;
  const domOk = cron.dom.has(parts.day);
  const dowOk = cron.dow.has(parts.weekday);
  if (cron.domAny && cron.dowAny) return true;
  if (cron.domAny) return dowOk;
  if (cron.dowAny) return domOk;
  return domOk || dowOk;
}

function utcParts(ms) {
  const date = new Date(ms);
  return {
    minute: date.getUTCMinutes(),
    hour: date.getUTCHours(),
    day: date.getUTCDate(),
    month: date.getUTCMonth() + 1,
    weekday: date.getUTCDay(),
  };
}

export function expandCron(cron) {
  const text = String(cron || '').trim();
  return NAMED_CRON[text] || text;
}

/** The next UTC minute strictly after afterMs that the cron matches. */
export function nextCronAt(cron, afterMs) {
  const parsed = parseCron(expandCron(cron));
  const start = Math.floor(Number(afterMs) / 60_000) * 60_000 + 60_000;
  for (let i = 0; i < 366 * 24 * 60; i += 1) {
    const ms = start + i * 60_000;
    if (cronMatches(parsed, utcParts(ms))) return ms;
  }
  throw new Error('cron has no occurrence within a year');
}

/** Hourly floor, then doubles, capped at a day. failures is 1 on the first failure. */
export function backoffMs(failures) {
  const n = Math.max(1, Math.min(Math.floor(Number(failures)) || 1, 8));
  return Math.min(SCHEDULE_BACKOFF_MAX_MS, SCHEDULE_BACKOFF_BASE_MS * 2 ** (n - 1));
}

export function nextUtcMidnight(now) {
  const date = new Date(now);
  return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate() + 1);
}

function scrubError(message) {
  return String(message || 'failed')
    .replace(/Bearer\s+\S+/gi, 'Bearer [redacted]')
    .slice(0, 200);
}

function schedulePrincipal(slug) {
  return { kind: 'tenant', slug, persona: 'scheduler' };
}

export class FirecrawlScheduler {
  constructor({ proxy, now = () => Date.now(), concurrency = null, staleMs = SCHEDULE_STALE_MS }) {
    this.proxy = proxy;
    this.now = now;
    this.concurrency = concurrency || proxy?.cfg?.scheduleConcurrency || 1;
    this.staleMs = staleMs;
    this.ticking = false;
  }

  get enabled() {
    return Boolean(this.proxy?.enabled && this.proxy.cfg?.scheduleEnabled !== false);
  }

  async tick() {
    if (!this.enabled) return { enabled: false, started: [], polled: [], stored: [], skipped: [] };
    if (this.ticking)
      return { enabled: true, started: [], polled: [], stored: [], skipped: [], busy: true };
    this.ticking = true;
    try {
      return await this.sweep();
    } finally {
      this.ticking = false;
    }
  }

  async sweep() {
    const now = this.now();
    const started = [];
    const polled = [];
    const stored = [];
    const skipped = [];
    for (const row of this.proxy.scheduleRows()) {
      if (row.status !== 'running') continue;
      if (row.claimedAt && now - row.claimedAt > this.staleMs) {
        this.fail(row, now, 'stale');
        skipped.push({ id: row.id, slug: row.slug, reason: 'stale' });
        continue;
      }
      const outcome = await this.pollOne(row, now);
      polled.push(row.id);
      if (outcome === 'stored') stored.push(row.id);
      else if (outcome === 'rate') skipped.push({ id: row.id, slug: row.slug, reason: 'rate' });
    }
    const bySlug = new Map();
    for (const row of this.proxy.scheduleRows()) {
      if (!bySlug.has(row.slug)) bySlug.set(row.slug, []);
      bySlug.get(row.slug).push(row);
    }
    for (const [slug, list] of bySlug) {
      let running = list.filter((row) => row.status === 'running').length;
      const due = list
        .filter(
          (row) => (row.status === 'scheduled' || row.status === 'backoff') && row.nextRunAt <= now,
        )
        .sort((a, b) => a.nextRunAt - b.nextRunAt || String(a.id).localeCompare(String(b.id)));
      for (const row of due) {
        if (running >= this.concurrency) {
          skipped.push({ id: row.id, slug, reason: 'concurrency' });
          continue;
        }
        const outcome = await this.startOne(row, now);
        if (outcome === 'started' || outcome === 'stored') {
          started.push(row.id);
          if (this.proxy.scheduleById(row.id)?.status === 'running') running += 1;
          if (outcome === 'stored') stored.push(row.id);
        } else if (outcome === 'budget' || outcome === 'rate') {
          skipped.push({ id: row.id, slug, reason: outcome });
        }
      }
    }
    return { enabled: true, started, polled, stored, skipped };
  }

  async startOne(row, now) {
    let started;
    try {
      started = await this.proxy.handle({
        tool: WEB_CRAWL_TOOL,
        slug: row.slug,
        args: { url: row.url, limit: row.limit },
        principal: schedulePrincipal(row.slug),
        persona: 'scheduler',
      });
    } catch (err) {
      return this.onStartError(row, now, err);
    }
    if (started?.private) {
      this.fail(row, now, 'private crawl is not stored');
      return 'failed';
    }
    this.proxy.finishSchedule(row.id, {
      status: 'running',
      crawlId: started.id,
      claimedAt: now,
      lastError: null,
    });
    const outcome = await this.pollOne(this.proxy.scheduleById(row.id), now);
    return outcome === 'stored' ? 'stored' : 'started';
  }

  onStartError(row, now, err) {
    const message = err instanceof HttpError ? err.message : scrubError(err?.message);
    if (err?.status === 429 && /page budget/.test(message)) {
      this.proxy.finishSchedule(row.id, {
        status: 'backoff',
        crawlId: null,
        claimedAt: null,
        lastError: 'page budget',
        nextRunAt: nextUtcMidnight(now),
      });
      return 'budget';
    }
    if (err?.status === 429) {
      this.proxy.finishSchedule(row.id, {
        status: 'backoff',
        crawlId: null,
        claimedAt: null,
        lastError: 'rate limit',
        nextRunAt: now + 60_000,
      });
      return 'rate';
    }
    this.fail(row, now, message);
    return 'failed';
  }

  async pollOne(row, now) {
    if (!row?.crawlId) return 'running';
    let status;
    try {
      status = await this.proxy.handle({
        tool: WEB_CRAWL_STATUS_TOOL,
        slug: row.slug,
        args: { id: row.crawlId },
        principal: schedulePrincipal(row.slug),
        persona: 'scheduler',
      });
    } catch (err) {
      if (err?.status === 429) return 'rate';
      this.fail(row, now, err instanceof HttpError ? err.message : err?.message);
      return 'failed';
    }
    if (status.private) {
      this.fail(row, now, 'private crawl is not stored');
      return 'failed';
    }
    if (status.status === 'completed') {
      const ref = this.proxy.saveReference(row, status.items || []);
      this.proxy.finishSchedule(row.id, {
        status: 'scheduled',
        executed: true,
        failures: 0,
        crawlId: null,
        claimedAt: null,
        lastRunAt: new Date(now).toISOString(),
        lastReferenceId: ref.id,
        lastError: null,
        nextRunAt: nextCronAt(row.cron, now),
      });
      return 'stored';
    }
    if (status.status === 'failed' || status.status === 'cancelled') {
      this.fail(row, now, status.status);
      return 'failed';
    }
    return 'running';
  }

  fail(row, now, message) {
    const failures = (row.failures || 0) + 1;
    this.proxy.finishSchedule(row.id, {
      status: 'backoff',
      failures,
      crawlId: null,
      claimedAt: null,
      lastError: scrubError(message),
      nextRunAt: now + backoffMs(failures),
    });
  }
}
