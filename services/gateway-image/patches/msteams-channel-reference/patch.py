#!/usr/bin/env python3
"""Proactive sends to a Teams channel the bot has not heard from yet.

@openclaw/msteams only sends to a conversation it has a stored reference for
("The bot must receive a message from this conversation before it can send
proactively"). A bot installed in a team may post to any standard channel of
that team; Bot Framework needs only the channel id plus the tenant's serviceUrl,
bot and tenant ids. When no reference is stored for a channel conversation id
(19:...@thread.tacv2 / @thread.skype), this patch builds one from any stored
channel reference of the same gateway (same Entra tenant), with the target
channel id. A missing install still fails at Bot Framework (403), unchanged.
Used for the per-tenant "Axle" channel (Casey 2026-10-13) and HA08 hub notices.
"""
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
from _lib import find_one, parse_args, replace_once  # noqa: E402

MARK = "/* axle msteams-channel-reference */"

OLD = """async function findConversationReference(recipient) {
	if (recipient.type === "conversation") {
		const ref = await recipient.store.get(recipient.id);
		return ref ? {
			conversationId: recipient.id,
			ref
		} : null;
	}"""

NEW = """async function findConversationReference(recipient) {
	if (recipient.type === "conversation") {
		const ref = await recipient.store.get(recipient.id);
		if (ref) return {
			conversationId: recipient.id,
			ref
		};
		""" + MARK + """
		const channelId = String(recipient.id).split(";")[0];
		if (/@thread\\.(tacv2|skype)$/i.test(channelId) && typeof recipient.store.list === "function") {
			for (const entry of await recipient.store.list()) {
				const base = entry && entry.reference;
				if (!base || !base.serviceUrl || base.conversation?.conversationType !== "channel") continue;
				const { activityId: _activityId, threadId: _threadId, ...rest } = base;
				return {
					conversationId: channelId,
					ref: {
						...rest,
						conversation: {
							...base.conversation,
							id: channelId,
							conversationType: "channel"
						}
					}
				};
			}
		}
		return null;
	}"""


def main() -> None:
    args = parse_args("msteams proactive channel reference")
    if not os.path.isdir(os.path.join(args.dist, "extensions", "msteams")):
        print("  extensions/msteams is not in this dist; skipped")
        return
    path = find_one(args.dist, "extensions/msteams/dist/.setup/send-*.cjs", "async function findConversationReference")
    replace_once(path, OLD, NEW, MARK, args.mode)


if __name__ == "__main__":
    main()
