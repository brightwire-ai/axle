// WS04 registry foundation. A binding is only a pending or active policy record;
// it does not authenticate the requester or mint a Workspace token.
import { randomUUID } from 'node:crypto';
import { HttpError } from './http.js';

const ID = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/;
const row = `id, slug, requester_kind AS "requesterKind", issuer, subject, actor,
             actor_kind AS "actorKind", connection, purpose, state, revision,
             created_by AS "createdBy", updated_by AS "updatedBy",
             created_at AS "createdAt", updated_at AS "updatedAt"`;

function exactKeys(value, names) {
  return (
    value &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    Object.keys(value).length === names.length &&
    names.every((n) => Object.hasOwn(value, n))
  );
}

export function validateWorkspaceBinding(value) {
  if (
    !exactKeys(value, [
      'requesterKind',
      'issuer',
      'subject',
      'actor',
      'actorKind',
      'connection',
      'purpose',
    ])
  ) {
    throw new HttpError(400, 'invalid Workspace binding fields');
  }
  let issuer;
  try {
    issuer = new URL(value.issuer);
  } catch {
    throw new HttpError(400, 'Workspace issuer must be an HTTPS URL');
  }
  if (
    issuer.protocol !== 'https:' ||
    issuer.username ||
    issuer.password ||
    issuer.search ||
    issuer.hash ||
    issuer.href !== value.issuer ||
    value.issuer.length > 512
  ) {
    throw new HttpError(
      400,
      'Workspace issuer must be an exact HTTPS URL without credentials or query',
    );
  }
  if (
    !['human', 'workload'].includes(value.requesterKind) ||
    typeof value.subject !== 'string' ||
    !value.subject ||
    value.subject.length > 255 ||
    // biome-ignore lint/suspicious/noControlCharactersInRegex: control character is intentional in this pattern
    /[\s\x00-\x1f\x7f]/.test(value.subject) ||
    !ID.test(value.actor) ||
    !['persona', 'workload'].includes(value.actorKind) ||
    !ID.test(value.connection) ||
    value.purpose !== 'diagnostics'
  ) {
    throw new HttpError(400, 'invalid Workspace binding identity or diagnostic scope');
  }
  return { ...value };
}

export function validateWorkspaceBindingState(value) {
  if (
    !exactKeys(value, ['state', 'expectedRevision']) ||
    !['active', 'disabled'].includes(value.state) ||
    !Number.isInteger(value.expectedRevision) ||
    value.expectedRevision < 1
  ) {
    throw new HttpError(400, 'invalid Workspace binding state transition');
  }
  return { ...value };
}

export class WorkspaceBindings {
  constructor(pool) {
    this.pool = pool;
  }

  async create(slug, value, by) {
    const v = validateWorkspaceBinding(value);
    const id = randomUUID();
    try {
      const { rows } = await this.pool.query(
        `INSERT INTO workspace_bindings
         (id, slug, requester_kind, issuer, subject, actor, actor_kind, connection, purpose, created_by, updated_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$10) RETURNING ${row}`,
        [
          id,
          slug,
          v.requesterKind,
          v.issuer,
          v.subject,
          v.actor,
          v.actorKind,
          v.connection,
          v.purpose,
          by,
        ],
      );
      return rows[0];
    } catch (e) {
      if (e.code === '23505') throw new HttpError(409, 'Workspace binding already exists');
      throw e;
    }
  }

  async list(slug) {
    const { rows } = await this.pool.query(
      `SELECT ${row} FROM workspace_bindings WHERE slug = $1 ORDER BY created_at, id`,
      [slug],
    );
    return rows;
  }

  async setState(slug, id, input, by) {
    const v = validateWorkspaceBindingState(input);
    const { rows } = await this.pool.query(
      `UPDATE workspace_bindings SET state = $3, revision = revision + 1, updated_by = $4, updated_at = now()
       WHERE slug = $1 AND id = $2 AND revision = $5 AND state <> $3 RETURNING ${row}`,
      [slug, id, v.state, by, v.expectedRevision],
    );
    if (rows[0]) return rows[0];
    const found = await this.pool.query(
      'SELECT revision, state FROM workspace_bindings WHERE slug = $1 AND id = $2',
      [slug, id],
    );
    if (!found.rows[0]) throw new HttpError(404, 'Workspace binding not found');
    throw new HttpError(409, 'Workspace binding revision or state changed');
  }

  // For the future independently authenticated exchange; callers must verify the
  // issuer/subject and tenant before invoking this lookup.
  async activeFor(slug, issuer, subject) {
    const { rows } = await this.pool.query(
      `SELECT ${row} FROM workspace_bindings
       WHERE slug = $1 AND issuer = $2 AND subject = $3 AND state = 'active' ORDER BY id`,
      [slug, issuer, subject],
    );
    return rows;
  }
}
