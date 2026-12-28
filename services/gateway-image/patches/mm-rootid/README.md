# mm-rootid

**What it does.** Guarantees that a Mattermost `root_id` sent by the gateway is
a thread root, never a leaf post id. Three layers in the legacy patch:
`message-action-runner` prefers `toolContext.currentThreadTs` over
`currentMessageId` when `replyToMode` injects a reply target;
`channel-plugin-runtime` passes `threadId` through `sendText`/`sendMedia` and
the Mattermost message actions (which previously dropped it); `slash-state`
`sendMessageMattermost` resolves leaf to root with a GET and fails closed when
a thread intent produced an unthreaded post.

**Why it existed.** Two incidents (2026-08-26, 2026-08-27): Mattermost
returned `400 Invalid RootId` for leaf ids, agents then stripped threading and
created orphan channel roots; and a threadId-only send silently posted a
channel root because `threadId` was dropped before `createPost`.

**Assessment against openclaw@2026.9.5.**

- The Mattermost channel is no longer in core `dist/`; it ships as
  `@openclaw/mattermost@2026.9.5`. `root_id`, `Invalid RootId`,
  `mattermostMessageActions` and `sendMessageMattermost` do not appear in core.
  The plugin's runtime tracks a `turn.threadRootId` and filters posts with
  `post.root_id !== turn.threadRootId`, which suggests upstream now reasons
  about thread roots explicitly. Whether the leaf-to-root resolution and the
  threadId pass-through are fixed is UNVERIFIED without a live test.
- The core anchor `const currentMessageId = context.toolContext?.currentMessageId;`
  still exists in `message-action-runner-*.mjs`, so layer 1 could be ported if
  needed, but layers 2-3 would have to target the plugin package, which is
  installed separately and is not covered by this image's patch step.
- `channels.mattermost.replyToMode` is base-owned in the Axle spoke config
  (PRD 10.5). Setting it to `first` or `off` instead of `all` for tenants that
  do not need per-message threading removes the trigger for incident A
  without a patch.

**Decision.** Not enabled. `patch.py` is a fail-fast stub. Verify on the
canary with `@openclaw/mattermost@2026.9.5`: post in a thread from a persona,
reply to a leaf, and check `root_id` on the created posts. If the orphan-root
behaviour reproduces, file upstream and port layer 1 here plus a plugin-level
fix in `plugins/`.
