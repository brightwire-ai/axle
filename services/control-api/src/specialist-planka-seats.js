// Per-seat Planka identity for runtime specialists (runtime-specialists D13, website plan U13 / S4, P8).
//
// A runtime specialist keeps the shared tenant Planka client (PLANKA_READ_TOOLS, no persona header) for
// compatibility. With this feature on for a spoke, and only after a human approves `plankaSeat` on the seat, the
// Control API provisions one non-admin Planka user (role boardUser) for that seat, mints its API key and writes
// the key as a new version of the integration secret int--planka--<slug>--SEAT_<ID>_API_KEY. The key goes from
// the Planka response to the secret store and nowhere else: no response, audit record, log line or error carries
// it, and nothing here reads a secret payload back. The seat is added as a board editor on exactly the boards the
// approval named, through the gateway seating client (persona `main` by default), so a board of another tenant is
// unreachable by construction. Once active, the seat's own client (`planka-<id>`) also projects SEAT_READ_TOOLS
// (status / get_card / list_lists) beside SEAT_WRITE_TOOLS — the same six tools mcp-planka SEAT_TOOLS allows.
//
// Durability: every external mutation is preceded by a persisted phase (`persist`), so a crash or a failed write
// leaves a state a fresh process can finish safely:
//   keyPending   set before a mint and cleared only after the minted key is stored. While set the seat is never
//                `active`, and the next run mints again (the half-minted key is dead once a new one exists).
//   boards       every board the seat may be a member of (approved or touched), written before a grant.
//   pendingCleanup  boards a revoke still has to leave; the key is already dead by then.
// A revoke invalidates the key and deactivates the user first; board cleanup is best effort afterwards.
//
// Off by default. SPECIALIST_PLANKA_SEATS=on and the spoke in SPECIALIST_PLANKA_SEAT_TENANTS turn it on for that
// spoke; a spoke without its own provisioner key file (<slug>__SEAT_ADMIN_API_KEY) stays off.

import { createHash, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { redact } from './log.js';

export const SEAT_BOARDS_MAX = 10;
export const PLANKA_BOARD_ID_RE = /^[0-9]{1,32}$/;
export const PLANKA_USER_ID_RE = /^[0-9]{1,32}$/;
export const SEAT_STATUSES = Object.freeze([
  'provisioning',
  'active',
  'conflict',
  'failed',
  'revoking',
  'revoked',
  'disabled',
]);
/** Bounded reads the seat's own client (`planka-<id>`) projects once active; matches mcp-planka SEAT_TOOLS reads. Shared PLANKA_READ_TOOLS stay for compatibility. */
export const SEAT_READ_TOOLS = Object.freeze([
  'planka_status',
  'planka_get_card',
  'planka_list_lists',
]);
/** Write tools the seat's own client (`planka-<id>`) projects once active. */
export const SEAT_WRITE_TOOLS = Object.freeze([
  'planka_move_card',
  'planka_create_comment',
  'planka_create_card',
]);
export const SEAT_ADMIN_KEY = 'SEAT_ADMIN_API_KEY';
/** Seat ids whose key slot would be a reserved credential name. */
export const RESERVED_SEAT_KEYS = Object.freeze(['ADMIN']);
export const SEAT_ROLE = 'boardUser';
const USERNAME_MAX = 16;

/** mcp-planka slugEnvKey: upper-case, every other character run to `_`. */
export function envKey(id) {
  return String(id || '')
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
}

export function seatSlotReserved(id) {
  return RESERVED_SEAT_KEYS.includes(envKey(id));
}

/** SEAT_<ID>_API_KEY: its own name space, never a pack persona key (<PERSONA>_API_KEY) or the tenant key. */
export function seatKeyName(id) {
  const k = envKey(id);
  if (!k) throw new Error('seat id is empty');
  if (RESERVED_SEAT_KEYS.includes(k)) throw new Error(`seat id ${id} maps to a reserved key slot`);
  return `SEAT_${k}_API_KEY`;
}

export function seatSecretName(slug, id) {
  return `int--planka--${slug}--${seatKeyName(id)}`;
}

/** Planka username: letters, digits and single `_`; long ids get a stable hash so two seats never share one. */
export function seatUsername(slug, id) {
  const base = String(id || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
  const plain = `seat_${base}`;
  if (plain.length <= USERNAME_MAX && !/__/.test(plain)) return plain;
  const hash = createHash('sha256').update(`${slug}/${id}`).digest('hex').slice(0, 6);
  return `s_${base.replace(/_/g, '').slice(0, 7)}_${hash}`;
}

/** The e-mail carries a hash of the raw id, so a seat whose id normalises the same never matches another's user. */
export function seatEmail(slug, id, domain) {
  const h = createHash('sha256').update(`${slug}/${id}`).digest('hex').slice(0, 8);
  return `${seatUsername(slug, id)}.${slug}.${h}@${domain}`;
}

/** Planka ids are snowflakes: a decimal string, or a number only when it is an exact safe integer. */
export function plankaUserId(raw) {
  if (typeof raw === 'string' && PLANKA_USER_ID_RE.test(raw)) return raw;
  if (typeof raw === 'number' && Number.isSafeInteger(raw) && raw >= 0) return String(raw);
  throw new Error('Planka returned a user id that is not an exact id; nothing was minted');
}

/** `plankaSeat` input: null clears it; otherwise exactly { boards: [Planka board id, ...] }. */
export function cleanPlankaSeat(value, HttpError) {
  if (value === null || value === '') return null;
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new HttpError(400, 'plankaSeat must be {boards: [board id, ...]} or null');
  const extra = Object.keys(value).filter((k) => k !== 'boards');
  if (extra.length)
    throw new HttpError(
      400,
      `plankaSeat sets ${extra.join(', ')}: a seat gets board editor on the named boards only`,
    );
  const boards = value.boards;
  if (!Array.isArray(boards) || !boards.length || boards.length > SEAT_BOARDS_MAX) {
    throw new HttpError(400, `plankaSeat.boards must list 1-${SEAT_BOARDS_MAX} board ids`);
  }
  const out = [];
  for (const b of boards) {
    const id =
      typeof b === 'number' && Number.isSafeInteger(b)
        ? String(b)
        : typeof b === 'string'
          ? b.trim()
          : '';
    if (!PLANKA_BOARD_ID_RE.test(id))
      throw new HttpError(
        400,
        'plankaSeat.boards entries must be Planka board ids (digits), not names or links',
      );
    if (!out.includes(id)) out.push(id);
  }
  return { boards: out.sort() };
}

export function sameSeat(a, b) {
  if (!a || !b) return !a && !b;
  return JSON.stringify([...a.boards].sort()) === JSON.stringify([...b.boards].sort());
}

/** True when `next` adds anything `live` does not already grant (a new seat, or a board it was not on). */
export function seatWidens(next, live) {
  if (!next) return false;
  if (!live) return true;
  return next.boards.some((b) => !live.boards.includes(b));
}

/** What a registry response may show about the seat: identifiers and status, never a key. */
export function presentSeat(state, { enabled = true } = {}) {
  if (!state || typeof state !== 'object') return null;
  const out = {};
  for (const k of [
    'status',
    'boards',
    'pendingCleanup',
    'username',
    'plankaUserId',
    'secretSlot',
    'keyMintedAt',
    'rotatedAt',
    'revokedAt',
    'updatedAt',
    'error',
  ]) {
    if (state[k] !== undefined && state[k] !== null)
      out[k] = Array.isArray(state[k]) ? [...state[k]] : state[k];
  }
  // A seat whose spoke is no longer enabled (switch off, tenant dropped, provisioner key gone) is not projected.
  if (!enabled && out.status === 'active') out.status = 'disabled';
  return out;
}

function scrub(message, secrets = []) {
  let text = String(message || 'error');
  for (const s of secrets) if (s && s.length >= 6) text = text.split(s).join('[REDACTED]');
  return redact(text)
    .replace(/x-api-key[^,;\s]*/gi, 'x-api-key=[REDACTED]')
    .slice(0, 300);
}

/**
 * Planka admin calls for seat users, one tenant at a time. The provisioner key is a per-spoke file
 * `<dir>/<slug>__SEAT_ADMIN_API_KEY` (int--planka--<slug>--SEAT_ADMIN_API_KEY, mounted by the chart only for an
 * opted-in spoke), read on each call so a rotation needs no restart. It never reads `<slug>__API_KEY`: a spoke
 * without its own provisioner key is not configured. Errors leaving this class carry method, path and status
 * only: transport and body errors are replaced, so no key, password or upstream text reaches a caller.
 */
export class PlankaSeatAdminClient {
  constructor({
    credsDir,
    urlTemplate = '',
    fetch: fetchImpl = globalThis.fetch,
    timeoutMs = 15_000,
  }) {
    this.credsDir = credsDir;
    this.urlTemplate = urlTemplate;
    this.fetch = fetchImpl;
    this.timeoutMs = timeoutMs;
  }

  readFile(name) {
    try {
      return readFileSync(join(this.credsDir, name), 'utf8').trim();
    } catch {
      return '';
    }
  }

  configured(slug) {
    return Boolean(
      this.credsDir && this.readFile(`${slug}__${SEAT_ADMIN_KEY}`) && this.urlOf(slug),
    );
  }

  urlOf(slug) {
    const own = this.readFile(`${slug}__URL`);
    return (own || String(this.urlTemplate || '').replace(/\{slug\}/g, slug))
      .trim()
      .replace(/\/+$/, '');
  }

  async req(slug, method, path, body) {
    const key = this.readFile(`${slug}__${SEAT_ADMIN_KEY}`);
    const url = this.urlOf(slug);
    if (!key || !url) throw new Error(`Planka seat provisioning is not configured for ${slug}`);
    let res;
    try {
      res = await this.fetch(`${url}${path}`, {
        method,
        headers: {
          'x-api-key': key,
          accept: 'application/json',
          ...(body ? { 'content-type': 'application/json' } : {}),
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (err) {
      // The transport error text is dropped: it may echo headers or the body.
      throw new Error(
        `Planka admin ${method} ${path.split('/').slice(0, 2).join('/')} failed: ${err?.name === 'TimeoutError' ? 'timeout' : 'transport error'}`,
      );
    }
    let doc = null;
    try {
      doc = await res.json();
    } catch {
      doc = null;
    }
    return { status: res.status, doc };
  }

  shape(u) {
    return {
      id: plankaUserId(u.id),
      username: u.username,
      email: u.email || '',
      role: typeof u.role === 'string' ? u.role : '',
      isDeactivated: u.isDeactivated === true,
    };
  }

  async findUser(slug, username) {
    const { status, doc } = await this.req(slug, 'GET', '/users');
    if (status !== 200) throw new Error(`GET /users -> ${status}`);
    const u = (doc?.items || []).find((x) => x?.username === username);
    return u ? this.shape(u) : null;
  }

  async createUser(slug, { username, email, name }) {
    // A random local password nobody keeps: the seat signs in with its API key only.
    const password = `${randomBytes(24).toString('base64url')}Aa1!`;
    const { status, doc } = await this.req(slug, 'POST', '/users', {
      email,
      password,
      role: SEAT_ROLE,
      name,
      username,
      subscribeToOwnCards: false,
    });
    if (status === 409) return { conflict: true };
    if (status !== 200 || !doc?.item) throw new Error(`POST /users -> ${status}`);
    return this.shape({ email, ...doc.item });
  }

  /** Planka 2.1 holds one key per user: a new key replaces the old one, which then gets 401. */
  async mintKey(slug, userId) {
    const { status, doc } = await this.req(
      slug,
      'POST',
      `/users/${encodeURIComponent(plankaUserId(userId))}/api-key`,
      {},
    );
    const key = status === 200 ? doc?.included?.apiKey : '';
    if (!key || typeof key !== 'string') throw new Error(`POST /users/:id/api-key -> ${status}`);
    return key;
  }

  async setDeactivated(slug, userId, deactivated) {
    const { status } = await this.req(
      slug,
      'PATCH',
      `/users/${encodeURIComponent(plankaUserId(userId))}`,
      { isDeactivated: deactivated },
    );
    if (status !== 200) throw new Error(`PATCH /users/:id -> ${status}`);
  }

  /** Planka 2.1 users/update: clears the key and deactivates in one idempotent call. */
  async revokeUser(slug, userId) {
    const { status } = await this.req(
      slug,
      'PATCH',
      `/users/${encodeURIComponent(plankaUserId(userId))}`,
      { apiKey: null, isDeactivated: true },
    );
    if (status !== 200) throw new Error(`PATCH /users/:id (revoke) -> ${status}`);
  }
}

/** Parse SPECIALIST_PLANKA_SEATS config; null when off. */
export function parsePlankaSeatsConfig(c = {}) {
  // biome-ignore lint/complexity/useOptionalChain: rewrite can change short-circuit behavior
  if (!c || c.enabled !== true) return null;
  const tenants = (c.tenants || []).filter((s) => /^[a-z][a-z0-9-]{1,30}[a-z0-9]$/.test(s));
  const emailDomain = String(c.emailDomain || '')
    .trim()
    .toLowerCase();
  if (!/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/.test(emailDomain)) {
    throw new Error(
      'SPECIALIST_PLANKA_SEAT_EMAIL_DOMAIN must be a domain when SPECIALIST_PLANKA_SEATS is on',
    );
  }
  if (!c.adminDir)
    throw new Error(
      'SPECIALIST_PLANKA_SEAT_ADMIN_DIR is required when SPECIALIST_PLANKA_SEATS is on',
    );
  const seatingPersona =
    c.seatingPersona === undefined ? 'main' : String(c.seatingPersona).trim().toLowerCase();
  if (seatingPersona && !/^[a-z][a-z0-9-]{0,40}$/.test(seatingPersona))
    throw new Error('SPECIALIST_PLANKA_SEAT_SEATING_PERSONA must be a persona id');
  return {
    tenants,
    emailDomain,
    adminDir: c.adminDir,
    urlTemplate: c.urlTemplate || '',
    seatingPersona,
  };
}

/**
 * Board seating client: tools/call on the governed gateway as `persona` (default `main`, whose own Planka key a
 * fresh install has; there may be no tenant key). An empty persona keeps the legacy tenant key path.
 */
export function seatSeatingClient({
  GatewayToolClient,
  url,
  tenantJwt,
  persona = 'main',
  fetch: fetchImpl,
}) {
  if (!tenantJwt) return null;
  const client = new GatewayToolClient({
    url,
    tenantJwt,
    server: 'planka',
    persona,
    ...(fetchImpl ? { fetch: fetchImpl } : {}),
  });
  return { persona, call: (slug, tool, args) => client.call(slug, tool, args) };
}

class Stale extends Error {}

/**
 * Cleanup is done only when mcp-planka itself answered that the membership or the board is gone: a tool result
 * (`tool error: ...`) saying the seat is not a member, or Planka's own 404 for the board (`Planka HTTP 404 (...)`).
 * A gateway or route 404 (`gateway 404 on ...`), a transport error or any other text is a failure, so the board
 * stays to leave and the seat is not reported active while an old membership may remain.
 */
export function boardAlreadyGone(message) {
  const m = String(message || '');
  if (!m.startsWith('tool error: ')) return false;
  return (
    /^tool error: \S.* is not a member of board \d+\b/.test(m) ||
    /^tool error: Planka HTTP 404 \(/.test(m)
  );
}

/**
 * The provisioner. `admin` is a PlankaSeatAdminClient (or a fake with the same methods), `seating` the gateway
 * seating client (`call(slug, tool, args)`), `store` the write-only secret adapter (getSecret, createSecret,
 * addSecretVersion; no payload read).
 *
 * ensure/revoke take `persist(state)` (writes the seat state durably) and `current()` (the latest approved
 * plankaSeat of the row, or null when the row no longer wants one). They never throw for a Planka, gateway or
 * secret store error: the returned state says failed, with a redacted reason.
 */
export class PlankaSeats {
  constructor({ admin, seating, store, audit, tenants = [], emailDomain, now = () => new Date() }) {
    if (!admin || !seating || !store || !audit)
      throw new Error('planka seats need admin, seating, store and audit');
    this.admin = admin;
    this.seating = seating;
    this.store = store;
    this.audit = audit;
    this.tenants = new Set(tenants);
    this.emailDomain = emailDomain;
    this.now = now;
  }

  enabledFor(slug) {
    return this.tenants.has(slug) && this.admin.configured(slug);
  }

  async record(slug, id, event, actor, state, extra = {}) {
    await this.audit.append({
      slug,
      event,
      actor,
      subject: id,
      data: {
        status: state.status,
        boards: state.boards || [],
        plankaUserId: state.plankaUserId || null,
        secretSlot: state.secretSlot || null,
        ...extra,
      },
    });
  }

  async ensure(
    slug,
    id,
    seat,
    prev = null,
    {
      actor = 'control-api',
      rotate = false,
      persist = async () => {},
      current = async () => seat,
    } = {},
  ) {
    const at = () => this.now().toISOString();
    let state = { ...(prev || {}), updatedAt: at() };
    const save = async (patch) => {
      state = { ...state, ...patch, updatedAt: at() };
      await persist(state);
      return state;
    };
    const fail = async (status, error, extra = {}) => {
      await save({ status, error });
      await this.record(slug, id, `specialist.planka_seat.${status}`, actor, state, extra);
      return state;
    };
    if (seatSlotReserved(id))
      return fail('conflict', `seat id ${id} maps to a reserved key slot; nothing was created`);
    if (!this.enabledFor(slug))
      return fail('failed', 'per-seat Planka identity is not enabled for this spoke');
    const username = state.username || seatUsername(slug, id);
    const secretSlot = seatSecretName(slug, id);
    const email = seatEmail(slug, id, this.emailDomain);
    // A revoked credential generation (also one whose re-provisioning failed part-way) needs a new key and a
    // reactivated user; its leftover boards are still to leave.
    const wasRevoked = prev?.status === 'revoked' || Boolean(prev?.keyRevokedAt);
    // Rotation intent is durable before anything external happens.
    await save({
      status: 'provisioning',
      username,
      secretSlot,
      error: null,
      keyPending: Boolean(rotate || prev?.keyPending),
    });
    let minted = '';
    try {
      const stillWanted = async () => {
        const live = await current();
        if (!live || !sameSeat(live, seat)) throw new Stale();
      };
      // 1. user: ours (stored id, or our exact e-mail) and exactly boardUser, or nothing is minted.
      let user = await this.admin.findUser(slug, username);
      if (
        user &&
        !(state.plankaUserId
          ? user.id === state.plankaUserId
          : String(user.email).toLowerCase() === email)
      ) {
        return fail(
          'conflict',
          `Planka user ${username} exists and is not this seat's user; nothing was minted`,
        );
      }
      if (!user) {
        await stillWanted();
        const created = await this.admin.createUser(slug, {
          username,
          email,
          name: `Specialist ${id}`,
        });
        if (created.conflict)
          return fail(
            'conflict',
            `Planka username or e-mail of ${username} is taken; nothing was minted`,
          );
        user = created;
      }
      if (user.role !== SEAT_ROLE)
        return fail(
          'conflict',
          `Planka user ${username} has role ${user.role || 'unknown'}; a seat is ${SEAT_ROLE} only`,
        );
      const userChanged = Boolean(state.plankaUserId) && state.plankaUserId !== user.id;
      await save({ plankaUserId: user.id });
      // 2. key container: ours only (kind, tenant and raw seat id), else nothing is minted.
      const meta = await this.store.getSecret(secretSlot);
      if (!meta) {
        await this.store.createSecret(secretSlot, {
          'axle-managed-by': 'control-api',
          'axle-kind': 'planka-seat',
          'axle-prefix': 'int',
          'axle-integration': 'planka',
          'axle-tenant': slug,
          'axle-persona': id,
        });
      } else {
        const l = meta.labels || {};
        if (
          l['axle-kind'] !== 'planka-seat' ||
          l['axle-tenant'] !== slug ||
          l['axle-persona'] !== id
        ) {
          return fail(
            'conflict',
            `${secretSlot} exists and is not this seat's key slot; nothing was minted`,
          );
        }
      }
      await stillWanted();
      // New credential generation: from here a revoke must kill a key again. Durable before the reactivation.
      if (user.isDeactivated || state.keyRevokedAt)
        await save({ keyRevokedAt: null, keyPending: true });
      if (user.isDeactivated) await this.admin.setDeactivated(slug, user.id, false);
      // 3. key: mint when none is stored and current, when a rotation is pending, or after a revoke.
      const needKey = state.keyPending || !state.keyMintedAt || wasRevoked || userChanged;
      let rotated = false;
      if (needKey) {
        rotated = Boolean(state.keyMintedAt);
        await save({ keyPending: true });
        minted = await this.admin.mintKey(slug, user.id);
        await this.store.addSecretVersion(secretSlot, minted);
        minted = '';
        await save({
          keyPending: false,
          keyMintedAt: at(),
          ...(rotated ? { rotatedAt: at() } : {}),
        });
      }
      // 4. boards: record every board first, then grant exactly the approved ones and leave the rest.
      await stillWanted();
      const want = [...seat.boards];
      const had = [...new Set([...(state.boards || []), ...(state.pendingCleanup || [])])];
      await save({ boards: [...new Set([...had, ...want])].sort() });
      for (const boardId of want) {
        await stillWanted();
        await this.seating.call(slug, 'planka_add_board_member', {
          boardId,
          user: username,
          role: 'editor',
        });
      }
      for (const boardId of had.filter((b) => !want.includes(b)))
        await this.leave(slug, boardId, username);
      await stillWanted();
      await save({
        status: 'active',
        boards: want,
        pendingCleanup: [],
        revokedAt: null,
        error: null,
      });
      await this.record(
        slug,
        id,
        rotated ? 'specialist.planka_seat.rotated' : 'specialist.planka_seat.provisioned',
        actor,
        state,
        { keyMinted: needKey },
      );
      return state;
    } catch (err) {
      if (err instanceof Stale) {
        // A newer change (retire, revoke, narrower boards) won; the sync queued behind this one converges.
        minted = '';
        return save({ status: 'provisioning', error: 'superseded by a newer change' });
      }
      const message = scrub(err?.message || err, [minted]);
      minted = '';
      return fail('failed', message);
    }
  }

  /** Off a board; already not a member, or a deleted board, is done. */
  async leave(slug, boardId, username) {
    try {
      await this.seating.call(slug, 'planka_remove_board_member', { boardId, user: username });
    } catch (err) {
      if (!boardAlreadyGone(err?.message)) throw err;
    }
  }

  /**
   * Take the seat's access away. The key dies and the user is deactivated first (one PATCH), and only then the
   * seat leaves every board it may hold, best effort: boards that fail stay in pendingCleanup for the next run.
   * The secret container stays (the store is write-only here); the dead key in it fails closed in mcp-planka.
   */
  async revoke(slug, id, prev, { actor = 'control-api', persist = async () => {} } = {}) {
    if (!prev) return null;
    if (prev.status === 'revoked' && !(prev.pendingCleanup || []).length) return prev;
    const at = () => this.now().toISOString();
    let state = { ...prev };
    const save = async (patch) => {
      state = { ...state, ...patch, updatedAt: at() };
      await persist(state);
      return state;
    };
    // Opting out stops all provisioner use, including cleanup of a previously active seat.
    // Revoke while the spoke is still opted in; retaining a mounted key never grants consent.
    if (!this.enabledFor(slug)) {
      await save({
        status: 'disabled',
        error: 'per-seat Planka identity is not enabled for this spoke',
      });
      return state;
    }
    const username = state.username || seatUsername(slug, id);
    try {
      if (!state.keyRevokedAt) {
        await save({ status: 'revoking', error: null });
        if (state.plankaUserId) await this.admin.revokeUser(slug, state.plankaUserId);
        await save({
          keyRevokedAt: at(),
          keyPending: false,
          pendingCleanup: [
            ...new Set([...(state.pendingCleanup || []), ...(state.boards || [])]),
          ].sort(),
          boards: [],
        });
      }
    } catch (err) {
      await save({ status: 'failed', error: scrub(err?.message || err) });
      await this.record(slug, id, 'specialist.planka_seat.failed', actor, state, {
        during: 'revoke',
      });
      return state;
    }
    const left = [];
    for (const boardId of state.pendingCleanup || []) {
      try {
        await this.leave(slug, boardId, username);
      } catch {
        left.push(boardId);
      }
    }
    await save({
      status: 'revoked',
      pendingCleanup: left,
      revokedAt: state.revokedAt && prev.status === 'revoked' ? state.revokedAt : at(),
      error: left.length
        ? `key revoked and user deactivated; ${left.length} board(s) still to leave`
        : null,
    });
    await this.record(slug, id, 'specialist.planka_seat.revoked', actor, state, {
      pendingCleanup: left,
    });
    return state;
  }
}
