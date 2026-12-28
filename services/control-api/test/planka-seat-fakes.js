// Shared fakes for the per-seat Planka identity tests (runtime-specialists D13). No live endpoint; keys are built at
// run time, never literals.
import { randomUUID } from 'node:crypto';
import { PlankaSeats } from '../src/specialist-planka-seats.js';
import { MemorySpecialistRepo, Specialists } from '../src/specialists.js';
import { FakeAudit } from './fakes.js';

export const DOMAIN = 'seats.example.test';
export const ENT = {
  packSeats: ['main', 'engineering', 'reviewer'],
  backplane: ['engineering', 'reviewer'],
  dataAccess: ['workspace'],
  maxPersonas: 8,
  spendCeilingUsd: 50,
  selfServiceSpendUsd: 50,
  documentsProvider: 'none',
  spokeAdminGroup: true,
  bootstrapMaxChars: 0,
  chatProviders: [],
  reservedChannels: [],
};
export const MAIN = { kind: 'tenant', slug: 'acme', persona: 'main' };
export const SPOKE_ADMIN = {
  kind: 'human',
  role: 'spoke-admin',
  binding: 'tenant:acme',
  email: 'ada@acme.test',
  client: 'pulse',
};
export const OTHER_ADMIN = {
  kind: 'human',
  role: 'spoke-admin',
  binding: 'tenant:other',
  email: 'oz@other.test',
  client: 'pulse',
};
export const HUB_ADMIN = {
  kind: 'human',
  role: 'hub-admin',
  binding: 'hub',
  email: 'hub@example.test',
  client: 'pulse',
};
export const ASK = 'Ana: let marketing move its own cards on the Website board';

export function marketing(over = {}) {
  return {
    id: 'marketing',
    name: 'Marketing',
    description: 'Send website and campaign drafts. Do not send legal work.',
    delegate: 'Send campaign drafts and site copy. Do not send contracts.',
    requestedBy: 'Ana',
    instructions:
      'You write and review this spoke website and campaigns. Read the files before you draft.',
    modelTier: 'plan',
    ...over,
  };
}

/** Planka admin API per tenant: one key per user, a new key replaces the old one. Keys are built at run time. */
export class FakePlankaAdmin {
  constructor(configured = ['acme']) {
    this.configuredSlugs = new Set(configured);
    this.users = new Map(); // slug -> [{id, username, email, role, isDeactivated}]
    this.validKey = new Map(); // `${slug}/${userId}` -> key
    this.minted = [];
    this.calls = [];
    this.failMint = false;
    this.seq = 0;
  }
  configured(slug) {
    return this.configuredSlugs.has(slug);
  }
  list(slug) {
    if (!this.users.has(slug)) this.users.set(slug, []);
    return this.users.get(slug);
  }
  async findUser(slug, username) {
    this.calls.push(['findUser', slug, username]);
    const u = this.list(slug).find((x) => x.username === username);
    return u ? { ...u } : null;
  }
  async createUser(slug, { username, email, name }) {
    this.calls.push(['createUser', slug, username]);
    if (this.list(slug).some((u) => u.username === username || u.email === email))
      return { conflict: true };
    const u = {
      id: String(9000 + ++this.seq),
      username,
      email,
      name,
      role: 'boardUser',
      isDeactivated: false,
    };
    this.list(slug).push(u);
    return { ...u };
  }
  async mintKey(slug, userId) {
    this.calls.push(['mintKey', slug, userId]);
    if (this.failMint) throw new Error('planka unavailable');
    const key = `seat-${randomUUID()}`;
    this.minted.push(key);
    this.validKey.set(`${slug}/${userId}`, key);
    return key;
  }
  async setDeactivated(slug, userId, deactivated) {
    this.calls.push(['setDeactivated', slug, userId, deactivated]);
    const u = this.list(slug).find((x) => x.id === userId);
    if (!u) throw new Error('user not found');
    u.isDeactivated = deactivated;
  }
  async revokeUser(slug, userId) {
    this.calls.push(['revokeUser', slug, userId]);
    if (this.failRevoke) throw new Error('planka 503');
    const u = this.list(slug).find((x) => x.id === userId);
    if (!u) throw new Error('user not found');
    this.validKey.delete(`${slug}/${userId}`);
    u.isDeactivated = true;
  }
  /** What Planka would do with a key: the user id it authenticates as, or null (401). */
  whoIs(slug, key) {
    for (const [k, v] of this.validKey) {
      if (v === key && k.startsWith(`${slug}/`)) {
        const id = k.slice(slug.length + 1);
        const u = this.list(slug).find((x) => x.id === id);
        return u && !u.isDeactivated ? id : null;
      }
    }
    return null;
  }
}

/** Tenant-key gateway client: each tenant sees only its own boards and users. */
export class FakeSeating {
  constructor(admin, boards) {
    this.admin = admin;
    this.boards = boards; // slug -> { boardId: Map(username -> role) }
    this.calls = [];
    this.failOn = null;
  }
  async call(slug, tool, args) {
    this.calls.push({ slug, tool, args });
    // biome-ignore lint/complexity/useOptionalChain: rewrite can change short-circuit behavior
    if (this.failOn && this.failOn(slug, tool, args))
      throw new Error('gateway 502 on planka_add_board_member');
    const board = this.boards[slug]?.[args.boardId];
    // mcp-planka's own answer for a board Planka does not have (planka.ts request error), relayed as a tool error.
    if (!board)
      throw new Error(
        `tool error: Planka HTTP 404 (${slug}): E_NOT_FOUND 404 board ${args.boardId}`,
      );
    if (!this.admin.list(slug).some((u) => u.username === args.user))
      throw new Error(`tool error: No Planka user named '${args.user}'. Nothing was modified.`);
    if (tool === 'planka_add_board_member') {
      board.set(args.user, args.role);
      return { ok: true };
    }
    if (tool === 'planka_remove_board_member') {
      if (!board.has(args.user))
        throw new Error(
          `tool error: ${args.user} is not a member of board ${args.boardId}. Nothing was modified.`,
        );
      board.delete(args.user);
      return { removed: true };
    }
    throw new Error(`unexpected tool ${tool}`);
  }
}

/** Write-only secret store: containers and versions, no payload read method at all. */
export class FakeStore {
  constructor() {
    this.secrets = new Map();
    this.failAdd = null;
  }
  async getSecret(name) {
    const s = this.secrets.get(name);
    return s ? { name, labels: { ...s.labels } } : null;
  }
  async createSecret(name, labels) {
    if (this.secrets.has(name)) return false;
    this.secrets.set(name, { labels, versions: [] });
    return true;
  }
  async addSecretVersion(name, value) {
    if (this.failAdd) throw new Error(this.failAdd(value));
    const s = this.secrets.get(name);
    if (!s) throw new Error('not found');
    s.versions.push(value);
    return `${name}/versions/${s.versions.length}`;
  }
  latest(name) {
    const s = this.secrets.get(name);
    return s ? s.versions[s.versions.length - 1] : undefined;
  }
}

export function harness({
  ent = ENT,
  enabled = ['acme'],
  configured = ['acme'],
  withSeats = true,
  repo = new MemorySpecialistRepo(),
  admin = null,
  store = null,
  templates = null,
} = {}) {
  const audit = new FakeAudit();
  const fakeAdmin = admin || new FakePlankaAdmin(configured);
  const seating = new FakeSeating(fakeAdmin, {
    acme: { 101: new Map(), 102: new Map(), 103: new Map() },
    other: { 201: new Map() },
  });
  const fakeStore = store || new FakeStore();
  const directives = {
    created: [],
    async create(slug, body) {
      this.created.push({ slug, body });
      return { id: `d${this.created.length}` };
    },
  };
  const plankaSeats = withSeats
    ? new PlankaSeats({
        admin: fakeAdmin,
        seating,
        store: fakeStore,
        audit,
        tenants: enabled,
        emailDomain: DOMAIN,
        now: () => new Date('2026-11-03T00:00:00.000Z'),
      })
    : null;
  const api = new Specialists({
    repo,
    audit,
    directives,
    entitlement: async () => ent,
    templates,
    plankaSeats,
    now: () => new Date('2026-11-03T00:00:00.000Z'),
  });
  return { api, repo, audit, admin: fakeAdmin, seating, store: fakeStore, directives };
}

export const WANT = { plankaSeat: { boards: ['101', '102'] }, plankaSeatRequestedBy: ASK };
