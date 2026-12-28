# msteams-private-channel

`@openclaw/msteams@2026.9.5` drops a private-channel message before it becomes
an agent turn, and the drop is not an info log.

Two checks cause it:

- `wasMSTeamsBotMentioned` returns true only when `entities[].mentioned.id`
  equals `activity.recipient.id`. Private-channel mentions often use a
  different id (Teams app id, or the same id with or without the `28:` prefix)
  while the display name still matches. `requireMention` then skips the
  message at debug level, so Cloud Logging shows a webhook 200 and no session.
- A message whose text is only the `<at>` tag is stripped to empty and skipped
  the same way. That is how a private-channel install is usually tested.
- A channel-shaped conversation (`19:…@thread.tacv2`) that arrives with
  `conversationType: personal` plus `channelData.team` or `channelData.channel`
  is dropped as "conflicting conversation scope". Real DMs use `a:` or
  `@unq.gbl.spaces` ids, so this does not reclassify a direct chat. The check
  is inlined. `looksLikeMSTeamsThreadConversationId` exists in the plugin but
  is not exported, and calling it throws on every inbound message.

The patch is applied by the Dockerfile after the msteams plugin is copied into
`dist/extensions`. It is not listed in `enabled.txt`: that file runs against
the openclaw tarball, which does not contain this plugin. `cloudbuild.yaml`
packs `@openclaw/msteams` and runs `--mode check` so a version bump fails
before the image build.
