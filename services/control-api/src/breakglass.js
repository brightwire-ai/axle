// `breakglass` (PRD 12.1, 13.5): time-boxed elevation windows. The Control API
// records who asked for what, with which ticket, for how long, and emits
// `breakglass.granted` / `breakglass.revoked` / `breakglass.expired` into the
// tenant's audit stream. The elevation itself is a Terraform-managed IAM
// Condition on the requester's personal identity (`request.time <
// expires_at`); this service never touches IAM and holds no rights to. Any
// change made during a window is drift, reverted by Argo selfHeal, and the
// drift report lists it against the grant id (subject of the audit events).

import { randomUUID } from 'node:crypto';
import { actorOf } from './auth.js';
import { HttpError } from './http.js';

export const BREAKGLASS_STATES = Object.freeze(['active', 'revoked', 'expired']);
export const MAX_DURATION_MINUTES = 60;
export const DEFAULT_DURATION_MINUTES = 15;

const SELECT = `SELECT id, slug, identity, ticket, reason, scope, status, requester,
       duration_seconds AS "durationSeconds", granted_at AS "grantedAt", expires_at AS "expiresAt",
       ended_at AS "endedAt", ended_by AS "endedBy" FROM breakglass_grants`;

export function validateBreakglassInput(body) {
  const identity = typeof body.identity === 'string' ? body.identity.trim() : '';
  if (!/^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/.test(identity) || identity.length > 254) {
    throw new HttpError(400, "identity must be the requester's email");
  }
  const ticket = typeof body.ticket === 'string' ? body.ticket.trim() : '';
  if (ticket.length < 2 || ticket.length > 120)
    throw new HttpError(400, 'ticket is required (2-120 chars)');
  const reason = typeof body.reason === 'string' ? body.reason.trim() : '';
  if (reason.length < 3 || reason.length > 500)
    throw new HttpError(400, 'reason is required (3-500 chars)');
  const durationMinutes =
    body.durationMinutes === undefined ? DEFAULT_DURATION_MINUTES : Number(body.durationMinutes);
  if (
    !Number.isInteger(durationMinutes) ||
    durationMinutes < 1 ||
    durationMinutes > MAX_DURATION_MINUTES
  ) {
    throw new HttpError(
      400,
      `durationMinutes must be an integer between 1 and ${MAX_DURATION_MINUTES}`,
    );
  }
  const scope =
    typeof body.scope === 'string' && body.scope.trim() ? body.scope.trim() : 'namespace';
  if (scope.length > 120) throw new HttpError(400, 'scope too long');
  return { identity, ticket, reason, durationMinutes, scope };
}

export class Breakglass {
  constructor({ pool, audit }) {
    this.pool = pool;
    this.audit = audit;
  }

  async grant(slug, input, principal) {
    const open = await this.pool.query(
      `SELECT id FROM breakglass_grants WHERE slug = $1 AND identity = $2 AND status = 'active' AND expires_at > now()`,
      [slug, input.identity],
    );
    if (open.rows.length)
      throw new HttpError(409, `identity already holds active grant ${open.rows[0].id}`);
    const id = randomUUID();
    // A human principal (IT operator) is named as `human:<email> via <client>`; the hub token stays `hub`.
    const requester =
      principal.kind === 'hub'
        ? 'hub'
        : principal.kind === 'human'
          ? actorOf(principal)
          : `tenant:${principal.slug}`;
    const seconds = input.durationMinutes * 60;
    await this.pool.query(
      `INSERT INTO breakglass_grants (id, slug, identity, ticket, reason, scope, status, requester, duration_seconds, granted_at, expires_at)
       VALUES ($1,$2,$3,$4,$5,$6,'active',$7,$8::int, now(), now() + make_interval(secs => $8::int))`,
      [id, slug, input.identity, input.ticket, input.reason, input.scope, requester, seconds],
    );
    const g = await this.get(slug, id);
    await this.audit.append({
      slug,
      event: 'breakglass.granted',
      actor: requester,
      subject: id,
      data: {
        identity: g.identity,
        ticket: g.ticket,
        reason: g.reason,
        scope: g.scope,
        durationSeconds: g.durationSeconds,
        expiresAt: g.expiresAt,
      },
    });
    return g;
  }

  async get(slug, id) {
    const { rows } = await this.pool.query(`${SELECT} WHERE slug = $1 AND id = $2`, [slug, id]);
    return rows[0] || null;
  }

  async list(slug, { status, limit = 50 } = {}) {
    const args = [slug, Math.min(Math.max(limit, 1), 500)];
    let where = 'slug = $1';
    if (status) {
      if (!BREAKGLASS_STATES.includes(status)) throw new HttpError(400, 'invalid status');
      args.push(status);
      where += ` AND status = $${args.length}`;
    }
    const { rows } = await this.pool.query(
      `${SELECT} WHERE ${where} ORDER BY granted_at DESC LIMIT $2`,
      args,
    );
    return rows;
  }

  async revoke(slug, id, principal, note = '') {
    const g = await this.get(slug, id);
    if (!g) throw new HttpError(404, 'unknown grant');
    if (g.status !== 'active') throw new HttpError(409, `grant is ${g.status}`);
    await this.pool.query(
      `UPDATE breakglass_grants SET status = 'revoked', ended_at = now(), ended_by = $3 WHERE slug = $1 AND id = $2 AND status = 'active'`,
      [slug, id, principal.kind === 'human' ? actorOf(principal) : principal.kind],
    );
    await this.audit.append({
      slug,
      event: 'breakglass.revoked',
      actor: principal.kind === 'human' ? actorOf(principal) : principal.kind,
      subject: id,
      data: { identity: g.identity, ticket: g.ticket, note: String(note).slice(0, 1000) },
    });
    return this.get(slug, id);
  }

  /** Close windows whose time is up (periodic). Returns the number expired. */
  async sweep() {
    const { rows } = await this.pool.query(
      `UPDATE breakglass_grants SET status = 'expired', ended_at = expires_at, ended_by = 'control-api'
       WHERE status = 'active' AND expires_at <= now()
       RETURNING id, slug, identity, ticket, reason, scope, expires_at AS "expiresAt"`,
    );
    for (const g of rows) {
      await this.audit.append({
        slug: g.slug,
        event: 'breakglass.expired',
        actor: 'control-api',
        subject: g.id,
        data: {
          identity: g.identity,
          ticket: g.ticket,
          reason: g.reason,
          scope: g.scope,
          expiresAt: g.expiresAt,
        },
      });
    }
    return rows.length;
  }
}
