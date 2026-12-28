// Completion accounting only: never grants authority for a card mutation.
import { HttpError } from './http.js';
import { HUB_PLANKA_ARCHIVE_RULES } from './hub-planka-contract.js';
import { driverOutcome } from './project-driver-outcomes.js';
import { mapLimit } from './pullsweep.js';

const identity = (v) =>
  String(v || '')
    .trim()
    .toLowerCase()
    .replace(/_/g, '-');
const placeholder = /^(?:unknown|none|null|unassigned|tbd|n\/a|no state owner|\?)$/i;
export const COVERAGE_SCHEMA = 'hub-project-driver-coverage.v1';
// A full synchronous reread of every board made handled time out, and any thrown
// read — including one board of a partial inventory — was reported as missing
// coverage. Bound the reread, retry a fast failure, and let a summary cached
// from a successful read in this process confirm coverage. Only a completed
// board read may reject coverage.
const INVENTORY_CACHE_TTL_MS = 15 * 60_000;
const INVENTORY_ATTEMPTS = 3;
const INVENTORY_BUDGET_MS = 8_000;
const INVENTORY_RETRY_MS = 200;
const INVENTORY_CONCURRENCY = 8;
const rowShapeInvalid = (row) =>
  typeof row.owner !== 'string' ||
  !row.owner.trim() ||
  placeholder.test(row.owner.trim()) ||
  typeof row.next_action !== 'string' ||
  row.next_action.trim().length < 12 ||
  placeholder.test(row.next_action.trim());
const redact = (value) =>
  String(value || 'read failed')
    .replace(/x-api-key[^,;\s]*/gi, 'x-api-key=[REDACTED]')
    .replace(/Bearer\s+\S+/gi, 'Bearer [REDACTED]')
    .slice(0, 200);
export class ProjectDriverCoverage {
  constructor({
    planka,
    policy,
    audit,
    pool = null,
    questions = null,
    slug = 'hub',
    now = Date.now,
    sleep = null,
    inventoryCacheTtlMs = INVENTORY_CACHE_TTL_MS,
    inventoryAttempts = INVENTORY_ATTEMPTS,
    inventoryBudgetMs = INVENTORY_BUDGET_MS,
    inventoryRetryMs = INVENTORY_RETRY_MS,
    inventoryConcurrency = INVENTORY_CONCURRENCY,
  } = {}) {
    Object.assign(this, {
      planka,
      policy,
      audit,
      pool,
      questions,
      slug,
      now,
      inventoryCacheTtlMs,
      inventoryAttempts,
      inventoryBudgetMs,
      inventoryRetryMs,
      inventoryConcurrency,
    });
    this.sleep =
      sleep ||
      ((ms) =>
        new Promise((resolve) => {
          setTimeout(resolve, ms);
        }));
    this.summaryCache = new Map();
    this.inflight = new Map();
  }
  async verify(run) {
    const fail = (reason, details = {}) => {
      throw new HttpError(
        409,
        `project-driver coverage incomplete: ${reason}. Write current-run coverage JSON to the standing ledger, then retry handled.`,
        { code: 'driver_coverage_incomplete', runId: run.runId, slot: run.slot, ...details },
      );
    };
    const inventoryUnavailable = (cause, details = {}) => {
      throw new HttpError(
        503,
        'project-driver inventory unreadable; coverage was not rejected. Retry handled without rewriting the ledger.',
        {
          code: 'driver_inventory_unavailable',
          runId: run.runId,
          slot: run.slot,
          cause: redact(cause?.message || cause),
          ...details,
        },
      );
    };
    if (!run.runId || !run.slot) fail('missing run identity');
    let loadedPolicy, trusted;
    try {
      loadedPolicy = (await this.policy.load())?.policy;
      trusted = identity(loadedPolicy?.handles?.hub_admin);
      if (!trusted) fail('policy unavailable');
    } catch (err) {
      if (err?.details?.code === 'driver_coverage_incomplete') throw err;
      fail('policy unavailable');
    }
    let boards, summaries, freshBoards, unread;
    try {
      ({ boards, summaries, freshBoards, unread } = await this.loadInventory(
        fail,
        inventoryUnavailable,
      ));
    } catch (err) {
      if (
        err?.details?.code === 'driver_coverage_incomplete' ||
        err?.details?.code === 'driver_inventory_unavailable'
      )
        throw err;
      inventoryUnavailable(err);
    }
    const cards = summaries.flatMap((s, i) => s.cards.map((c) => ({ ...c, _board: boards[i] })));
    const freshRequired = new Set();
    for (const card of cards) {
      if (!/^in\s*progress$/i.test(card.list || '')) continue;
      if (freshBoards.has(String(card._board?.id || ''))) freshRequired.add(String(card.id));
    }
    const cachedRequired = new Set();
    for (const card of cards) {
      if (!/^in\s*progress$/i.test(card.list || '')) continue;
      const id = String(card.id);
      if (!freshRequired.has(id)) cachedRequired.add(id);
    }
    const required = new Set([...freshRequired, ...cachedRequired]);
    const ledgers = cards.filter((c) => /^project sweep$/i.test(c.name || ''));
    if (ledgers.length !== 1) {
      if (unread.length)
        inventoryUnavailable(
          'standing ledger could not be confirmed because the inventory read did not finish',
          { boardIds: unread },
        );
      fail('standing ledger ambiguous or missing');
    }
    const ledgerId = String(ledgers[0].id);
    let comments;
    try {
      const card = await this.planka.gateway('planka_get_card', { cardId: ledgerId });
      if (
        !/Standing card for the hub project sweep|docs\/skills\/shared\/project-sweep/i.test(
          card?.item?.description || '',
        )
      )
        fail('standing ledger identity unverified');
      const history = await this.planka.gateway('planka_list_comments', {
        cardId: ledgerId,
        all: true,
        limit: 200,
      });
      // Only this run's explicit rows matter. Bounded newest pages prevent the
      // standing ledger's lifetime growth from slowing every 15-minute pass.
      // A missing row still fails closed and must be reposted in this window.
      if (!Array.isArray(history?.comments)) fail('ledger history unavailable');
      comments = history.comments;
    } catch (err) {
      if (err?.details?.code === 'driver_coverage_incomplete') throw err;
      fail('ledger read failed');
    }
    const rows = new Map(),
      commentIds = new Set();
    // Latest authored correction wins, including invalid rows. Other runs and
    // arbitrary actors cannot satisfy the current run. Shards may be partial.
    for (const c of [...comments].sort(
      (a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt),
    )) {
      if (
        identity(c.by) !== trusted ||
        !(Date.parse(c.createdAt) >= Date.parse(run.slot)) ||
        !/^## SWEEP DRIVER\b/m.test(c.text || '')
      )
        continue;
      for (const match of c.text.matchAll(/```json\s*\n([\s\S]*?)\n```/g)) {
        let doc;
        try {
          doc = JSON.parse(match[1]);
        } catch {
          continue;
        }
        if (
          doc?.schema !== COVERAGE_SCHEMA ||
          doc.run_id !== run.runId ||
          doc.slot !== run.slot ||
          !Array.isArray(doc.rows)
        )
          continue;
        commentIds.add(String(c.id));
        for (const row of doc.rows)
          if (row && typeof row.card_id === 'string') rows.set(row.card_id, row);
      }
    }
    const missing = [],
      invalid = [],
      unconfirmed = [];
    for (const id of required) {
      const row = rows.get(id);
      const proven = freshRequired.has(id);
      if (!row) {
        (proven ? missing : unconfirmed).push(id);
        continue;
      }
      if (rowShapeInvalid(row)) (proven ? invalid : unconfirmed).push(id);
    }
    if (missing.length || invalid.length)
      fail('every current In Progress card needs an owner and concrete next_action', {
        ledgerId,
        required: required.size,
        covered: required.size - missing.length - invalid.length - unconfirmed.length,
        missing,
        invalid,
        ...(unconfirmed.length ? { unconfirmed } : {}),
      });
    if (unread.length || unconfirmed.length)
      inventoryUnavailable('inventory read did not confirm every active board', {
        ...(unread.length ? { boardIds: unread } : {}),
        ...(unconfirmed.length ? { unconfirmed } : {}),
      });
    const actors = new Set([
      trusted,
      ...(this.planka.eventVisibility?.agents || []).map(identity),
      'main',
      'engineering',
      'reviewer',
      'coding-agent',
      'hub-admin-assistant',
      'sonya-support',
      'mateo-reliability',
      'diego-deployment',
      'miguel-model-ops',
    ]);
    const outcomes = await mapLimit(
      cards.filter((c) => required.has(String(c.id))),
      5,
      async (card) => {
        const row = rows.get(String(card.id));
        if (
          row.evidence?.kind === 'hygiene' &&
          (!loadedPolicy.routines?.overrides?.['pr-cleanup']?.schedule ||
            loadedPolicy.routines?.disabled?.includes('pr-cleanup'))
        )
          return { cardId: String(card.id), reason: 'hygiene-schedule-disabled' };
        const reason = await driverOutcome({
          row,
          card,
          cards,
          gateway: (name, args) => this.planka.gateway(name, args),
          pool: this.pool,
          slug: this.slug,
          trusted: actors,
          now: this.now,
          decider: trusted,
          run,
          policy: loadedPolicy,
          questions: this.questions,
          excludedScopeTerms:
            loadedPolicy.routines?.overrides?.['project-driver']?.excluded_scope_terms || [],
        });
        return reason ? { cardId: String(card.id), reason } : null;
      },
    );
    const unresolved = outcomes.filter(Boolean);
    if (unresolved.length)
      fail(
        'stale cards need actual progress, a live card-bound runner, or one specific saved Casey question; future triage is insufficient',
        {
          ledgerId,
          required: required.size,
          covered: required.size,
          unresolved,
          routine: 'docs/routines/hub-admin/project-driver.md',
          version: '1.5.0',
        },
      );
    const result = {
      runId: run.runId,
      slot: run.slot,
      ledgerId,
      boards: boards.length,
      required: required.size,
      covered: required.size,
      rows: rows.size,
      outcomesVerified: required.size,
      commentIds: [...commentIds],
    };
    await this.audit.append({
      slug: this.slug,
      actor: 'project-driver-coverage',
      event: 'driver.coverage.verified',
      subject: run.postId,
      data: result,
    });
    return result;
  }
  activeBoards() {
    const archived = new RegExp(HUB_PLANKA_ARCHIVE_RULES.archivedPrefixPattern);
    return [...(this.planka?.boards?.values() || [])].filter(
      (b) => b?.id && !archived.test(String(b.name || '')),
    );
  }
  /**
   * In Progress inventory for the scheduled-slot fingerprint. A fresh process
   * cache (this coverage read, or a board summary Hub Planka already stored)
   * is reused. An unread board is a failure, not an empty board.
   */
  async inventory({ reuseMs = this.inventoryCacheTtlMs, withComments = false } = {}) {
    const cached = this.cachedInventory(reuseMs);
    const cachedHasComments =
      !withComments ||
      !cached?.summaries?.some((summary) =>
        (summary?.cards || []).some(
          (card) =>
            /^in\s*progress$/i.test(card?.list || '') && !Object.hasOwn(card, 'lastComment'),
        ),
      );
    if (cached && cachedHasComments) return { ...cached, fromCache: true };
    const unavailable = (cause, details = {}) => {
      const err = new Error(String(cause?.message || cause || 'inventory read failed'));
      err.code = 'driver_inventory_unavailable';
      err.details = details;
      throw err;
    };
    const fail = (reason) => {
      const err = new Error(reason);
      err.code = 'inventory_rejected';
      throw err;
    };
    try {
      const loaded = await this.loadInventory(fail, unavailable, { withComments });
      if (loaded.unread.length)
        unavailable(new Error('inventory read did not finish'), { boardIds: loaded.unread });
      return { ...loaded, fromCache: false };
    } catch (err) {
      if (err?.code === 'inventory_rejected' && err.message === 'no active boards') {
        return { boards: [], summaries: [], freshBoards: new Set(), unread: [], fromCache: false };
      }
      throw err;
    }
  }
  cachedInventory(maxAgeMs = this.inventoryCacheTtlMs) {
    if (!this.indexFresh()) return null;
    const boards = this.activeBoards();
    if (!boards.length) return { boards: [], summaries: [], freshBoards: new Set(), unread: [] };
    const summaries = [];
    for (const board of boards) {
      const summary = this.cachedSummary(board.id, maxAgeMs);
      if (!summary) return null;
      summaries.push(summary);
    }
    return { boards, summaries, freshBoards: new Set(boards.map((b) => String(b.id))), unread: [] };
  }
  async loadInventory(fail, inventoryUnavailable, opts = {}) {
    const wall = Date.now();
    await this.readIndex(inventoryUnavailable);
    const allBoards = this.activeBoards();
    if (!allBoards.length) fail('no active boards');
    const remaining = this.inventoryBudgetMs - (Date.now() - wall);
    const byId = await this.readSummaries(allBoards, remaining, opts);
    const boards = [],
      summaries = [],
      freshBoards = new Set(),
      unread = [];
    for (const board of allBoards) {
      const hit = byId.get(String(board.id));
      if (!hit) {
        unread.push(String(board.id));
        continue;
      }
      boards.push(board);
      summaries.push(hit.summary);
      if (hit.fresh) freshBoards.add(String(board.id));
    }
    return { boards, summaries, freshBoards, unread };
  }
  async readIndex(inventoryUnavailable) {
    let lastErr;
    for (let attempt = 0; attempt < this.inventoryAttempts; attempt++) {
      try {
        const index = await this.budget(this.planka.ensureIndex(true), this.inventoryBudgetMs);
        if (!Array.isArray(index?.items) || !Array.isArray(index?.included?.boards))
          throw new Error('project inventory unavailable');
        return index;
      } catch (err) {
        lastErr = err;
        if (err?.code === 'inventory_budget') break;
        if (attempt + 1 < this.inventoryAttempts)
          await this.sleep(this.inventoryRetryMs * (attempt + 1));
      }
    }
    if (this.indexFresh()) return this.planka.projectsDoc;
    inventoryUnavailable(lastErr, { phase: 'index' });
  }
  indexFresh() {
    const doc = this.planka.projectsDoc;
    return Boolean(
      this.planka.indexedAt &&
        doc &&
        this.planka.boards?.size &&
        this.now() - this.planka.indexedAt <= this.inventoryCacheTtlMs &&
        Array.isArray(doc.items) &&
        Array.isArray(doc.included?.boards),
    );
  }
  async readSummaries(boards, budgetMs, opts = {}) {
    const observed = [];
    let next = 0,
      running = 0;
    const startMore = () => {
      while (running < this.inventoryConcurrency && next < boards.length) {
        const id = String(boards[next++].id);
        running += 1;
        const slot = this.observe(
          this.readBoard(id, opts).finally(() => {
            running -= 1;
            startMore();
          }),
        );
        observed.push({ id, slot });
      }
    };
    startMore();
    const done = (async () => {
      for (;;) {
        if (observed.length >= boards.length && observed.every((row) => row.slot.settled)) return;
        const pending = observed.filter((row) => !row.slot.settled).map((row) => row.slot.promise);
        if (!pending.length) {
          await this.sleep(0);
          continue;
        }
        await Promise.race(pending);
      }
    })();
    await this.budget(done, Math.max(0, budgetMs)).catch((err) => {
      if (err?.code !== 'inventory_budget') throw err;
    });
    const byId = new Map();
    for (const row of observed) {
      if (row.slot.settled && row.slot.value?.summary)
        byId.set(row.id, { summary: row.slot.value.summary, fresh: true });
    }
    for (const board of boards) {
      const id = String(board.id);
      if (byId.has(id)) continue;
      const summary = this.cachedSummary(id);
      if (summary) byId.set(id, { summary, fresh: false });
    }
    return byId;
  }
  readBoard(boardId, opts = {}) {
    const key = `${boardId}${opts.withComments ? ':comments' : ''}`;
    const existing = this.inflight.get(key);
    if (existing) return existing;
    const work = this.fetchBoard(boardId, opts).finally(() => {
      if (this.inflight.get(key) === work) this.inflight.delete(key);
    });
    this.inflight.set(key, work);
    return work;
  }
  async fetchBoard(boardId, opts = {}) {
    let lastErr;
    for (let attempt = 0; attempt < this.inventoryAttempts; attempt++) {
      const started = Date.now();
      try {
        const summary = await this.planka.gateway('planka_board_summary', {
          boardId,
          ...(opts.withComments ? { withComments: true } : {}),
        });
        if (Array.isArray(summary?.cards)) {
          this.remember(boardId, summary);
          return { summary };
        }
        lastErr = new Error('board inventory unavailable');
      } catch (err) {
        lastErr = err;
      }
      // A call that already used the budget must not be retried; a fast throw can.
      if (Date.now() - started >= this.inventoryBudgetMs)
        return { error: lastErr || new Error('inventory read budget exceeded') };
      if (attempt + 1 < this.inventoryAttempts)
        await this.sleep(this.inventoryRetryMs * (attempt + 1));
    }
    return { error: lastErr };
  }
  remember(boardId, summary) {
    this.summaryCache.set(String(boardId), { at: this.now(), summary });
  }
  cachedSummary(boardId, maxAgeMs = this.inventoryCacheTtlMs) {
    const candidates = [
      this.summaryCache.get(String(boardId)),
      this.planka.boardSummaries?.get?.(String(boardId)),
    ].filter(Boolean);
    candidates.sort((a, b) => b.at - a.at);
    const hit = candidates[0];
    if (!hit || !Array.isArray(hit.summary?.cards)) return null;
    if (this.now() - hit.at > maxAgeMs) return null;
    return hit.summary;
  }
  observe(promise) {
    const slot = { settled: false, value: null, promise: null };
    slot.promise = Promise.resolve(promise).then(
      (value) => {
        slot.settled = true;
        slot.value = value;
        return value;
      },
      (error) => {
        slot.settled = true;
        slot.value = { error };
        return slot.value;
      },
    );
    return slot;
  }
  budget(promise, ms) {
    const pending = Promise.resolve(promise);
    pending.catch(() => {});
    if (ms <= 0) {
      const err = new Error('inventory read budget exceeded');
      err.code = 'inventory_budget';
      return Promise.reject(err);
    }
    let timer;
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => {
        const err = new Error('inventory read budget exceeded');
        err.code = 'inventory_budget';
        reject(err);
      }, ms);
    });
    return Promise.race([pending, timeout]).finally(() => clearTimeout(timer));
  }
}
