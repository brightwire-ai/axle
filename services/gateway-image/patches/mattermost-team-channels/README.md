# mattermost-team-channels

**Problem (Brightwire, 2026-10-08).** `@openclaw/mattermost` lists directory channels by bare
name. A server with several teams has one `town-square` per team (Brightwire has nine), so
`message(action=send, target="town-square")` fails as ambiguous. The inbound context names the
channel but not the team, so the agent cannot pick one.

**Patch.** `listMattermostDirectoryGroups` (`extensions/mattermost/dist/.setup/channel.runtime-*`)
fetches the bot's teams once per listing and:

- names each entry `<team-name>/<channel-name>` (for example `brightwire/town-square`);
- adds `<team-id>/<channel-name>` to the entry handle, so the inbound `group_space` (the team id
  of the current conversation) plus a channel name resolves to one channel;
- keeps the bare name and display-name matches, so unique names behave as before.

A bare name that exists in several teams stays ambiguous by design.

**Applied** in the Dockerfile's plugin step (the plugin tree is copied after `apply.sh` runs), like
`msteams-private-channel`. `cloudbuild.yaml` anchor-checks it against the upstream tarball and
runs `team-channels.test.mjs` on a patched copy.

**Test.** `OPENCLAW_DIST=<patched dist> node --test team-channels.test.mjs`: bare `town-square`
across three teams is ambiguous; `brightwire/town-square`, `sales/town-square` and
`<team-id>/town-square` each resolve to one channel; unique names and display names still resolve.

## `channel:<name>` targets (2026-10-08)

Live test B on Brightwire (hub-agent → antonio-admin, "start a new thread in the brightwire team's
Town Square"): the agent sent to `channel:town-square`. The `channel:` prefix marks the target as
id-like, so it skips the directory; `resolveChannelIdByName` (`slash-state-*`) then returned the
first team with a `town-square` (marketing) and the post went to the wrong team without an error.

Hunk `by-name`: `resolveChannelIdByName` accepts `<team-name>/<channel>` and `<team-id>/<channel>`;
a bare name that exists in several teams now fails with
`exists in N teams (a, b, …); name the team: <team>/<name>, or <group_space>/<name>`,
which the agent sees in the tool result; a name that exists once still resolves.
