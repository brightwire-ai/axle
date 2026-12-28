// Scope drift (fleet self-improvement PRD F3a, card P1e): a hub persona's role is edited in scopes.js
// far more often than its token is re-minted, so the scope list frozen onto the live token slowly falls
// behind the role it was minted for. Nothing fails loudly when that happens: the persona simply gets a
// 403 on the lane the role was supposed to have opened. This check reads the mint record (the hub slug's
// `token.minted` audit events, the only durable statement of what a live token carries), compares the
// newest token per persona against ROLES, and files one lesson per drifted persona so the gap is on the
// fleet's record and a human re-mints.
//
// Deterministic and read-only: no model is called, no token is touched, nothing is revoked. A lesson is
// keyed `sweep:SCOPE_DRIFT:<persona>` so the hourly tick touches the row instead of filing a new one,
// and check() never throws into the sweeper.

import { log as defaultLog } from './log.js';
import { ROLES } from './scopes.js';

/** Audit events read per check: the hub mints a handful of tokens a year, so this covers the whole record. */
export const AUDIT_LIMIT = 500;
/** Hourly ticks on the same unchanged token are one occurrence, not a recurrence (Lessons touchWindowHours). */
export const TOUCH_WINDOW_HOURS = 20;

/** An audit row's `data` as an object (the pg driver hands back jsonb parsed; a text column does not). */
function parseData(data) {
  if (typeof data === 'string') {
    try {
      const parsed = JSON.parse(data);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    } catch {
      return {};
    }
  }
  return data && typeof data === 'object' && !Array.isArray(data) ? data : {};
}

export class ScopeDrift {
  /**
   * @param {object} o
   * @param {object} o.audit AuditStream (read-only: list of the hub slug's mint events)
   * @param {object} o.lessons Lessons store; a null store makes check() a no-op
   * @param {string} [o.hubSlug]
   * @param {Record<string, string[]>} [o.roles] role -> scopes (defaults to the live ROLES table)
   * @param {() => number} [o.now]
   */
  constructor({ audit, lessons, hubSlug = 'hub', roles = ROLES, now = Date.now, log = null }) {
    this.audit = audit;
    this.lessons = lessons;
    this.hubSlug = hubSlug;
    this.roles = roles;
    this.now = now;
    this.log = log || defaultLog;
    // Lesson ids this process has already filed or touched: the second tick on the same drift is a repeat,
    // not a new finding. The row itself is deduped by Lessons, whatever this counter says.
    this.seen = new Set();
  }

  /** The newest `token.minted` hub-agent event per persona, newest first (the live token of that persona). */
  async latestTokens() {
    const rows =
      (await this.audit.list(this.hubSlug, { limit: AUDIT_LIMIT, event: 'token.minted' })) || [];
    const byPersona = new Map();
    for (const r of rows) {
      const data = parseData(r?.data);
      if (data.kind !== 'hub-agent') continue;
      const persona = typeof data.persona === 'string' ? data.persona.trim() : '';
      if (!persona || byPersona.has(persona)) continue; // rows are newest first: the first is the live token
      byPersona.set(persona, {
        persona,
        role: String(data.role || ''),
        scopes: Array.isArray(data.scopes) ? data.scopes.map(String) : [],
        id: String(r.subject || ''),
        ts: r.ts || null,
      });
    }
    return [...byPersona.values()];
  }

  /**
   * Compare every hub persona's live token against its role and file a lesson for each that lacks scopes
   * the role now carries. Never throws: a broken audit read or a failing lessons store is logged.
   * A persona whose token carries every scope of its role is reported as `clean` so the caller can
   * retire the lesson this check filed when the drift was still there.
   * @returns {Promise<{personas: number, drifted: string[], clean: string[], filed: number, touched: number, skipped: number}>}
   */
  async check() {
    const out = { personas: 0, drifted: [], clean: [], filed: 0, touched: 0, skipped: 0 };
    let tokens;
    try {
      tokens = await this.latestTokens();
    } catch (err) {
      this.log.warn('scope drift: audit read failed', { slug: this.hubSlug, error: err.message });
      return out;
    }
    out.personas = tokens.length;
    for (const t of tokens) {
      // A role the table no longer knows (renamed, retired) is not drift: there is nothing to compare against.
      const want = Object.hasOwn(this.roles, t.role) ? this.roles[t.role] : null;
      if (!want) {
        out.skipped++;
        continue;
      }
      const missing = want.filter((s) => !t.scopes.includes(s));
      if (!missing.length) {
        out.clean.push(t.persona);
        continue;
      }
      out.drifted.push(t.persona);
      if (!this.lessons) continue;
      try {
        const lesson = await this.file(t, missing);
        // A row this process already reported, or one the store has seen more than once, is a repeat.
        if (lesson?.id && (this.seen.has(lesson.id) || lesson.recurrence > 1)) out.touched++;
        else {
          if (lesson?.id) this.seen.add(lesson.id);
          out.filed++;
        }
      } catch (err) {
        this.log.warn('scope drift lesson failed', {
          persona: t.persona,
          role: t.role,
          error: err.message,
        });
      }
    }
    return out;
  }

  /** One lesson per drifted persona, keyed so the next tick touches the row. */
  async file(token, missing) {
    const input = {
      source: 'sweep',
      symptom:
        `hub persona ${token.persona} (role ${token.role}) token ${token.id.slice(0, 8)} lacks ${missing.length} scopes its role now carries: ${missing.join(', ')}`
          .replace(/\s+/g, ' ')
          .slice(0, 500),
      target: token.persona,
      proposedChange: null,
      // Hub personas are the fleet's own identities, not one tenant's; redaction still downgrades to
      // `tenant` if anything in the symptom looked like tenant data (lessons.js N4).
      scope: 'fleet',
      // Objects, not bare strings: Lessons.file reads `evidence[0].ref` for the touch window, and only
      // the HTTP validator turns strings into refs.
      evidence: [
        { kind: 'token', ref: token.id },
        ...(token.ts ? [{ kind: 'minted', ref: String(token.ts) }] : []),
      ],
      persona: 'scope-drift',
      dedupeKey: `sweep:SCOPE_DRIFT:${token.persona}`,
      labels: [],
    };
    return this.lessons.file(
      this.hubSlug,
      input,
      { kind: 'control-api' },
      { touchWindowHours: TOUCH_WINDOW_HOURS },
    );
  }
}
