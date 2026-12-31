/**
 * Default-off pending board membership for an authorized requester.
 *
 * A grant is keyed by tenant, verified subject and board. It is applied only when
 * that same subject is enrolled to exactly one Planka user id and project policy
 * still allows the shared board. Display name, username and email never match.
 */

import { addBoardMember, getProject, listUsers } from './planka.js';
import type { TenantCreds } from './tenants.js';

const SUBJECT_RE = /^[A-Za-z0-9._:@+/=-]{1,200}$/;
const USER_ID_RE = /^[A-Za-z0-9._:-]{1,200}$/;

export type PendingGrant = {
  tenant: string;
  subject: string;
  boardId: string;
  projectId: string;
  role: 'editor';
};

export type PendingMembershipRuntime = {
  enabled: boolean;
  store: PendingMembershipStore;
};

export type ReconcileResult = {
  ok: boolean;
  granted: number;
  reason?: string;
};

export interface PendingMembershipStore {
  record(grant: PendingGrant): void;
  list(filter?: { tenant?: string; subject?: string; boardId?: string }): PendingGrant[];
  revoke(filter: { tenant: string; subject: string; boardId: string }): boolean;
  consume(filter: { tenant: string; subject: string; boardId: string }): PendingGrant | null;
}

export function pendingMembershipEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.MCP_PLANKA_PENDING_BOARD_MEMBERSHIP === 'true';
}

function grantKey(grant: { tenant: string; subject: string; boardId: string }): string {
  return `${grant.tenant}\0${grant.subject}\0${grant.boardId}`;
}

export class MemoryPendingMembershipStore implements PendingMembershipStore {
  private readonly rows = new Map<string, PendingGrant>();

  record(grant: PendingGrant): void {
    const clean = normalizeGrant(grant);
    if (!clean) return;
    this.rows.set(grantKey(clean), clean);
  }

  list(filter: { tenant?: string; subject?: string; boardId?: string } = {}): PendingGrant[] {
    const out: PendingGrant[] = [];
    for (const row of this.rows.values()) {
      if (filter.tenant && row.tenant !== filter.tenant) continue;
      if (filter.subject && row.subject !== filter.subject) continue;
      if (filter.boardId && row.boardId !== filter.boardId) continue;
      out.push({ ...row });
    }
    return out;
  }

  revoke(filter: { tenant: string; subject: string; boardId: string }): boolean {
    return this.rows.delete(grantKey(filter));
  }

  consume(filter: { tenant: string; subject: string; boardId: string }): PendingGrant | null {
    const key = grantKey(filter);
    const row = this.rows.get(key);
    if (!row) return null;
    this.rows.delete(key);
    return { ...row };
  }
}

export function normalizeSubject(raw: unknown): string {
  const clean = String(raw ?? '').trim();
  return SUBJECT_RE.test(clean) ? clean : '';
}

export function normalizePlankaUserId(raw: unknown): string {
  const clean = String(raw ?? '').trim();
  return USER_ID_RE.test(clean) ? clean : '';
}

function normalizeGrant(grant: PendingGrant): PendingGrant | null {
  const tenant = String(grant?.tenant ?? '').trim();
  const subject = normalizeSubject(grant?.subject);
  const boardId = String(grant?.boardId ?? '').trim();
  const projectId = String(grant?.projectId ?? '').trim();
  if (!tenant || !subject || !boardId || !projectId) return null;
  return { tenant, subject, boardId, projectId, role: 'editor' };
}

// biome-ignore lint/suspicious/noExplicitAny: Planka project payloads stay loosely typed
export function isPrivateProject(project: any): boolean {
  const item = project?.item ?? project ?? {};
  if (String(item.type ?? '').toLowerCase() === 'private') return true;
  if (item.ownerProjectManagerId) return true;
  return false;
}

export function recordRequesterPendingGrant(opts: {
  enabled: boolean;
  store: PendingMembershipStore | null | undefined;
  tenant: string;
  subject: string;
  boardId: string;
  projectId: string;
  // biome-ignore lint/suspicious/noExplicitAny: Planka project payloads stay loosely typed
  project: any;
}): boolean {
  if (!opts.enabled || !opts.store) return false;
  if (isPrivateProject(opts.project)) return false;
  const grant = normalizeGrant({
    tenant: opts.tenant,
    subject: opts.subject,
    boardId: opts.boardId,
    projectId: opts.projectId,
    role: 'editor',
  });
  if (!grant) return false;
  opts.store.record(grant);
  return true;
}

function isConflict(e: unknown): boolean {
  return /Planka HTTP 409\b/.test(e instanceof Error ? e.message : String(e));
}

export async function reconcilePendingBoardMembership(opts: {
  enabled: boolean;
  store: PendingMembershipStore;
  creds: TenantCreds;
  tenant: string;
  subject: string;
  plankaUserId: string;
  enrolledSubject: string;
  candidateUserIds?: string[];
  projectPolicyAllows?: (grant: PendingGrant) => Promise<boolean>;
}): Promise<ReconcileResult> {
  if (!opts.enabled) return { ok: false, granted: 0, reason: 'disabled' };

  const tenant = String(opts.tenant ?? '').trim();
  const subject = normalizeSubject(opts.subject);
  const enrolledSubject = normalizeSubject(opts.enrolledSubject);
  const plankaUserId = normalizePlankaUserId(opts.plankaUserId);
  if (!tenant || !subject || !plankaUserId) {
    return { ok: false, granted: 0, reason: 'invalid_identity' };
  }
  if (!enrolledSubject || enrolledSubject !== subject) {
    return { ok: false, granted: 0, reason: 'identity_mismatch' };
  }
  if (opts.creds.slug !== tenant) {
    return { ok: false, granted: 0, reason: 'tenant_mismatch' };
  }

  const candidates = (opts.candidateUserIds ?? [])
    .map((id) => normalizePlankaUserId(id))
    .filter(Boolean);
  if (candidates.length > 1) {
    return { ok: false, granted: 0, reason: 'ambiguous_match' };
  }
  if (candidates.length === 1 && candidates[0] !== plankaUserId) {
    return { ok: false, granted: 0, reason: 'identity_mismatch' };
  }

  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
  const users: any[] = (await listUsers(opts.creds))?.items ?? [];
  const matches = users.filter((u) => String(u?.id) === plankaUserId);
  if (matches.length === 0) return { ok: false, granted: 0, reason: 'missing_user' };
  if (matches.length > 1) return { ok: false, granted: 0, reason: 'ambiguous_match' };

  const pending = opts.store.list({ tenant, subject });
  let granted = 0;
  for (const grant of pending) {
    if (grant.tenant !== tenant || grant.subject !== subject) continue;
    // biome-ignore lint/suspicious/noExplicitAny: Planka project payloads stay loosely typed
    let project: any;
    try {
      project = await getProject(opts.creds, grant.projectId);
    } catch {
      opts.store.consume(grant);
      continue;
    }
    if (isPrivateProject(project)) {
      opts.store.consume(grant);
      continue;
    }
    const allowed = opts.projectPolicyAllows ? await opts.projectPolicyAllows(grant) : true;
    if (!allowed) {
      opts.store.consume(grant);
      continue;
    }
    try {
      await addBoardMember(opts.creds, grant.boardId, plankaUserId, 'editor');
      granted += 1;
    } catch (e) {
      if (!isConflict(e)) throw e;
    }
    opts.store.consume(grant);
  }
  return { ok: true, granted };
}
