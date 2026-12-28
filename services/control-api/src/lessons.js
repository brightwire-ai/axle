// `lessons` (docs/prd/fleet-self-improvement-prd.md F1, F2, F3c, F8, F9): the durable record of
// something a persona, a sweep rule, a review kickback or a human correction taught the fleet. A
// lesson carries a redacted symptom, the artefact believed wrong, a proposed change and evidence
// links; it is keyed for recurrence so that a second occurrence touches the row instead of adding
// noise, and the weekly distiller proposes a change only for what repeats. Status moves
// new -> clustered -> proposed (a PR) -> merged | rejected | retired, or expires unseen. `stats`
// is the loop's own scoreboard, printed as one digest line: a stalled loop reads `merged 0`.
//
// Tenant isolation (PRD N4): the symptom and the proposed change are redacted server-side
// (secrets, e-mail addresses, long identifiers); when the redaction had to replace anything the
// lesson is stored with scope `tenant` whatever the caller asked, so nothing that looked like
// tenant data can be promoted fleet-wide without a human rewriting it.

import { randomUUID } from 'node:crypto';
import { actorOf } from './auth.js';
import { HttpError } from './http.js';
import { log } from './log.js';
import { redactSecrets } from './redact.js';

export const LESSON_SOURCES = Object.freeze([
  'correction',
  'run_failure',
  'sweep',
  'review_kickback',
  'retro',
  'skill_bug',
  'agent_feedback',
  'operator',
]);
export const LESSON_STATUSES = Object.freeze([
  'new',
  'clustered',
  'proposed',
  'merged',
  'rejected',
  'retired',
  'expired',
]);
export const OPEN_STATUSES = Object.freeze(['new', 'clustered', 'proposed']);
export const LESSON_SCOPES = Object.freeze(['tenant', 'fleet']);
export const MAX_SYMPTOM = 500;
export const MAX_CHANGE = 1000;
export const MAX_TARGET = 200;
export const MAX_EVIDENCE = 10;
export const EVIDENCE_CAP = 20;
export const MAX_LABELS = 5;
/** Lessons one tenant persona may file per UTC day (PRD F2); mirrored and hub lessons are exempt. */
export const DAILY_CAP_PER_PERSONA = 3;
/** A lesson seen once and never touched expires after this many days (PRD F8, D7). */
export const EXPIRE_AFTER_DAYS = 90;
/** A merged lesson whose key reappears within this window counts as a repeat (PRD G2). */
export const REPEAT_WINDOW_DAYS = 30;
/** A merged proposal is only believed once its carrier pack has been live on the canary this long (PRD F8). */
export const SOAK_QUIET_DAYS = 7;
/** The hub pack and the fleet file that pins it. The canary's tenant pack is derived from fleet roster.yaml `canary`. */
const HUB_PIN = Object.freeze({ pack: 'hub', pinPath: 'hub/agents-values.yaml' });
const SLUG = /^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/;

/** The roster canary's own tenant pack and pin file (ADR-012 decision 7: no core code names the canary tenant). */
export function canaryPin(canary) {
  const slug = String(canary || '');
  return SLUG.test(slug)
    ? Object.freeze({ pack: `tenants/${slug}`, pinPath: `spokes/${slug}/values.yaml` })
    : null;
}

/**
 * Which pack carries a merged proposal to the canary: a PR touching only `hub/` ships in the hub pack;
 * anything else (spoke-base, a department, the tenant's own files) reaches the canary through its tenant pack.
 * Null when the proposal needs the canary and the roster canary is unknown.
 */
export function carrierPack(files, canary) {
  const list = (files || []).filter(Boolean);
  return list.length && list.every((f) => String(f).startsWith('hub/'))
    ? HUB_PIN
    : canaryPin(canary);
}

/** `support` request categories mirrored into lessons on creation (PRD F3c). */
export const MIRRORED_SUPPORT_CATEGORIES = Object.freeze({
  'skill-bug': 'skill_bug',
  'agent-feedback': 'agent_feedback',
});

const SELECT = `SELECT id, slug, source, persona, symptom, target, proposed_change AS "proposedChange", evidence, scope,
       dedupe_key AS "dedupeKey", status, recurrence, spokes_seen AS "spokesSeen", labels, redacted,
       proposal_pr AS "proposalPr", decided_by AS "decidedBy", decision_reason AS "decisionReason",
       created_at AS "createdAt", last_seen_at AS "lastSeenAt", updated_at AS "updatedAt" FROM lessons`;

const STOPWORDS = new Set([
  'the',
  'a',
  'an',
  'and',
  'or',
  'of',
  'to',
  'in',
  'on',
  'for',
  'with',
  'is',
  'are',
  'was',
  'were',
  'be',
  'it',
  'its',
  'this',
  'that',
  'not',
  'no',
  'so',
  'as',
  'at',
  'by',
  'from',
  'but',
  'when',
  'then',
  'than',
  'into',
  'out',
  'up',
  'down',
  'we',
  'you',
  'i',
  'they',
  'he',
  'she',
  'our',
  'your',
  'their',
  'can',
  'could',
  'should',
  'would',
  'will',
  'does',
  'do',
  'did',
  'has',
  'have',
  'had',
  'been',
]);

/** Deterministic fingerprint of a symptom: its first eight distinct significant words, sorted. Same gist -> same key. */
export function fingerprint(text) {
  const words = String(text || '')
    .toLowerCase()
    .replace(/[^a-z0-9\s_-]/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length > 2 && !STOPWORDS.has(w) && !/^\d+$/.test(w));
  return [...new Set(words)].sort().slice(0, 8).join('-') || 'empty';
}

/** Tenant-data redaction over free text: secrets (redact.js), e-mail addresses, URL query strings, long identifiers. */
export function redactLesson(text) {
  const secrets = redactSecrets(String(text || ''));
  let out = secrets.text;
  let hits = secrets.total || 0;
  const sub = (re, repl) => {
    out = out.replace(re, () => {
      hits += 1;
      return repl;
    });
  };
  sub(/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, '[email]');
  // biome-ignore lint/correctness/noUnusedFunctionParameters: parameter is part of the existing signature
  out = out.replace(/(\bhttps?:\/\/[^\s?#]+)\?[^\s#]*/g, (m, keep) => {
    hits += 1;
    return keep;
  });
  // Long opaque identifiers (Drive ids, Planka ids, hex digests, UUID-ish): 16+ chars with a digit, not a plain word.
  sub(/\b(?=[A-Za-z0-9_-]*\d)[A-Za-z0-9_-]{16,}\b/g, '[id]');
  return { text: out, hits };
}

export function validateLessonInput(body) {
  if (!body || typeof body !== 'object') throw new HttpError(400, 'body must be an object');
  const source = typeof body.source === 'string' ? body.source.trim() : '';
  if (!LESSON_SOURCES.includes(source))
    throw new HttpError(400, `source must be one of ${LESSON_SOURCES.join(', ')}`);
  const symptom = typeof body.symptom === 'string' ? body.symptom.replace(/\s+/g, ' ').trim() : '';
  if (symptom.length < 10 || symptom.length > MAX_SYMPTOM)
    throw new HttpError(400, `symptom is required (10-${MAX_SYMPTOM} chars)`);
  const target = typeof body.target === 'string' && body.target.trim() ? body.target.trim() : null;
  if (target && (target.length > MAX_TARGET || /\s/.test(target)))
    throw new HttpError(
      400,
      `target must be a repository path without spaces (<= ${MAX_TARGET} chars)`,
    );
  const proposedChange =
    typeof body.proposedChange === 'string' && body.proposedChange.trim()
      ? body.proposedChange.replace(/\s+/g, ' ').trim()
      : null;
  if (proposedChange && proposedChange.length > MAX_CHANGE)
    throw new HttpError(400, `proposedChange must be <= ${MAX_CHANGE} chars`);
  const scope = body.scope === undefined || body.scope === null ? 'tenant' : body.scope;
  if (!LESSON_SCOPES.includes(scope))
    throw new HttpError(400, `scope must be one of ${LESSON_SCOPES.join(', ')}`);
  const evidenceIn = body.evidence === undefined || body.evidence === null ? [] : body.evidence;
  if (!Array.isArray(evidenceIn) || evidenceIn.length > MAX_EVIDENCE)
    throw new HttpError(400, `evidence must be an array of at most ${MAX_EVIDENCE} items`);
  const evidence = evidenceIn.map((e) => {
    if (typeof e === 'string') return { kind: 'ref', ref: e.trim().slice(0, 300) };
    if (e && typeof e === 'object' && typeof e.ref === 'string')
      return { kind: String(e.kind || 'ref').slice(0, 40), ref: e.ref.trim().slice(0, 300) };
    throw new HttpError(400, 'each evidence item is a string or {kind, ref}');
  });
  const persona =
    typeof body.persona === 'string' && body.persona.trim()
      ? body.persona.trim().slice(0, 80)
      : null;
  const dedupeKey =
    typeof body.dedupeKey === 'string' && body.dedupeKey.trim()
      ? body.dedupeKey.trim().slice(0, 200)
      : null;
  if (dedupeKey && /\s/.test(dedupeKey))
    throw new HttpError(400, 'dedupeKey must not contain spaces');
  const labelsIn = body.labels === undefined || body.labels === null ? [] : body.labels;
  if (
    !Array.isArray(labelsIn) ||
    labelsIn.length > MAX_LABELS ||
    labelsIn.some((l) => typeof l !== 'string' || !/^[a-z][a-z0-9-]{1,30}$/.test(l))
  ) {
    throw new HttpError(400, `labels must be at most ${MAX_LABELS} kebab-case strings`);
  }
  return {
    source,
    symptom,
    target,
    proposedChange,
    scope,
    evidence,
    persona,
    dedupeKey,
    labels: [...new Set(labelsIn)],
  };
}

/** One digest line from `stats` (PRD F9). */
export function renderLessonsLine(s) {
  if (!s) return 'Lessons: not configured';
  const by = Object.entries(s.filed.bySource || {})
    .sort((a, b) => b[1] - a[1])
    .slice(0, 4)
    .map(([k, v]) => `${k} ${v}`)
    .join(', ');
  const open = s.open.new + s.open.clustered + s.open.proposed;
  return `Lessons ${s.days}d: filed ${s.filed.total}${by ? ` (${by})` : ''}, recurrences ${s.filed.recurrences}; open ${open} (proposed ${s.open.proposed}); merged ${s.decided.merged}, rejected ${s.decided.rejected}, retired ${s.decided.retired}, expired ${s.decided.expired}; repeat ${s.repeat.repeated}/${s.repeat.merged}`;
}

function toRow(r) {
  if (!r) return null;
  const iso = (v) => (v instanceof Date ? v.toISOString() : v);
  const arr = (v) => (typeof v === 'string' ? JSON.parse(v) : v || []);
  return {
    ...r,
    evidence: arr(r.evidence),
    spokesSeen: arr(r.spokesSeen),
    labels: arr(r.labels),
    createdAt: iso(r.createdAt),
    lastSeenAt: iso(r.lastSeenAt),
    updatedAt: iso(r.updatedAt),
  };
}

export class Lessons {
  /**
   * @param {object} o
   * @param {object} o.pool Postgres pool
   * @param {object} o.audit AuditStream
   * @param {() => number} [o.now]
   */
  constructor({ pool, audit, now = Date.now }) {
    this.pool = pool;
    this.audit = audit;
    this.now = now;
  }

  async get(id) {
    const { rows } = await this.pool.query(`${SELECT} WHERE id = $1`, [id]);
    return toRow(rows[0]);
  }

  /** Open lessons first, newest touch first. Filters: slug, status, scope, source. */
  async list({ slug, status, scope, source, limit = 100 } = {}) {
    const conds = [];
    const args = [];
    const add = (col, v) => {
      if (v) {
        args.push(v);
        conds.push(`${col} = $${args.length}`);
      }
    };
    add('slug', slug);
    add('status', status);
    add('scope', scope);
    add('source', source);
    const n = Math.min(Math.max(Number(limit) || 100, 1), 500);
    args.push(n);
    const where = conds.length ? ` WHERE ${conds.join(' AND ')}` : '';
    const { rows } = await this.pool.query(
      `${SELECT}${where} ORDER BY last_seen_at DESC LIMIT $${args.length}`,
      args,
    );
    return { items: rows.map(toRow) };
  }

  /**
   * File a lesson, or touch the open lesson that already carries its key (recurrence +1, spoke added,
   * evidence appended). `mirror: true` marks a lesson derived from another record (a support request)
   * and skips the per-persona daily cap, which that record already paid.
   */
  async file(slug, input, principal, { mirror = false, touchWindowHours = 0 } = {}) {
    const actor = actorOf(principal);
    const persona = input.persona || actor;
    const sym = redactLesson(input.symptom);
    const change = redactLesson(input.proposedChange || '');
    const redacted = sym.hits + change.hits > 0;
    const scope = redacted ? 'tenant' : input.scope;
    const dedupeKey =
      input.dedupeKey || `${input.source}:${input.target || 'unknown'}:${fingerprint(sym.text)}`;
    const nowIso = new Date(this.now()).toISOString();
    if (!mirror && principal?.kind === 'tenant') {
      const dayStart = `${nowIso.slice(0, 10)}T00:00:00.000Z`;
      const { rows } = await this.pool.query(
        'SELECT count(*)::int AS n FROM lessons WHERE slug = $1 AND persona = $2 AND created_at >= $3',
        [slug, persona, dayStart],
      );
      if ((rows[0]?.n || 0) >= DAILY_CAP_PER_PERSONA)
        throw new HttpError(
          429,
          `lesson cap reached: ${DAILY_CAP_PER_PERSONA} per persona per day; touch the existing lesson or wait for tomorrow`,
        );
    }
    const { rows: open } = await this.pool.query(
      `${SELECT} WHERE dedupe_key = $1 AND status IN ('new', 'clustered', 'proposed') ORDER BY created_at DESC LIMIT 1`,
      [dedupeKey],
    );
    if (open[0]) {
      const cur = toRow(open[0]);
      // A caller that re-observes the same condition on a schedule (the hourly sweep) passes touchWindowHours: a
      // repeat with the same first evidence ref inside the window is the same occurrence, not a recurrence.
      if (touchWindowHours > 0 && input.evidence.length) {
        const ref = input.evidence[0].ref;
        const recent = Date.parse(cur.lastSeenAt) > this.now() - touchWindowHours * 3600 * 1000;
        if (recent && cur.evidence.some((e) => e.ref === ref)) return cur;
      }
      const spokes = cur.spokesSeen.includes(slug) ? cur.spokesSeen : [...cur.spokesSeen, slug];
      const evidence = [...cur.evidence, ...input.evidence].slice(-EVIDENCE_CAP);
      const status = cur.status === 'new' ? 'clustered' : cur.status;
      await this.pool.query(
        'UPDATE lessons SET recurrence = recurrence + 1, spokes_seen = $2, evidence = $3, status = $4, last_seen_at = $5, updated_at = $5 WHERE id = $1',
        [cur.id, JSON.stringify(spokes), JSON.stringify(evidence), status, nowIso],
      );
      await this.audit.append({
        slug,
        event: 'lesson.touched',
        actor,
        subject: cur.id,
        data: {
          dedupeKey,
          recurrence: cur.recurrence + 1,
          spokesSeen: spokes,
          source: input.source,
          mirror,
        },
      });
      return this.get(cur.id);
    }
    const id = randomUUID();
    await this.pool.query(
      `INSERT INTO lessons (id, slug, source, persona, symptom, target, proposed_change, evidence, scope, dedupe_key, status, recurrence, spokes_seen, labels, redacted, created_at, last_seen_at, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'new',1,$11,$12,$13,$14,$14,$14)`,
      [
        id,
        slug,
        input.source,
        persona,
        sym.text,
        input.target,
        change.text || null,
        JSON.stringify(input.evidence),
        scope,
        dedupeKey,
        JSON.stringify([slug]),
        JSON.stringify(input.labels || []),
        redacted,
        nowIso,
      ],
    );
    await this.audit.append({
      slug,
      event: 'lesson.filed',
      actor,
      subject: id,
      data: { dedupeKey, source: input.source, scope, target: input.target, redacted, mirror },
    });
    return this.get(id);
  }

  /**
   * Move a lesson: proposed (with its PR), merged, rejected, retired. `labels` may be added by the
   * same call (for example `promote`, the human override of the recurrence threshold).
   */
  async decide(id, { status, proposalPr = null, reason = '', labels = [] }, principal) {
    const cur = await this.get(id);
    if (!cur) throw new HttpError(404, 'unknown lesson');
    const next = String(status || '').trim();
    const allowed = {
      proposed: ['new', 'clustered'],
      merged: ['proposed'],
      rejected: ['new', 'clustered', 'proposed'],
      retired: ['new', 'clustered', 'proposed', 'merged'],
    };
    if (!allowed[next])
      throw new HttpError(400, `status must be one of ${Object.keys(allowed).join(', ')}`);
    if (!allowed[next].includes(cur.status))
      throw new HttpError(409, `lesson is ${cur.status}; ${next} is not reachable from there`);
    if (
      next === 'proposed' &&
      !(typeof proposalPr === 'string' && /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+#\d+$/.test(proposalPr))
    )
      throw new HttpError(400, 'proposed needs proposalPr as owner/repo#N');
    if (typeof reason !== 'string' || reason.length > 1000)
      throw new HttpError(400, 'reason must be a string (<= 1000 chars)');
    if (
      !Array.isArray(labels) ||
      labels.some((l) => typeof l !== 'string' || !/^[a-z][a-z0-9-]{1,30}$/.test(l))
    )
      throw new HttpError(400, 'labels must be kebab-case strings');
    const actor = actorOf(principal);
    const nowIso = new Date(this.now()).toISOString();
    const merged = [...new Set([...cur.labels, ...labels])].slice(0, MAX_LABELS);
    await this.pool.query(
      'UPDATE lessons SET status = $2, proposal_pr = $3, decided_by = $4, decision_reason = $5, labels = $6, updated_at = $7 WHERE id = $1',
      [
        id,
        next,
        proposalPr || cur.proposalPr,
        actor,
        reason || null,
        JSON.stringify(merged),
        nowIso,
      ],
    );
    await this.audit.append({
      slug: cur.slug,
      event: 'lesson.decided',
      actor,
      subject: id,
      data: {
        from: cur.status,
        to: next,
        proposalPr: proposalPr || cur.proposalPr,
        reason: reason.slice(0, 300),
        dedupeKey: cur.dedupeKey,
      },
    });
    return this.get(id);
  }

  /**
   * Retire the open scope-drift lessons of personas whose token now carries its whole role (P2c): the
   * finding is answered, so the row is closed rather than left to expire. Never throws into the sweeper:
   * a lesson that will not move is logged and the rest still close.
   * @param {string[]} cleanPersonas personas ScopeDrift.check() reported as clean
   * @returns {Promise<{checked: number, retired: number}>}
   */
  async retireCleared(cleanPersonas, principal = { kind: 'control-api' }) {
    const out = { checked: 0, retired: 0 };
    for (const persona of cleanPersonas || []) {
      let open = [];
      try {
        const { rows } = await this.pool.query(
          `${SELECT} WHERE dedupe_key = $1 AND status IN ('new', 'clustered') ORDER BY created_at DESC`,
          [`sweep:SCOPE_DRIFT:${persona}`],
        );
        open = rows.map(toRow);
      } catch (err) {
        log.warn('scope drift lesson retire: read failed', { persona, error: err.message });
        continue;
      }
      for (const cur of open) {
        out.checked += 1;
        try {
          await this.decide(
            cur.id,
            { status: 'retired', reason: 'drift cleared: token now carries the role' },
            principal,
          );
          out.retired += 1;
        } catch (err) {
          log.warn('scope drift lesson retire failed', {
            persona,
            lesson: cur.id,
            error: err.message,
          });
        }
      }
    }
    return out;
  }

  /** Add labels without a status change (for example `promote`). */
  async label(id, labels, principal) {
    const cur = await this.get(id);
    if (!cur) throw new HttpError(404, 'unknown lesson');
    if (
      !Array.isArray(labels) ||
      !labels.length ||
      labels.some((l) => typeof l !== 'string' || !/^[a-z][a-z0-9-]{1,30}$/.test(l))
    )
      throw new HttpError(400, 'labels must be kebab-case strings');
    const merged = [...new Set([...cur.labels, ...labels])].slice(0, MAX_LABELS);
    const nowIso = new Date(this.now()).toISOString();
    await this.pool.query('UPDATE lessons SET labels = $2, updated_at = $3 WHERE id = $1', [
      id,
      JSON.stringify(merged),
      nowIso,
    ]);
    await this.audit.append({
      slug: cur.slug,
      event: 'lesson.labelled',
      actor: actorOf(principal),
      subject: id,
      data: { labels: merged },
    });
    return this.get(id);
  }

  /** Expire lessons seen once and untouched for EXPIRE_AFTER_DAYS (deterministic, PRD F8). */
  async expire() {
    const nowIso = new Date(this.now()).toISOString();
    const cutoff = new Date(this.now() - EXPIRE_AFTER_DAYS * 86400 * 1000).toISOString();
    const { rows } = await this.pool.query(
      `UPDATE lessons SET status = 'expired', updated_at = $2 WHERE status IN ('new', 'clustered') AND recurrence = 1 AND last_seen_at < $1 RETURNING id, slug, dedupe_key AS "dedupeKey"`,
      [cutoff, nowIso],
    );
    for (const r of rows)
      await this.audit.append({
        slug: r.slug,
        event: 'lesson.expired',
        actor: 'control-api',
        subject: r.id,
        data: { dedupeKey: r.dedupeKey, afterDays: EXPIRE_AFTER_DAYS },
      });
    return { expired: rows.length };
  }

  /**
   * Close the loop on a proposal (PRD F8, P2c): a lesson is `merged` only once its PR is merged, the pack
   * that carries it has been built, that build's digest is the one pinned for the canary, and the canary has
   * run it quietly for `quietDays` (no lesson with the same key filed since the build). Anything short of
   * that leaves the lesson `proposed` for the next sweep. Per-lesson errors are counted, never thrown.
   */
  async settleMerged({
    github,
    releases,
    fleetRepo,
    fleetBase,
    canary = null,
    quietDays = SOAK_QUIET_DAYS,
    now = Date.now,
  } = {}) {
    if (!github || !releases || !fleetRepo || !fleetBase)
      return { checked: 0, merged: 0, skipped: 0 };
    const { rows } = await this.pool.query(
      `${SELECT} WHERE status = 'proposed' AND proposal_pr IS NOT NULL ORDER BY updated_at ASC LIMIT 200`,
    );
    const at = (v) => (v instanceof Date ? v.getTime() : Date.parse(v));
    const sha = (d) => `sha256:${String(d || '').replace(/^sha256:/, '')}`;
    const quote = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const out = { checked: rows.length, merged: 0, skipped: 0 };
    for (const row of rows.map(toRow)) {
      try {
        const m = /^([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)#(\d+)$/.exec(row.proposalPr || '');
        if (!m) {
          out.skipped += 1;
          continue;
        }
        const pr = await github.pullRequest(m[1], Number(m[2]));
        if (pr?.merged !== true) {
          out.skipped += 1;
          continue;
        }
        // canary: fleet roster.yaml `canary` (a slug or an async loader). Unknown -> the lesson waits for the next sweep.
        const carrier = carrierPack(
          await github.pullRequestFiles(m[1], Number(m[2])),
          typeof canary === 'function' ? await canary() : canary,
        );
        if (!carrier) {
          out.skipped += 1;
          continue;
        }
        const { pack, pinPath } = carrier;
        const proposedAt = Date.parse(row.updatedAt);
        const builds = await releases.list({ kind: 'pack', pack, limit: 20 });
        const build = (builds || [])
          .filter((r) => at(r.createdAt) > proposedAt)
          .sort((a, b) => at(b.createdAt) - at(a.createdAt))[0];
        if (!build) {
          out.skipped += 1;
          continue;
        }
        const text = (await github.getFile(fleetRepo, pinPath, fleetBase))?.text;
        const pinned = new RegExp(`packs/${quote(pack)}@(sha256:[0-9a-f]{64})`).exec(
          text || '',
        )?.[1];
        if (!pinned || pinned !== sha(build.digest)) {
          out.skipped += 1;
          continue;
        }
        const builtAt = at(build.createdAt);
        if (now() - builtAt < quietDays * 86400 * 1000) {
          out.skipped += 1;
          continue;
        }
        const { rows: again } = await this.pool.query(
          'SELECT count(*)::int AS n FROM lessons WHERE dedupe_key = $1 AND id <> $2 AND created_at > $3',
          [row.dedupeKey, row.id, new Date(builtAt).toISOString()],
        );
        if ((again[0]?.n || 0) > 0) {
          out.skipped += 1;
          continue;
        }
        await this.decide(
          row.id,
          {
            status: 'merged',
            reason: `canary soak: ${pack} ${build.version} live, quiet ${quietDays} days`,
          },
          { kind: 'control-api' },
        );
        out.merged += 1;
      } catch (err) {
        out.skipped += 1;
        log.warn('lesson settle failed', {
          lesson: row.id,
          proposalPr: row.proposalPr,
          error: err.message,
        });
      }
    }
    return out;
  }

  /**
   * The scoreboard for the trailing `days` (PRD F9): filed by source and tenant, recurrences, open
   * by status, decisions in the window, median days from filed to merged, and the repeat rate (merged
   * lessons whose key reappeared within REPEAT_WINDOW_DAYS). Human approvals per merge and distiller
   * spend are not measured here (null) until the PR and spend joins exist.
   */
  async stats({ days = 7 } = {}) {
    const d = Math.min(Math.max(Number(days) || 7, 1), 90);
    const until = this.now();
    const since = until - d * 86400 * 1000;
    const lookback = new Date(since - REPEAT_WINDOW_DAYS * 86400 * 1000).toISOString();
    const { rows } = await this.pool.query(
      `${SELECT} WHERE updated_at >= $1 ORDER BY created_at DESC LIMIT 5000`,
      [lookback],
    );
    const all = rows.map(toRow);
    const t = (iso) => Date.parse(iso);
    const inWin = (iso) => t(iso) >= since && t(iso) <= until;
    const filedRows = all.filter((r) => inWin(r.createdAt));
    const bySource = {};
    const bySlug = {};
    let recurrences = 0;
    for (const r of filedRows) {
      bySource[r.source] = (bySource[r.source] || 0) + 1;
      bySlug[r.slug] = (bySlug[r.slug] || 0) + 1;
    }
    for (const r of all)
      if (inWin(r.lastSeenAt) && r.recurrence > 1 && !inWin(r.createdAt)) recurrences += 1;
    for (const r of filedRows) recurrences += Math.max(0, r.recurrence - 1);
    const open = { new: 0, clustered: 0, proposed: 0 };
    for (const r of all) if (open[r.status] !== undefined) open[r.status] += 1;
    const decided = { merged: 0, rejected: 0, retired: 0, expired: 0 };
    const mergeDays = [];
    for (const r of all) {
      if (decided[r.status] !== undefined && inWin(r.updatedAt)) decided[r.status] += 1;
      if (r.status === 'merged' && inWin(r.updatedAt))
        mergeDays.push((t(r.updatedAt) - t(r.createdAt)) / 86400000);
    }
    mergeDays.sort((a, b) => a - b);
    const medianDaysToMerge = mergeDays.length
      ? Number(mergeDays[Math.floor(mergeDays.length / 2)].toFixed(1))
      : null;
    // Repeat: a merged lesson (merged within the window or the REPEAT_WINDOW_DAYS before it) whose key has a
    // newer row filed after the merge.
    const mergedRows = all.filter(
      (r) =>
        r.status === 'merged' &&
        t(r.updatedAt) >= since - REPEAT_WINDOW_DAYS * 86400 * 1000 &&
        t(r.updatedAt) <= until,
    );
    let repeated = 0;
    for (const m of mergedRows) {
      if (
        all.some(
          (r) =>
            r.id !== m.id &&
            r.dedupeKey === m.dedupeKey &&
            t(r.createdAt) > t(m.updatedAt) &&
            t(r.createdAt) - t(m.updatedAt) <= REPEAT_WINDOW_DAYS * 86400 * 1000,
        )
      )
        repeated += 1;
    }
    return {
      days: d,
      since: new Date(since).toISOString(),
      until: new Date(until).toISOString(),
      filed: { total: filedRows.length, bySource, bySlug, recurrences },
      open,
      decided,
      medianDaysToMerge,
      repeat: {
        merged: mergedRows.length,
        repeated,
        rate: mergedRows.length ? Number((repeated / mergedRows.length).toFixed(2)) : null,
      },
      humanApprovalsPerMerge: null,
      distillerSpendUsd: null,
      generatedAt: new Date(until).toISOString(),
    };
  }
}
