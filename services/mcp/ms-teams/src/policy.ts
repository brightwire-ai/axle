/**
 * Policy gates for mcp-ms-teams: writes flag, quotas, message/transcript caps,
 * message page-follow cap, owner-required, visibility allowlist, pinned app id,
 * channel owner adds.
 *
 * Pure helpers are unit-tested without Graph network calls.
 */

export class SafetyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SafetyError';
  }
}

export type TeamsPolicy = {
  writesEnabled: boolean;
  maxTeamCreatesPerDay: number;
  maxChannelCreatesPerDay: number;
  teamVisibility: string[];
  pinnedAppId: string;
  requireOwnerOnCreate: boolean;
  maxMessagesPage: number;
  /** Pages one teams_list_messages call may read (TEAMS_MAX_MESSAGE_PAGES). */
  maxMessagePages: number;
  maxTranscriptBytes: number;
  /** Most bytes teams_read_attachment downloads (TEAMS_MAX_ATTACHMENT_BYTES; matches sharepoint_get_doc's MAX_DOWNLOAD_BYTES). */
  maxAttachmentBytes: number;
  /** Most characters teams_read_attachment returns (TEAMS_MAX_ATTACHMENT_CHARS; matches sharepoint_get_doc's 100 000). */
  maxAttachmentChars: number;
  /** teams_add_channel_member may add an owner (TEAMS_CHANNEL_OWNER_ADDS_ENABLED; default off). */
  channelOwnerAddsEnabled: boolean;
};

export function loadTeamsPolicy(env: NodeJS.ProcessEnv = process.env): TeamsPolicy {
  const visibilityRaw = (env.TEAMS_TEAM_VISIBILITY ?? 'Private,Public').trim();
  const teamVisibility = visibilityRaw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .map((s) => {
      const lower = s.toLowerCase();
      if (lower === 'private') return 'Private';
      if (lower === 'public') return 'Public';
      return s;
    });

  return {
    writesEnabled: env.TEAMS_WRITES_ENABLED === 'true',
    maxTeamCreatesPerDay: parsePositiveInt(env.TEAMS_MAX_TEAM_CREATES_PER_DAY, 5),
    maxChannelCreatesPerDay: parsePositiveInt(env.TEAMS_MAX_CHANNEL_CREATES_PER_DAY, 20),
    teamVisibility: teamVisibility.length > 0 ? teamVisibility : ['Private', 'Public'],
    pinnedAppId: (env.TEAMS_PINNED_APP_ID ?? '').trim(),
    requireOwnerOnCreate: env.TEAMS_REQUIRE_OWNER_ON_CREATE !== 'false',
    maxMessagesPage: parsePositiveInt(env.TEAMS_MAX_MESSAGES_PAGE, 50),
    maxMessagePages: parsePositiveInt(env.TEAMS_MAX_MESSAGE_PAGES, 5),
    maxTranscriptBytes: parsePositiveInt(env.TEAMS_MAX_TRANSCRIPT_BYTES, 2_097_152),
    maxAttachmentBytes: parsePositiveInt(env.TEAMS_MAX_ATTACHMENT_BYTES, 5_242_880),
    maxAttachmentChars: parsePositiveInt(env.TEAMS_MAX_ATTACHMENT_CHARS, 100_000),
    channelOwnerAddsEnabled: env.TEAMS_CHANNEL_OWNER_ADDS_ENABLED === 'true',
  };
}

function parsePositiveInt(raw: string | undefined, fallback: number): number {
  if (raw == null || raw === '') return fallback;
  const n = parseInt(raw, 10);
  if (!Number.isFinite(n) || n < 1) return fallback;
  return n;
}

/**
 * Pure write-gate helper. Returns error message or null if allowed.
 * Does not call Graph.
 */
export function writesGateMessage(writesEnabled: boolean, action: string): string | null {
  if (!writesEnabled) {
    return `Teams writes disabled (TEAMS_WRITES_ENABLED!=true); refusing ${action} without calling Graph`;
  }
  return null;
}

/** UTC day key YYYY-MM-DD for quota buckets. */
export function utcDayKey(d: Date = new Date()): string {
  return d.toISOString().slice(0, 10);
}

/**
 * In-memory per-slug daily counters. Process-local (fine for single-replica P1;
 * multi-replica would need shared store later).
 */
export class DailyQuotaTracker {
  private counts = new Map<string, number>();

  private key(slug: string, kind: string, day: string): string {
    return `${slug}::${kind}::${day}`;
  }

  get(slug: string, kind: string, day: string = utcDayKey()): number {
    return this.counts.get(this.key(slug, kind, day)) ?? 0;
  }

  /**
   * Atomically check-and-increment. Throws SafetyError if at/over limit.
   * Returns new count after increment.
   */
  consume(slug: string, kind: string, limit: number, day: string = utcDayKey()): number {
    if (limit < 1) {
      throw new SafetyError(`Quota limit for ${kind} is disabled/invalid (${limit})`);
    }
    const k = this.key(slug, kind, day);
    const cur = this.counts.get(k) ?? 0;
    if (cur >= limit) {
      throw new SafetyError(
        `Daily quota exceeded for ${kind}: ${cur}/${limit} (slug=${slug}, day=${day})`,
      );
    }
    const next = cur + 1;
    this.counts.set(k, next);
    return next;
  }

  /** Test helper: reset all counters. */
  reset(): void {
    this.counts.clear();
  }

  /** Test helper: set a counter without consume. */
  set(slug: string, kind: string, value: number, day: string = utcDayKey()): void {
    this.counts.set(this.key(slug, kind, day), value);
  }
}

export const TEAM_CREATE_QUOTA = 'team_creates';
export const CHANNEL_CREATE_QUOTA = 'channel_creates';

export type ChannelMembershipType = 'standard' | 'private';

export function normalizeMembershipType(raw: string | undefined): ChannelMembershipType {
  const v = (raw ?? 'standard').trim().toLowerCase();
  if (v === 'standard' || v === 'private') return v;
  throw new SafetyError(`Invalid channel membershipType '${raw}' (use standard|private)`);
}

/**
 * Channel conversationMember roles: Graph accepts only ["owner"] or [] (member).
 * An owner can add anyone in the team to the channel, so owner adds are refused
 * unless `allowOwner` (TEAMS_CHANNEL_OWNER_ADDS_ENABLED); a channel owner can
 * still promote a member in Teams.
 */
export function channelMemberRoles(role: string | undefined, allowOwner = false): string[] {
  const r = (role ?? 'member').trim().toLowerCase();
  if (r === 'member' || r === '') return [];
  if (r === 'owner') {
    if (!allowOwner) {
      throw new SafetyError(
        'channel owner adds are disabled (TEAMS_CHANNEL_OWNER_ADDS_ENABLED!=true); add the user as a member ' +
          'and let a channel owner promote them in Teams',
      );
    }
    return ['owner'];
  }
  throw new SafetyError(`Invalid channel member role '${role}' (use member|owner)`);
}

/**
 * Validate create_team args before Graph.
 * - owners required when requireOwnerOnCreate
 * - visibility must be in allowlist
 * - displayName non-empty
 */
export function validateCreateTeamArgs(
  args: {
    displayName?: string;
    description?: string;
    visibility?: string;
    owners?: string[];
  },
  policy: Pick<TeamsPolicy, 'requireOwnerOnCreate' | 'teamVisibility'>,
): {
  displayName: string;
  description?: string;
  visibility: string;
  owners: string[];
} {
  const displayName = (args.displayName ?? '').trim();
  if (!displayName) {
    throw new SafetyError('displayName is required to create a team');
  }
  if (displayName.length > 256) {
    throw new SafetyError('displayName exceeds 256 characters');
  }

  const visibilityRaw = (args.visibility ?? 'Private').trim();
  const visibilityNorm =
    visibilityRaw.toLowerCase() === 'public'
      ? 'Public'
      : visibilityRaw.toLowerCase() === 'private'
        ? 'Private'
        : visibilityRaw;

  if (!policy.teamVisibility.map((v) => v.toLowerCase()).includes(visibilityNorm.toLowerCase())) {
    throw new SafetyError(
      `visibility '${visibilityNorm}' not allowed (allowed: ${policy.teamVisibility.join(', ')})`,
    );
  }

  const owners = (args.owners ?? []).map((o) => String(o).trim()).filter(Boolean);

  if (policy.requireOwnerOnCreate && owners.length === 0) {
    throw new SafetyError(
      'owners[] is required when TEAMS_REQUIRE_OWNER_ON_CREATE=true (at least one owner UPN or AAD object id)',
    );
  }

  const description = args.description != null ? String(args.description) : undefined;
  return { displayName, description, visibility: visibilityNorm, owners };
}

/**
 * Clamp $top / page size for message listing.
 */
export function clampMessagesPage(requested: number | undefined, maxPage: number): number {
  const max = Math.max(1, maxPage);
  if (requested == null || !Number.isFinite(requested)) return Math.min(max, 50);
  const n = Math.floor(requested);
  if (n < 1) return 1;
  return Math.min(n, max);
}

/**
 * Clamp how many message pages (Graph nextLink hops) one list call may read.
 * Unset means one page, which is what the tool did before paging existed.
 */
export function clampMessagePages(requested: number | undefined, maxPages: number): number {
  const max = Math.max(1, maxPages);
  if (requested == null || !Number.isFinite(requested)) return 1;
  const n = Math.floor(requested);
  if (n < 1) return 1;
  return Math.min(n, max);
}

/**
 * Enforce transcript byte cap. Throws if over.
 */
export function assertTranscriptByteCap(byteLength: number, maxBytes: number): void {
  if (byteLength > maxBytes) {
    throw new SafetyError(
      `Transcript size ${byteLength} exceeds TEAMS_MAX_TRANSCRIPT_BYTES (${maxBytes})`,
    );
  }
}

/**
 * Install app must use server-pinned app id only — never caller-supplied.
 */
export function resolveInstallAppId(pinnedAppId: string, callerAppId?: string | null): string {
  const pinned = (pinnedAppId ?? '').trim();
  if (!pinned) {
    throw new SafetyError('TEAMS_PINNED_APP_ID is not configured; refusing teams_install_app');
  }
  if (
    callerAppId != null &&
    String(callerAppId).trim() !== '' &&
    String(callerAppId).trim() !== pinned
  ) {
    throw new SafetyError(
      'Caller-supplied app id is not allowed; install uses server-pinned TEAMS_PINNED_APP_ID only',
    );
  }
  return pinned;
}

/**
 * Redact secrets from arbitrary objects/strings before returning to callers.
 * Never leak client secrets, tokens, or Authorization headers.
 */
const SECRET_KEY_RE =
  /secret|password|passwd|token|authorization|client_secret|access_token|refresh_token|api[_-]?key/i;

export function redactSecrets<T>(value: T): T {
  return redactValue(value, 0) as T;
}

function redactValue(value: unknown, depth: number): unknown {
  if (depth > 8) return '[truncated]';
  if (value == null) return value;
  if (typeof value === 'string') {
    // Never return long opaque tokens that look like secrets
    if (/^(eyJ|AQ[A-Za-z0-9_-]{20,}|[A-Za-z0-9+/]{40,}={0,2})$/.test(value) && value.length > 32) {
      return '[REDACTED]';
    }
    return value;
  }
  if (typeof value !== 'object') return value;
  if (Array.isArray(value)) {
    return value.map((v) => redactValue(v, depth + 1));
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (SECRET_KEY_RE.test(k)) {
      out[k] = '[REDACTED]';
    } else {
      out[k] = redactValue(v, depth + 1);
    }
  }
  return out;
}

/**
 * Safe whoami summary — never includes clientSecret or tokens.
 */
export function whoamiSummary(
  slug: string,
  creds: { tenantId: string; clientId: string; clientSecret?: string },
  policy: TeamsPolicy,
  quotas: { teamCreatesToday: number; channelCreatesToday: number },
): string {
  // Explicitly omit clientSecret even if present on creds object
  const lines = [
    `tenant: ${slug}`,
    `entraTenantId: ${creds.tenantId}`,
    `graphClientId: ${creds.clientId}`,
    `writesEnabled: ${policy.writesEnabled}`,
    `requireOwnerOnCreate: ${policy.requireOwnerOnCreate}`,
    `teamVisibility: ${policy.teamVisibility.join(',')}`,
    `pinnedAppId: ${policy.pinnedAppId || '(unset)'}`,
    `maxTeamCreatesPerDay: ${policy.maxTeamCreatesPerDay}`,
    `maxChannelCreatesPerDay: ${policy.maxChannelCreatesPerDay}`,
    `teamCreatesToday: ${quotas.teamCreatesToday}`,
    `channelCreatesToday: ${quotas.channelCreatesToday}`,
    `maxMessagesPage: ${policy.maxMessagesPage}`,
    `maxMessagePages: ${policy.maxMessagePages}`,
    `maxTranscriptBytes: ${policy.maxTranscriptBytes}`,
    `maxAttachmentBytes: ${policy.maxAttachmentBytes}`,
    `maxAttachmentChars: ${policy.maxAttachmentChars}`,
    `channelOwnerAddsEnabled: ${policy.channelOwnerAddsEnabled}`,
  ];
  const text = lines.join('\n');
  if (creds.clientSecret && text.includes(creds.clientSecret)) {
    throw new Error('whoami leaked client secret');
  }
  return text;
}
