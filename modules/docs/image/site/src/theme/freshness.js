// biome-ignore lint/suspicious/noRedundantUseStrict: CommonJS script; the directive keeps strict mode
'use strict';
// Per-page freshness from wiki front matter (`changed`, or `updated` when
// `changed` is absent). The reference instant is the site build or the page
// render — never a calendar date baked into this file.

const STALE_AFTER_DAYS = 30;
const MS_PER_DAY = 24 * 60 * 60 * 1000;

const DATE_ONLY = /^(\d{4})-(\d{2})-(\d{2})$/;
const ISO_DATE_TIME = /^(\d{4})-(\d{2})-(\d{2})T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;

function hasOwn(obj, key) {
  return Object.hasOwn(obj, key);
}

/** Front-matter value used for the badge. `changed` wins when it is present. */
function sourceDate(frontMatter) {
  if (!frontMatter || typeof frontMatter !== 'object') return undefined;
  if (hasOwn(frontMatter, 'changed')) {
    if (frontMatter.changed == null || String(frontMatter.changed).trim() === '') return undefined;
    return frontMatter.changed;
  }
  if (hasOwn(frontMatter, 'updated')) {
    if (frontMatter.updated == null || String(frontMatter.updated).trim() === '') return undefined;
    return frontMatter.updated;
  }
  return undefined;
}

/**
 * Accept a Date, a `YYYY-MM-DD` calendar date (UTC midnight), or an ISO-8601
 * timestamp. Anything else is ignored so a bad value does not look fresh or stale.
 * @returns {number|null} epoch milliseconds
 */
function parseChanged(value) {
  if (value instanceof Date) {
    const t = value.getTime();
    return Number.isFinite(t) ? t : null;
  }
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  const dateOnly = DATE_ONLY.exec(trimmed);
  if (dateOnly) {
    const year = Number(dateOnly[1]);
    const month = Number(dateOnly[2]);
    const day = Number(dateOnly[3]);
    const t = Date.UTC(year, month - 1, day);
    const check = new Date(t);
    if (
      check.getUTCFullYear() !== year ||
      check.getUTCMonth() !== month - 1 ||
      check.getUTCDate() !== day
    )
      return null;
    return t;
  }
  if (!ISO_DATE_TIME.test(trimmed)) return null;
  const t = Date.parse(trimmed);
  return Number.isFinite(t) ? t : null;
}

function formatChangedDate(ms) {
  const d = new Date(ms);
  const y = String(d.getUTCFullYear()).padStart(4, '0');
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

/**
 * @param {unknown} changed front-matter date
 * @param {unknown} now reference instant (build time or page-render time)
 * @returns {{label: string, iso: string, stale: boolean, staleAfterDays: number}|null}
 */
function freshness(changed, now) {
  const changedMs = parseChanged(changed);
  const nowMs = parseChanged(now);
  if (changedMs == null || nowMs == null) return null;
  return {
    label: formatChangedDate(changedMs),
    iso: new Date(changedMs).toISOString(),
    stale: nowMs - changedMs > STALE_AFTER_DAYS * MS_PER_DAY,
    staleAfterDays: STALE_AFTER_DAYS,
  };
}

module.exports = {
  STALE_AFTER_DAYS,
  MS_PER_DAY,
  sourceDate,
  parseChanged,
  formatChangedDate,
  freshness,
};
