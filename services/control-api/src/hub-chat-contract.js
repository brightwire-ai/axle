// Provider-neutral hub chat tools on the Axle MCP edge (plan unit A11). No third-party imports so mcp-axle can copy
// this file into its image.
//
// hub_chat_* work on any hub chat provider: on a Mattermost hub they are the mattermost_* tools under neutral names
// (the mattermost_* names stay as aliases there); on a Teams hub (PRD D9) reads go through Microsoft Graph with the
// hub bot app and posts through the Bot Framework as the hub bot. A channel is one of the configured hub team's
// channels; a thread id is the Mattermost root post id, or on Teams `<channel conversation id>;messageid=<id>`.
// Human hub-admins call through Axle MCP; the two Teams administration actions also admit hub main/admin agents.

export const HUB_CHAT_POLICY_VERSION = '2026-11-04';
export const HUB_CHAT_PROVIDERS = Object.freeze(['mattermost', 'teams', 'none']);

const str = (maxLength, required = false) => ({ type: 'string', maxLength, required });

export const HUB_CHAT_TOOLS = Object.freeze([
  {
    name: 'hub_chat_status',
    tier: 'read',
    alias: 'mattermost_status',
    description:
      "Hub chat status: provider (mattermost or teams), configured, credential present, the ops and alerts targets, and this edge's flags. No tokens.",
    args: {},
  },
  {
    name: 'hub_chat_list_channels',
    tier: 'read',
    alias: 'mattermost_list_channels',
    description:
      "Channels on the hub team this edge may read and post in: Mattermost channels the acting account belongs to, or the Teams hub team's channels.",
    args: {},
  },
  {
    name: 'hub_chat_get_thread',
    tier: 'read',
    alias: 'mattermost_get_thread',
    description:
      'One thread in a hub team channel, root first. threadId is a Mattermost post id, or on Teams `<channel id>;messageid=<id>` (a bare Teams message id needs channel).',
    args: {
      threadId: str(400, true),
      channel: str(400),
      limit: { type: 'integer', minimum: 1, maximum: 200 },
    },
  },
  {
    name: 'hub_chat_post',
    tier: 'write',
    alias: 'mattermost_post',
    description:
      'Root post in a hub team channel. channel is a Mattermost channel name, or on Teams a channel name, conversation id (19:...@thread.tacv2) or channel link. Authorship is the Hub Admin Assistant (Mattermost) or the hub bot (Teams). Returns threadId.',
    args: {
      channel: str(400, true),
      message: str(16000, true),
    },
  },
  {
    name: 'hub_chat_reply',
    tier: 'write',
    alias: 'mattermost_reply',
    description:
      'Reply in a hub team thread (threadId as hub_chat_get_thread takes it). Authorship is the Hub Admin Assistant (Mattermost) or the hub bot (Teams).',
    args: {
      threadId: str(400, true),
      channel: str(400),
      message: str(16000, true),
      cardId: str(64),
      eventId: str(64),
      responder: str(41),
    },
  },
  {
    name: 'hub_chat_create_channel',
    tier: 'write',
    provider: 'teams',
    description:
      'Create a standard or private channel in the configured Teams hub team as the hub bot. Private requires owner: an existing team member object ID. Customer IT must grant Graph Channel.Create admin consent.',
    args: {
      displayName: str(50, true),
      membershipType: str(8, true),
      description: str(1024),
      owner: str(36),
    },
  },
  {
    name: 'hub_chat_add_channel_member',
    tier: 'write',
    provider: 'teams',
    description:
      'Add an existing hub-team member by Entra object ID to a private Teams hub channel as a member. Standard channels return alreadyMember. No team/user creation or shared channels. Customer IT owns Graph consent.',
    args: { channel: str(400, true), user: str(36, true) },
  },
]);

const BY_NAME = new Map(HUB_CHAT_TOOLS.map((tool) => [tool.name, tool]));

export function hubChatTool(name) {
  return BY_NAME.get(name) || null;
}

/**
 * Edge flags. MCP_AXLE_HUB_CHAT_PROVIDER names the hub's chat (default mattermost). hub_chat_* follow
 * MCP_AXLE_HUB_CHAT_ENABLED / _ALLOW_WRITES, and on a Mattermost hub default to the MCP_AXLE_MATTERMOST_* flags so
 * the neutral names appear wherever mattermost_* do. Provider none advertises nothing.
 */
export function hubChatEdgeFlags(env = process.env) {
  const raw = String(env.MCP_AXLE_HUB_CHAT_PROVIDER || 'mattermost').trim();
  const provider = HUB_CHAT_PROVIDERS.includes(raw) ? raw : 'none';
  const flag = (name, fallback) => {
    if (env[name] !== undefined && env[name] !== '') return env[name] === 'true';
    return provider === 'mattermost' && env[fallback] === 'true';
  };
  return {
    provider,
    enabled:
      provider !== 'none' && flag('MCP_AXLE_HUB_CHAT_ENABLED', 'MCP_AXLE_MATTERMOST_ENABLED'),
    allowWrites:
      provider !== 'none' &&
      flag('MCP_AXLE_HUB_CHAT_ALLOW_WRITES', 'MCP_AXLE_MATTERMOST_ALLOW_WRITES'),
  };
}

export function hubChatAdvertised(tool, flags) {
  if (!flags.enabled || (tool.provider && tool.provider !== flags.provider)) return false;
  if (tool.tier === 'write') return flags.allowWrites === true;
  return true;
}

function jsonType(spec) {
  if (spec.type === 'integer') {
    return {
      type: 'integer',
      ...(spec.minimum != null ? { minimum: spec.minimum } : {}),
      ...(spec.maximum != null ? { maximum: spec.maximum } : {}),
    };
  }
  const out = { type: 'string' };
  if (spec.maxLength) out.maxLength = spec.maxLength;
  return out;
}

export function hubChatInputSchema(tool) {
  const properties = {};
  const required = [];
  for (const [key, spec] of Object.entries(tool.args || {})) {
    properties[key] = jsonType(spec);
    if (spec.required) required.push(key);
  }
  return { type: 'object', properties, required, additionalProperties: false };
}

export function hubChatCatalog(env = process.env) {
  const flags = hubChatEdgeFlags(env);
  return HUB_CHAT_TOOLS.filter((tool) => hubChatAdvertised(tool, flags)).map((tool) => ({
    name: tool.name,
    description: tool.description,
    inputSchema: hubChatInputSchema(tool),
  }));
}

export function hubChatCapability(env = process.env) {
  const flags = hubChatEdgeFlags(env);
  return {
    policyVersion: HUB_CHAT_POLICY_VERSION,
    provider: flags.provider,
    enabled: flags.enabled,
    allowWrites: flags.allowWrites,
    tenant: 'hub',
    principals:
      'human hub-admin, binding hub; channel administration also hub-agent main/admin bound to this hub',
    credential:
      flags.provider === 'teams'
        ? 'the hub bot app (platform--hub-msteams--*): Microsoft Graph application reads and channel administration, Bot Framework posts; the caller cannot name a team, slug or token'
        : 'as mattermost_*: writes use HUB_MATTERMOST_ASSISTANT_TOKEN and fail closed when it is unset; the caller cannot name a slug or token',
    destructive: 'withheld; channel and message delete are not on this edge',
    tools: HUB_CHAT_TOOLS.map((tool) => ({
      name: tool.name,
      tier: tool.tier,
      advertised: hubChatAdvertised(tool, flags),
    })),
  };
}

function fail(message) {
  const err = new Error(message);
  err.code = 'invalid_params';
  throw err;
}

/** Validate a tools/call argument object. Returns a copy of the accepted fields. */
export function assertHubChatArguments(name, args) {
  const tool = hubChatTool(name);
  if (!tool) fail(`unknown hub chat tool ${name}`);
  if (args == null) args = {};
  if (!args || typeof args !== 'object' || Array.isArray(args)) fail('arguments must be an object');
  for (const key of Object.keys(args)) {
    if (!Object.hasOwn(tool.args, key)) fail(`unexpected argument ${key}`);
  }
  const copy = {};
  for (const [key, spec] of Object.entries(tool.args)) {
    if (!Object.hasOwn(args, key)) {
      if (spec.required) fail(`${key} is required`);
      continue;
    }
    const value = args[key];
    if (spec.type === 'integer') {
      if (typeof value !== 'number' || !Number.isInteger(value)) fail(`${key} must be an integer`);
      if (spec.minimum != null && value < spec.minimum) fail(`${key} is below ${spec.minimum}`);
      if (spec.maximum != null && value > spec.maximum) fail(`${key} is above ${spec.maximum}`);
    } else {
      if (typeof value !== 'string') fail(`${key} must be a string`);
      if (spec.maxLength && value.length > spec.maxLength) fail(`${key} is too long`);
      if (spec.required && !value.trim()) fail(`${key} is required`);
    }
    copy[key] = value;
  }
  return copy;
}

/**
 * The mattermost_* call a hub_chat_* call is on a Mattermost hub: { name, arguments }. threadId is the post id;
 * limit is perPage; channel on get_thread / reply is not needed there and is dropped.
 */
export function mattermostEquivalent(name, args = {}) {
  const tool = hubChatTool(name);
  if (!tool) return null;
  if (name === 'hub_chat_get_thread')
    return {
      name: tool.alias,
      arguments: { postId: args.threadId, ...(args.limit ? { perPage: args.limit } : {}) },
    };
  if (name === 'hub_chat_post')
    return { name: tool.alias, arguments: { channel: args.channel, message: args.message } };
  if (name === 'hub_chat_reply')
    return {
      name: tool.alias,
      arguments: {
        postId: args.threadId,
        message: args.message,
        ...Object.fromEntries(
          ['responder', 'cardId', 'eventId']
            .filter((key) => args[key])
            .map((key) => [key, args[key]]),
        ),
      },
    };
  return { name: tool.alias, arguments: {} };
}
