#!/usr/bin/env python3
"""Make private-channel @mentions start a Teams agent turn."""
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
from _lib import find_one, parse_args, replace_once  # noqa: E402

args = parse_args("msteams private-channel mentions")

allowlist = find_one(
    args.dist,
    "extensions/msteams/dist/.setup/*.cjs",
    "function wasMSTeamsBotMentioned(activity)",
)
handler = find_one(
    args.dist,
    "extensions/msteams/dist/.setup/*.cjs",
    "skipping message (mention required)",
)

# Raw strings: the JavaScript source is written exactly as it appears here.
MENTION_FN = r"""function wasMSTeamsBotMentioned(activity) {
	// axle msteams-private-channel: private-channel mentions often carry a different id than recipient.id.
	const botId = activity.recipient?.id;
	if (!botId) return false;
	const botKey = String(botId).replace(/^28:/i, "").trim().toLowerCase();
	const botName = String(activity.recipient?.name || "").trim().toLowerCase();
	const entities = activity.entities ?? [];
	const entityHit = entities.some((e) => {
		if (e?.type !== "mention" || !e.mentioned) return false;
		if (e.mentioned.id === botId) return true;
		const mentionedKey = String(e.mentioned.id || "").replace(/^28:/i, "").trim().toLowerCase();
		if (mentionedKey && mentionedKey === botKey) return true;
		const name = String(e.mentioned.name || "").trim().toLowerCase();
		return Boolean(botName) && name === botName;
	});
	if (entityHit) return true;
	if (!botName) return false;
	const text = String(activity.text || "");
	const escaped = botName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	return new RegExp(`<at[^>]*>\\s*${escaped}\\s*</at>`, "i").test(text);
}"""

replace_once(
    allowlist,
    """function wasMSTeamsBotMentioned(activity) {
	const botId = activity.recipient?.id;
	if (!botId) return false;
	return (activity.entities ?? []).some((e) => e.type === "mention" && e.mentioned?.id === botId);
}""",
    MENTION_FN,
    "axle msteams-private-channel: private-channel mentions",
    args.mode,
)

replace_once(
    handler,
    """	const isDirectMessage = convType === "personal" || !convType && !activity.conversation?.isGroup;
	const hasConflictingConversationScope = isDirectMessage && (activity.conversation?.isGroup === true || activity.channelData?.team !== void 0 || activity.channelData?.channel !== void 0);""",
    r"""	// axle msteams-private-channel: a 19:…@thread id with team or channel data is a channel, not a DM.
	const channelShaped = /^19:.+@thread\./i.test(conversationId) && (activity.channelData?.team !== void 0 || activity.channelData?.channel !== void 0);
	const isDirectMessage = !channelShaped && (convType === "personal" || !convType && !activity.conversation?.isGroup);
	const hasConflictingConversationScope = isDirectMessage && (activity.conversation?.isGroup === true || activity.channelData?.team !== void 0 || activity.channelData?.channel !== void 0);""",
    "axle msteams-private-channel: a 19:",
    args.mode,
)

replace_once(
    handler,
    """	if (!params.rawBody && params.advertisedMedia.length === 0 && !mayRecoverGraphMedia) {
		params.log.debug?.("skipping empty message after stripping mentions");
		return null;
	}""",
    """	if (!params.rawBody && params.advertisedMedia.length === 0 && !mayRecoverGraphMedia) {
		if (!require_resolve_allowlist.wasMSTeamsBotMentioned(activity)) {
			params.log.info("skipping empty message after stripping mentions", { conversationId: params.conversationId });
			return null;
		}
		params.rawBody = "Hello";
	}""",
    'params.rawBody = "Hello"',
    args.mode,
)

replace_once(
    handler,
    """				log.debug?.("skipping message (mention required)", {
					teamId,
					channelId,
					requireMention,
					mentioned
				});""",
    """				log.info("skipping message (mention required)", {
					teamId,
					channelId,
					conversationType,
					membershipType: activity.channelData?.channel?.membershipType,
					recipientId: activity.recipient?.id,
					requireMention,
					mentioned
				});""",
    "membershipType: activity.channelData?.channel?.membershipType",
    args.mode,
)

replace_once(
    handler,
    """	const conversationType = (sdkCtx.activity?.conversation?.conversationType ?? "").toLowerCase();
	const isThreadable = conversationType === "channel" || conversationType === "groupchat";""",
    r"""	const conversationType = (sdkCtx.activity?.conversation?.conversationType ?? "").toLowerCase();
	const channelShapedReply = /^19:.+@thread\./i.test(String(conversationId).split(";")[0]) && (sdkCtx.activity?.channelData?.team !== void 0 || sdkCtx.activity?.channelData?.channel !== void 0);
	const isThreadable = conversationType === "channel" || conversationType === "groupchat" || channelShapedReply;""",
    "channelShapedReply",
    args.mode,
)
