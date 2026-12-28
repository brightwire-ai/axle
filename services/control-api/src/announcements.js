// Axle channel announcements (Hub Agent plan HA10, Casey 2026-10-19). A hub admin, the Hub Admin Assistant
// (through Axle MCP tenants_announce) or a hub agent holding `announcements:post` posts one plain-text
// announcement to a spoke's "Axle" Microsoft Teams channel. The text is posted verbatim by the spoke's own bot:
// Microsoft lets an app post to a channel only as the installed bot, and the hub has no account in the
// customer's Microsoft 365. Transport is the hub-notice directive (HA08): spoke sidecar -> gateway `send` RPC,
// a new root post in the channel. The channel is gateway.channels.msteams.hubNotices.target in the spoke's fleet
// values, read whatever hubNotices.enabled says: `enabled` gates only the automatic after-request notes (off,
// Casey 2026-10-18). Every announcement is audited (tenant.announcement) with its sender and text.

import { parse as parseFullYaml } from 'yaml';
import { actorOf } from './auth.js';
import { SLUG_RE } from './config.js';
import {
  HUB_NOTICE_LIMITS,
  HUB_NOTICE_TARGET_RE,
  validateHubAgentPostParams,
  validateHubNoticeParams,
} from './directives.js';
import { HttpError } from './http.js';

export const ANNOUNCEMENT_PREFIX = 'Brightwire: ';
export const ANNOUNCEMENT_REASON = 'Axle channel announcement';
export const ANNOUNCEMENT_LIMITS = Object.freeze({
  maxMessage: HUB_NOTICE_LIMITS.maxMessage - ANNOUNCEMENT_PREFIX.length,
  perDay: 10,
});
const DAY_MS = 24 * 60 * 60 * 1000;

/** The spoke's Axle Teams channel target (hubNotices.target), whatever hubNotices.enabled says; null if absent. */
export function axleChannelFromSpokeValues(doc) {
  const hn = doc?.gateway?.channels?.msteams?.hubNotices;
  if (!hn || typeof hn !== 'object') return null;
  const target = typeof hn.target === 'string' ? hn.target.trim() : '';
  if (!target || target.length > HUB_NOTICE_LIMITS.maxTarget || !HUB_NOTICE_TARGET_RE.test(target))
    return null;
  return target;
}

/**
 * Where a spoke's announcements go (phase 2, Mattermost spokes): the Teams Axle channel when one is recorded,
 * else the Hub Agent channel on the spoke Mattermost when gateway.channels.mattermost and its hubAgent are on
 * (team and channel from hubAgent.team / hubAgent.channel, empty = the sidecar's Hub Agent defaults). Null if neither.
 */
export function announcementDestinationFromSpokeValues(doc) {
  const target = axleChannelFromSpokeValues(doc);
  if (target) return { channel: 'msteams', target };
  const mm = doc?.gateway?.channels?.mattermost;
  if (mm && mm.enabled === true && mm.hubAgent && mm.hubAgent.enabled === true) {
    const team = typeof mm.hubAgent.team === 'string' ? mm.hubAgent.team.trim() : '';
    const channel = typeof mm.hubAgent.channel === 'string' ? mm.hubAgent.channel.trim() : '';
    return {
      channel: 'mattermost',
      ...(team ? { team } : {}),
      ...(channel ? { mattermostChannel: channel } : {}),
    };
  }
  return null;
}

/** announcementDestination(slug) from fleet spokes/<slug>/values.yaml. A missing file or repo has none. */
export function announcementDestinationLoader({
  github = null,
  repo = '',
  base = 'main',
  spokesPath = 'spokes',
  parse = parseFullYaml,
} = {}) {
  return async (slug) => {
    if (!github || !repo || !SLUG_RE.test(slug || '')) return null;
    const file = await github.getFile(repo, `${spokesPath}/${slug}/values.yaml`, base);
    if (!file?.text) return null;
    return announcementDestinationFromSpokeValues(parse(file.text));
  };
}

/** Body `{message}`: plain text, line breaks kept, other control characters dropped, 1..maxMessage chars. */
export function validateAnnouncementInput(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body))
    throw new HttpError(400, 'body must be an object');
  const raw = typeof body.message === 'string' ? body.message : '';
  const message = raw
    .replace(/\r\n?/g, '\n')
    // biome-ignore lint/suspicious/noControlCharactersInRegex: control character is intentional in this pattern
    .replace(/[\u0000-\u0009\u000b-\u001f\u007f]+/g, ' ')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  if (!message) throw new HttpError(400, 'message is required');
  if (message.length > ANNOUNCEMENT_LIMITS.maxMessage) {
    throw new HttpError(400, `message is too long (max ${ANNOUNCEMENT_LIMITS.maxMessage} chars)`);
  }
  return { message };
}

/** Who may announce: a hub-realm hub-admin, the hub token, or a hub agent with announcements:post. */
export function requireAnnouncer(principal) {
  if (principal?.kind === 'hub') return;
  if (principal?.kind === 'human') {
    if (principal.role === 'hub-admin' && principal.binding === 'hub') return;
    throw new HttpError(403, 'only a hub admin may post announcements');
  }
  if (principal?.kind === 'hub-agent') {
    if (Array.isArray(principal.scopes) && principal.scopes.includes('announcements:post')) return;
    throw new HttpError(403, 'scope announcements:post required');
  }
  throw new HttpError(403, 'announcements are posted from the hub only');
}

const ANNOUNCEMENT_TYPES = Object.freeze(['hub-notice', 'hub-agent-post']);

function isAnnouncement(d) {
  return (
    d &&
    ANNOUNCEMENT_TYPES.includes(d.type) &&
    typeof d.reason === 'string' &&
    d.reason.startsWith(ANNOUNCEMENT_REASON)
  );
}

function targetOf(d) {
  if (d.type === 'hub-agent-post')
    return `mattermost:${d.params?.team || '(hub agent team)'}/${d.params?.channel || '(hub agent channel)'}`;
  return d.params?.target ?? null;
}

/** The public shape of an announcement directive. */
function view(d) {
  const result = d.result && typeof d.result === 'object' ? d.result : null;
  return {
    id: d.id,
    slug: d.slug,
    status: d.status,
    requester: d.requester,
    channel: d.type === 'hub-agent-post' ? 'mattermost' : 'msteams',
    target: targetOf(d),
    message: d.params?.message ?? null,
    posted: result ? result.posted === true : null,
    messageId: result?.messageId ?? null,
    error: result?.error ?? null,
    createdAt: d.createdAt ?? null,
    completedAt: d.completedAt ?? null,
  };
}

export class Announcements {
  constructor({
    directives,
    audit,
    tenants,
    destination,
    hubSlug = 'hub',
    now = () => Date.now(),
    perDay = ANNOUNCEMENT_LIMITS.perDay,
  } = {}) {
    this.directives = directives;
    this.audit = audit;
    this.tenants = tenants;
    this.destination = destination;
    this.hubSlug = hubSlug;
    this.now = now;
    this.perDay = perDay;
  }

  async post(principal, slug, body) {
    requireAnnouncer(principal);
    if (!SLUG_RE.test(slug || '') || slug === this.hubSlug)
      throw new HttpError(400, 'announcements go to a spoke');
    await this.tenants.mustExist(slug);
    const { message } = validateAnnouncementInput(body);
    const dest = typeof this.destination === 'function' ? await this.destination(slug) : null;
    if (!dest) {
      throw new HttpError(
        409,
        `spoke ${slug} has no Axle channel: neither a Teams target (gateway.channels.msteams.hubNotices.target) nor a Mattermost Hub Agent (gateway.channels.mattermost.hubAgent) in its fleet values`,
      );
    }
    const since = this.now() - DAY_MS;
    const recent = (
      await this.directives.list(slug, { limit: 200, types: [...ANNOUNCEMENT_TYPES] })
    ).filter((d) => isAnnouncement(d) && new Date(d.createdAt).getTime() >= since);
    if (recent.length >= this.perDay) {
      throw new HttpError(
        429,
        `spoke ${slug} already had ${recent.length} announcements in the last 24 hours (limit ${this.perDay})`,
      );
    }
    const actor = actorOf(principal);
    const text = `${ANNOUNCEMENT_PREFIX}${message}`;
    const reason = `${ANNOUNCEMENT_REASON} by ${actor}`;
    const d =
      dest.channel === 'msteams'
        ? await this.directives.create(
            slug,
            {
              type: 'hub-notice',
              reason,
              ticket: '',
              params: validateHubNoticeParams({
                channel: 'msteams',
                target: dest.target,
                message: text,
              }),
            },
            principal,
          )
        : await this.directives.create(
            slug,
            {
              type: 'hub-agent-post',
              reason,
              ticket: '',
              params: validateHubAgentPostParams({
                team: dest.team,
                channel: dest.mattermostChannel,
                message: text,
              }),
            },
            principal,
          );
    await this.audit.append({
      slug,
      event: 'tenant.announcement',
      actor,
      subject: d.id,
      data: { channel: dest.channel, target: targetOf(d), message: text },
    });
    return view(d);
  }

  async get(principal, slug, id) {
    requireAnnouncer(principal);
    if (!SLUG_RE.test(slug || '')) throw new HttpError(400, 'bad slug');
    const d = await this.directives.get(slug, id);
    if (!isAnnouncement(d)) throw new HttpError(404, 'announcement not found');
    return view(d);
  }

  async list(principal, slug, { limit = 20 } = {}) {
    requireAnnouncer(principal);
    if (!SLUG_RE.test(slug || '')) throw new HttpError(400, 'bad slug');
    const rows = await this.directives.list(slug, {
      limit: Math.min(Math.max(Number(limit) || 20, 1), 100) * 3,
      types: [...ANNOUNCEMENT_TYPES],
    });
    return rows
      .filter(isAnnouncement)
      .slice(0, Math.min(Math.max(Number(limit) || 20, 1), 100))
      .map(view);
  }
}
