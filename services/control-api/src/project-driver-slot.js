// Scheduled project-driver gate. No model call. Before a 15-minute slot is
// handed to the assistant, fingerprint the In Progress inventory and the cards
// that newly crossed the 30-minute stale threshold. An unchanged board is
// recorded handled on the server. A real change wakes the assistant with the
// delta card ids only. Event wakes are not counted against the daily cap.
import { createHash } from 'node:crypto';
import { zonedParts } from './assistant-scheduler.js';

export const STALE_MS = 30 * 60 * 1000;
export const DEFAULT_WAKE_CAP = 12;
// A board summary read in the last minute is the same inventory. Older cache is
// refreshed; a failed refresh still falls back to the 15-minute coverage cache.
const FRESH_CACHE_MS = 60_000;
export const ACCEPTED_EVENT = 'driver.slot.accepted';
const PROGRESS_SHAPES = new Set(['REPORT', 'REVIEW', 'DISPATCH', 'TRIAGE']);
const OPEN_QUESTION = new Set(['pending', 'posting', 'uncertain', 'delivered']);
const SKIP_REASONS = new Set(['skipped_unchanged', 'skipped_cap']);

const inProgress = (card) => /^in\s*progress$/i.test(card?.list || '');
const redact = (value) =>
  String(value || 'read failed')
    .replace(/x-api-key[^,;\s]*/gi, 'x-api-key=[REDACTED]')
    .replace(/Bearer\s+\S+/gi, 'Bearer [REDACTED]')
    .slice(0, 200);

function uniqueSorted(ids) {
  return [...new Set(ids.map(String))].sort((a, b) => a.localeCompare(b, 'en', { numeric: true }));
}

/** First minute of the calendar day that contains `ms` in `timeZone`. */
export function zonedDayStart(ms, timeZone) {
  const date = zonedParts(ms, timeZone).date;
  let lo = Math.floor((ms - 36 * 3600_000) / 60_000) * 60_000;
  let hi = Math.floor(ms / 60_000) * 60_000;
  while (lo + 60_000 < hi) {
    const mid = Math.floor((lo + hi) / 2 / 60_000) * 60_000;
    if (zonedParts(mid, timeZone).date === date) hi = mid;
    else lo = mid;
  }
  let start = hi;
  if (zonedParts(start, timeZone).date !== date) start += 60_000;
  while (start - 60_000 >= 0 && zonedParts(start - 60_000, timeZone).date === date) start -= 60_000;
  return start;
}

/** First minute of the next calendar day after `ms` in `timeZone`. */
export function zonedNextDayStart(ms, timeZone) {
  const start = zonedDayStart(ms, timeZone);
  const date = zonedParts(start, timeZone).date;
  let t = start + 20 * 3600_000;
  while (zonedParts(t, timeZone).date === date) t += 30 * 60_000;
  return zonedDayStart(t, timeZone);
}

/** Policy override, else 12. A value the schema would reject stays at the default. */
export function wakeCap(policy) {
  const raw = policy?.routines?.overrides?.['project-driver']?.assistant_wakes_per_day;
  if (raw == null || raw === '') return DEFAULT_WAKE_CAP;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0 || n > 96) return DEFAULT_WAKE_CAP;
  return n;
}

export function conclusionOf(checks) {
  // biome-ignore lint/complexity/useOptionalChain: rewrite can change short-circuit behavior
  if (!checks || !checks.total) return 'none';
  if (checks.failed > 0) return 'failure';
  if (checks.pending > 0) return 'pending';
  return 'success';
}

/** Substantive comment time, else card creation. A SWEEP comment and updatedAt do not move it. */
export function cardProgressAt(card) {
  const created = Date.parse(card?.createdAt || '');
  const at = Date.parse(card?.lastComment?.at || '');
  const shape = String(card?.lastComment?.shape || '');
  if (PROGRESS_SHAPES.has(shape) && Number.isFinite(at)) return at;
  return Number.isFinite(created) ? created : 0;
}

export function cardIsStale(progressAt, question, now) {
  if (question && OPEN_QUESTION.has(question.status)) return false;
  if (!progressAt) return true;
  return now - progressAt >= STALE_MS;
}

export function cardPart(card, prs, question) {
  return JSON.stringify({
    id: String(card.id),
    list: String(card.list || ''),
    updatedAt: card.updatedAt || '',
    commentId: card.lastComment?.id ? String(card.lastComment.id) : '',
    prs: (prs || []).map((pr) => [pr.repo, pr.number, pr.sha, pr.conclusion]),
    question: question ? [question.key, question.status, question.commentId] : [],
  });
}

export function fingerprintOf(cards) {
  return createHash('sha256')
    .update(cards.map((card) => card.part).join('\n'))
    .digest('hex');
}

/** Changed parts, cards that left In Progress, and cards that newly became stale. */
export function diffInventory(baseline, current) {
  const changed = [];
  const newlyStale = [];
  const prior = baseline?.cards || null;
  const seen = new Set();
  for (const card of current) {
    seen.add(card.id);
    const old = prior?.[card.id];
    if (!prior || !old || old.part !== card.part) changed.push(card.id);
    else if (card.stale && old.stale !== true) newlyStale.push(card.id);
  }
  if (prior) {
    for (const id of Object.keys(prior)) if (!seen.has(id)) changed.push(id);
  }
  return { changed, newlyStale };
}

function needsComments(summary) {
  return (summary?.cards || []).some(
    (card) => inProgress(card) && !Object.hasOwn(card, 'lastComment'),
  );
}

function indexPulls(pulls) {
  const byCard = new Map();
  for (const pr of pulls) {
    const ids = [
      ...new Set([...String(pr.body || '').matchAll(/\/cards\/(\d{1,32})\b/g)].map((m) => m[1])),
    ];
    for (const id of ids) {
      const list = byCard.get(id) || [];
      list.push({ repo: pr.repo, number: pr.number, sha: pr.headSha, conclusion: pr.conclusion });
      byCard.set(id, list);
    }
  }
  for (const list of byCard.values())
    list.sort((a, b) => a.repo.localeCompare(b.repo) || a.number - b.number);
  return byCard;
}

export class ProjectDriverSlots {
  constructor({
    coverage,
    questions = null,
    github = null,
    repos = [],
    queue = null,
    audit = null,
    slug = 'hub',
    now = Date.now,
  } = {}) {
    Object.assign(this, { coverage, questions, github, repos, queue, audit, slug, now });
    this.snapshot = null;
  }

  async baseline() {
    if (this.snapshot) return this.snapshot;
    if (!this.audit?.list) return null;
    try {
      const rows = await this.audit.list(this.slug, { event: ACCEPTED_EVENT, limit: 1 });
      const data = rows?.[0]?.data;
      if (data?.cards && typeof data.cards === 'object' && !Array.isArray(data.cards)) {
        this.snapshot = { fingerprint: data.fingerprint || '', cards: data.cards };
        return this.snapshot;
      }
    } catch {
      // A missing baseline wakes once; it does not skip.
    }
    return null;
  }

  async questionsByCard() {
    const list = this.questions?.store?.list;
    if (!list) return new Map();
    const rows = await list.call(this.questions.store, this.slug);
    const map = new Map();
    for (const row of rows || []) {
      if (!row?.card_id || row.status === 'cancelled') continue;
      map.set(String(row.card_id), {
        key: String(row.question_key || ''),
        status: String(row.status || ''),
        commentId: String(row.comment_id || ''),
      });
    }
    return map;
  }

  async pullsByCard() {
    if (!this.github?.listPullRequests || !this.repos?.length) return new Map();
    const rows = [];
    for (const repo of this.repos) {
      for (let page = 1; page <= 20; page++) {
        const pulls = await this.github.listPullRequests(repo, {
          state: 'open',
          perPage: 100,
          page,
        });
        for (const pr of pulls || []) {
          if (pr?.draft || !pr.headSha) continue;
          const checks = await this.github.commitChecks(repo, pr.headSha);
          rows.push({ ...pr, repo, conclusion: conclusionOf(checks) });
        }
        if (!pulls || pulls.length < 100) break;
      }
    }
    return indexPulls(rows);
  }

  async withCommentIds(inventory) {
    const summaries = [];
    let enriched = false;
    for (let i = 0; i < inventory.boards.length; i++) {
      const summary = inventory.summaries[i];
      if (!needsComments(summary)) {
        summaries.push(summary);
        continue;
      }
      enriched = true;
      const read = await this.coverage.readBoard(inventory.boards[i].id, { withComments: true });
      if (!read?.summary || needsComments(read.summary))
        throw new Error('latest comment id unavailable');
      summaries.push(read.summary);
    }
    return { summaries, enriched };
  }

  /** Current In Progress parts. `{ ok: false }` is not an unchanged board. */
  async observe(reuseMs = FRESH_CACHE_MS) {
    try {
      const inventory = await this.coverage.inventory({ reuseMs, withComments: true });
      const { summaries, enriched } = await this.withCommentIds(inventory);
      const questions = await this.questionsByCard();
      const pulls = await this.pullsByCard();
      const now = this.now();
      const cards = [];
      for (let i = 0; i < inventory.boards.length; i++) {
        for (const card of summaries[i]?.cards || []) {
          if (!inProgress(card) || card.id == null || card.id === '') continue;
          const id = String(card.id);
          const question = questions.get(id) || null;
          const prs = pulls.get(id) || [];
          const progressAt = cardProgressAt(card);
          cards.push({
            id,
            part: cardPart(card, prs, question),
            progressAt,
            stale: cardIsStale(progressAt, question, now),
          });
        }
      }
      cards.sort((a, b) => a.id.localeCompare(b.id, 'en', { numeric: true }));
      return {
        ok: true,
        cards,
        fromCache: inventory.fromCache === true && !enriched,
        fingerprint: fingerprintOf(cards),
      };
    } catch (err) {
      return { ok: false, cause: redact(err?.details?.cause || err?.message || err) };
    }
  }

  /**
   * `skip` records the slot handled and does not wake.
   * `wake` carries only the delta card ids.
   * `unavailable` leaves the slot unqueued so the next slot can try.
   */
  async decide({ timezone = 'America/Chicago', policy = null } = {}) {
    const observed = await this.observe();
    if (!observed.ok)
      return { action: 'unavailable', cause: observed.cause || 'inventory unreadable' };
    const baseline = await this.baseline();
    const { changed, newlyStale } = diffInventory(baseline, observed.cards);
    const changedCardIds = uniqueSorted([...changed, ...newlyStale]);
    const base = {
      fingerprint: observed.fingerprint,
      cards: observed.cards.length,
      fromCache: observed.fromCache,
    };
    if (!changedCardIds.length) return { action: 'skip', reason: 'skipped_unchanged', ...base };
    const cap = wakeCap(policy);
    const zone = timezone || 'America/Chicago';
    const since = new Date(zonedDayStart(this.now(), zone)).toISOString();
    const until = new Date(zonedNextDayStart(this.now(), zone)).toISOString();
    const wakes = this.queue?.countRoutineWakes
      ? await this.queue.countRoutineWakes('project-driver', since, until)
      : 0;
    if (wakes >= cap) return { action: 'skip', reason: 'skipped_cap', ...base, wakes, cap };
    return { action: 'wake', changedCardIds, ...base };
  }

  /** Remember the inventory after a woken pass or a driver event has been handled. */
  async accept() {
    // The pass already wrote. Do not reuse the summary from the wake that started it.
    const observed = await this.observe(-1);
    if (!observed.ok) return { accepted: false, cause: observed.cause };
    const cards = {};
    for (const card of observed.cards)
      cards[card.id] = { part: card.part, progressAt: card.progressAt, stale: card.stale };
    this.snapshot = { fingerprint: observed.fingerprint, cards };
    if (this.audit?.append) {
      await this.audit.append({
        slug: this.slug,
        actor: 'project-driver-slot',
        event: ACCEPTED_EVENT,
        subject: observed.fingerprint,
        data: { fingerprint: observed.fingerprint, cards, cardCount: observed.cards.length },
      });
    }
    return { accepted: true, fingerprint: observed.fingerprint, cards: observed.cards.length };
  }
}

export function isServerSkip(ackKind) {
  return SKIP_REASONS.has(ackKind);
}
