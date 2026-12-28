# channel-new-root

`message(action=send, newRoot=true)` starts a new Mattermost root or a new
Teams channel topic from a session that is already bound to another thread.
Omitting `replyTo` and `threadId` does not. `replyToMode` stays `all`.
`mm-rootid` stays off.

Contract: `docs/plan/channel-new-root-plan.md`. Receipt proof is an empty
parent (`replyToId` `""` and `root_id` `""` on Mattermost; the same empty
fields on the Teams send result). `ok: true` is not enough.

## RCA (openclaw 2026.9.5)

The same-channel parent is injected in the gateway runner, not by a
Mattermost-only reply flag.

`executeMessageSend` in `dist/message-action-runner-*.mjs`
(`src/infra/outbound/message-action-runner.ts`) calls
`resolveAndApplyOutboundReplyToId`. When `replyTo` is omitted, `replyToMode`
is not `off`, and the target is the current conversation, it writes
`actionParams.replyTo` from `toolContext.currentMessageId`.
`prepareOutboundMirrorRoute` then calls `resolveAndApplyOutboundThreadId`,
which calls the channel plugin's `threading.resolveAutoThreadId`.
`@openclaw/mattermost` `resolveMattermostAutoThreadId`
(`dist/.setup/channel-plugin-runtime-*.mjs`) returns `currentThreadTs` for
that same channel when `replyToMode` is `all`. The outbound adapter posts
with `rootId: replyToId ?? threadId`. After delivery, `annotateSourceDelivery`
in the same runner stamps `sourceReplyRoute=current-source` when
`isDeliveredCurrentSourceReplyAsync` (`source-reply-mirror-*.mjs`) reports
thread placement `match`.

`suppressesImplicitThreading` already returns true for `topLevel === true` or
`threadId === null`, but the agent tool does not send those, and omitting the
fields is what the skill documents. MS Teams still threads after that
suppression: `resolveMSTeamsSendContext` (`@openclaw/msteams`
`dist/.setup/send-*.cjs`) follows the stored conversation reference via
`resolveMSTeamsProactiveReplyTarget` when the tool omits a thread id.

## Patch

`newRoot=true` (or the string `"true"`) clears `replyTo`, `threadId`, and
`messageThreadId` for that send only, before either resolver reads them, and
`suppressesImplicitThreading` returns true. The flag is forwarded through
`sendMessage` and the outbound context. Mattermost records `root_id` from the
created post and sets `replyToId: ""` only when that verified root is empty.
Teams `newRoot` forces `replyStyle: "top-level"` (a new topic in the channel,
not a new 1:1), strips `;messageid=` from the target, and stamps empty
`replyToId`, `threadId`, and `root_id` on the send result.

`sessions_spawn` takes `channelPost: true` for a task whose objective is a
channel post. That is stored on the child session entry and drops `message`
from the hard subagent deny for that session only. A configured
`tools.subagents.tools.deny` entry still wins. The sidecar card turn keeps
`disableMessageTool: true`.

Core anchors are applied from `enabled.txt`. `@openclaw/mattermost` and
`@openclaw/msteams` are not in the openclaw tarball, so the Dockerfile runs
this patch again after those plugins are copied. A dist with neither plugin
skips the plugin anchors. A dist with only one of them fails.

`mattermost-comms` and `msteams-comms` live in agent-packs, not this repo.
They still need to drop the false "omit fields starts a root" claim, document
`newRoot` plus receipt verify, ban `newRoot` for acks in an existing thread,
and document `sessions_spawn` `channelPost`.

## Teams sendPayload (2026-10-08)

Live test on Tenant D: `message(action=send, channel=msteams, target=<channel>, newRoot=true)`
from a DM session landed under an existing thread. Core routed the send through the Teams
`sendPayload` adapter, which this patch did not cover. Without a thread id the Teams send falls back
to the stored conversation reference (the last thread the bot saw in that channel). The receipt had
no `root_id` stamp, which only the patched `sendText` adds.

Hunks `teams-payload` and `teams-card`: `sendPayload` takes `newRoot`, strips `;messageid=` from the
target, passes `newRoot` to the text, media and adaptive-card senders through the shared handoff, and
stamps empty `replyToId`, `threadId` and `root_id` on the receipt. `sendAdaptiveCardMSTeams` forwards
`newRoot` to `resolveMSTeamsSendContext`. Test: `teams-payload.test.mjs` against a patched
`@openclaw/msteams` (fails on the unpatched package).
