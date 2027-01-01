// Per-tenant append-only audit stream (PRD 12.4). System of record: one
// immutable object per event in the tenant audit bucket
// (audit/<yyyy>/<mm>/<dd>/<ts>-<id>.jsonl). Mirror: audit_events table for
// querying. A storage failure never blocks the mutation; it is logged and the
// row records object_uri = null so the gap is visible.

import { randomUUID } from 'node:crypto';
import { fillObjectUrl, joinObjectUrl } from './cloud/objects/url.js';
import { log } from './log.js';

export function auditObjectName(ts, id) {
  const d = new Date(ts);
  const p = (n) => String(n).padStart(2, '0');
  return `audit/${d.getUTCFullYear()}/${p(d.getUTCMonth() + 1)}/${p(d.getUTCDate())}/${d.toISOString().replace(/[:.]/g, '-')}-${id}.jsonl`;
}

/**
 * The tenant's audit prefix from the template: an object URL (az://<account>/{slug}-audit) or, as before A3, a bare
 * GCS bucket name (<project>-{slug}-audit = gs://).
 */
export function bucketFor(template, slug, hubBucket = '') {
  // The hub's own events (and the virtual hub-assistant target) live in the hub audit bucket rather than
  // {slug}-audit (Azure: the hub's container is `audit`, U17; there is no `hub-assistant-audit` container).
  if (slug === 'hub' || slug === 'hub-assistant') {
    if (hubBucket) return hubBucket;
    return template ? fillObjectUrl(template, { slug: 'hub' }) : null;
  }
  return template ? fillObjectUrl(template, { slug }) : null;
}

export class AuditStream {
  /** @param {{pool: object, objects: object|null, bucketTemplate: string}} o objects = cloud/objects (append-only puts) */
  constructor({ pool, objects, bucketTemplate, hubBucket = '' }) {
    this.pool = pool;
    this.objects = objects;
    this.bucketTemplate = bucketTemplate;
    this.hubBucket = hubBucket;
  }

  /**
   * Append one event. `actor` is "hub" or "tenant:<slug>"; `event` is a
   * dotted name (directive.created, request.approved, token.minted, ...).
   * `at` stamps the row at that time (a dev build's builtAt) instead of the
   * moment the row was written. A missing or unparseable `at` stays "now".
   */
  async append(
    { slug, event, actor, subject = '', data = {}, at = null },
    executor = this.pool,
    { requireObject = false, skipObject = false } = {},
  ) {
    if (requireObject && skipObject) {
      throw new Error('requireObject and skipObject cannot both be true');
    }
    const db = executor || this.pool;
    const id = randomUUID();
    let ts = new Date();
    if (at != null) {
      const parsed = at instanceof Date ? at : new Date(at);
      if (Number.isFinite(parsed.getTime())) ts = parsed;
    }
    const record = { id, ts: ts.toISOString(), slug, event, actor, subject, data };
    let objectUri = null;
    const bucket = bucketFor(this.bucketTemplate, slug, this.hubBucket);
    if (requireObject && (!bucket || !this.objects)) {
      throw Object.assign(new Error('audit object write failed'), { code: 'audit-object' });
    }
    if (!skipObject && bucket && this.objects) {
      try {
        const put = await this.objects.put(
          joinObjectUrl(bucket, auditObjectName(ts, id)),
          // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
          JSON.stringify(record) + '\n',
          { contentType: 'application/x-ndjson', ifNoneMatch: true },
        );
        objectUri = put.url;
      } catch (err) {
        if (requireObject) throw err;
        log.error('audit object write failed', {
          slug,
          event,
          error: err.message,
          status: err.status,
        });
      }
    }
    if (requireObject && !objectUri) {
      throw Object.assign(new Error('audit object write failed'), { code: 'audit-object' });
    }
    await db.query(
      `INSERT INTO audit_events (id, slug, ts, event, actor, subject, data, object_uri)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [id, slug, ts, event, actor, subject, JSON.stringify(data), objectUri],
    );
    return { ...record, objectUri };
  }

  /**
   * AX8 (PRD 9.12, A12): export one outbox audit record durably to the immutable object store
   * (using the outbox row's deterministic id) and mirror it to `audit_events` idempotently.
   * When `requireObject` is true and an object store is configured, any non-412 object-store
   * error throws so the outbox row stays pending and reconciles once storage recovers.
   */
  async exportRecord(
    { id, ts, slug, event, actor, subject = '', data = {} },
    { requireObject = true } = {},
  ) {
    const recId = String(id || randomUUID());
    const recTs = ts instanceof Date ? ts : new Date(ts || Date.now());
    const tsIso = Number.isFinite(recTs.getTime()) ? recTs.toISOString() : new Date().toISOString();
    const record = { id: recId, ts: tsIso, slug, event, actor, subject, data };
    let objectUri = null;
    const bucket = bucketFor(this.bucketTemplate, slug, this.hubBucket);
    if (bucket && this.objects) {
      const targetUrl = joinObjectUrl(bucket, auditObjectName(tsIso, recId));
      try {
        const put = await this.objects.put(targetUrl, `${JSON.stringify(record)}\n`, {
          contentType: 'application/x-ndjson',
          ifNoneMatch: true,
        });
        objectUri = put?.url || targetUrl;
      } catch (err) {
        if (err?.status === 412 || err?.code === 412) {
          // Deterministic id already exported on a prior attempt (idempotent retry).
          objectUri = targetUrl;
        } else if (requireObject) {
          throw err;
        } else {
          log.error('audit outbox object export failed', {
            slug,
            event,
            id: recId,
            error: err.message,
          });
        }
      }
    } else if (requireObject && this.objects) {
      throw Object.assign(new Error('audit bucket not configured for outbox export'), {
        code: 'audit-object',
      });
    }
    if (this.pool?.query) {
      await this.pool.query(
        `INSERT INTO audit_events (id, slug, ts, event, actor, subject, data, object_uri)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
         ON CONFLICT (id) DO NOTHING`,
        [recId, slug, new Date(tsIso), event, actor, subject, JSON.stringify(data), objectUri],
      );
    }
    return { ...record, objectUri };
  }

  /**
   * Newest first (ts DESC, id DESC), at most 1000 rows. Filters (validated by the route, app.js auditListFilter;
   * every value is a bind parameter and LIKE patterns are escaped here too):
   * - `event` exact, `eventPrefix` dotted prefix;
   * - `actor` case-insensitive substring; `x*` a case-sensitive prefix; `=x` an exact match;
   * - `q` case-insensitive substring of `subject`;
   * - `from` / `to` (Date or ISO string) inclusive bounds on `ts`;
   * - `before` paging cursor: `{ ts }` returns events older than that time, `{ id }` events after that event in this
   *   order (its ts is read first; an id not on this stream returns `null` so the route can answer 400). Every row
   *   is written by append() with a millisecond JS time, so the ts read back compares exactly.
   */
  async list(
    slug,
    { limit = 100, event, eventPrefix, actor, q, from, to, before } = {},
    executor = this.pool,
  ) {
    const db = executor || this.pool;
    const args = [slug, Math.min(Math.max(Number(limit) || 100, 1), 1000)];
    let where = 'slug = $1';
    const add = (v) => {
      args.push(v);
      return `$${args.length}`;
    };
    if (event) where += ` AND event = ${add(event)}`;
    if (eventPrefix) {
      // Dotted names only (validated on append), so LIKE needs no escaping beyond the literal prefix.
      where += ` AND event LIKE ${add(`${String(eventPrefix).replace(/[%_\\]/g, '')}%`)}`;
    }
    if (actor) {
      const a = String(actor);
      if (a.startsWith('=')) where += ` AND actor = ${add(a.slice(1))}`;
      else if (a.endsWith('*')) where += ` AND actor LIKE ${add(`${escapeLike(a.slice(0, -1))}%`)}`;
      else where += ` AND actor ILIKE ${add(`%${escapeLike(a)}%`)}`;
    }
    if (q) where += ` AND subject ILIKE ${add(`%${escapeLike(q)}%`)}`;
    if (from) where += ` AND ts >= ${add(new Date(from))}`;
    if (to) where += ` AND ts <= ${add(new Date(to))}`;
    if (before?.id) {
      const { rows: hit } = await db.query(
        'SELECT ts FROM audit_events WHERE slug = $1 AND id = $2',
        [slug, String(before.id)],
      );
      if (!hit.length) return null;
      const t = add(hit[0].ts);
      where += ` AND (ts < ${t} OR (ts = ${t} AND id < ${add(String(before.id))}))`;
    } else if (before?.ts) {
      where += ` AND ts < ${add(new Date(before.ts))}`;
    }
    const { rows } = await db.query(
      `SELECT id, ts, slug, event, actor, subject, data, object_uri AS "objectUri"
       FROM audit_events WHERE ${where} ORDER BY ts DESC, id DESC LIMIT $2`,
      args,
    );
    return rows;
  }

  /**
   * Whether `review.retry-exhausted` is already on this stream for one pull request head. A targeted
   * existence query: unlike list(), it does not stop at the newest 1000 rows. `executor` lets the
   * caller run it inside the transaction that then appends the event.
   */
  async hasReviewRetryExhausted(slug, { prNumber, url = null, headSha }, executor = this.pool) {
    const { rows } = await executor.query(
      `SELECT 1 AS found FROM audit_events
        WHERE slug = $1 AND event = 'review.retry-exhausted'
          AND data->'pr'->>'number' = $2
          AND lower(data->>'headSha') = $3
          AND data->'pr'->>'url' IS NOT DISTINCT FROM $4
        LIMIT 1`,
      [slug, String(Number(prNumber)), String(headSha || '').toLowerCase(), url || null],
    );
    return rows.length > 0;
  }

  /**
   * Issue filings today for one `from:` caller. `caller` is the label id (`hub`, `acme`, a tenant
   * slug). `ops` selects which repo.write rows count: hub callers pass `issue-create` only, so a
   * spoke slug that collides with the edge id does not spend the hub bucket. Spokes pass
   * `spoke-issue`. The default counts both.
   */
  async countIssueFilings(slug, caller, since, ops = ['issue-create', 'spoke-issue']) {
    const list =
      Array.isArray(ops) && ops.length ? ops.map(String) : ['issue-create', 'spoke-issue'];
    const { rows } = await this.pool.query(
      `SELECT count(*)::int AS n FROM audit_events
        WHERE slug = $1 AND event = 'repo.write' AND ts >= $2
          AND data->>'caller' = $3
          AND data->>'op' = ANY($4::text[])`,
      [slug, new Date(since), String(caller), list],
    );
    return rows[0]?.n || 0;
  }

  /**
   * The earliest repo.write row for one comment this caller created. Used to prove a spoke
   * may edit or delete that comment. Reads are repo.read and do not match.
   */
  async findRepoWrite({ slug, caller, commentId, ops = ['spoke-comment'], edge = null }) {
    const list = Array.isArray(ops) && ops.length ? ops.map(String) : ['spoke-comment'];
    const { rows } = await this.pool.query(
      `SELECT data FROM audit_events
        WHERE slug = $1 AND event = 'repo.write'
          AND data->>'caller' = $2
          AND data->>'commentId' = $3
          AND data->>'op' = ANY($4::text[])
          AND coalesce(data->>'edge', '') = $5
        ORDER BY ts ASC
        LIMIT 1`,
      [slug, String(caller), String(commentId), list, edge ? String(edge) : ''],
    );
    return rows[0]?.data || null;
  }

  /**
   * The earliest repo.write row for one comment this actor created. Used to prove a hub
   * caller may edit or delete that comment. Reads are repo.read and do not match.
   */
  async findRepoWriteByActor({ slug, actor, commentId, ops = ['comment'] }) {
    const list = Array.isArray(ops) && ops.length ? ops.map(String) : ['comment'];
    const { rows } = await this.pool.query(
      `SELECT data FROM audit_events
        WHERE slug = $1 AND event = 'repo.write'
          AND actor = $2
          AND data->>'commentId' = $3
          AND data->>'op' = ANY($4::text[])
        ORDER BY ts ASC
        LIMIT 1`,
      [slug, String(actor), String(commentId), list],
    );
    return rows[0]?.data || null;
  }

  /**
   * How many of the newest `limit` rows match `event`. `slug` omitted counts
   * every tenant. The event name is a bind parameter. `core` counts only rows
   * whose `data.core` is true (the F11 coreMergeSkipped count). `unverified`
   * counts rows whose `data.unverified` is true (the F1 unverifiedMergeRefused
   * count). Optional `from` / `to` (Date or ISO-8601 string) apply inclusive
   * bounds on `ts`. Without them, the query is identical to the unbounded count.
   * Used for the runner report's policyRefused count (refusals that never
   * become a runner row), for coreMergeSkipped, and for
   * unverifiedMergeRefused.
   */
  async countEvents({
    event,
    slug,
    limit = 200,
    core = false,
    unverified = false,
    kinds = null,
    from = null,
    to = null,
  } = {}) {
    const cap = Math.min(Math.max(Number(limit) || 200, 1), 500);
    const args = [String(event || '')];
    let where = 'event = $1';
    if (slug) {
      args.push(String(slug));
      where += ` AND slug = $${args.length}`;
    }
    if (core === true) where += ` AND data->>'core' = 'true'`;
    if (unverified === true) where += ` AND data->>'unverified' = 'true'`;
    if (Array.isArray(kinds) && kinds.length) {
      args.push(kinds.map(String));
      where += ` AND data->>'kind' = ANY($${args.length}::text[])`;
    }
    if (from != null && from !== '') {
      const fromDate = from instanceof Date ? from : new Date(from);
      if (!Number.isFinite(fromDate.getTime())) throw new RangeError('invalid from timestamp');
      args.push(fromDate);
      where += ` AND ts >= $${args.length}`;
    }
    if (to != null && to !== '') {
      const toDate = to instanceof Date ? to : new Date(to);
      if (!Number.isFinite(toDate.getTime())) throw new RangeError('invalid to timestamp');
      args.push(toDate);
      where += ` AND ts <= $${args.length}`;
    }
    args.push(cap);
    const { rows } = await this.pool.query(
      `SELECT count(*)::int AS n FROM (
         SELECT id FROM audit_events WHERE ${where} ORDER BY ts DESC LIMIT $${args.length}
       ) recent`,
      args,
    );
    return rows[0]?.n || 0;
  }

  /** Events whose data.runId is this run (or preview-recorded keyed by runnerId), oldest first. Used by the report route. */
  async eventsForRun(runId, { slug } = {}) {
    const args = [String(runId || '')];
    let where = `(data->>'runId' = $1 OR (event = 'runner.preview-recorded' AND data->>'runnerId' = $1))`;
    if (slug) {
      args.push(String(slug));
      where += ` AND slug = $${args.length}`;
    }
    const { rows } = await this.pool.query(
      `SELECT id, ts, slug, event, actor, subject, data
       FROM audit_events WHERE ${where} ORDER BY ts ASC, id ASC`,
      args,
    );
    return rows;
  }

  /** Coding-turn events keyed by runner id (when runId is absent, e.g. auditRecord=false), oldest first. */
  async eventsForRunner(runnerId, { slug } = {}) {
    const args = [String(runnerId || '')];
    let where = `(subject = $1 OR data->>'runnerId' = $1) AND event IN ('runner.coding-turn', 'runner.coding-turn-failed')`;
    if (slug) {
      args.push(String(slug));
      where += ` AND slug = $${args.length}`;
    }
    const { rows } = await this.pool.query(
      `SELECT id, ts, slug, event, actor, subject, data
       FROM audit_events WHERE ${where} ORDER BY ts ASC, id ASC`,
      args,
    );
    return rows;
  }
}

/** A literal for LIKE / ILIKE: `\`, `%` and `_` are escaped with the default escape character (backslash). */
export function escapeLike(s) {
  return String(s).replace(/[\\%_]/g, (c) => `\\${c}`);
}
