/**
 * Sites a Teams user may read: the root site of each team they belong to, plus the
 * file site of a private or shared channel they are on. Admins (object id or admin
 * team) may read every site the app can read. OneDrive is the owner's, or an admin's.
 */
import type { ActorAcl } from './actor-acl.js';
import { type GraphDrive, type GraphSite, graphJson, isPersonalDrive } from './graph.js';
import { SafetyError } from './policy.js';
import type { TenantCreds } from './tenants.js';

const TTL_MS = 5 * 60 * 1000;
const MAX_TEAMS = 40;
const MAX_PRIVATE_CHANNELS = 15;

type SiteRef = { id: string; webUrl: string };
type Cached = { at: number; admin: boolean; index?: boolean; sites: SiteRef[] };

const cache = new Map<string, Cached>();

export function clearSharePointActorCache(): void {
  cache.clear();
}

export function normalizeSiteUrl(raw: string | null | undefined): string {
  const text = (raw ?? '').trim();
  if (!text) return '';
  try {
    const u = new URL(text);
    return `${u.hostname}${u.pathname}`.toLowerCase().replace(/\/+$/, '');
  } catch {
    return text
      .toLowerCase()
      .replace(/^https?:\/\//, '')
      .replace(/\/+$/, '');
  }
}

export function siteMatches(
  sites: SiteRef[],
  site: { id?: string | null; webUrl?: string | null },
): boolean {
  const id = (site.id ?? '').trim().toLowerCase();
  const url = normalizeSiteUrl(site.webUrl);
  return sites.some((s) => {
    if (id && s.id && s.id.toLowerCase() === id) return true;
    const su = normalizeSiteUrl(s.webUrl);
    if (!url || !su) return false;
    return url === su || url.startsWith(`${su}/`) || su.startsWith(`${url}/`);
  });
}

async function load(creds: TenantCreds, actor: string, acl: ActorAcl): Promise<Cached> {
  const key = `${creds.slug}:${actor}`;
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < TTL_MS) return hit;
  if (acl.adminObjectIds.includes(actor)) {
    const entry = { at: Date.now(), admin: true, sites: [] };
    cache.set(key, entry);
    return entry;
  }
  let teams: Array<{ id?: string }> = [];
  try {
    const data = await graphJson<{ value?: Array<{ id?: string }> }>(
      creds,
      `/users/${encodeURIComponent(actor)}/joinedTeams?$select=id`,
    );
    teams = data.value ?? [];
  } catch {
    throw new SafetyError('Team membership could not be checked, so files stay closed.');
  }
  if (acl.adminTeamIds.some((id) => teams.some((t) => (t.id ?? '').toLowerCase() === id))) {
    const entry = { at: Date.now(), admin: true, sites: [] };
    cache.set(key, entry);
    return entry;
  }
  const sites: SiteRef[] = [];
  let privateSeen = 0;
  for (const team of teams.slice(0, MAX_TEAMS)) {
    const teamId = (team.id ?? '').trim();
    if (!teamId) continue;
    try {
      const root = await graphJson<GraphSite>(
        creds,
        `/groups/${encodeURIComponent(teamId)}/sites/root?$select=id,webUrl`,
      );
      if (root?.id || root?.webUrl) sites.push({ id: root.id ?? '', webUrl: root.webUrl ?? '' });
    } catch {
      /* a team with no SharePoint site */
    }
    if (privateSeen >= MAX_PRIVATE_CHANNELS) continue;
    let channels: Array<{ id?: string; membershipType?: string }> = [];
    try {
      const listed = await graphJson<{ value?: Array<{ id?: string; membershipType?: string }> }>(
        creds,
        `/teams/${encodeURIComponent(teamId)}/channels?$select=id,membershipType`,
      );
      channels = listed.value ?? [];
    } catch {
      continue;
    }
    for (const channel of channels) {
      if (privateSeen >= MAX_PRIVATE_CHANNELS) break;
      const kind = (channel.membershipType ?? '').toLowerCase();
      if (kind !== 'private' && kind !== 'shared') continue;
      const channelId = (channel.id ?? '').trim();
      if (!channelId) continue;
      privateSeen += 1;
      try {
        const members = await graphJson<{ value?: Array<{ userId?: string }> }>(
          creds,
          `/teams/${encodeURIComponent(teamId)}/channels/${encodeURIComponent(channelId)}/members?$select=userId`,
        );
        const mine = (members.value ?? []).some((m) => (m.userId ?? '').toLowerCase() === actor);
        if (!mine) continue;
        const folder = await graphJson<{ sharepointIds?: { siteUrl?: string }; webUrl?: string }>(
          creds,
          `/teams/${encodeURIComponent(teamId)}/channels/${encodeURIComponent(channelId)}/filesFolder`,
        );
        const webUrl = folder.sharepointIds?.siteUrl || folder.webUrl || '';
        if (webUrl) sites.push({ id: '', webUrl });
      } catch {
        /* channel files stay closed when membership cannot be read */
      }
    }
  }
  const entry = { at: Date.now(), admin: false, sites };
  cache.set(key, entry);
  return entry;
}

export async function actorAccess(creds: TenantCreds): Promise<Cached | null> {
  const acl = creds.actorAcl;
  if (!acl?.enabled) return null;
  if (acl.error) {
    throw new SafetyError(
      `File access for this firm is closed: the access policy could not be read (${acl.error}).`,
    );
  }
  const open = (acl.openSites ?? []).map((webUrl) => ({ id: '', webUrl }));
  const actor = (creds.actor ?? '').trim().toLowerCase();
  if (!actor) {
    // The RAG connector: every site the app can read (indexAllSites); personal OneDrive stays closed below.
    if (creds.purpose === 'index' && acl.indexAllSites)
      return { at: Date.now(), admin: false, index: true, sites: [] };
    // Scheduled work: only the sites the firm opened to everyone (actor-acl.ts openSites).
    if (open.length > 0) return { at: Date.now(), admin: false, sites: open };
    throw new SafetyError('This turn has no Microsoft user on it, so files stay closed.');
  }
  const entry = await load(creds, actor, acl);
  return open.length > 0 && !entry.admin ? { ...entry, sites: [...entry.sites, ...open] } : entry;
}

export async function enforceActorSite(
  creds: TenantCreds,
  site: { id?: string | null; webUrl?: string | null },
  drive?: GraphDrive,
): Promise<void> {
  const access = await actorAccess(creds);
  if (!access) return;
  if (access.admin) return;
  if (access.index) {
    if (drive && isPersonalDrive(drive))
      throw new SafetyError('Personal OneDrive is not indexed, so it stays closed.');
    return;
  }
  if (drive && isPersonalDrive(drive)) {
    const owner = (drive.owner?.user?.id ?? '').trim().toLowerCase();
    const actor = (creds.actor ?? '').trim().toLowerCase();
    if (owner && owner === actor) return;
    throw new SafetyError('This OneDrive belongs to someone else, so it stays closed.');
  }
  if (!siteMatches(access.sites, site)) {
    throw new SafetyError(
      'This person is not a member of the team that owns this library, so it stays closed.',
    );
  }
}
