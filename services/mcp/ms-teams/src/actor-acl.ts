/**
 * Per-tenant Teams/SharePoint actor policy (hub ConfigMap mcp.servers.<name>.tenantPolicy.<slug>).
 *
 * Read at request time from MCP_TENANT_POLICY_DIR/<slug>.json. No directory, or no file for
 * this tenant: actor checks stay off and the app token's existing reach is unchanged.
 * A file that cannot be parsed fails closed (enabled, with error set) so a typo cannot
 * leave every library open.
 *
 *   { "actorAcl": true,
 *     "adminObjectIds": ["<entra-oid>"],
 *     "adminTeamIds": ["<team-id>"] }
 *
 * Admins (an object id in adminObjectIds, or a member of a team in adminTeamIds) may read
 * every team the app can read. Everyone else may read a team they belong to, and a private
 * or shared channel only when they are on that channel.
 *
 * hubAgent is accepted so a policy file that names the hub agent does not fail closed.
 * Teams has no hub-agent action. Every Teams tool refuses that actor.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

export const ACTOR_GUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const KEYS = ['actorAcl', 'adminObjectIds', 'adminTeamIds', 'openChannels', 'hubAgent'] as const;
const MAX_POLICY_BYTES = 64 * 1024;

export type ActorAcl = {
  enabled: boolean;
  adminObjectIds: string[];
  adminTeamIds: string[];
  /** Explicitly approved full-audience standard channels, read tools only. */
  openChannels?: Array<{ team_id: string; channel_id: string }>;
  /** Set when the file could not be read; callers refuse content. */
  error?: string;
};

export const ACL_OFF: ActorAcl = {
  enabled: false,
  adminObjectIds: [],
  adminTeamIds: [],
};

export function parseActorAcl(raw: unknown): ActorAcl {
  if (raw == null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('tenant policy must be a JSON object');
  }
  const obj = raw as Record<string, unknown>;
  const unknown = Object.keys(obj)
    .filter((k) => !(KEYS as readonly string[]).includes(k))
    .sort();
  if (unknown.length > 0) {
    throw new Error(`unknown key(s) ${unknown.join(', ')} (known: ${KEYS.join(', ')})`);
  }
  if (obj.actorAcl !== undefined && typeof obj.actorAcl !== 'boolean') {
    throw new Error('actorAcl must be true or false');
  }
  // hubAgent is accepted and ignored. Teams has no hub-agent action, so a bad value
  // must not fail the rest of this file closed.
  const openChannels = channelList(obj.openChannels);
  if (openChannels.length && obj.actorAcl !== true)
    throw new Error('openChannels requires actorAcl=true');
  return {
    openChannels,
    enabled: obj.actorAcl === true,
    adminObjectIds: guidList(obj.adminObjectIds, 'adminObjectIds'),
    adminTeamIds: guidList(obj.adminTeamIds, 'adminTeamIds'),
  };
}

function channelList(value: unknown): Array<{ team_id: string; channel_id: string }> {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > 40)
    throw new Error('openChannels must be a list of at most 40 exact channel pairs');
  const result: Array<{ team_id: string; channel_id: string }> = [];
  const seen = new Set<string>();
  for (const pair of value) {
    if (
      !pair ||
      typeof pair !== 'object' ||
      Array.isArray(pair) ||
      Object.keys(pair).some((k) => !['team_id', 'channel_id'].includes(k)) ||
      typeof pair.team_id !== 'string' ||
      !ACTOR_GUID_RE.test(pair.team_id) ||
      typeof pair.channel_id !== 'string' ||
      !/^19:[^\s/]+@thread\.(tacv2|skype)$/.test(pair.channel_id)
    )
      throw new Error('invalid openChannels entry');
    const entry = {
      team_id: pair.team_id.toLowerCase(),
      channel_id: pair.channel_id,
    };
    const key = `${entry.team_id}/${entry.channel_id}`;
    if (seen.has(key)) throw new Error('duplicate openChannels entry');
    seen.add(key);
    result.push(entry);
  }
  return result;
}

function guidList(v: unknown, field: string): string[] {
  if (v === undefined) return [];
  if (!Array.isArray(v) || v.some((x) => typeof x !== 'string')) {
    throw new Error(`${field} must be a list of strings`);
  }
  const out: string[] = [];
  for (const raw of v as string[]) {
    const s = raw.trim().toLowerCase();
    if (!s) continue;
    if (!ACTOR_GUID_RE.test(s))
      throw new Error(`${field} entry ${JSON.stringify(raw)} is not an Entra object id`);
    if (!out.includes(s)) out.push(s);
  }
  return out;
}

/** Load one tenant's actor policy. Missing file = off. Unreadable file = fail closed. */
export function loadActorAcl(dir: string | undefined, slug: string): ActorAcl {
  const root = (dir ?? '').trim();
  if (!root || !/^[a-z][a-z0-9-]{1,22}$/.test(slug)) return ACL_OFF;
  let text: string;
  try {
    text = readFileSync(join(root, `${slug}.json`), 'utf8');
  } catch (e) {
    const err = e as NodeJS.ErrnoException;
    if (err?.code === 'ENOENT') return ACL_OFF;
    return {
      enabled: true,
      adminObjectIds: [],
      adminTeamIds: [],
      error: err instanceof Error ? err.message : String(e),
    };
  }
  if (text.length > MAX_POLICY_BYTES) {
    return {
      enabled: true,
      adminObjectIds: [],
      adminTeamIds: [],
      error: 'tenant policy is too large',
    };
  }
  try {
    return parseActorAcl(JSON.parse(text));
  } catch (e) {
    return {
      enabled: true,
      adminObjectIds: [],
      adminTeamIds: [],
      error: e instanceof Error ? e.message : String(e),
    };
  }
}
