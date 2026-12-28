#!/usr/bin/env node
// msteams-channel-reference, re-expressed by top-level name for
// @openclaw/msteams 2026.11.34 and the 2026.12 builds.
//
// Same behavior as services/gateway-image/patches/msteams-channel-reference/patch.py
// (see its README.md): a proactive send to a Teams channel the bot has no
// stored reference for builds one from a stored channel reference of the same
// gateway. A missing install still fails at Bot Framework, unchanged.
//
// This plugin package is still published formatted (CommonJS). The pin's
// script fails on it because upstream inlined findConversationReference into
// resolveMSTeamsSendContext, where the store is a local variable.
// Forms shown:
//   scoped anchor  the conversation branch inside resolveMSTeamsSendContext
//                  becomes a call to a named function;
//   add function   findConversationReference is added back as a top-level
//                  function, so the patch's own behavior test can load it.
//
//   node patch.mjs --dist <openclaw dist> [--root <package root>] --mode apply|check
import { commitAll, findModule, main } from '../lib/named-patch.mjs';

const MARK = '/* axle msteams-channel-reference */';

const INLINE_OLD = `if (recipient.type === "conversation") {
	const ref = await store.get(recipient.id);
	return ref ? {
		conversationId: recipient.id,
		ref
	} : null;
}`;

const INLINE_NEW = `if (recipient.type === "conversation") return findConversationReference({
			...recipient,
			store
		});`;

const FIND_NEW = `async function findConversationReference(recipient) {
	if (recipient.type !== "conversation") return null;
	const ref = await recipient.store.get(recipient.id);
	if (ref) return {
		conversationId: recipient.id,
		ref
	};
	${MARK}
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
}`;

await main('msteams proactive channel reference (name-scoped)', ({ dist, mode }) => {
  const send = findModule(dist, {
    dir: 'extensions/msteams/dist/.setup',
    declares: 'resolveMSTeamsSendContext',
    marker: MARK,
  });
  send.replaceInFunction('resolveMSTeamsSendContext', INLINE_OLD, INLINE_NEW);
  send.insertAfterFunction('resolveMSTeamsSendContext', FIND_NEW);
  commitAll([send], mode);
});
