// Hub admin assistant memory notes (PRD hub-admin-kit 6.10.2, HK-D12, F19, F20; phase 10g, queue half).
// POST /api/hub/memory/notes queues one short note {kind, text, source, date?} in hub_memory_notes; the MemPalace W2
// job files queued notes later (HAK-M2). This module never touches the palace, the policy file or any other table.
// Callers are the operator_policy readers (hubAdminPolicyReader: the hub token, a hub-realm hub-admin, the
// chart-listed assistant callers); hub agents and spoke principals get 403. The filer also reads and marks notes
// with the hub tenant token scoped memory:sources:read (GET /api/hub/memory/notes?status=queued, POST .../filed
// and .../dropped). That token cannot queue or withdraw. Off unless HUB_MEMORY_ENABLED: every route answers 503
// and nothing is read or written.
//
// GET /api/hub/memory/search (PRD 6.10 Reader, 6.10.3 same-day rule, F16; phase 10c, HAK-M3) is the same class and
// the same callers: the palace wing `hub-admin-assistant` through the hub sidecar's status port (SIDECAR_URL_TEMPLATE,
// the pulse_render path; the sidecar fixes the wing and answers 503 until the hub's MemPalace runs `transport: http`,
// MP09.3), merged with Postgres full-text over queued rows of hub_memory_notes and, once HAK-M6 adds it,
// hub_memory_uploads (labelled `queued`). Audit `memory.search` with the query length, never the text.
//
// Insert-time redaction: a note whose text or source matches a secret pattern (tools/migrate/lib/redact.py, the
// reporting.js TOKEN_RE) or the PRD 6.10 id and email rules is refused with 400 and no row. The refusal names the
// rule ids, never the match. W2 still runs redact.py and gitleaks at filing (R27); this is the early gate.
import { createHash, randomUUID } from 'node:crypto';
import { actorOf } from './auth.js';
import { HttpError } from './http.js';
import { hubAdminPolicyReader } from './hub-admin-policy.js';
import {
  cutHitText,
  HUB_MEMORY_ARCHIVE_NOTE,
  HUB_MEMORY_QUEUED_NOTE,
  HUB_MEMORY_REFERENCE_NOTE,
  HUB_MEMORY_WING,
  normalizeMemoryCatchup,
  normalizeMemoryKg,
  normalizeMemorySearch,
  normalizeMemoryUpload,
} from './hub-memory-contract.js';
import { log } from './log.js';

export const NOTE_KINDS = Object.freeze(['fact', 'rule', 'decision']);
export const NOTE_STATUSES = Object.freeze([
  'queued',
  'filed',
  'dropped',
  'withdrawn',
  'ported',
  'dismissed',
]);
export const NOTE_TEXT_MAX = 1000;
export const NOTE_SOURCE_MAX = 500;
export const NOTE_DEDUPE_DAYS = 30;
export const DEFAULT_NOTES_PER_DAY = 50;
export const DEFAULT_UPLOADS_PER_DAY = 200;
export const DEFAULT_UPLOAD_BYTES_PER_DAY = 2 * 1024 * 1024;
const CATCHUP_DEFAULT_LOOKBACK_DAYS = 7;
const DAY_MS = 86_400_000;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const NOTE_ID_RE = /^note-[0-9a-f-]{36}$/;
const UPLOAD_ID_RE = /^upload-[0-9a-f-]{36}$/;
const DEFAULT_QUEUED_LIMIT = 100;
const MAX_QUEUED_LIMIT = 500;
const DROP_REASON_MAX = 500;
const SOURCES_READ_SCOPE = 'memory:sources:read';

/**
 * Refusal rules, checked in order; the first match per rule is enough. Ported from tools/migrate/lib/redact.py
 * PATTERNS (same rule names) and reporting.js TOKEN_RE (tightened with word boundaries and minimum lengths so a word
 * like "basic" or "task-list" does not trip), plus the PRD 6.10 "Redaction rules": personal email addresses,
 * machine ids, device serials, tailnet hostnames and tailnet addresses. Service and bot accounts stay allowed.
 */
export const NOTE_RULES = Object.freeze([
  // redact.py
  {
    id: 'kv',
    re: /((?:bot)?token|secret|passw(?:or)?d|api[_-]?key|authorization|bearer|credential|cookie|client[_-]?secret|private[_-]?key|access[_-]?key|refresh[_-]?token|session[_-]?id|x-api-key)(["']?\s*[:=]\s*["']?)([^"'\s,}\]]{6,})/i,
  },
  { id: 'ghp_token', re: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/ },
  { id: 'github_pat', re: /\bgithub_pat_[A-Za-z0-9_]{20,}\b/ },
  { id: 'slack_token', re: /\bxox[abprs]-[A-Za-z0-9-]{10,}\b/ },
  { id: 'sk_token', re: /\bsk-(?:proj-|ant-)?[A-Za-z0-9_-]{20,}\b/ },
  { id: 'google_api_key', re: /\bAIza[0-9A-Za-z_-]{30,}\b/ },
  { id: 'google_oauth_token', re: /\bya29\.[0-9A-Za-z_-]{20,}\b/ },
  { id: 'aws_access_key_id', re: /\bAKIA[0-9A-Z]{16}\b/ },
  { id: 'jwt', re: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/ },
  { id: 'private_key_block', re: /-----BEGIN [A-Z ]*PRIVATE KEY-----/ },
  { id: 'bearer', re: /\bBearer\s+[A-Za-z0-9._~+/=-]{16,}/i },
  { id: 'env_kv', re: /\b[A-Z][A-Z0-9_]*(?:TOKEN|SECRET|PASSWORD|API_KEY|KEY)=[^\s"']{8,}/ },
  { id: 'url_basic_auth', re: /:\/\/[^/\s:@]+:[^@\s/]+@/ },
  // reporting.js TOKEN_RE shapes not covered above (short GitHub tokens, Axle tokens, short sk-, Basic auth)
  { id: 'github_token_short', re: /\b(?:ghs|ghp)_[A-Za-z0-9]{8,}/ },
  { id: 'axle_token', re: /\bax[hrt]_[A-Za-z0-9_-]{8,}/ },
  { id: 'sk_token_short', re: /\bsk-[A-Za-z0-9_-]{8,}/ },
  { id: 'basic_auth', re: /\bBasic\s+[A-Za-z0-9+/]{16,}={0,2}/i },
  // PRD 6.10 id and email rules
  { id: 'personal_email', test: (s) => personalEmail(s) },
  {
    id: 'machine_id',
    re: /\b[0-9a-f]{32}\b|\b[0-9A-F]{8}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{12}\b/,
  },
  { id: 'device_serial', re: /\bserial(?:\s*(?:number|no\.?|#))?\s*[:=#]?\s*[A-Z0-9]{8,14}\b/i },
  { id: 'tailnet_host', re: /\b[a-z0-9-]+(?:\.[a-z0-9-]+)*\.ts\.net\b/i },
  { id: 'tailnet_address', re: /\b100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d{1,3}\.\d{1,3}\b/ },
]);

const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
// Service and bot accounts stay (PRD 6.10): a role-like local part, or a provider's service domain.
const SERVICE_LOCAL_RE =
  /(?:^|[._+-])(?:bot|bots|noreply|no-reply|donotreply|svc|service|automation|ci|alerts|notifications)(?:$|[._+-])/i;
const SERVICE_DOMAIN_RE =
  /(?:\.iam\.gserviceaccount\.com|\.gserviceaccount\.com|users\.noreply\.github\.com)$/i;

function personalEmail(s) {
  for (const m of s.matchAll(EMAIL_RE)) {
    const [local, domain] = m[0].split('@');
    if (SERVICE_DOMAIN_RE.test(domain) || SERVICE_LOCAL_RE.test(local)) continue;
    return true;
  }
  return false;
}

/** Rule ids that match `text` (empty when clean). Never returns the matched text. */
export function noteRefusals(text) {
  const s = String(text ?? '');
  return NOTE_RULES.filter((rule) => (rule.test ? rule.test(s) : rule.re.test(s))).map(
    (rule) => rule.id,
  );
}

/**
 * One fact for a finished hub coding runner. The id is the 8-character prefix: a full uuid trips the
 * memory redaction rule for machine ids. No error text, no spend keys, no file contents.
 */
export function runnerMemoryNote(
  runner,
  { status = '', pr = null, spendUsd = null, title = undefined } = {},
) {
  const id8 =
    String(runner?.id || '')
      .replace(/[^0-9a-f]/gi, '')
      .slice(0, 8) || 'unknown';
  const repo = String(runner?.repo || 'unknown')
    .replace(/\s+/g, ' ')
    .slice(0, 80);
  const name = title === undefined ? String(runner?.title || '') : String(title || '');
  const clean = name.replace(/\s+/g, ' ').trim().slice(0, 160);
  const prBit = pr?.url ? ` Draft PR ${String(pr.url).replace(/\s+/g, '')}.` : '';
  const spend =
    spendUsd == null || spendUsd === '' || !Number.isFinite(Number(spendUsd))
      ? ''
      : ` Spend USD ${Number(spendUsd).toFixed(2)}.`;
  const text =
    `Coding runner ${id8} ${String(status || 'finished').replace(/\s+/g, ' ')} on ${repo}${clean ? ` (${clean})` : ''}.${prBit}${spend}`.slice(
      0,
      NOTE_TEXT_MAX,
    );
  const cardId = String(runner?.cardId || '')
    .replace(/\D/g, '')
    .slice(0, 32);
  const source =
    (typeof runner?.card === 'string' && runner.card.trim()) ||
    (cardId ? `card ${cardId}` : `runner ${id8}`);
  return {
    kind: 'fact',
    text,
    source: String(source)
      .replace(/[\r\n]/g, ' ')
      .slice(0, NOTE_SOURCE_MAX),
  };
}

/** Same text and source, whatever the kind: sha256 over the trimmed pair. */
export function noteHash(text, source) {
  return createHash('sha256').update(`${text.trim()}\n${source.trim()}`).digest('hex');
}

function validDate(s) {
  if (!DATE_RE.test(s)) return false;
  const t = Date.parse(`${s}T00:00:00Z`);
  return Number.isFinite(t) && new Date(t).toISOString().slice(0, 10) === s;
}

/** 400 on a bad body; returns {kind, text, source, date}. */
export function validateNoteInput(body, now = Date.now()) {
  if (!body || typeof body !== 'object' || Array.isArray(body))
    throw new HttpError(400, 'body must be {kind, text, source, date?}');
  const extra = Object.keys(body).filter((k) => !['kind', 'text', 'source', 'date'].includes(k));
  if (extra.length) throw new HttpError(400, `unexpected field ${extra[0]}`);
  const { kind, text, source, date } = body;
  if (!NOTE_KINDS.includes(kind))
    throw new HttpError(400, `kind must be one of ${NOTE_KINDS.join(', ')}`);
  if (typeof text !== 'string' || !text.trim()) throw new HttpError(400, 'text is required');
  if (text.length > NOTE_TEXT_MAX)
    throw new HttpError(400, `text is capped at ${NOTE_TEXT_MAX} characters`);
  if (typeof source !== 'string' || !source.trim())
    throw new HttpError(400, 'source is required: a card, PR, thread or request link');
  if (source.length > NOTE_SOURCE_MAX || /[\r\n]/.test(source))
    throw new HttpError(400, `source must be one line of at most ${NOTE_SOURCE_MAX} characters`);
  let day = new Date(now).toISOString().slice(0, 10);
  if (date !== undefined && date !== null && date !== '') {
    if (typeof date !== 'string' || !validDate(date))
      throw new HttpError(400, 'date must be YYYY-MM-DD');
    day = date;
  }
  return { kind, text: text.trim(), source: source.trim(), date: day };
}

// hub_memory_uploads (HAK-M6, PRD 6.10.3) is not migrated yet: it is searched only when the table exists with these
// columns, and its optional columns are read when present (names from PRD 6.10.3; M6 owns the migration).
const UPLOADS_REQUIRED = ['id', 'text', 'status', 'created_at'];
const UPLOADS_OPTIONAL = [
  'hub',
  'kind',
  'path',
  'session_id8',
  'harness',
  'workstation',
  'upload_date',
];
const FTS = "to_tsvector('english', text) @@ websearch_to_tsquery('english', $1)";
const RANK = "ts_rank(to_tsvector('english', text), websearch_to_tsquery('english', $1))";

const isoDate = (v) => {
  if (v == null) return null;
  if (v instanceof Date) return Number.isNaN(v.getTime()) ? null : v.toISOString().slice(0, 10);
  const m = /^\d{4}-\d{2}-\d{2}/.exec(String(v));
  return m ? m[0] : null;
};
const camel = (k) => k.replace(/_([a-z0-9])/g, (_, c) => c.toUpperCase());

/** Archive hits newest first among themselves (6.10 "Rules that changed over time"); other hits keep their rank. */
export function orderArchiveNewestFirst(hits) {
  const slots = [];
  const archive = [];
  hits.forEach((h, i) => {
    if (h.class === 'archive') {
      slots.push(i);
      archive.push(h);
    }
  });
  archive.sort((a, b) => String(b.date || '').localeCompare(String(a.date || '')));
  const out = hits.slice();
  slots.forEach((slot, i) => {
    out[slot] = archive[i];
  });
  return out;
}

function queuedPageLimit(raw) {
  if (raw == null || raw === '') return DEFAULT_QUEUED_LIMIT;
  const n = typeof raw === 'number' ? raw : Number(raw);
  if (!Number.isInteger(n) || n < 1) throw new HttpError(400, 'limit must be a positive integer');
  return Math.min(n, MAX_QUEUED_LIMIT);
}

function queuedNoteItem(r) {
  const created = r.created_at instanceof Date ? r.created_at.toISOString() : String(r.created_at);
  return {
    id: r.id,
    kind: r.kind,
    text: r.text,
    source: r.source,
    note_date: isoDate(r.note_date),
    created_at: created,
  };
}

/** A drop reason is optional. Empty is stored as null. Secrets are refused and not stored. */
function dropReasonOf(reason) {
  if (reason == null || reason === '') return null;
  if (typeof reason !== 'string') throw new HttpError(400, 'reason must be a string');
  const trimmed = reason.trim();
  if (!trimmed) return null;
  if (trimmed.length > DROP_REASON_MAX || /[\r\n]/.test(reason))
    throw new HttpError(400, `reason must be one line of at most ${DROP_REASON_MAX} characters`);
  const rules = noteRefusals(trimmed);
  if (rules.length)
    throw new HttpError(
      400,
      `reason refused: it matches a secret or personal-id rule (${rules.join(', ')}); remove it and retry`,
      { rules },
    );
  return trimmed;
}

/** Palace and queued hits alternate by rank (they share no score), cut to `limit`. */
export function mergeHits(palace, queued, limit) {
  const out = [];
  for (let i = 0; out.length < limit && (i < palace.length || i < queued.length); i += 1) {
    if (i < palace.length) out.push(palace[i]);
    if (out.length < limit && i < queued.length) out.push(queued[i]);
  }
  return out;
}

export function uploadHash(kind, harness, text) {
  return createHash('sha256').update(`${kind}\n${harness}\n${text.trim()}`).digest('hex');
}

function queuedUploadItem(r) {
  const created = r.created_at instanceof Date ? r.created_at.toISOString() : String(r.created_at);
  return {
    id: r.id,
    kind: r.kind,
    path: r.path ?? null,
    session_id8: r.session_id8 ?? null,
    harness: r.harness,
    workstation: r.workstation ?? null,
    text: r.text,
    upload_date: isoDate(r.upload_date),
    created_at: created,
  };
}

export class HubMemory {
  /**
   * @param {object} o
   * @param {{ query(sql: string, args?: unknown[]): Promise<{ rows: object[], rowCount?: number }> }} o.pool
   * @param {{ enabled?: boolean, notesPerDay?: number, uploadsPerDay?: number, uploadBytesPerDay?: number, callers?: object[] }} o.config callers: HUB_ADMIN_POLICY_CALLERS
   */
  constructor({
    pool,
    audit = null,
    config = {},
    slug = 'hub',
    now = Date.now,
    palace = {},
    assistantSessions = null,
  } = {}) {
    this.pool = pool;
    // Palace half of the search (HAK-M3): the hub sidecar's GET /memory/search. Empty template = palace unavailable.
    this.palace = {
      fetch: palace.fetch || globalThis.fetch,
      sidecarUrlTemplate: String(palace.sidecarUrlTemplate || ''),
      namespaceOf: palace.namespaceOf || (async (s) => `spoke-${s}`),
      timeoutMs: palace.timeoutMs ?? 20_000,
    };
    this.audit = audit;
    this.slug = slug;
    this.now = now;
    this.assistantSessions = assistantSessions;
    const perDay = Number(config.notesPerDay);
    const uploadsPerDay = Number(config.uploadsPerDay);
    const uploadBytesPerDay = Number(config.uploadBytesPerDay);
    this.config = {
      enabled: config.enabled === true,
      notesPerDay: Number.isInteger(perDay) && perDay > 0 ? perDay : DEFAULT_NOTES_PER_DAY,
      uploadsPerDay:
        Number.isInteger(uploadsPerDay) && uploadsPerDay > 0
          ? uploadsPerDay
          : DEFAULT_UPLOADS_PER_DAY,
      uploadBytesPerDay:
        Number.isInteger(uploadBytesPerDay) && uploadBytesPerDay > 0
          ? uploadBytesPerDay
          : DEFAULT_UPLOAD_BYTES_PER_DAY,
      callers: Array.isArray(config.callers) ? config.callers : [],
    };
  }

  get enabled() {
    return this.config.enabled && Boolean(this.pool);
  }

  assertCaller(principal) {
    if (!this.enabled) throw new HttpError(503, 'hub memory is not enabled (HUB_MEMORY_ENABLED)');
    if (!hubAdminPolicyReader(principal, this.config.callers))
      throw new HttpError(403, 'hub memory is for the hub admin and the assistant callers');
  }

  /** Hub tenant token (this hub's slug) carrying memory:sources:read. Not a hub agent and not a spoke. */
  hubTenantSourcesReader(principal) {
    return (
      principal?.kind === 'tenant' &&
      principal.slug === this.slug &&
      Array.isArray(principal.scopes) &&
      principal.scopes.includes(SOURCES_READ_SCOPE)
    );
  }

  /** Note readers plus the hub filer token. Queue and withdraw stay on assertCaller. */
  assertFiler(principal) {
    if (!this.enabled) throw new HttpError(503, 'hub memory is not enabled (HUB_MEMORY_ENABLED)');
    if (hubAdminPolicyReader(principal, this.config.callers)) return;
    if (this.hubTenantSourcesReader(principal)) return;
    throw new HttpError(403, 'hub memory is for the hub admin and the assistant callers');
  }

  async record(event, principal, subject, data) {
    if (!this.audit) return;
    try {
      await this.audit.append({ slug: this.slug, event, actor: actorOf(principal), subject, data });
    } catch (err) {
      log.warn('hub memory audit failed', { event, error: err.message });
    }
  }

  /** POST /api/hub/memory/notes. 201 {id, status, duplicate: false}; 200 {id, status, duplicate: true} on a repeat. */
  async note(principal, body) {
    this.assertCaller(principal);
    const now = this.now();
    const input = validateNoteInput(body, now);
    if (this.assistantSessions) {
      await this.assistantSessions.consumeWrite(principal, 'hub_memory_note');
    }
    return this.queue(principal, input, now);
  }

  /**
   * A terminal coding-runner fact for the hub. The runner is not a hub-admin caller, so this skips
   * assertCaller. Redaction, the daily cap, and dedupe still apply. A refusal is skipped, not thrown:
   * the run's result must not depend on the memory queue. Off when hub memory is off.
   */
  async noteFromRunner(runner, outcome = {}) {
    if (!this.enabled) return { skipped: true, reason: 'disabled' };
    const now = this.now();
    const bodies = [runnerMemoryNote(runner, outcome)];
    if (runner?.title) bodies.push(runnerMemoryNote(runner, { ...outcome, title: '' }));
    for (const body of bodies) {
      let input;
      try {
        input = validateNoteInput(body, now);
      } catch {
        continue;
      }
      const rules = [...new Set([...noteRefusals(input.text), ...noteRefusals(input.source)])];
      if (rules.length) continue;
      try {
        const queued = await this.queue({ kind: 'control-api' }, input, now);
        return { skipped: false, ...queued.body, httpStatus: queued.status };
      } catch (err) {
        if (err?.status === 429) return { skipped: true, reason: 'cap' };
        log.warn('runner memory note skipped', { error: err.message });
        return { skipped: true, reason: 'error' };
      }
    }
    return { skipped: true, reason: 'redaction' };
  }

  async queue(principal, input, now) {
    const rules = [...new Set([...noteRefusals(input.text), ...noteRefusals(input.source)])];
    if (rules.length) {
      await this.record('memory.note.refused', principal, 'hub_memory_notes', {
        reason: 'redaction',
        kind: input.kind,
        rules,
      });
      throw new HttpError(
        400,
        `note refused: it matches a secret or personal-id rule (${rules.join(', ')}); remove it and retry`,
        { rules },
      );
    }
    const hash = noteHash(input.text, input.source);
    const since = new Date(now - NOTE_DEDUPE_DAYS * DAY_MS).toISOString();
    const { rows: dup } = await this.pool.query(
      `SELECT id, kind, status FROM hub_memory_notes WHERE hub = $1 AND content_hash = $2 AND created_at >= $3 AND status <> 'withdrawn' AND status <> 'dropped' ORDER BY created_at DESC LIMIT 1`,
      [this.slug, hash, since],
    );
    if (dup.length)
      return { status: 200, body: { id: dup[0].id, status: dup[0].status, duplicate: true } };
    const dayStart = `${new Date(now).toISOString().slice(0, 10)}T00:00:00.000Z`;
    const cap = this.config.notesPerDay;
    const { rows: today } = await this.pool.query(
      'SELECT id FROM hub_memory_notes WHERE hub = $1 AND created_at >= $2 LIMIT $3',
      [this.slug, dayStart, cap],
    );
    if (today.length >= cap) {
      await this.record('memory.note.refused', principal, 'hub_memory_notes', {
        reason: 'cap',
        kind: input.kind,
        cap,
      });
      throw new HttpError(
        429,
        `hub memory note cap reached: ${cap} notes per day (memoryArchive.hubAdminAssistant.notesPerDay)`,
      );
    }
    const id = `note-${randomUUID()}`;
    const at = new Date(now).toISOString();
    await this.pool.query(
      `INSERT INTO hub_memory_notes (id, hub, kind, text, source, note_date, author, status, content_hash, created_at, updated_at) VALUES ($1, $2, $3, $4, $5, $6, $7, 'queued', $8, $9, $9)`,
      [
        id,
        this.slug,
        input.kind,
        input.text,
        input.source,
        input.date,
        actorOf(principal),
        hash,
        at,
      ],
    );
    await this.record('memory.note', principal, id, { id, kind: input.kind });
    return { status: 201, body: { id, status: 'queued', duplicate: false } };
  }

  /** POST /api/hub/memory/notes/:id/withdraw. Only a queued note; after filing it is the MP20 forget form. */
  async withdraw(principal, id) {
    this.assertCaller(principal);
    if (typeof id !== 'string' || !NOTE_ID_RE.test(id))
      throw new HttpError(400, 'id must be a note id');
    const { rows } = await this.pool.query(
      'SELECT id, status FROM hub_memory_notes WHERE id = $1 AND hub = $2',
      [id, this.slug],
    );
    if (!rows.length) throw new HttpError(404, 'note not found');
    if (rows[0].status === 'withdrawn') return { id, status: 'withdrawn' };
    if (rows[0].status !== 'queued')
      throw new HttpError(
        409,
        `note is ${rows[0].status}; only a queued note can be withdrawn (after filing, use memory forget)`,
      );
    const at = new Date(this.now()).toISOString();
    const res = await this.pool.query(
      `UPDATE hub_memory_notes SET status = 'withdrawn', updated_at = $3 WHERE id = $1 AND hub = $2 AND status = 'queued' RETURNING id, status`,
      [id, this.slug, at],
    );
    if (!res.rows.length) throw new HttpError(409, 'note changed while withdrawing; read it again');
    await this.record('memory.note.withdraw', principal, id, { id });
    return { id, status: 'withdrawn' };
  }

  /**
   * GET /api/hub/memory/notes?status=queued. This hub's queued rows, oldest first.
   * `after` is a note id; `next` is the last id on this page, or null.
   */
  async listQueuedNotes(principal, { limit, after } = {}) {
    this.assertFiler(principal);
    const page = queuedPageLimit(limit);
    const args = [this.slug];
    let cursor = '';
    if (after != null && after !== '') {
      if (typeof after !== 'string' || !NOTE_ID_RE.test(after))
        throw new HttpError(400, 'after must be a note id');
      const { rows } = await this.pool.query(
        'SELECT id, created_at FROM hub_memory_notes WHERE id = $1 AND hub = $2',
        [after, this.slug],
      );
      if (!rows.length) throw new HttpError(400, 'after is not a note on this hub');
      args.push(rows[0].created_at, rows[0].id);
      cursor = ` AND (created_at > $2 OR (created_at = $2 AND id > $3))`;
    }
    args.push(page + 1);
    const { rows } = await this.pool.query(
      `SELECT id, kind, text, source, note_date, created_at FROM hub_memory_notes WHERE hub = $1 AND status = 'queued'${cursor} ORDER BY created_at ASC, id ASC LIMIT $${args.length}`,
      args,
    );
    const more = rows.length > page;
    const notes = (more ? rows.slice(0, page) : rows).map(queuedNoteItem);
    return { notes, next: more ? notes[notes.length - 1].id : null };
  }

  /**
   * POST /api/hub/memory/notes/:id/filed and /dropped. Only queued -> filed|dropped.
   * The same terminal status is idempotent. A drop reason is stored in status_reason.
   */
  async markNote(principal, id, { status, reason } = {}) {
    this.assertFiler(principal);
    if (status !== 'filed' && status !== 'dropped')
      throw new HttpError(400, 'status must be filed or dropped');
    if (typeof id !== 'string' || !NOTE_ID_RE.test(id))
      throw new HttpError(400, 'id must be a note id');
    const { rows } = await this.pool.query(
      'SELECT id, status FROM hub_memory_notes WHERE id = $1 AND hub = $2',
      [id, this.slug],
    );
    if (!rows.length) throw new HttpError(404, 'note not found');
    if (rows[0].status === status) return { id, status };
    if (rows[0].status !== 'queued')
      throw new HttpError(
        409,
        `note is ${rows[0].status}; only a queued note can be marked ${status}`,
      );
    const dropReason = status === 'dropped' ? dropReasonOf(reason) : null;
    const at = new Date(this.now()).toISOString();
    const res = await this.pool.query(
      `UPDATE hub_memory_notes SET status = $4, status_reason = $5, updated_at = $3 WHERE id = $1 AND hub = $2 AND status = 'queued' RETURNING id, status`,
      [id, this.slug, at, status, dropReason],
    );
    if (!res.rows.length) {
      const again = await this.pool.query(
        'SELECT id, status FROM hub_memory_notes WHERE id = $1 AND hub = $2',
        [id, this.slug],
      );
      if (!again.rows.length) throw new HttpError(404, 'note not found');
      if (again.rows[0].status === status) return { id, status };
      throw new HttpError(
        409,
        `note is ${again.rows[0].status}; only a queued note can be marked ${status}`,
      );
    }
    await this.record(
      status === 'filed' ? 'memory.note.filed' : 'memory.note.dropped',
      principal,
      id,
      { id },
    );
    return { id, status };
  }

  /** Resolve the hub sidecar base URL, or null when unconfigured. Always binds to `this.slug` (never a spoke). */
  async sidecarBase() {
    const p = this.palace;
    if (!p.sidecarUrlTemplate) return null;
    const namespace = await p.namespaceOf(this.slug);
    return p.sidecarUrlTemplate
      .replaceAll('{namespace}', namespace)
      .replaceAll('{slug}', this.slug)
      .replace(/\/$/, '');
  }

  /** The sidecar's palace search. @returns {Promise<{ hits: object[], status: 'ok'|'unavailable' }>} */
  async searchPalace(req) {
    const p = this.palace;
    const base = await this.sidecarBase();
    if (!base) return { hits: [], status: 'unavailable' };
    const qs = new URLSearchParams({ q: req.query, limit: String(req.limit) });
    if (req.scope === 'hub') {
      qs.set('scope', 'hub');
      if (req.wing) qs.set('wing', req.wing);
    }
    if (req.room) qs.set('room', req.room);
    if (req.since) qs.set('since', req.since);
    let res;
    try {
      res = await p.fetch(`${base}/memory/search?${qs}`, {
        headers: { accept: 'application/json' },
        signal: AbortSignal.timeout(p.timeoutMs),
      });
    } catch (err) {
      log.warn('hub memory: sidecar unreachable', {
        error: String(err?.message || err).slice(0, 120),
      });
      return { hits: [], status: 'unavailable' };
    }
    let body = null;
    try {
      body = await res.json();
    } catch {
      body = null;
    }
    if (!res.ok) {
      if (res.status !== 503)
        log.warn('hub memory: palace search failed', {
          status: res.status,
          error: String(body?.error || '').slice(0, 200),
        });
      return { hits: [], status: 'unavailable' };
    }
    const hits = (Array.isArray(body?.hits) ? body.hits : []).map((h) => ({
      store: 'palace',
      drawerId: h.drawerId ?? null,
      ...(req.scope === 'hub' && h.wing ? { wing: String(h.wing) } : {}),
      room: h.room ?? null,
      class: h.class === 'archive' ? 'archive' : h.class || 'record',
      sourceIds: h.sourceIds && typeof h.sourceIds === 'object' ? h.sourceIds : {},
      date: isoDate(h.date),
      text: String(h.text ?? ''),
      labels: h.labels === 'index' ? 'index' : 'metadata',
    }));
    return { hits, status: 'ok' };
  }

  /** Optional columns of hub_memory_uploads, or null while the table does not exist (HAK-M6). */
  async uploadsColumns() {
    const { rows } = await this.pool.query(
      `SELECT column_name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'hub_memory_uploads'`,
    );
    const have = new Set(rows.map((r) => r.column_name));
    if (!UPLOADS_REQUIRED.every((c) => have.has(c))) return null;
    return UPLOADS_OPTIONAL.filter((c) => have.has(c));
  }

  /** Postgres full-text over queued notes (M1 schema) and queued uploads (M6 schema). */
  async searchQueued(req) {
    // Queued notes and uploads belong to wing `hub-admin-assistant`: skip when caller targeted another hub wing.
    if (req.scope === 'hub' && req.wing && req.wing !== HUB_MEMORY_WING) return [];
    const hits = [];
    const sinceClause = (args, expr) => {
      if (!req.since) return '';
      args.push(req.since);
      return ` AND ${expr} >= $${args.length}::date`;
    };
    if (!req.room || req.room === 'notes') {
      const args = [req.query, req.limit, this.slug];
      const sql = `SELECT id, kind, text, source, note_date, ${RANK} AS rank FROM hub_memory_notes
        WHERE hub = $3 AND status = 'queued' AND ${FTS}${sinceClause(args, 'note_date')} ORDER BY rank DESC, created_at DESC LIMIT $2`;
      const { rows } = await this.pool.query(sql, args);
      for (const r of rows) {
        hits.push({
          store: 'note',
          rank: Number(r.rank) || 0,
          drawerId: null,
          ...(req.scope === 'hub' ? { wing: HUB_MEMORY_WING } : {}),
          room: 'notes',
          class: 'queued',
          status: 'queued',
          kind: r.kind ?? null,
          sourceIds: { noteId: String(r.id), source: String(r.source) },
          date: isoDate(r.note_date),
          text: String(r.text ?? ''),
        });
      }
    }
    if (!req.room || req.room === 'mirror' || req.room === 'sessions') {
      let have = null;
      try {
        have = await this.uploadsColumns();
      } catch (err) {
        log.warn('hub memory: uploads probe failed', { error: err.message });
      }
      if (have) {
        const args = [req.query, req.limit];
        const dateExpr = have.includes('upload_date')
          ? 'COALESCE(upload_date::date, created_at::date)'
          : 'created_at::date';
        let where = `status = 'queued' AND ${FTS}`;
        if (have.includes('hub')) {
          args.push(this.slug);
          where += ` AND hub = $${args.length}`;
        }
        where += sinceClause(args, dateExpr);
        const cols = ['id', 'text', ...have.filter((c) => c !== 'hub' && c !== 'upload_date')]
          .map((c) => `"${c}"`)
          .join(', ');
        const { rows } = await this.pool.query(
          `SELECT ${cols}, ${dateExpr} AS item_date, ${RANK} AS rank FROM hub_memory_uploads WHERE ${where} ORDER BY rank DESC, created_at DESC LIMIT $2`,
          args,
        );
        for (const r of rows) {
          const room = r.kind === 'session-summary' ? 'sessions' : 'mirror';
          if (req.room && req.room !== room) continue;
          const sourceIds = { uploadId: String(r.id) };
          for (const k of ['path', 'session_id8', 'harness', 'workstation'])
            if (r[k] != null && r[k] !== '') sourceIds[camel(k)] = String(r[k]);
          hits.push({
            store: 'upload',
            rank: Number(r.rank) || 0,
            drawerId: null,
            ...(req.scope === 'hub' ? { wing: HUB_MEMORY_WING } : {}),
            room,
            class: 'queued',
            status: 'queued',
            kind: r.kind ?? null,
            sourceIds,
            date: isoDate(r.item_date),
            text: String(r.text ?? ''),
          });
        }
      }
    }
    return hits.sort((a, b) => b.rank - a.rank).map(({ rank: _rank, ...h }) => h);
  }

  /** GET /api/hub/memory/search: {scope, wing, palace: ok|unavailable, limit, hits}. */
  async search(principal, input = {}) {
    this.assertCaller(principal);
    let req;
    try {
      // `wing` is accepted only when `scope === 'hub'`; under default `assistant` scope it is ignored.
      req = normalizeMemorySearch({
        query: input.query,
        scope: input.scope,
        wing: input.wing,
        room: input.room,
        since: input.since,
        limit: input.limit,
      });
    } catch (err) {
      throw new HttpError(400, err.message);
    }
    const [palace, queued] = await Promise.all([
      this.searchPalace(req),
      this.searchQueued(req).catch((err) => {
        log.warn('hub memory: queued search failed', { error: err.message });
        return null;
      }),
    ]);
    const targetWing = req.scope === 'hub' ? req.wing || 'all' : HUB_MEMORY_WING;
    const audit = (palaceStatus, hits, status) =>
      this.record('memory.search', principal, targetWing, {
        queryLength: req.query.length,
        scope: req.scope,
        wing: targetWing,
        room: req.room,
        since: req.since,
        limit: req.limit,
        palace: palaceStatus,
        hits,
        status,
      });
    // Neither store answered: no palace hub and the queue could not be read.
    if (palace.status === 'unavailable' && queued === null) {
      await audit('unavailable', 0, 503);
      throw new HttpError(503, 'palace hub not enabled');
    }
    const palaceHits = orderArchiveNewestFirst(
      palace.hits.filter((h) => !req.since || (h.date && h.date >= req.since)),
    );
    const hits = mergeHits(palaceHits, queued || [], req.limit).map((h) => ({
      ...h,
      text: cutHitText(h.text),
      ...(h.class === 'archive'
        ? { note: HUB_MEMORY_ARCHIVE_NOTE }
        : h.class === 'queued'
          ? { note: HUB_MEMORY_QUEUED_NOTE }
          : h.wing && h.wing !== HUB_MEMORY_WING
            ? { note: HUB_MEMORY_REFERENCE_NOTE }
            : {}),
    }));
    await audit(palace.status, hits.length, 200);
    return {
      scope: req.scope,
      wing: targetWing,
      palace: palace.status,
      limit: req.limit,
      hits,
    };
  }

  /**
   * POST /api/hub/memory/uploads (PRD 6.10.3, HAK-M6, harness-agnostic MCP session-summary / memory-file upload).
   * 201 {id, status, room, duplicate: false}; 200 {id, status, room, duplicate: true} on a repeat within 30 days.
   */
  async upload(principal, body) {
    this.assertCaller(principal);
    const now = this.now();
    let input;
    try {
      input = normalizeMemoryUpload(body, now);
    } catch (err) {
      throw new HttpError(400, err.message);
    }
    if (this.assistantSessions) {
      await this.assistantSessions.consumeWrite(principal, 'hub_memory_upload');
    }
    const checkStrings = [input.text, input.path, input.sessionId, input.workstation].filter(
      Boolean,
    );
    const rules = [...new Set(checkStrings.flatMap((s) => noteRefusals(s)))];
    if (rules.length) {
      await this.record('memory.upload.refused', principal, 'hub_memory_uploads', {
        reason: 'redaction',
        kind: input.kind,
        harness: input.harness,
        rules,
      });
      throw new HttpError(
        400,
        `upload refused: it matches a secret or personal-id rule (${rules.join(', ')}); remove it and retry`,
        { rules },
      );
    }
    const room = input.kind === 'session-summary' ? 'sessions' : 'mirror';
    const hash = uploadHash(input.kind, input.harness, input.text);
    const since = new Date(now - NOTE_DEDUPE_DAYS * DAY_MS).toISOString();
    const { rows: dup } = await this.pool.query(
      `SELECT id, status FROM hub_memory_uploads WHERE hub = $1 AND content_hash = $2 AND created_at >= $3 AND status <> 'withdrawn' AND status <> 'dropped' ORDER BY created_at DESC LIMIT 1`,
      [this.slug, hash, since],
    );
    if (dup.length) {
      return {
        status: 200,
        body: { id: dup[0].id, status: dup[0].status, room, duplicate: true },
      };
    }
    const dayStart = `${new Date(now).toISOString().slice(0, 10)}T00:00:00.000Z`;
    const countCap = this.config.uploadsPerDay;
    const byteCap = this.config.uploadBytesPerDay;
    const { rows: today } = await this.pool.query(
      'SELECT id, text FROM hub_memory_uploads WHERE hub = $1 AND created_at >= $2 LIMIT $3',
      [this.slug, dayStart, countCap],
    );
    if (today.length >= countCap) {
      await this.record('memory.upload.refused', principal, 'hub_memory_uploads', {
        reason: 'cap',
        kind: input.kind,
        harness: input.harness,
        cap: countCap,
      });
      throw new HttpError(429, `hub memory upload cap reached: ${countCap} uploads per day`);
    }
    const usedBytes = today.reduce(
      (acc, r) => acc + Buffer.byteLength(String(r.text || ''), 'utf8'),
      0,
    );
    const size = Buffer.byteLength(input.text, 'utf8');
    if (usedBytes + size > byteCap) {
      await this.record('memory.upload.refused', principal, 'hub_memory_uploads', {
        reason: 'byte_cap',
        kind: input.kind,
        harness: input.harness,
        byteCap,
      });
      throw new HttpError(429, `hub memory upload byte cap reached: ${byteCap} bytes per day`);
    }
    const id = `upload-${randomUUID()}`;
    const sessionId =
      input.sessionId || (input.kind === 'session-summary' ? `sess-${id.slice(7, 15)}` : null);
    const at = new Date(now).toISOString();
    await this.pool.query(
      `INSERT INTO hub_memory_uploads (id, hub, kind, path, session_id8, harness, workstation, text, upload_date, author, status, content_hash, created_at, updated_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 'queued', $11, $12, $12)`,
      [
        id,
        this.slug,
        input.kind,
        input.path,
        sessionId,
        input.harness,
        input.workstation,
        input.text,
        input.date,
        actorOf(principal),
        hash,
        at,
      ],
    );
    await this.record('memory.upload', principal, id, {
      id,
      kind: input.kind,
      harness: input.harness,
      room,
      size,
    });
    return { status: 201, body: { id, status: 'queued', room, duplicate: false } };
  }

  /** POST /api/hub/memory/uploads/:id/withdraw. Only a queued upload. */
  async withdrawUpload(principal, id) {
    this.assertCaller(principal);
    if (typeof id !== 'string' || !UPLOAD_ID_RE.test(id))
      throw new HttpError(400, 'id must be an upload id');
    const { rows } = await this.pool.query(
      'SELECT id, status FROM hub_memory_uploads WHERE id = $1 AND hub = $2',
      [id, this.slug],
    );
    if (!rows.length) throw new HttpError(404, 'upload not found');
    if (rows[0].status === 'withdrawn') return { id, status: 'withdrawn' };
    if (rows[0].status !== 'queued')
      throw new HttpError(
        409,
        `upload is ${rows[0].status}; only a queued upload can be withdrawn`,
      );
    const at = new Date(this.now()).toISOString();
    const res = await this.pool.query(
      `UPDATE hub_memory_uploads SET status = 'withdrawn', updated_at = $3 WHERE id = $1 AND hub = $2 AND status = 'queued' RETURNING id, status`,
      [id, this.slug, at],
    );
    if (!res.rows.length)
      throw new HttpError(409, 'upload changed while withdrawing; read it again');
    await this.record('memory.upload.withdraw', principal, id, { id });
    return { id, status: 'withdrawn' };
  }

  /** GET /api/hub/memory/uploads?status=queued. Oldest first, cursor-paginated for the hub filer. */
  async listQueuedUploads(principal, { limit, after } = {}) {
    this.assertFiler(principal);
    const page = queuedPageLimit(limit);
    const args = [this.slug];
    let cursor = '';
    if (after != null && after !== '') {
      if (typeof after !== 'string' || !UPLOAD_ID_RE.test(after))
        throw new HttpError(400, 'after must be an upload id');
      const { rows } = await this.pool.query(
        'SELECT id, created_at FROM hub_memory_uploads WHERE id = $1 AND hub = $2',
        [after, this.slug],
      );
      if (!rows.length) throw new HttpError(400, 'after is not an upload on this hub');
      args.push(rows[0].created_at, rows[0].id);
      cursor = ` AND (created_at > $2 OR (created_at = $2 AND id > $3))`;
    }
    args.push(page + 1);
    const { rows } = await this.pool.query(
      `SELECT id, kind, path, session_id8, harness, workstation, text, upload_date, created_at FROM hub_memory_uploads WHERE hub = $1 AND status = 'queued'${cursor} ORDER BY created_at ASC, id ASC LIMIT $${args.length}`,
      args,
    );
    const more = rows.length > page;
    const uploads = (more ? rows.slice(0, page) : rows).map(queuedUploadItem);
    return { uploads, next: more ? uploads[uploads.length - 1].id : null };
  }

  /** POST /api/hub/memory/uploads/:id/filed and /dropped. Only queued -> filed|dropped. */
  async markUpload(principal, id, { status, reason } = {}) {
    this.assertFiler(principal);
    if (status !== 'filed' && status !== 'dropped')
      throw new HttpError(400, 'status must be filed or dropped');
    if (typeof id !== 'string' || !UPLOAD_ID_RE.test(id))
      throw new HttpError(400, 'id must be an upload id');
    const { rows } = await this.pool.query(
      'SELECT id, status FROM hub_memory_uploads WHERE id = $1 AND hub = $2',
      [id, this.slug],
    );
    if (!rows.length) throw new HttpError(404, 'upload not found');
    if (rows[0].status === status) return { id, status };
    if (rows[0].status !== 'queued')
      throw new HttpError(
        409,
        `upload is ${rows[0].status}; only a queued upload can be marked ${status}`,
      );
    const dropReason = status === 'dropped' ? dropReasonOf(reason) : null;
    const at = new Date(this.now()).toISOString();
    const res = await this.pool.query(
      `UPDATE hub_memory_uploads SET status = $4, status_reason = $5, updated_at = $3 WHERE id = $1 AND hub = $2 AND status = 'queued' RETURNING id, status`,
      [id, this.slug, at, status, dropReason],
    );
    if (!res.rows.length) {
      const again = await this.pool.query(
        'SELECT id, status FROM hub_memory_uploads WHERE id = $1 AND hub = $2',
        [id, this.slug],
      );
      if (!again.rows.length) throw new HttpError(404, 'upload not found');
      if (again.rows[0].status === status) return { id, status };
      throw new HttpError(
        409,
        `upload is ${again.rows[0].status}; only a queued upload can be marked ${status}`,
      );
    }
    await this.record(
      status === 'filed' ? 'memory.upload.filed' : 'memory.upload.dropped',
      principal,
      id,
      { id },
    );
    return { id, status };
  }

  /**
   * GET /api/hub/memory/catchup (PRD 6.11.3, F24, HAK-M6): items queued or filed since this harness's last run,
   * newest first, capped at 25. Advances the per-(hub, harness) mark unless `dryRun` is true.
   */
  async catchup(principal, input = {}) {
    this.assertCaller(principal);
    let req;
    try {
      req = normalizeMemoryCatchup(input);
    } catch (err) {
      throw new HttpError(400, err.message);
    }
    const nowMs = this.now();
    const nowIso = new Date(nowMs).toISOString();
    const { rows: markRows } = await this.pool.query(
      'SELECT last_seen_at FROM hub_memory_marks WHERE hub = $1 AND harness = $2',
      [this.slug, req.harness],
    );
    const previousMark = markRows.length
      ? markRows[0].last_seen_at instanceof Date
        ? markRows[0].last_seen_at.toISOString()
        : String(markRows[0].last_seen_at)
      : null;
    const sinceIso =
      previousMark || new Date(nowMs - CATCHUP_DEFAULT_LOOKBACK_DAYS * DAY_MS).toISOString();
    const sinceDate = sinceIso.slice(0, 10);

    const { rows: noteRows } = await this.pool.query(
      `SELECT id, kind, text, source, note_date, status, author, created_at FROM hub_memory_notes WHERE hub = $1 AND status IN ('queued', 'filed') AND created_at > $2 ORDER BY created_at DESC LIMIT $3`,
      [this.slug, sinceIso, req.limit],
    );
    let uploadRows = [];
    try {
      const res = await this.pool.query(
        `SELECT id, kind, path, session_id8, harness, workstation, text, upload_date, status, author, created_at FROM hub_memory_uploads WHERE hub = $1 AND status IN ('queued', 'filed') AND created_at > $2 ORDER BY created_at DESC LIMIT $3`,
        [this.slug, sinceIso, req.limit],
      );
      uploadRows = res.rows;
    } catch (err) {
      log.warn('hub memory: catchup uploads query failed', { error: err.message });
    }

    const items = [];
    for (const r of noteRows) {
      const createdAt =
        r.created_at instanceof Date ? r.created_at.toISOString() : String(r.created_at);
      items.push({
        store: 'note',
        id: String(r.id),
        wing: HUB_MEMORY_WING,
        room: 'notes',
        kind: r.kind ?? null,
        status: r.status,
        author: r.author ?? null,
        sourceIds: { noteId: String(r.id), source: String(r.source) },
        date: isoDate(r.note_date),
        createdAt,
        text: cutHitText(String(r.text ?? '')),
        ...(r.status === 'queued' ? { note: HUB_MEMORY_QUEUED_NOTE } : {}),
      });
    }
    for (const r of uploadRows) {
      const createdAt =
        r.created_at instanceof Date ? r.created_at.toISOString() : String(r.created_at);
      const room = r.kind === 'session-summary' ? 'sessions' : 'mirror';
      const sourceIds = { uploadId: String(r.id) };
      for (const k of ['path', 'session_id8', 'harness', 'workstation'])
        if (r[k] != null && r[k] !== '') sourceIds[camel(k)] = String(r[k]);
      items.push({
        store: 'upload',
        id: String(r.id),
        wing: HUB_MEMORY_WING,
        room,
        kind: r.kind ?? null,
        harness: r.harness ?? null,
        status: r.status,
        author: r.author ?? null,
        sourceIds,
        date: isoDate(r.upload_date),
        createdAt,
        text: cutHitText(String(r.text ?? '')),
        ...(r.status === 'queued' ? { note: HUB_MEMORY_QUEUED_NOTE } : {}),
      });
    }
    items.sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));

    let palaceStatus = 'skipped';
    let palaceHits = [];
    if (req.query) {
      const palace = await this.searchPalace({
        query: req.query,
        scope: req.scope,
        wing: null,
        room: null,
        since: sinceDate,
        limit: req.limit,
      });
      palaceStatus = palace.status;
      palaceHits = palace.hits
        .filter((h) => !h.date || h.date >= sinceDate)
        .map((h) => ({
          ...h,
          text: cutHitText(h.text),
          ...(h.class === 'archive'
            ? { note: HUB_MEMORY_ARCHIVE_NOTE }
            : h.wing && h.wing !== HUB_MEMORY_WING
              ? { note: HUB_MEMORY_REFERENCE_NOTE }
              : {}),
        }));
    }

    const bounded = items.slice(0, req.limit);
    let advancedTo = previousMark;
    if (!req.dryRun) {
      const updated = await this.pool.query(
        'UPDATE hub_memory_marks SET last_seen_at = $3, updated_at = $3 WHERE hub = $1 AND harness = $2 RETURNING harness',
        [this.slug, req.harness, nowIso],
      );
      if (!updated.rows.length) {
        try {
          await this.pool.query(
            'INSERT INTO hub_memory_marks (hub, harness, last_seen_at, updated_at) VALUES ($1, $2, $3, $3)',
            [this.slug, req.harness, nowIso],
          );
        } catch (err) {
          if (err?.code === '23505') {
            await this.pool.query(
              'UPDATE hub_memory_marks SET last_seen_at = $3, updated_at = $3 WHERE hub = $1 AND harness = $2',
              [this.slug, req.harness, nowIso],
            );
          } else {
            throw err;
          }
        }
      }
      advancedTo = nowIso;
    }

    await this.record('memory.catchup', principal, req.harness, {
      harness: req.harness,
      dryRun: req.dryRun,
      count: bounded.length,
      palace: palaceStatus,
      palaceHits: palaceHits.length,
    });
    return {
      harness: req.harness,
      dryRun: req.dryRun,
      since: sinceIso,
      previousMark,
      mark: advancedTo,
      limit: req.limit,
      items: bounded,
      palace: palaceStatus,
      ...(req.query ? { palaceHits } : {}),
    };
  }

  /** GET /api/hub/memory/kg: read-only proxy to the hub sidecar's /memory/kg (KG query, timeline, palace status). */
  async kg(principal, input = {}) {
    this.assertCaller(principal);
    let req;
    try {
      req = normalizeMemoryKg(input);
    } catch (err) {
      throw new HttpError(400, err.message);
    }
    const base = await this.sidecarBase();
    if (!base) {
      await this.record('memory.kg', principal, req.mode, {
        mode: req.mode,
        hasEntity: Boolean(req.entity),
        status: 503,
      });
      throw new HttpError(503, 'palace hub not enabled');
    }
    const qs = new URLSearchParams({ mode: req.mode });
    if (req.entity) qs.set('entity', req.entity);
    if (req.asOf) qs.set('as_of', req.asOf);
    if (req.direction) qs.set('direction', req.direction);
    let res;
    try {
      res = await this.palace.fetch(`${base}/memory/kg?${qs}`, {
        headers: { accept: 'application/json' },
        signal: AbortSignal.timeout(this.palace.timeoutMs),
      });
    } catch (err) {
      log.warn('hub memory: sidecar kg unreachable', {
        error: String(err?.message || err).slice(0, 120),
      });
      await this.record('memory.kg', principal, req.mode, {
        mode: req.mode,
        hasEntity: Boolean(req.entity),
        status: 503,
      });
      throw new HttpError(503, 'palace hub not enabled');
    }
    let body = null;
    try {
      body = await res.json();
    } catch {
      body = null;
    }
    if (!res.ok) {
      const code = res.status === 503 ? 503 : 502;
      await this.record('memory.kg', principal, req.mode, {
        mode: req.mode,
        hasEntity: Boolean(req.entity),
        status: code,
      });
      throw new HttpError(
        code,
        code === 503
          ? 'palace hub not enabled'
          : String(body?.error || 'palace kg failed').slice(0, 200),
      );
    }
    await this.record('memory.kg', principal, req.mode, {
      mode: req.mode,
      hasEntity: Boolean(req.entity),
      status: 200,
    });
    return {
      mode: req.mode,
      data: body?.data ?? {},
      note: HUB_MEMORY_REFERENCE_NOTE,
    };
  }
}
