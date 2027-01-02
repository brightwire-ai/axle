/**
 * Decide whether the signed Teams user on this turn may touch a team, a private
 * channel, or an organiser-scoped meeting. The app token can read every team;
 * this is the check that stops it from answering as if the asker could.
 */
import type { ActorAcl } from './actor-acl.js';
import { getChannel, listChannelMembers, listJoinedTeams, listTeams } from './graph.js';
import { SafetyError } from './policy.js';
import type { TenantCreds } from './tenants.js';

const TTL_MS = 5 * 60 * 1000;

export type TeamRef = { id: string; displayName?: string };

type Cached = { at: number; admin: boolean; teams: TeamRef[] };

const cache = new Map<string, Cached>();

export function clearActorAccessCache(): void {
  cache.clear();
}

export const NO_ACTOR =
  'This turn has no Microsoft user on it, so team posts and files stay closed.';
export const NOT_A_MEMBER =
  'This person is not a member of that team, so its posts and files stay closed.';
export const NOT_A_CHANNEL_MEMBER =
  'This person is not a member of that private channel, so its posts and files stay closed.';
export const ADMIN_ONLY = "Only an admin of this firm's Microsoft 365 can do that for every team.";
export const ORGANISER_ONLY = 'That meeting stays with its organiser, unless an admin asks.';
export const MEMBERSHIP_UNAVAILABLE =
  'Team membership could not be checked, so posts and files stay closed.';

function policyError(acl: ActorAcl): SafetyError | null {
  return acl.error
    ? new SafetyError(
        `Team access for this firm is closed: the access policy could not be read (${acl.error}).`,
      )
    : null;
}

async function load(creds: TenantCreds, actor: string, acl: ActorAcl): Promise<Cached> {
  const key = `${creds.slug}:${actor}`;
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < TTL_MS) return hit;
  if (acl.adminObjectIds.includes(actor)) {
    const entry = { at: Date.now(), admin: true, teams: [] };
    cache.set(key, entry);
    return entry;
  }
  let joined: TeamRef[];
  try {
    joined = (await listJoinedTeams(creds, actor))
      .filter((t) => t.id)
      .map((t) => ({ id: t.id as string, displayName: t.displayName }));
  } catch {
    throw new SafetyError(MEMBERSHIP_UNAVAILABLE);
  }
  const admin = acl.adminTeamIds.some((id) => joined.some((t) => t.id.toLowerCase() === id));
  const entry = { at: Date.now(), admin, teams: joined };
  cache.set(key, entry);
  return entry;
}

/** True when actor ACL is on and this turn's user is an adminObjectId or a member of an adminTeamId. */
export async function actorIsAdmin(creds: TenantCreds): Promise<boolean> {
  const acl = creds.actorAcl;
  if (!acl?.enabled || acl.error) return false;
  const actor = (creds.actor ?? '').trim().toLowerCase();
  if (!actor) return false;
  const access = await load(creds, actor, acl);
  return access.admin;
}

export async function listTeamsForActor(creds: TenantCreds): Promise<TeamRef[]> {
  const acl = creds.actorAcl;
  if (!acl?.enabled) {
    return (await listTeams(creds))
      .filter((t) => t.id)
      .map((t) => ({ id: t.id as string, displayName: t.displayName }));
  }
  const broken = policyError(acl);
  if (broken) throw broken;
  const actor = (creds.actor ?? '').trim().toLowerCase();
  if (!actor) throw new SafetyError(NO_ACTOR);
  const access = await load(creds, actor, acl);
  if (access.admin) {
    return (await listTeams(creds))
      .filter((t) => t.id)
      .map((t) => ({ id: t.id as string, displayName: t.displayName }));
  }
  return access.teams;
}

/**
 * Refuse the turn unless actor ACL is off, the user is an admin, or they belong
 * to the team (and the private/shared channel, when one is named). A call with
 * neither a team nor a user id is an organisation-wide action and needs an admin.
 * A user id and no team is an organiser-scoped meeting tool.
 */
export async function assertTurnAccess(
  creds: TenantCreds,
  a?: { team_id?: string; channel_id?: string; user_id?: string },
): Promise<void> {
  const acl = creds.actorAcl;
  if (!acl?.enabled) return;
  const broken = policyError(acl);
  if (broken) throw broken;
  const actor = (creds.actor ?? '').trim().toLowerCase();
  if (!actor) throw new SafetyError(NO_ACTOR);
  const access = await load(creds, actor, acl);
  if (access.admin) return;

  const teamId = (a?.team_id ?? '').trim();
  const userId = (a?.user_id ?? '').trim().toLowerCase();
  if (!teamId && !userId) throw new SafetyError(ADMIN_ONLY);
  if (!teamId) {
    if (userId !== actor) throw new SafetyError(ORGANISER_ONLY);
    return;
  }
  if (!access.teams.some((t) => t.id.toLowerCase() === teamId.toLowerCase())) {
    throw new SafetyError(NOT_A_MEMBER);
  }
  const channelId = (a?.channel_id ?? '').trim();
  if (!channelId) return;
  const channel = await getChannel(creds, { teamId, channelId });
  const kind = (channel.membershipType ?? 'standard').trim().toLowerCase();
  if (kind !== 'private' && kind !== 'shared') return;
  const members = await listChannelMembers(creds, { teamId, channelId });
  const mine = members.some((m) => (m.userId ?? '').toLowerCase() === actor);
  if (!mine) throw new SafetyError(NOT_A_CHANNEL_MEMBER);
}

/** Public source exception for selected read tools only. A tenant operator must
 * approve each exact channel for the entire tenant audience. Never opens private
 * or shared channels, membership lists, writes, team discovery or meetings. */
export async function approvedPublicChannelRead(
  creds: TenantCreds,
  a?: { team_id?: string; channel_id?: string },
): Promise<boolean> {
  const acl = creds.actorAcl;
  if (!acl?.enabled || acl.error || !a?.team_id || !a.channel_id) return false;
  if (
    !acl.openChannels?.some(
      // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
      (c) => c.team_id === a.team_id!.toLowerCase() && c.channel_id === a.channel_id,
    )
  )
    return false;
  // biome-ignore lint/suspicious/noImplicitAnyLet: inferred any is existing; annotating changes types
  let channel;
  try {
    channel = await getChannel(creds, {
      teamId: a.team_id,
      channelId: a.channel_id,
    });
  } catch {
    throw new SafetyError(
      'The approved public channel could not be verified; its posts stay closed.',
    );
  }
  return channel.id === a.channel_id && channel.membershipType === 'standard';
}
