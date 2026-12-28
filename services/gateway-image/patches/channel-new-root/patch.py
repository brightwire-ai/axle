#!/usr/bin/env python3
"""Explicit same-channel new root for Mattermost and MS Teams.

openclaw@2026.9.5 injects the session thread into message(action=send) when
replyTo and threadId are omitted. newRoot=true clears that inject for one
send. See README.md for the RCA.
"""
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
from _lib import find_one, parse_args, replace_once  # noqa: E402


def _mark(tag: str) -> str:
    return f"/* axle channel-new-root: {tag} */"


def _patch_runner(dist: str, mode: str) -> None:
    path = find_one(dist, "message-action-runner-*.js", "function suppressesImplicitThreading")
    replace_once(
        path,
        "function suppressesImplicitThreading(actionParams) {\n"
        "\treturn actionParams.topLevel === true || actionParams.threadId === null;\n"
        "}",
        "function isForcedChannelNewRoot(actionParams) {\n"
        f"\t{_mark('suppress')}\n"
        "\tconst value = actionParams && (actionParams.newRoot ?? actionParams.new_root);\n"
        "\treturn value === true || (typeof value === \"string\" && value.trim().toLowerCase() === \"true\");\n"
        "}\n"
        "function suppressesImplicitThreading(actionParams) {\n"
        "\tif (isForcedChannelNewRoot(actionParams)) {\n"
        "\t\tactionParams.newRoot = true;\n"
        "\t\tdelete actionParams.replyTo;\n"
        "\t\tdelete actionParams.threadId;\n"
        "\t\tdelete actionParams.messageThreadId;\n"
        "\t\treturn true;\n"
        "\t}\n"
        "\treturn actionParams.topLevel === true || actionParams.threadId === null;\n"
        "}",
        _mark("suppress"),
        mode,
    )
    replace_once(
        path,
        "\t\treply: params.reply,\n"
        "\t\tthreadId: params.threadId,\n",
        "\t\treply: params.reply,\n"
        "\t\tthreadId: params.threadId,\n"
        "\t\tnewRoot: isForcedChannelNewRoot(params),\n"
        f"\t\t{_mark('send-core')}\n",
        _mark("send-core"),
        mode,
    )
    replace_once(
        path,
        "\t\treply,\n"
        "\t\tthreadId: resolvedThreadId ?? void 0\n",
        "\t\treply,\n"
        "\t\tthreadId: resolvedThreadId ?? void 0,\n"
        "\t\tnewRoot: isForcedChannelNewRoot(params)\n"
        f"\t\t{_mark('send-call')}\n",
        _mark("send-call"),
        mode,
    )
    # Clear before the explicit read. Reply resolution runs first and would
    # otherwise keep a stale replyTo/threadId on the same send.
    replace_once(
        path,
        "function resolveAndApplyOutboundReplyToId(actionParams, context) {\n"
        "\tconst explicitReplyToId = readToolStringParam(actionParams, \"replyTo\");\n",
        "function resolveAndApplyOutboundReplyToId(actionParams, context) {\n"
        "\tif (isForcedChannelNewRoot(actionParams)) {\n"
        "\t\tactionParams.newRoot = true;\n"
        "\t\tdelete actionParams.replyTo;\n"
        "\t\tdelete actionParams.threadId;\n"
        "\t\tdelete actionParams.messageThreadId;\n"
        "\t}\n"
        f"\t{_mark('reply-clear')}\n"
        "\tconst explicitReplyToId = readToolStringParam(actionParams, \"replyTo\");\n",
        _mark("reply-clear"),
        mode,
    )
    replace_once(
        path,
        "function resolveAndApplyOutboundThreadId(actionParams, context) {\n"
        "\tconst threadId = readToolStringParam(actionParams, \"threadId\");\n",
        "function resolveAndApplyOutboundThreadId(actionParams, context) {\n"
        "\tif (isForcedChannelNewRoot(actionParams)) {\n"
        "\t\tactionParams.newRoot = true;\n"
        "\t\tdelete actionParams.replyTo;\n"
        "\t\tdelete actionParams.threadId;\n"
        "\t\tdelete actionParams.messageThreadId;\n"
        "\t}\n"
        f"\t{_mark('thread-clear')}\n"
        "\tconst threadId = readToolStringParam(actionParams, \"threadId\");\n",
        _mark("thread-clear"),
        mode,
    )


def _patch_standard_params(dist: str, mode: str) -> None:
    path = find_one(dist, "message-action-params-*.js", "STANDARD_MESSAGE_ACTION_PARAM_KEYS")
    replace_once(
        path,
        '\t"message",\n'
        '\t"mimeType",\n',
        '\t"message",\n'
        '\t"newRoot",\n'
        f'\t{_mark("param")}\n'
        '\t"mimeType",\n',
        _mark("param"),
        mode,
    )


def _patch_tools(dist: str, mode: str) -> None:
    path = find_one(dist, "openclaw-tools-*.js", "function buildSendSchema")
    replace_once(
        path,
        "\t\treplyTo: optionalStringSchema(),\n"
        "\t\tthreadId: optionalStringSchema(),\n"
        "\t\tasVoice: optionalBooleanSchema(\"Send audio as a voice note; combines with voiceText.\"),\n",
        "\t\treplyTo: optionalStringSchema(),\n"
        "\t\tthreadId: optionalStringSchema(),\n"
        "\t\tnewRoot: optionalBooleanSchema(\"Start a new channel root for this send. Clears the session thread on Mattermost and MS Teams. Verify an empty root_id / replyToId.\"),\n"
        f"\t\t{_mark('schema')}\n"
        "\t\tasVoice: optionalBooleanSchema(\"Send audio as a voice note; combines with voiceText.\"),\n",
        _mark("schema"),
        mode,
    )
    replace_once(
        path,
        "threadSuppressed: args.topLevel === true || args.threadId === null\n",
        "threadSuppressed: args.topLevel === true || args.threadId === null || args.newRoot === true || (typeof args.newRoot === \"string\" && args.newRoot.trim().toLowerCase() === \"true\")\n"
        f"\t\t{_mark('tool-suppress')}\n",
        _mark("tool-suppress"),
        mode,
    )
    embedded = find_one(
        dist,
        "embedded-agent-messaging-extraction-*.js",
        "pluginExtracted?.threadSuppressed === true",
    )
    replace_once(
        embedded,
        "threadSuppressed = pluginExtracted?.threadSuppressed === true || args.topLevel === true || args.threadId === null;",
        "threadSuppressed = pluginExtracted?.threadSuppressed === true || args.topLevel === true || args.threadId === null || args.newRoot === true || (typeof args.newRoot === \"string\" && args.newRoot.trim().toLowerCase() === \"true\"); "
        + _mark("embedded-suppress"),
        _mark("embedded-suppress"),
        mode,
    )
    mirror = find_one(dist, "source-reply-mirror-*.js", "function resolveSourceReplyThreadPlacement")
    replace_once(
        mirror,
        'if (params.actionParams.topLevel === true) return currentThreadId ? "mismatch" : "match";',
        'if (params.actionParams.topLevel === true || params.actionParams.newRoot === true) return currentThreadId ? "mismatch" : "match"; '
        + _mark("mirror"),
        _mark("mirror"),
        mode,
    )


def _patch_outbound(dist: str, mode: str) -> None:
    # message-*.mjs also matches message-action-runner-*.mjs, which has the
    # same gifPlayback line. The durable batch call is unique to message-*.mjs.
    send = find_one(dist, "message-*.js", "sendDurableMessageBatchCore")
    replace_once(
        send,
        "\t\t\treply,\n"
        "\t\t\tthreadId: params.threadId,\n"
        "\t\t\tgifPlayback: params.gifPlayback,\n",
        "\t\t\treply,\n"
        "\t\t\tthreadId: params.threadId,\n"
        "\t\t\tnewRoot: params.newRoot === true,\n"
        f"\t\t\t{_mark('durable')}\n"
        "\t\t\tgifPlayback: params.gifPlayback,\n",
        _mark("durable"),
        mode,
    )
    prepare = find_one(dist, "deliver-prepare-*.js", "const baseCtx = {")
    replace_once(
        prepare,
        "\t\tthreadId: params.threadId,\n"
        "\t\tidentity: params.identity,\n",
        "\t\tthreadId: params.threadId,\n"
        "\t\tnewRoot: params.newRoot === true,\n"
        f"\t\t{_mark('prep')}\n"
        "\t\tidentity: params.identity,\n",
        _mark("prep"),
        mode,
    )


def _patch_subagents(dist: str, mode: str) -> None:
    policy = find_one(dist, "agent-tools.policy-*.js", "function resolveSubagentToolPolicyForSession")
    replace_once(
        policy,
        "\tconst deny = [...resolveSubagentDenyListForRole(capabilities.role), ...Array.isArray(configured?.deny) ? configured.deny : []];\n",
        "\tconst channelPost = store?.[sessionKey]?.channelPost === true;\n"
        f"\t{_mark('subagent-deny')}\n"
        "\tconst hardDeny = resolveSubagentDenyListForRole(capabilities.role).filter((name) => !(channelPost && name === \"message\"));\n"
        "\tconst deny = [...hardDeny, ...Array.isArray(configured?.deny) ? configured.deny : []];\n",
        _mark("subagent-deny"),
        mode,
    )
    spawn = find_one(dist, "sessions-spawn-tool-*.js", "disableMessageTool:")
    replace_once(
        spawn,
        "\t\ttask: Type.String(),\n"
        "\t\tuser: requesterProfileSchema(),\n"
        "\t\ttaskName: Type.Optional(Type.String({ description: \"Stable later-target alias; starts lowercase letter; then lowercase/digit/_/-.\" })),\n",
        "\t\ttask: Type.String(),\n"
        "\t\tuser: requesterProfileSchema(),\n"
        "\t\tchannelPost: Type.Optional(Type.Boolean({ description: \"Grant the message tool for this task only, so the child can post a channel root. Omit to keep the default subagent deny.\" })),\n"
        f"\t\t{_mark('spawn-schema')}\n"
        "\t\ttaskName: Type.Optional(Type.String({ description: \"Stable later-target alias; starts lowercase letter; then lowercase/digit/_/-.\" })),\n",
        _mark("spawn-schema"),
        mode,
    )
    replace_once(
        spawn,
        "\t\t\tdisableMessageTool: true,\n",
        "\t\t\tdisableMessageTool: params.channelPost !== true,\n"
        f"\t\t\t{_mark('spawn-disable')}\n",
        _mark("spawn-disable"),
        mode,
    )
    replace_once(
        spawn,
        "\t\t...params.incognito ? { incognito: true } : {}\n",
        "\t\t...params.incognito ? { incognito: true } : {},\n"
        "\t\t...params.channelPost === true ? { channelPost: true } : {}\n"
        f"\t\t{_mark('spawn-initial')}\n",
        _mark("spawn-initial"),
        mode,
    )
    replace_once(
        spawn,
        "\t\t\tcollect: params.collect === true,\n"
        "\t\t\toutputSchema: params.outputSchema,\n",
        "\t\t\tcollect: params.collect === true,\n"
        "\t\t\toutputSchema: params.outputSchema,\n"
        "\t\t\tchannelPost: params.channelPost === true,\n"
        f"\t\t\t{_mark('spawn-create')}\n",
        _mark("spawn-create"),
        mode,
    )
    replace_once(
        spawn,
        "\t\t\tlightContext: params.lightContext === true,\n",
        "\t\t\tlightContext: params.lightContext === true,\n"
        "\t\t\tchannelPost: params.channelPost === true,\n"
        f"\t\t\t{_mark('spawn-launch')}\n",
        _mark("spawn-launch"),
        mode,
    )


def _plugins_present(dist: str) -> bool:
    mattermost = os.path.isdir(os.path.join(dist, "extensions", "mattermost"))
    msteams = os.path.isdir(os.path.join(dist, "extensions", "msteams"))
    if mattermost and msteams:
        return True
    if mattermost or msteams:
        from _lib import die
        die("channel-new-root: expected both extensions/mattermost and extensions/msteams")
    print("  channel plugins are not in this dist; plugin anchors skipped")
    return False


def _patch_plugins(dist: str, mode: str) -> None:
    if not _plugins_present(dist):
        return
    runtime = find_one(
        dist,
        "extensions/mattermost/dist/.setup/channel-plugin-runtime-*.js",
        "function extractMattermostToolSend",
    )
    replace_once(
        runtime,
        "const threadSuppressed = args.topLevel === true || args.threadId === null;",
        "const threadSuppressed = args.topLevel === true || args.threadId === null || args.newRoot === true || (typeof args.newRoot === \"string\" && args.newRoot.trim().toLowerCase() === \"true\"); "
        + _mark("mm-extract"),
        _mark("mm-extract"),
        mode,
    )
    slash = find_one(
        dist,
        "extensions/mattermost/dist/.setup/send-*.js",
        "async function sendMessageMattermost",
    )
    replace_once(
        slash,
        "\tconst result = {\n"
        "\t\tmessageId,\n"
        "\t\tchannelId,\n"
        "\t\treceipt,\n"
        "\t\tcontent: post.message ?? message\n"
        "\t};\n",
        "\tconst verifiedRootId = typeof post.root_id === \"string\" ? post.root_id : \"\";\n"
        f"\t{_mark('mm-receipt')}\n"
        "\tconst result = {\n"
        "\t\tmessageId,\n"
        "\t\tchannelId,\n"
        "\t\treceipt,\n"
        "\t\tcontent: post.message ?? message,\n"
        "\t\troot_id: verifiedRootId,\n"
        "\t\t...verifiedRootId ? {} : { replyToId: \"\" }\n"
        "\t};\n",
        _mark("mm-receipt"),
        mode,
    )
    teams_runtime = find_one(
        dist,
        "extensions/msteams/dist/.setup/channel.runtime-*.cjs",
        "function resolveMSTeamsThreadTarget",
    )
    replace_once(
        teams_runtime,
        "async function sendMSTeamsOutbound(ctx, includeMedia) {\n"
        "\tconst send = resolveMSTeamsSend(ctx);\n"
        "\treturn toMSTeamsOutboundResult(await sendWithDeliveryResults((report) => send(resolveMSTeamsThreadTarget(ctx.to, ctx.threadId), ctx.text, {\n"
        "\t\t...includeMedia ? {\n"
        "\t\t\tmediaUrl: ctx.mediaUrl,\n"
        "\t\t\tmediaAccess: ctx.mediaAccess,\n"
        "\t\t\tmediaLocalRoots: ctx.mediaLocalRoots,\n"
        "\t\t\tmediaReadFile: ctx.mediaReadFile\n"
        "\t\t} : {},\n"
        "\t\tassertDirectAdapterHandoff: ctx.assertDirectAdapterHandoff,\n"
        "\t\tonPlatformSendDispatch: ctx.onPlatformSendDispatch,\n"
        "\t\tonDeliveryResult: report\n"
        "\t}), ctx.onDeliveryResult));\n"
        "}",
        "async function sendMSTeamsOutbound(ctx, includeMedia) {\n"
        f"\t{_mark('teams-outbound')}\n"
        "\tconst send = resolveMSTeamsSend(ctx);\n"
        "\tconst deliveryTo = ctx.newRoot === true ? String(ctx.to).split(/;messageid=/i)[0] : resolveMSTeamsThreadTarget(ctx.to, ctx.threadId);\n"
        "\tconst sent = await sendWithDeliveryResults((report) => send(deliveryTo, ctx.text, {\n"
        "\t\t...includeMedia ? {\n"
        "\t\t\tmediaUrl: ctx.mediaUrl,\n"
        "\t\t\tmediaAccess: ctx.mediaAccess,\n"
        "\t\t\tmediaLocalRoots: ctx.mediaLocalRoots,\n"
        "\t\t\tmediaReadFile: ctx.mediaReadFile\n"
        "\t\t} : {},\n"
        "\t\tassertDirectAdapterHandoff: ctx.assertDirectAdapterHandoff,\n"
        "\t\tonPlatformSendDispatch: ctx.onPlatformSendDispatch,\n"
        "\t\tonDeliveryResult: report,\n"
        "\t\t...ctx.newRoot === true ? { newRoot: true } : {}\n"
        "\t}), ctx.onDeliveryResult);\n"
        "\tif (ctx.newRoot === true && sent && typeof sent === \"object\") {\n"
        "\t\tsent.replyToId = \"\";\n"
        "\t\tsent.threadId = \"\";\n"
        "\t\tsent.root_id = \"\";\n"
        "\t}\n"
        "\treturn toMSTeamsOutboundResult(sent);\n"
        "}",
        _mark("teams-outbound"),
        mode,
    )
    teams_send = find_one(
        dist,
        "extensions/msteams/dist/.setup/send-*.cjs",
        "function resolveMSTeamsProactiveReplyTarget",
    )
    replace_once(
        teams_send,
        "const messageText = require_conversation_store_state.formatMSTeamsMarkdown(text ?? \"\", tableMode);\n"
        "\tconst ctx = await resolveMSTeamsSendContext({\n"
        "\t\tcfg,\n"
        "\t\taccountId,\n"
        "\t\tto\n"
        "\t});\n",
        "const messageText = require_conversation_store_state.formatMSTeamsMarkdown(text ?? \"\", tableMode);\n"
        "\tconst ctx = await resolveMSTeamsSendContext({\n"
        "\t\tcfg,\n"
        "\t\taccountId,\n"
        "\t\tto,\n"
        "\t\tnewRoot: params.newRoot === true\n"
        f"\t\t{_mark('teams-context')}\n"
        "\t});\n",
        _mark("teams-context"),
        mode,
    )
    replace_once(
        teams_send,
        "const replyTarget = recipient.threadId && conversationType === \"channel\" ? {\n"
        "\t\treplyStyle: \"thread\",\n"
        "\t\tthreadActivityId: recipient.threadId\n"
        "\t} : resolveMSTeamsProactiveReplyTarget({\n",
        "const replyTarget = params.newRoot === true ? { replyStyle: \"top-level\" } : recipient.threadId && conversationType === \"channel\" ? {\n"
        "\t\treplyStyle: \"thread\",\n"
        "\t\tthreadActivityId: recipient.threadId\n"
        "\t} : resolveMSTeamsProactiveReplyTarget({\n"
        f"\t{_mark('teams-reply')}\n",
        _mark("teams-reply"),
        mode,
    )


def _patch_teams_payload(dist: str, mode: str) -> None:
    """Teams sendPayload (the message tool's path for most sends) ignored newRoot.

    Without a thread id the Teams send falls back to the stored conversation reference, so a
    newRoot send landed under the last thread the bot saw in that channel (Tenant D,
    2026-10-08). Pass newRoot through the shared handoff (text, media and card branches), strip
    `;messageid=` from the target, stamp the empty parent fields on the receipt, and let the
    adaptive-card sender forward newRoot to resolveMSTeamsSendContext.
    """
    if not _plugins_present(dist):
        return
    from _lib import die
    runtime = find_one(dist, "extensions/msteams/dist/.setup/channel.runtime-*.cjs", "function resolveMSTeamsThreadTarget")
    src = open(runtime, encoding="utf-8").read()
    marker = _mark("teams-payload")
    if marker in src:
        print(f"  already applied: {os.path.basename(runtime)}")
    else:
        head_old = (
            "\tsendPayload: async ({ cfg, to, text, mediaUrl, mediaAccess, mediaLocalRoots, mediaReadFile, payload, accountId, deps, onDeliveryResult, assertDirectAdapterHandoff, onPlatformSendDispatch, threadId }) => {\n"
            "\t\tconst effectiveAccountId = (0, openclaw_plugin_sdk_account_id.normalizeAccountId)(accountId ?? require_resolve_allowlist.resolveDefaultMSTeamsAccountId(cfg));\n"
            "\t\tconst handoff = {\n"
            "\t\t\tassertDirectAdapterHandoff,\n"
            "\t\t\tonPlatformSendDispatch\n"
            "\t\t};\n"
            "\t\tconst acceptedResults = [];\n"
            "\t\tconst deliveryTarget = resolveMSTeamsThreadTarget(to, threadId);\n"
        )
        head_new = (
            "\tsendPayload: async ({ cfg, to, text, mediaUrl, mediaAccess, mediaLocalRoots, mediaReadFile, payload, accountId, deps, onDeliveryResult, assertDirectAdapterHandoff, onPlatformSendDispatch, threadId, newRoot }) => {\n"
            f"\t\t{marker}\n"
            "\t\tconst effectiveAccountId = (0, openclaw_plugin_sdk_account_id.normalizeAccountId)(accountId ?? require_resolve_allowlist.resolveDefaultMSTeamsAccountId(cfg));\n"
            "\t\tconst handoff = {\n"
            "\t\t\tassertDirectAdapterHandoff,\n"
            "\t\t\tonPlatformSendDispatch,\n"
            "\t\t\t...newRoot === true ? { newRoot: true } : {}\n"
            "\t\t};\n"
            "\t\tconst stampNewRoot = (r) => {\n"
            "\t\t\tif (newRoot === true && r && typeof r === \"object\") {\n"
            "\t\t\t\tr.replyToId = \"\";\n"
            "\t\t\t\tr.threadId = \"\";\n"
            "\t\t\t\tr.root_id = \"\";\n"
            "\t\t\t}\n"
            "\t\t\treturn r;\n"
            "\t\t};\n"
            "\t\tconst acceptedResults = [];\n"
            "\t\tconst deliveryTarget = newRoot === true ? String(to).split(/;messageid=/i)[0] : resolveMSTeamsThreadTarget(to, threadId);\n"
        )
        if src.count(head_old) != 1:
            die(f"anchor not unique/missing ({src.count(head_old)}x) in {os.path.basename(runtime)}: sendPayload head")
        start = src.index(head_old)
        end = src.find("\n\t...(0, openclaw_plugin_sdk_channel_send_result.createAttachedChannelResultAdapter)(", start)
        if end < 0:
            die("teams-payload: end of sendPayload not found")
        body = src[start:end]
        ret_old = "return (0, openclaw_plugin_sdk_channel_send_result.attachChannelToResult)(\"msteams\", toMSTeamsOutboundResult(result));"
        ret_new = "return (0, openclaw_plugin_sdk_channel_send_result.attachChannelToResult)(\"msteams\", toMSTeamsOutboundResult(stampNewRoot(result)));"
        if body.count(ret_old) != 3:
            die(f"teams-payload: expected 3 result returns in sendPayload, found {body.count(ret_old)}")
        body = body.replace(head_old, head_new, 1).replace(ret_old, ret_new)
        if mode == "check":
            print(f"  anchor ok: {os.path.basename(runtime)}")
        else:
            open(runtime, "w", encoding="utf-8").write(src[:start] + body + src[end:])
            print(f"  patched: {os.path.basename(runtime)}")
    teams_send = find_one(dist, "extensions/msteams/dist/.setup/send-*.cjs", "async function sendAdaptiveCardMSTeams")
    replace_once(
        teams_send,
        "const { cfg, accountId, to, card } = params;\n"
        "\tconst ctx = await resolveMSTeamsSendContext({\n"
        "\t\tcfg,\n"
        "\t\taccountId,\n"
        "\t\tto\n"
        "\t});\n",
        "const { cfg, accountId, to, card } = params;\n"
        "\tconst ctx = await resolveMSTeamsSendContext({\n"
        "\t\tcfg,\n"
        "\t\taccountId,\n"
        "\t\tto,\n"
        "\t\tnewRoot: params.newRoot === true\n"
        f"\t\t{_mark('teams-card')}\n"
        "\t});\n",
        _mark("teams-card"),
        mode,
    )


def main() -> None:
    args = parse_args("channel newRoot (Mattermost + MS Teams)")
    _patch_runner(args.dist, args.mode)
    _patch_standard_params(args.dist, args.mode)
    _patch_tools(args.dist, args.mode)
    _patch_outbound(args.dist, args.mode)
    _patch_subagents(args.dist, args.mode)
    _patch_plugins(args.dist, args.mode)
    _patch_teams_payload(args.dist, args.mode)


if __name__ == "__main__":
    main()
