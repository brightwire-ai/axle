---
name: axle-announcements
description: "Post one announcement in a spoke's Axle channel (the Teams \"Axle\" channel, or the Hub Agent channel on a Mattermost spoke), through Axle MCP tenants_announce. Use when the hub admin asks to tell a spoke about a platform change, planned maintenance or an outage. Do NOT use for routine requests or questions to the spoke agent (use hub_conversation), for anything that needs a reply in the same step, or for a spoke with neither a Teams Axle channel nor a Mattermost Hub Agent."
---

# Axle channel announcements

Load it at run time with `docs_read`, repo `platform`, path `docs/skills/hub-admin/axle-announcements/SKILL.md`.

The text is posted exactly as written, as a new post starting "Brightwire: ". No agent turn runs and nothing is reworded.

- Teams spoke: the spoke's own Teams bot posts in the spoke's Axle channel. Microsoft lets an app post to a channel only as its installed bot, so the post shows as the spoke's bot, not a hub user.
- Mattermost spoke: the Hub Agent bot (`@hub-agent`) posts in the spoke's Hub Agent channel (usually `<team>/hub`).

## Steps

1. Confirm the slug and the exact text with the hub admin. Plain text, line breaks allowed, under 1,988 characters. No client or matter content, no secrets, no internal ids a customer would not understand.
2. `tenants_announce` with `slug` and `message`. It returns an announcement `id` with status `queued`.
3. `tenants_announcement_get` with `slug` and `announcementId` until the status is `done` or `failed` (seconds, normally). `posted: true` with a `messageId` is the post (a Teams message id, or a Mattermost post id).
4. Report the slug, the text as posted, and the message id. On `failed`, report the `error` as given.

## Refusals

- 409: the spoke has neither a Teams Axle channel (`gateway.channels.msteams.hubNotices.target`) nor a Mattermost Hub Agent (`gateway.channels.mattermost.hubAgent`) in its fleet values. Recording one is a fleet values change.
- 429: 10 announcements to that spoke in the last 24 hours.
- 403: not a hub-admin session bound to hub.

## Replies

A person who @mentions the bot in the announcement thread reaches the spoke's `main` agent, which answers there. Those replies do not come back to the hub on their own.
