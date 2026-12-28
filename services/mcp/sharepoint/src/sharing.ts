/**
 * Internal-only sharing for mcp-sharepoint: invite named people (driveItem invite), list who has
 * access, and remove a direct grant.
 *
 * Product decision 2026-10-08: agents share inside the firm only. Every recipient's domain must be
 * one of the tenant's internal domains, from the hub tenant policy
 * mcp.servers.sharepoint.tenantPolicy.<slug>.internalDomains (src/actor-acl.ts; non-secret config
 * reviewed in fleet Git, the same key as mcp-gdrive). There is no Graph fallback: the app's
 * Organization.Read.All / Directory.Read.All consent is not documented for this server, so no
 * policy file or an empty list refuses every share (fail closed) and the message names the key. A recipient matches
 * when its domain IS an internal domain or a subdomain of one (contoso.com covers
 * eu.contoso.com, never contoso.com.evil.io or evilcontoso.com). Addresses must be plain ASCII,
 * so a lookalike written with other scripts never matches. One outside address refuses the whole
 * call before any Graph request (no partial share).
 *
 * Invites always set requireSignIn=true; no tool here creates a sharing link (anonymous or
 * otherwise). Removal is limited to grants this server can create: a direct (not inherited)
 * grant to one user with an internal address, never an owner, never a link or a group.
 */

import { DOMAIN_RE } from './actor-acl.js';
import { getItem, graphFetch, graphJson } from './graph.js';
import { SafetyError } from './policy.js';
import type { TenantCreds } from './tenants.js';

/** Most recipients one share call invites. */
export const MAX_SHARE_RECIPIENTS = 50;

const EMAIL_RE = /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]{1,64}@([A-Za-z0-9.-]{1,253})$/;

/** Where an operator sets the internal domains (fleet hub values). */
export function internalDomainsKey(slug: string): string {
  return `mcp.servers.sharepoint.tenantPolicy.${slug}.internalDomains`;
}

/** The tenant's internal domains from its policy file (empty when there is none, or the value was bad). */
export function internalDomainsOf(creds: TenantCreds): string[] {
  return creds.actorAcl?.internalDomainsError ? [] : (creds.actorAcl?.internalDomains ?? []);
}

/** Refusal when the tenant has no usable internal domains (no policy, empty list, or a bad entry); null when set. */
export function internalSharingOffMessage(creds: TenantCreds, nothing: string): string | null {
  const bad = creds.actorAcl?.internalDomainsError;
  if (bad) {
    return `Internal sharing is off for tenant '${creds.slug}': ${bad} in ${internalDomainsKey(creds.slug)}; fix it in the fleet hub values. ${nothing}`;
  }
  if (!internalDomainsOf(creds).length) {
    return `Internal sharing is not configured for tenant '${creds.slug}': set ${internalDomainsKey(creds.slug)} (the firm's own email domains) in the fleet hub values. ${nothing}`;
  }
  return null;
}

/** The address's domain when it is a plain ASCII address, else null. */
export function emailDomain(email: string): string | null {
  const m = EMAIL_RE.exec((email ?? '').trim());
  if (!m) return null;
  // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
  const d = m[1]!.toLowerCase().replace(/\.+$/, '');
  return DOMAIN_RE.test(d) ? d : null;
}

/** Exact domain or a subdomain of an internal one; nothing else. */
export function isInternalAddress(email: string, domains: string[]): boolean {
  const d = emailDomain(email);
  if (!d) return false;
  return domains.some((x) => d === x || d.endsWith(`.${x}`));
}

/**
 * Validates a recipient list against the internal domains, all or nothing. Returns the cleaned,
 * de-duplicated addresses; throws SafetyError naming the refused addresses.
 */
export function assertInternalRecipients(creds: TenantCreds, recipients: unknown): string[] {
  const off = internalSharingOffMessage(creds, 'Nothing was shared.');
  if (off) throw new SafetyError(off);
  const domains = internalDomainsOf(creds);
  if (!Array.isArray(recipients) || recipients.length === 0)
    throw new SafetyError('recipients must list at least one email address');
  const seen = new Map<string, string>();
  for (const r of recipients) {
    if (typeof r !== 'string') throw new SafetyError('recipients must be email address strings');
    const e = r.trim();
    if (e) seen.set(e.toLowerCase(), e);
  }
  const list = [...seen.values()];
  if (!list.length) throw new SafetyError('recipients must list at least one email address');
  if (list.length > MAX_SHARE_RECIPIENTS)
    throw new SafetyError(`at most ${MAX_SHARE_RECIPIENTS} recipients per call`);
  const refused = list.filter((e) => !isInternalAddress(e, domains));
  if (refused.length) {
    throw new SafetyError(
      `Sharing is internal only: ${refused.length} of ${list.length} recipients are outside ${domains.join(', ')} ` +
        `(${refused.join(', ')}). Nothing was shared; remove them or ask a person to share outside the firm.`,
    );
  }
  return list;
}

export type ShareRole = 'read' | 'write';

type GraphUserRef = { id?: string; displayName?: string; email?: string; loginName?: string };

export type GraphPermission = {
  id?: string;
  roles?: string[];
  link?: { scope?: string; type?: string; webUrl?: string };
  grantedToV2?: {
    user?: GraphUserRef;
    siteUser?: GraphUserRef;
    group?: GraphUserRef;
    siteGroup?: GraphUserRef;
    application?: GraphUserRef;
  };
  grantedTo?: { user?: GraphUserRef; application?: GraphUserRef };
  grantedToIdentitiesV2?: Array<{
    user?: GraphUserRef;
    siteUser?: GraphUserRef;
    group?: GraphUserRef;
    siteGroup?: GraphUserRef;
  }>;
  invitation?: { email?: string };
  inheritedFrom?: { id?: string; path?: string } | null;
};

/** The one user a direct grant names (email, else the address in a SharePoint claims login). */
function grantUserEmail(p: GraphPermission): string | null {
  const g = p.grantedToV2 ?? {};
  const u = g.user ?? g.siteUser ?? p.grantedTo?.user;
  const fromLogin = (u?.loginName ?? '').split('|').pop() ?? '';
  const email =
    (u?.email ?? '').trim() ||
    (fromLogin.includes('@') ? fromLogin.trim() : '') ||
    (p.invitation?.email ?? '').trim();
  return email || null;
}

export type PermissionSummary = {
  id: string;
  roles: string[];
  kind: 'link' | 'user' | 'group' | 'application' | 'other';
  who: string;
  email?: string;
  inherited: boolean;
  linkScope?: string;
};

export function summarizePermission(p: GraphPermission): PermissionSummary {
  const g = p.grantedToV2 ?? {};
  const roles = (p.roles ?? []).map((r) => String(r));
  const inherited = !!p.inheritedFrom && Object.keys(p.inheritedFrom).length > 0;
  if (p.link) {
    return {
      id: p.id ?? '?',
      roles,
      kind: 'link',
      who: `${p.link.scope ?? '?'} ${p.link.type ?? '?'} link`,
      inherited,
      linkScope: p.link.scope,
    };
  }
  if (g.group || g.siteGroup) {
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    const x = g.group ?? g.siteGroup!;
    return {
      id: p.id ?? '?',
      roles,
      kind: 'group',
      who: x.displayName ?? x.email ?? 'group',
      ...(x.email ? { email: x.email } : {}),
      inherited,
    };
  }
  if (g.application || p.grantedTo?.application) {
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    const x = g.application ?? p.grantedTo!.application!;
    return {
      id: p.id ?? '?',
      roles,
      kind: 'application',
      who: x.displayName ?? 'application',
      inherited,
    };
  }
  const email = grantUserEmail(p);
  const u = g.user ?? g.siteUser ?? p.grantedTo?.user;
  if (u || email)
    return {
      id: p.id ?? '?',
      roles,
      kind: 'user',
      who: u?.displayName ?? email ?? 'user',
      ...(email ? { email } : {}),
      inherited,
    };
  return { id: p.id ?? '?', roles, kind: 'other', who: '?', inherited };
}

function permissionsPath(driveId: string, itemId: string): string {
  return `/drives/${encodeURIComponent(driveId)}/items/${encodeURIComponent(itemId)}/permissions`;
}

/**
 * Invites internal people to a file or folder (requireSignIn=true). Recipients are checked before
 * the item is even read, so a refused list makes no Graph call.
 */
export async function shareInternal(
  creds: TenantCreds,
  siteId: string,
  driveId: string,
  itemId: string,
  opts: {
    recipients: unknown;
    role?: ShareRole;
    sendInvitation?: boolean;
    message?: string | null;
  },
): Promise<{ name?: string; granted: PermissionSummary[]; recipients: string[]; role: ShareRole }> {
  const recipients = assertInternalRecipients(creds, opts.recipients);
  const role: ShareRole = opts.role ?? 'read';
  if (role !== 'read' && role !== 'write') throw new SafetyError('role must be read or write');
  const message = (opts.message ?? '').trim();
  // biome-ignore lint/suspicious/noControlCharactersInRegex: control character is intentional in this pattern
  if (message.length > 500 || /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(message))
    throw new SafetyError('message must be at most 500 characters');
  const item = await getItem(creds, siteId, driveId, itemId);
  const body: Record<string, unknown> = {
    recipients: recipients.map((email) => ({ email })),
    requireSignIn: true,
    sendInvitation: opts.sendInvitation === true,
    roles: [role],
  };
  if (message && opts.sendInvitation === true) body.message = message;
  const res = await graphJson<{ value?: GraphPermission[] }>(
    creds,
    `/drives/${encodeURIComponent(driveId)}/items/${encodeURIComponent(itemId)}/invite`,
    { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) },
  );
  return {
    name: item.name,
    granted: (res?.value ?? []).map(summarizePermission),
    recipients,
    role,
  };
}

export async function listPermissions(
  creds: TenantCreds,
  siteId: string,
  driveId: string,
  itemId: string,
): Promise<{ name?: string; permissions: PermissionSummary[] }> {
  const item = await getItem(creds, siteId, driveId, itemId);
  const data = await graphJson<{ value?: GraphPermission[] }>(
    creds,
    permissionsPath(driveId, itemId),
  );
  return { name: item.name, permissions: (data.value ?? []).map(summarizePermission) };
}

/**
 * Removes one direct user grant. The grant is read first and must be: not inherited, a single user
 * (not a link, group or application), not an owner, and that user's address internal and equal to
 * confirm_email. Anything else is left for a person in SharePoint.
 */
export async function removePermission(
  creds: TenantCreds,
  siteId: string,
  driveId: string,
  itemId: string,
  permissionId: string,
  confirmEmail: string,
): Promise<PermissionSummary> {
  const pid = (permissionId ?? '').trim();
  if (!pid || pid.length > 512)
    throw new SafetyError('permission_id is required (from sharepoint_list_permissions)');
  const confirm = (confirmEmail ?? '').trim().toLowerCase();
  if (!confirm) throw new SafetyError("confirm_email is required and must equal the grant's email");
  const off = internalSharingOffMessage(creds, 'Nothing was removed.');
  if (off) throw new SafetyError(off);
  await getItem(creds, siteId, driveId, itemId);
  const path = `${permissionsPath(driveId, itemId)}/${encodeURIComponent(pid)}`;
  const p = await graphJson<GraphPermission>(creds, path);
  const s = summarizePermission(p);
  if (s.inherited)
    throw new SafetyError(
      'this access is inherited from a parent folder or the site; change it there (a person in SharePoint)',
    );
  if (s.kind !== 'user')
    throw new SafetyError(
      `only direct grants to one person can be removed here; this is a ${s.kind} grant (a person in SharePoint can remove it)`,
    );
  if (s.roles.map((r) => r.toLowerCase()).includes('owner'))
    throw new SafetyError('owner access is never removed by this tool');
  const email = (s.email ?? '').toLowerCase();
  if (!email || !isInternalAddress(email, internalDomainsOf(creds))) {
    throw new SafetyError(
      'this grant is not to an internal address this server could have shared with; a person in SharePoint can remove it',
    );
  }
  if (email !== confirm)
    throw new SafetyError(`confirm_email mismatch: the grant is for '${s.email}'`);
  const res = await graphFetch(creds, path, { method: 'DELETE' });
  if (!res.ok && res.status !== 204) {
    const text = await res.text().catch(() => '');
    throw new Error(`Graph DELETE ${path} → HTTP ${res.status}: ${text.slice(0, 300)}`);
  }
  return s;
}
