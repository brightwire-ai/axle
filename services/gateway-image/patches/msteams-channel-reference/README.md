# msteams-channel-reference

`@openclaw/msteams` sends proactively only to a conversation it has a stored reference for, so a bot
cannot post into a new channel (the per-tenant "Axle" channel, Casey 2026-10-13) until someone writes
there first. A bot installed in a team may post to any standard channel of that team; Bot Framework
needs the channel id and the tenant's serviceUrl, bot and tenant ids.

`findConversationReference` (`extensions/msteams/dist/.setup/send-*.cjs`): when no reference is stored
for a channel conversation id (`19:…@thread.tacv2` / `@thread.skype`), build one from any stored
channel reference of the gateway (same Entra tenant), with the target channel id and no reply-to
activity. Stored references and DMs behave as before; a team without the app installed still fails at
Bot Framework.

Applied in the Dockerfile plugin step after `mattermost-team-channels`; Cloud Build anchor-checks it and
runs `channel-reference.test.mjs`, as does CI. Verified applying together with `msteams-private-channel`
and `channel-new-root` on the published 2026.9.5 package.
