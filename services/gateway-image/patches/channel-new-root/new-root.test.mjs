/**
 * newRoot clears same-channel reply injection and the receipt parent is empty.
 * Run: node --test services/gateway-image/patches/channel-new-root/new-root.test.mjs
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

const require = createRequire(import.meta.url);

const RUNNER = `function readToolStringParam(params, key) {
	const value = params?.[key];
	if (typeof value === "number") return String(value);
	if (typeof value !== "string") return;
	const trimmed = value.trim();
	return trimmed ? trimmed : void 0;
}
function suppressesImplicitThreading(actionParams) {
	return actionParams.topLevel === true || actionParams.threadId === null;
}
function resolveAndApplyOutboundThreadId(actionParams, context) {
	const threadId = readToolStringParam(actionParams, "threadId");
	if (!threadId && suppressesImplicitThreading(actionParams)) return;
	const autoResolvedThreadId = threadId ? void 0 : context.resolveAutoThreadId?.({
		to: context.to,
		toolContext: context.toolContext,
		replyToId: context.replyToIsExplicit === false ? void 0 : readToolStringParam(actionParams, "replyTo")
	});
	const resolvedThreadId = threadId ?? autoResolvedThreadId;
	if (autoResolvedThreadId && !actionParams.threadId) actionParams.threadId = autoResolvedThreadId;
	return resolvedThreadId ?? void 0;
}
function isSameConversationTarget(actionParams, channel, toolContext) {
	const currentChannelId = toolContext?.currentChannelId?.trim();
	if (!currentChannelId) return false;
	const currentChannelProvider = toolContext?.currentChannelProvider?.trim();
	if (currentChannelProvider && currentChannelProvider !== channel) return false;
	const explicitTarget = readToolStringParam(actionParams, "target") ?? readToolStringParam(actionParams, "to");
	if (!explicitTarget) return true;
	return explicitTarget.trim() === currentChannelId;
}
function resolveAndApplyOutboundReplyToId(actionParams, context) {
	const explicitReplyToId = readToolStringParam(actionParams, "replyTo");
	const configuredMode = context.toolContext?.replyToMode ?? "off";
	const mode = configuredMode === "batched" ? "first" : configuredMode;
	if (explicitReplyToId) return { replyToId: explicitReplyToId, source: "explicit" };
	if (suppressesImplicitThreading(actionParams)) return;
	if (!isSameConversationTarget(actionParams, context.channel, context.toolContext)) return;
	const currentMessageId = context.toolContext?.currentMessageId;
	if (currentMessageId == null || mode === "off") return;
	const resolvedReplyToId = typeof currentMessageId === "number" ? String(currentMessageId) : currentMessageId.trim();
	if (!resolvedReplyToId) return;
	actionParams.replyTo = resolvedReplyToId;
	return { replyToId: resolvedReplyToId, source: "implicit", mode };
}
function sendCoreMessage(params) {
	return {
		reply: params.reply,
		threadId: params.threadId,
	};
}
function executeSendAction(reply, resolvedThreadId) {
	return {
		reply,
		threadId: resolvedThreadId ?? void 0
	};
}
function applySameChannelSend(actionParams, toolContext, resolveAutoThreadId) {
	const initialReply = resolveAndApplyOutboundReplyToId(actionParams, {
		channel: toolContext.currentChannelProvider,
		toolContext
	});
	const resolvedThreadId = resolveAndApplyOutboundThreadId(actionParams, {
		to: actionParams.to,
		toolContext,
		resolveAutoThreadId,
		replyToIsExplicit: initialReply?.source === "explicit"
	});
	return {
		replyToId: initialReply?.replyToId ?? "",
		threadId: resolvedThreadId ?? "",
		newRoot: actionParams.newRoot === true
	};
}
export { applySameChannelSend, sendCoreMessage, executeSendAction };
`;

const TARGET = `const STANDARD_MESSAGE_ACTION_PARAM_KEYS = [
	"message",
	"mimeType",
];
export { STANDARD_MESSAGE_ACTION_PARAM_KEYS };
`;

const TOOLS = `function buildSendSchema() {
	return {
		replyTo: optionalStringSchema(),
		threadId: optionalStringSchema(),
		asVoice: optionalBooleanSchema("Send audio as a voice note; combines with voiceText."),
	};
}
function noteThread(args) {
	return {
threadSuppressed: args.topLevel === true || args.threadId === null
	};
}
export { buildSendSchema, noteThread };
`;

const EMBEDDED = `function extractEmbedded(args, pluginExtracted) {
	const threadSuppressed = pluginExtracted?.threadSuppressed === true || args.topLevel === true || args.threadId === null;
	return threadSuppressed;
}
export { extractEmbedded };
`;

const MIRROR = `function resolveSourceReplyThreadPlacement(params) {
	const currentThreadId = params.currentThreadId;
	if (params.actionParams.topLevel === true) return currentThreadId ? "mismatch" : "match";
	return "match";
}
export { resolveSourceReplyThreadPlacement };
`;

const DURABLE = `async function sendDurableMessageBatchCore(payload) {
	return payload;
}
async function sendMessage(params) {
	return await sendDurableMessageBatchCore({
			reply,
			threadId: params.threadId,
			gifPlayback: params.gifPlayback,
	});
}
export { sendMessage };
`;

const PREPARE = `function createPreparationHandler(params) {
	const baseCtx = {
		threadId: params.threadId,
		identity: params.identity,
	};
	return baseCtx;
}
export { createPreparationHandler };
`;

const POLICY = `function resolveSubagentDenyListForRole() {
	return ["gateway", "message", "sessions_send"];
}
function resolveSubagentToolPolicyForSession(cfg, sessionKey, opts) {
	const configured = cfg?.tools?.subagents?.tools;
	const store = opts?.store;
	const capabilities = { role: "leaf" };
	const deny = [...resolveSubagentDenyListForRole(capabilities.role), ...Array.isArray(configured?.deny) ? configured.deny : []];
	return { deny };
}
export { resolveSubagentToolPolicyForSession };
`;

const SPAWN = `function createSessionsSpawnToolSchema() {
	const schema = {
		task: Type.String(),
		user: requesterProfileSchema(),
		taskName: Type.Optional(Type.String({ description: "Stable later-target alias; starts lowercase letter; then lowercase/digit/_/-." })),
	};
	return schema;
}
function launch(params) {
	return {
			disableMessageTool: true,
	};
}
function createInitialSubagentSession(params) {
	const initialChildSessionPatch = {
		...params.incognito ? { incognito: true } : {}
	};
	return initialChildSessionPatch;
}
function createChild(params) {
	return createInitialSubagentSession({
			collect: params.collect === true,
			outputSchema: params.outputSchema,
	});
}
function buildSubagentLaunchRequest(params) {
	return {
			lightContext: params.lightContext === true,
	};
}
export { createSessionsSpawnToolSchema, launch, createChild, buildSubagentLaunchRequest };
`;

const MM_RUNTIME = `function normalizeOptionalString(value) {
	if (typeof value !== "string") return;
	const trimmed = value.trim();
	return trimmed ? trimmed : void 0;
}
function extractMattermostToolSend(args) {
	if (normalizeOptionalString(args.action) !== "send") return null;
	const to = normalizeOptionalString(args.to) ?? normalizeOptionalString(args.target);
	if (!to) return null;
	const threadId = normalizeOptionalString(args.threadId) ?? normalizeOptionalString(args.replyToId) ?? normalizeOptionalString(args.replyTo);
	const threadSuppressed = args.topLevel === true || args.threadId === null;
	return { to, threadId, threadSuppressed };
}
export { extractMattermostToolSend };
`;

const MM_SLASH = `async function sendMessageMattermost(to, text, opts) {
	const post = opts.post;
	const message = text;
	const messageId = post.id;
	const channelId = opts.channelId;
	const receipt = opts.receipt;
	const result = {
		messageId,
		channelId,
		receipt,
		content: post.message ?? message
	};
	return result;
}
export { sendMessageMattermost };
`;

const TEAMS_RUNTIME = `function resolveMSTeamsThreadTarget(to, threadId) {
	if (!threadId) return String(to);
	return String(to).includes(";messageid=") ? String(to) : String(to) + ";messageid=" + threadId;
}
function resolveMSTeamsSend() {
	return async (to, text, opts) => ({ to, text, opts, replyToId: opts?.mediaUrl ? "stored-media" : "stored-thread" });
}
async function sendWithDeliveryResults(send) {
	return await send();
}
function toMSTeamsOutboundResult(sent) {
	return sent;
}
const openclaw_plugin_sdk_account_id = { normalizeAccountId: (v) => v ?? "default" };
const require_resolve_allowlist = { resolveDefaultMSTeamsAccountId: () => "default" };
const openclaw_plugin_sdk_channel_send_result = { createAttachedChannelResultAdapter: (o) => o, attachChannelToResult: (_c, r) => r };
async function sendMSTeamsOutbound(ctx, includeMedia) {
	const send = resolveMSTeamsSend(ctx);
	return toMSTeamsOutboundResult(await sendWithDeliveryResults((report) => send(resolveMSTeamsThreadTarget(ctx.to, ctx.threadId), ctx.text, {
		...includeMedia ? {
			mediaUrl: ctx.mediaUrl,
			mediaAccess: ctx.mediaAccess,
			mediaLocalRoots: ctx.mediaLocalRoots,
			mediaReadFile: ctx.mediaReadFile
		} : {},
		assertDirectAdapterHandoff: ctx.assertDirectAdapterHandoff,
		onPlatformSendDispatch: ctx.onPlatformSendDispatch,
		onDeliveryResult: report
	}), ctx.onDeliveryResult));
}
const outbound = {
	sendPayload: async ({ cfg, to, text, mediaUrl, mediaAccess, mediaLocalRoots, mediaReadFile, payload, accountId, deps, onDeliveryResult, assertDirectAdapterHandoff, onPlatformSendDispatch, threadId }) => {
		const effectiveAccountId = (0, openclaw_plugin_sdk_account_id.normalizeAccountId)(accountId ?? require_resolve_allowlist.resolveDefaultMSTeamsAccountId(cfg));
		const handoff = {
			assertDirectAdapterHandoff,
			onPlatformSendDispatch
		};
		const acceptedResults = [];
		const deliveryTarget = resolveMSTeamsThreadTarget(to, threadId);
		if (payload && payload.card) {
			const result = { to: deliveryTarget, opts: { ...handoff } };
			return (0, openclaw_plugin_sdk_channel_send_result.attachChannelToResult)("msteams", toMSTeamsOutboundResult(result));
		}
		if (mediaUrl) {
			const result = await resolveMSTeamsSend()(deliveryTarget, text, { mediaUrl, ...handoff });
			return (0, openclaw_plugin_sdk_channel_send_result.attachChannelToResult)("msteams", toMSTeamsOutboundResult(result));
		}
		const result = await resolveMSTeamsSend()(deliveryTarget, text, { ...handoff });
		return (0, openclaw_plugin_sdk_channel_send_result.attachChannelToResult)("msteams", toMSTeamsOutboundResult(result));
	},
	...(0, openclaw_plugin_sdk_channel_send_result.createAttachedChannelResultAdapter)({
		sendText: (ctx) => sendMSTeamsOutbound(ctx, false),
		sendMedia: (ctx) => sendMSTeamsOutbound(ctx, true),
	})
};
module.exports = { outbound };
`;

const TEAMS_SEND = `function resolveMSTeamsProactiveReplyTarget(params) {
	const threadRootId = params.ref && (params.ref.threadId || params.ref.activityId);
	if (params.conversationType !== "channel" || !threadRootId) return { replyStyle: "top-level" };
	return { replyStyle: "thread", threadActivityId: threadRootId };
}
function resolveMSTeamsSendContext(params) {
	const msteamsCfg = params.cfg;
	const recipient = params.recipient;
	const conversationType = params.conversationType;
	const conversationId = params.conversationId;
	const safeRef = params.ref;
	const replyTarget = recipient.threadId && conversationType === "channel" ? {
		replyStyle: "thread",
		threadActivityId: recipient.threadId
	} : resolveMSTeamsProactiveReplyTarget({
		cfg: msteamsCfg,
		conversationId,
		ref: safeRef,
		conversationType
	});
	return replyTarget;
}
async function sendMessageMSTeams(params) {
	const text = params.text;
	const tableMode = "off";
	const cfg = params.cfg;
	const accountId = params.accountId;
	const to = params.to;
	const messageText = require_conversation_store_state.formatMSTeamsMarkdown(text ?? "", tableMode);
	const ctx = await resolveMSTeamsSendContext({
		cfg,
		accountId,
		to
	});
	return { messageText, ctx };
}
async function sendAdaptiveCardMSTeams(params) {
	const { cfg, accountId, to, card } = params;
	const ctx = await resolveMSTeamsSendContext({
		cfg,
		accountId,
		to
	});
	return { card, ctx };
}
module.exports = { resolveMSTeamsSendContext, sendMessageMSTeams, resolveMSTeamsProactiveReplyTarget, sendAdaptiveCardMSTeams };
`;

function hubContext(channelId) {
  return {
    currentChannelProvider: 'mattermost',
    currentChannelId: channelId,
    currentMessageId: 'msg-current',
    currentThreadTs: 'root-current',
    replyToMode: 'all',
  };
}

function mattermostAutoThread(params) {
  const current = params.toolContext?.currentThreadTs;
  if (!current || params.toolContext?.currentChannelId !== params.to) return;
  if (!params.replyToId && params.toolContext?.replyToMode === 'all') return current;
  if (params.replyToId) return current;
}

async function writeCore(dist) {
  await writeFile(path.join(dist, 'package.json'), '{"type":"module"}\n');
  const files = {
    'message-action-runner-fixture.mjs': RUNNER,
    'message-action-params-fixture.mjs': TARGET,
    'openclaw-tools-fixture.mjs': TOOLS,
    'embedded-agent-messaging-extraction-fixture.mjs': EMBEDDED,
    'source-reply-mirror-fixture.mjs': MIRROR,
    'message-durable-fixture.mjs': DURABLE,
    'deliver-prepare-fixture.mjs': PREPARE,
    'agent-tools.policy-fixture.mjs': POLICY,
    'sessions-spawn-tool-fixture.mjs': SPAWN,
  };
  await Promise.all(
    Object.entries(files).map(([name, body]) => writeFile(path.join(dist, name), body)),
  );
}

async function writePlugins(dist) {
  const mm = path.join(dist, 'extensions', 'mattermost', 'dist', '.setup');
  const teams = path.join(dist, 'extensions', 'msteams', 'dist', '.setup');
  await mkdir(mm, { recursive: true });
  await mkdir(teams, { recursive: true });
  await writeFile(path.join(mm, 'channel-plugin-runtime-fixture.mjs'), MM_RUNTIME);
  await writeFile(path.join(mm, 'send-fixture.mjs'), MM_SLASH);
  await writeFile(path.join(teams, 'channel.runtime-fixture.cjs'), TEAMS_RUNTIME);
  await writeFile(path.join(teams, 'send-fixture.cjs'), TEAMS_SEND);
}

function applyPatch(dist) {
  const script = path.resolve(import.meta.dirname, 'patch.py');
  return spawnSync('python3', [script, '--dist', dist, '--root', dist, '--mode', 'apply'], {
    encoding: 'utf8',
  });
}

test('core patch applies without channel plugins and skips plugin anchors', async () => {
  const dist = await mkdirTemp('new-root-core-');
  try {
    await writeCore(dist);
    const run = applyPatch(dist);
    assert.equal(run.status, 0, run.stderr || run.stdout);
    assert.match(run.stdout, /plugin anchors skipped/);
    const again = applyPatch(dist);
    assert.equal(again.status, 0, again.stderr || again.stdout);
  } finally {
    await rm(dist, { recursive: true, force: true });
  }
});

test('newRoot leaves the same-channel parent empty and the default still threads', async () => {
  const dist = await mkdirTemp('new-root-full-');
  try {
    await writeCore(dist);
    await writePlugins(dist);
    const run = applyPatch(dist);
    assert.equal(run.status, 0, run.stderr || run.stdout);
    const again = applyPatch(dist);
    assert.equal(again.status, 0, again.stderr || again.stdout);

    const { applySameChannelSend } = await import(
      pathToFileURL(path.join(dist, 'message-action-runner-fixture.mjs')).href
    );
    const channel = 'chan-handoffs';
    const bound = hubContext(channel);
    const threaded = applySameChannelSend(
      { action: 'send', to: channel, message: 'status' },
      bound,
      mattermostAutoThread,
    );
    assert.equal(threaded.replyToId, 'msg-current');
    assert.equal(threaded.threadId, 'root-current');
    assert.equal(threaded.newRoot, false);

    const rooted = applySameChannelSend(
      { action: 'send', to: channel, message: 'new topic', newRoot: true },
      bound,
      mattermostAutoThread,
    );
    assert.equal(rooted.replyToId, '');
    assert.equal(rooted.threadId, '');
    assert.equal(rooted.newRoot, true);

    const rootedString = applySameChannelSend(
      {
        action: 'send',
        to: channel,
        message: 'new topic',
        newRoot: 'true',
        replyTo: 'stale',
        threadId: 'stale-thread',
      },
      bound,
      mattermostAutoThread,
    );
    assert.equal(rootedString.replyToId, '');
    assert.equal(rootedString.threadId, '');
    assert.equal(rootedString.newRoot, true);

    const other = applySameChannelSend(
      { action: 'send', to: 'chan-other', message: 'elsewhere' },
      bound,
      mattermostAutoThread,
    );
    assert.equal(other.replyToId, '');
    assert.equal(other.threadId, '');

    const { resolveSourceReplyThreadPlacement } = await import(
      pathToFileURL(path.join(dist, 'source-reply-mirror-fixture.mjs')).href
    );
    assert.equal(
      resolveSourceReplyThreadPlacement({
        actionParams: { newRoot: true },
        currentThreadId: 'root-current',
      }),
      'mismatch',
    );
    assert.equal(
      resolveSourceReplyThreadPlacement({ actionParams: {}, currentThreadId: 'root-current' }),
      'match',
    );

    const { resolveSubagentToolPolicyForSession } = await import(
      pathToFileURL(path.join(dist, 'agent-tools.policy-fixture.mjs')).href
    );
    const key = 'agent:main:subagent:task';
    const denied = resolveSubagentToolPolicyForSession({}, key, { store: { [key]: {} } });
    assert.ok(denied.deny.includes('message'));
    const granted = resolveSubagentToolPolicyForSession({}, key, {
      store: { [key]: { channelPost: true } },
    });
    assert.equal(granted.deny.includes('message'), false);
    assert.ok(granted.deny.includes('gateway'));
    const configured = resolveSubagentToolPolicyForSession(
      { tools: { subagents: { tools: { deny: ['message'] } } } },
      key,
      { store: { [key]: { channelPost: true } } },
    );
    assert.ok(configured.deny.includes('message'));

    const { extractMattermostToolSend } = await import(
      pathToFileURL(
        path.join(dist, 'extensions/mattermost/dist/.setup/channel-plugin-runtime-fixture.mjs'),
      ).href
    );
    assert.equal(
      extractMattermostToolSend({ action: 'send', to: channel, newRoot: true }).threadSuppressed,
      true,
    );
    assert.equal(
      extractMattermostToolSend({ action: 'send', to: channel }).threadSuppressed,
      false,
    );

    const { sendMessageMattermost } = await import(
      pathToFileURL(path.join(dist, 'extensions/mattermost/dist/.setup/send-fixture.mjs')).href
    );
    const emptyRoot = await sendMessageMattermost('channel:chan', 'hello', {
      post: { id: 'post-1', root_id: '', message: 'hello' },
      channelId: channel,
      receipt: { kind: 'text' },
    });
    assert.equal(emptyRoot.root_id, '');
    assert.equal(emptyRoot.replyToId, '');
    const reply = await sendMessageMattermost('channel:chan', 'reply', {
      post: { id: 'post-2', root_id: 'root-current', message: 'reply' },
      channelId: channel,
      receipt: { kind: 'text', replyToId: 'root-current' },
    });
    assert.equal(reply.root_id, 'root-current');
    assert.equal(reply.replyToId, undefined);

    const teamsSend = require(path.join(dist, 'extensions/msteams/dist/.setup/send-fixture.cjs'));
    const stored = {
      recipient: { threadId: 'activity-9' },
      conversationType: 'channel',
      ref: { activityId: 'activity-stored' },
      cfg: {},
      conversationId: '19:channel@thread.tacv2',
    };
    assert.deepEqual(teamsSend.resolveMSTeamsSendContext({ ...stored, newRoot: true }), {
      replyStyle: 'top-level',
    });
    assert.deepEqual(teamsSend.resolveMSTeamsSendContext(stored), {
      replyStyle: 'thread',
      threadActivityId: 'activity-9',
    });
    assert.deepEqual(teamsSend.resolveMSTeamsSendContext({ ...stored, recipient: {} }), {
      replyStyle: 'thread',
      threadActivityId: 'activity-stored',
    });

    const teamsOutbound = require(
      path.join(dist, 'extensions/msteams/dist/.setup/channel.runtime-fixture.cjs'),
    );
    const sent = await teamsOutbound.outbound.sendText({
      cfg: {},
      to: '19:channel@thread.tacv2;messageid=activity-9',
      text: 'new topic',
      newRoot: true,
    });
    assert.equal(sent.replyToId, '');
    assert.equal(sent.threadId, '');
    assert.equal(sent.root_id, '');
    assert.equal(sent.to.includes(';messageid='), false);
    const stillThreaded = await teamsOutbound.outbound.sendText({
      cfg: {},
      to: '19:channel@thread.tacv2',
      text: 'ack',
      threadId: 'activity-9',
    });
    assert.equal(stillThreaded.replyToId, 'stored-thread');
    assert.match(stillThreaded.to, /;messageid=activity-9/);

    // sendPayload is the message tool's usual Teams path (Tenant D, 2026-10-08).
    const payloadRoot = await teamsOutbound.outbound.sendPayload({
      cfg: {},
      to: '19:channel@thread.tacv2;messageid=activity-9',
      text: 'new topic',
      payload: {},
      threadId: 'activity-9',
      newRoot: true,
    });
    assert.equal(payloadRoot.opts.newRoot, true);
    assert.equal(payloadRoot.to.includes(';messageid='), false);
    assert.equal(payloadRoot.root_id, '');
    assert.equal(payloadRoot.replyToId, '');
    const payloadThreaded = await teamsOutbound.outbound.sendPayload({
      cfg: {},
      to: '19:channel@thread.tacv2',
      text: 'ack',
      payload: {},
      threadId: 'activity-9',
    });
    assert.equal(payloadThreaded.opts.newRoot, undefined);
    assert.match(payloadThreaded.to, /;messageid=activity-9/);
    const cardSrc = await readFile(
      path.join(dist, 'extensions/msteams/dist/.setup/send-fixture.cjs'),
      'utf8',
    );
    assert.match(
      cardSrc,
      /const \{ cfg, accountId, to, card \} = params;\n\tconst ctx = await resolveMSTeamsSendContext\(\{\n\t\tcfg,\n\t\taccountId,\n\t\tto,\n\t\tnewRoot: params\.newRoot === true/,
    );

    const spawn = await readFile(path.join(dist, 'sessions-spawn-tool-fixture.mjs'), 'utf8');
    assert.match(spawn, /channelPost: Type\.Optional\(Type\.Boolean/);
    assert.match(spawn, /disableMessageTool: params\.channelPost !== true/);
    assert.match(spawn, /channelPost: true/);
    assert.match(spawn, /channelPost: params\.channelPost === true/);
    const durable = await readFile(path.join(dist, 'message-durable-fixture.mjs'), 'utf8');
    assert.match(durable, /newRoot: params\.newRoot === true/);
    const prepare = await readFile(path.join(dist, 'deliver-prepare-fixture.mjs'), 'utf8');
    assert.match(prepare, /newRoot: params\.newRoot === true/);
    const tools = await readFile(path.join(dist, 'openclaw-tools-fixture.mjs'), 'utf8');
    assert.match(tools, /newRoot: optionalBooleanSchema\(/);
    const keys = await readFile(path.join(dist, 'message-action-params-fixture.mjs'), 'utf8');
    assert.match(keys, /"newRoot"/);
  } finally {
    await rm(dist, { recursive: true, force: true });
  }
});

async function mkdirTemp(prefix) {
  const { mkdtemp } = await import('node:fs/promises');
  return mkdtemp(path.join(tmpdir(), prefix));
}
