/**
 * Site provisioning policy for sharepoint_create_site (team and communication sites).
 *
 * Off unless BOTH are true:
 *   - SHAREPOINT_SITE_CREATE_ENABLED=true (hub kill switch; default off, so file writes do not
 *     provision sites)
 *   - mcp.servers.sharepoint.tenantPolicy.<slug>.siteCreate === true
 *
 * The same policy file (not a secret) holds the name prefix, template allowlist, owner allowlist,
 * member allowlist, and the SharePoint hostname used only inside the Graph JSON body. A bad value
 * turns site creation off for that tenant and leaves document reads alone (same idea as
 * internalDomains). This module never deletes a site.
 */
import {
  assertMailNickname,
  DISPLAY_NAME_MAX,
  SafetyError,
  type SharePointSitePolicy,
} from './policy.js';

/** Same shape as actor-acl's Entra object id. Duplicated so this module does not import actor-acl. */
const PERSON_GUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Graph site kinds this server will create. `group` is the existing Unified-group team site. */
export type SiteKind = 'group' | 'communication' | 'sts';

export const SITE_KIND_ORDER: readonly SiteKind[] = ['group', 'communication', 'sts'];

/**
 * Caller template token → kind. `team` / `team-group` stay aliases of the group-backed team site
 * (not a Microsoft Teams teamify). `sts` is the non-group team site (Graph template `sts`).
 * `communication` / `sitepagepublishing` is a communication site.
 */
const TEMPLATE_KIND: Record<string, SiteKind> = {
  group: 'group',
  team: 'group',
  'team-group': 'group',
  communication: 'communication',
  sitepagepublishing: 'communication',
  sts: 'sts',
};

/** Graph beta `template` value for a non-group site. */
export function graphSiteTemplate(kind: SiteKind): 'sitepagepublishing' | 'sts' | null {
  if (kind === 'communication') return 'sitepagepublishing';
  if (kind === 'sts') return 'sts';
  return null;
}

export const MAX_SITE_OWNERS = 10;
export const MAX_SITE_MEMBERS = 20;

/** UPN local part matches the gateway principals guard (Entra-safe). */
const UPN_RE =
  /^[a-z0-9'._!#^~-]{1,64}@[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$/;
const PREFIX_RE = /^[a-z0-9]{1,32}$/;
const HOST_RE =
  /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*\.sharepoint\.com$/;

export type SiteProvisionFields = {
  siteCreate: boolean;
  siteNamePrefix: string;
  /** Normalized kinds. Empty when siteCreate is off and the key was omitted. */
  siteTemplates: SiteKind[];
  siteOwners: string[];
  siteMembers: string[];
  sharePointHost: string;
  siteProvisionError?: string;
};

export const SITE_PROVISION_OFF: SiteProvisionFields = {
  siteCreate: false,
  siteNamePrefix: '',
  siteTemplates: [],
  siteOwners: [],
  siteMembers: [],
  sharePointHost: '',
};

export function normalizeSiteTemplate(raw: string): SiteKind | null {
  return TEMPLATE_KIND[raw.trim().toLowerCase()] ?? null;
}

export function normalizeSiteTemplates(raw: readonly string[]): SiteKind[] {
  const out: SiteKind[] = [];
  for (const item of raw) {
    const kind = normalizeSiteTemplate(item);
    if (kind && !out.includes(kind)) out.push(kind);
  }
  return out;
}

/**
 * Read the site-provision keys of a tenant policy object. Never throws: a bad value yields
 * siteCreate false and siteProvisionError, and the other policy keys are untouched by the caller.
 */
export function readSiteProvision(obj: Record<string, unknown>): SiteProvisionFields {
  const out: SiteProvisionFields = {
    ...SITE_PROVISION_OFF,
    siteTemplates: [],
    siteOwners: [],
    siteMembers: [],
  };
  const errors: string[] = [];

  if (obj.siteCreate !== undefined && typeof obj.siteCreate !== 'boolean') {
    errors.push('siteCreate must be true or false');
  }
  const requested = obj.siteCreate === true;

  if (obj.siteNamePrefix !== undefined) {
    if (typeof obj.siteNamePrefix !== 'string') errors.push('siteNamePrefix must be a string');
    else {
      const prefix = obj.siteNamePrefix.trim().toLowerCase();
      if (prefix && !PREFIX_RE.test(prefix)) {
        errors.push(
          `siteNamePrefix must be [a-z0-9] only, at most 32 characters; got ${JSON.stringify(obj.siteNamePrefix)}`,
        );
      } else out.siteNamePrefix = prefix;
    }
  }

  if (obj.siteTemplates !== undefined) {
    const parsed = stringList(obj.siteTemplates, 'siteTemplates');
    if (parsed.error) errors.push(parsed.error);
    else {
      const kinds: SiteKind[] = [];
      for (const raw of parsed.values) {
        const kind = normalizeSiteTemplate(raw);
        if (!kind) {
          errors.push(
            `siteTemplates entry ${JSON.stringify(raw)} is not a site template (group, team, communication, sts)`,
          );
          break;
        }
        if (!kinds.includes(kind)) kinds.push(kind);
      }
      out.siteTemplates = kinds;
    }
  } else if (requested) {
    out.siteTemplates = ['group'];
  }

  const owners = peopleList(obj.siteOwners, 'siteOwners');
  if (owners.error) errors.push(owners.error);
  else out.siteOwners = owners.values;

  const members = peopleList(obj.siteMembers, 'siteMembers');
  if (members.error) errors.push(members.error);
  else out.siteMembers = members.values;

  if (obj.sharePointHost !== undefined) {
    if (typeof obj.sharePointHost !== 'string') errors.push('sharePointHost must be a hostname');
    else {
      const host = obj.sharePointHost.trim().toLowerCase().replace(/\.+$/, '');
      if (host && !HOST_RE.test(host)) {
        errors.push(
          `sharePointHost must be a hostname like contoso.sharepoint.com; got ${JSON.stringify(obj.sharePointHost)}`,
        );
      } else out.sharePointHost = host;
    }
  }

  if (requested && !errors.length) {
    if (!out.siteNamePrefix) errors.push('siteNamePrefix is required when siteCreate is true');
    if (out.siteOwners.length === 0)
      errors.push(
        'siteOwners must list at least one UPN or Entra object id when siteCreate is true',
      );
    if (out.siteTemplates.length === 0)
      errors.push('siteTemplates must list at least one template when siteCreate is true');
    if (out.siteTemplates.some((k) => k !== 'group') && !out.sharePointHost) {
      errors.push(
        'sharePointHost is required when siteTemplates includes communication or sts (hostname only, like contoso.sharepoint.com)',
      );
    }
  }

  if (errors.length > 0) {
    out.siteCreate = false;
    out.siteProvisionError = errors[0];
    return out;
  }
  out.siteCreate = requested;
  return out;
}

function stringList(v: unknown, field: string): { values: string[]; error?: string } {
  if (!Array.isArray(v) || v.some((x) => typeof x !== 'string')) {
    return { values: [], error: `${field} must be a list of strings` };
  }
  return { values: (v as string[]).map((s) => s.trim()).filter(Boolean) };
}

function peopleList(v: unknown, field: string): { values: string[]; error?: string } {
  if (v === undefined) return { values: [] };
  const list = stringList(v, field);
  if (list.error) return list;
  const out: string[] = [];
  for (const raw of list.values) {
    const person = normalizePerson(raw);
    if (!person)
      return {
        values: [],
        error: `${field} entry ${JSON.stringify(raw)} is not a UPN or an Entra object id`,
      };
    if (!out.includes(person)) out.push(person);
  }
  return { values: out };
}

/** Lower-case UPN or object id, or null when the value is neither. */
export function normalizePerson(raw: string): string | null {
  const s = raw.trim();
  if (!s) return null;
  if (PERSON_GUID_RE.test(s)) return s.toLowerCase();
  const upn = s.toLowerCase();
  return UPN_RE.test(upn) ? upn : null;
}

export type SiteProvisionAcl = SiteProvisionFields & { error?: string };

/**
 * Refusal before any Graph call. Null when the hub flag and the tenant opt-in both allow creation.
 * A policy-file failure or a bad site-provision value is reported ahead of the generic opt-in line
 * once the hub flag is on, so the operator sees the key to fix.
 */
export function siteCreateGateMessage(
  envEnabled: boolean,
  acl: SiteProvisionAcl,
  slug: string,
): string | null {
  if (!envEnabled) {
    return 'Site creation is disabled hub-wide (SHAREPOINT_SITE_CREATE_ENABLED is not true); refusing create_site without calling Graph.';
  }
  if (acl.error) {
    return `Site creation is off for tenant '${slug}': the tenant policy failed closed (${acl.error}).`;
  }
  if (acl.siteProvisionError) {
    return `Site creation is off for tenant '${slug}': ${acl.siteProvisionError} (mcp.servers.sharepoint.tenantPolicy.${slug}).`;
  }
  if (acl.siteCreate !== true) {
    return `Site creation is not enabled for tenant '${slug}' (mcp.servers.sharepoint.tenantPolicy.${slug}.siteCreate is not true); refusing create_site without calling Graph.`;
  }
  return null;
}

export type ValidatedProvisionedSite = {
  displayName: string;
  name: string;
  description?: string;
  /** Primary owner (UPN or object id), first of `owners`. */
  owner: string;
  /** Every owner, primary first, de-duplicated, already allowlisted. */
  owners: string[];
  /** Members who are not also owners. */
  members: string[];
  visibility: 'Private' | 'Public';
  template: SiteKind;
  /** Set for communication and sts; the hostname only, never fetched. */
  sharePointHost?: string;
};

/**
 * Validate sharepoint_create_site once the gate has allowed it. Refuses (no Graph) unless confirm
 * is true, the URL leaf already starts with the tenant prefix, the template is on both allowlists,
 * and every owner and member is on the tenant allowlist. Does not rewrite the name.
 */
export function validateSiteProvisionArgs(
  args: {
    display_name?: string;
    name?: string;
    description?: string;
    owner?: string;
    owners?: string[];
    members?: string[];
    visibility?: string;
    template?: string;
    confirm?: boolean;
  },
  hub: Pick<SharePointSitePolicy, 'siteNamePrefix' | 'siteTemplates'>,
  acl: SiteProvisionFields,
): ValidatedProvisionedSite {
  if (args.confirm !== true) {
    throw new SafetyError(
      'confirm must be true: a person has to agree before a site is created; refusing without calling Graph',
    );
  }

  const displayName = (args.display_name ?? '').trim();
  if (!displayName) throw new SafetyError('display_name is required to create a site');
  if (displayName.length > DISPLAY_NAME_MAX) {
    throw new SafetyError(`display_name exceeds ${DISPLAY_NAME_MAX} characters`);
  }

  const name = assertMailNickname(args.name ?? '', 'name');
  const prefix = acl.siteNamePrefix;
  if (!prefix) {
    throw new SafetyError(
      'siteNamePrefix is required in the tenant policy before a site can be created',
    );
  }
  if (!name.startsWith(prefix)) {
    throw new SafetyError(
      `name must start with the tenant siteNamePrefix '${prefix}' (the name is not rewritten); got '${name}'`,
    );
  }
  const hubPrefix = (hub.siteNamePrefix ?? '').trim().toLowerCase();
  if (hubPrefix && !name.startsWith(hubPrefix)) {
    throw new SafetyError(
      `name must start with SHAREPOINT_SITE_NAME_PREFIX '${hubPrefix}' (the name is not rewritten); got '${name}'`,
    );
  }

  const requestedRaw = (args.template ?? 'group').trim().toLowerCase();
  const requested = normalizeSiteTemplate(requestedRaw);
  if (!requested) {
    throw new SafetyError(
      `template '${requestedRaw}' is not a site template (group, team, team-group, communication, sts)`,
    );
  }
  if (!acl.siteTemplates.includes(requested)) {
    throw new SafetyError(
      `template '${requested}' is not in this tenant's siteTemplates (${acl.siteTemplates.join(', ') || 'none'})`,
    );
  }
  const hubKinds = normalizeSiteTemplates(hub.siteTemplates);
  if (!hubKinds.includes(requested)) {
    throw new SafetyError(
      `template '${requested}' is not enabled hub-wide (SHAREPOINT_SITE_TEMPLATES is ${hub.siteTemplates.join(', ') || 'group'})`,
    );
  }

  const visibilityRaw = (args.visibility ?? 'Private').trim();
  const visibility =
    visibilityRaw.toLowerCase() === 'public'
      ? 'Public'
      : visibilityRaw.toLowerCase() === 'private'
        ? 'Private'
        : visibilityRaw;
  if (visibility !== 'Private' && visibility !== 'Public') {
    throw new SafetyError(
      `visibility '${visibilityRaw}' not allowed (use Private|Public; default Private)`,
    );
  }

  const ownerInputs = [args.owner ?? '', ...(args.owners ?? [])];
  const owners: string[] = [];
  for (const raw of ownerInputs) {
    if (!String(raw).trim()) continue;
    owners.push(assertOnAllowlist(String(raw), acl.siteOwners, 'owner', 'siteOwners'));
  }
  const dedupedOwners = dedupe(owners);
  if (dedupedOwners.length === 0) {
    throw new SafetyError("owner is required and must be on this tenant's siteOwners allowlist");
  }
  if (dedupedOwners.length > MAX_SITE_OWNERS) {
    throw new SafetyError(`at most ${MAX_SITE_OWNERS} owners can be set on one site`);
  }

  const members: string[] = [];
  for (const raw of args.members ?? []) {
    if (!String(raw).trim()) continue;
    const person = assertOnAllowlist(String(raw), acl.siteMembers, 'member', 'siteMembers');
    if (!dedupedOwners.includes(person)) members.push(person);
  }
  const dedupedMembers = dedupe(members);
  if (dedupedMembers.length > MAX_SITE_MEMBERS) {
    throw new SafetyError(`at most ${MAX_SITE_MEMBERS} members can be set on one site`);
  }

  let sharePointHost: string | undefined;
  if (requested !== 'group') {
    if (!acl.sharePointHost) {
      throw new SafetyError(
        'sharePointHost is required in the tenant policy for a communication or sts site (hostname only, like contoso.sharepoint.com)',
      );
    }
    if (dedupedOwners[0] && !dedupedOwners[0].includes('@')) {
      throw new SafetyError(
        'the primary owner of a communication or sts site must be a UPN on siteOwners (Graph ownerIdentityToResolve takes an email)',
      );
    }
    sharePointHost = acl.sharePointHost;
  }

  const description =
    args.description != null && String(args.description).trim() !== ''
      ? String(args.description)
      : undefined;

  return {
    displayName,
    name,
    description,
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    owner: dedupedOwners[0]!,
    owners: dedupedOwners,
    members: dedupedMembers,
    visibility,
    template: requested,
    sharePointHost,
  };
}

function assertOnAllowlist(
  raw: string,
  allow: readonly string[],
  role: string,
  key: string,
): string {
  const person = normalizePerson(raw);
  if (!person) {
    throw new SafetyError(`${role} ${JSON.stringify(raw)} is not a UPN or an Entra object id`);
  }
  if (!allow.includes(person)) {
    throw new SafetyError(
      `${role} '${person}' is not on this tenant's ${key} allowlist; refusing without calling Graph`,
    );
  }
  return person;
}

function dedupe(values: string[]): string[] {
  const out: string[] = [];
  for (const v of values) if (!out.includes(v)) out.push(v);
  return out;
}

/** whoami / status line. Does not include secrets. */
export function describeSiteCreate(
  envEnabled: boolean,
  acl: SiteProvisionAcl,
  slug: string,
): string {
  const gate = siteCreateGateMessage(envEnabled, acl, slug);
  if (gate) return `denied (${gate})`;
  const owners = acl.siteOwners.length ? acl.siteOwners.join(', ') : '(none)';
  const members = acl.siteMembers.length
    ? acl.siteMembers.join(', ')
    : '(none — members cannot be added)';
  const host = acl.sharePointHost || '(none)';
  return `allowed (prefix ${acl.siteNamePrefix}, templates ${acl.siteTemplates.join(', ')}, owners ${owners}, members ${members}, host ${host})`;
}
