# Spoke Hub Agent

Each spoke with the Mattermost channel has one bot, `hub-agent` ("Hub Agent"). The hub admin and the
Hub Admin Assistant use it through `hub_conversation` with `mode: chat` to talk to a spoke agent where
the spoke's people can see it, and to test chat behavior (threads, mentions, new posts). The Control API
`run-turn` stays the primary hub-to-spoke path. Design: PRD `hub-admin-mcp-conversations` v0.3, plan
increment 2 (cards HA01–HA09).

## Facts (verified on Brightwire, 2026-10-08)

- mmctl local mode cannot `bot create`; create a user and `user convert --bot`.
- A bot token authenticates with `ServiceSettings.EnableUserAccessTokens=false` and is exempt from the
  server's MFA enforcement. Do not turn personal access tokens on for this.
- The spoke agents answer a Hub Agent @mention like any other post.
- Name channels with their team (`brightwire/town-square`): several teams can share a channel name.

## Provision one spoke

```bash
KUBECONFIG=~/.kube/axle-config tools/hub-agent/provision-spoke-hub-agent.sh \
  --slug <slug> --team <primary team> [--team-display "<display name>"] --personas <bot usernames, comma separated> --dry-run
# then the same without --dry-run
```

The script is idempotent: it creates the spoke Mattermost team if missing, ensures the standard
channels (`town-square`, `off-topic`, and `hub`) exist, creates the `hub-agent` bot account, adds
`hub-agent` and the named `--personas` bots to the team and to each of those channels, and writes a
token straight into Secret Manager as `tenant--<slug>--MATTERMOST_HUB_AGENT_TOKEN` (never
printed). `--rotate` writes a new token version; revoke the old token afterwards with
`mmctl --local token list hub-agent` / `token revoke <id>`.

`--registration` reads `agents[].id` and uses those ids as the chat bot usernames. A persona id is not always the Mattermost bot username. When a spoke maps a persona to a different bot username, pass `--personas` with the actual bot usernames. An explicit `--personas` overrides the ids from the registration. A membership add that names a missing user fails the script before the token is stored.


## Wire it into the gateway

In `your-org-fleet/spokes/<slug>/values.yaml`:

- add `MATTERMOST_HUB_AGENT_TOKEN` to `secrets.extra`;
- set `gateway.channels.mattermost.hubAgent.enabled: true` (team and channel default to the primary team
  and `hub`), on a chart and sidecar that carry HA01/HA04.

## Verify

`hub_conversation` with `slug: <slug>`, `persona: main`, `mode: chat`, a short test brief. Expect a
Hub Agent post in `<team>/hub` mentioning the persona bot, the agent's reply in that thread, and the
relay in the hub thread with the spoke post id.

## Remove

`mmctl --local user deactivate hub-agent`, disable the secret versions, and set `hubAgent.enabled: false`.

## Teams spokes: hub notices

A Teams spoke has no Hub Agent user (PRD v0.3 H7 / D4, plan HA08). Instead, after a hub admin's
`hub_conversation` in mode `turn` on that spoke finishes, the spoke's own Teams bot posts one plain-text
note in a tenant channel: `Hub request (hub admin <email> via the assistant) to <persona>: <brief, first
300 chars>` and `Outcome: <reply, first 500 chars>` (or `Not completed (<status>).`). To turn it on, set
`gateway.channels.msteams.hubNotices: { enabled: true, target: "conversation:19:<id>@thread.tacv2" }` in
`your-org-fleet/spokes/<slug>/values.yaml`; the Control API reads it from the fleet repo at each
completion (nothing is rendered, no Argo sync is needed) and issues a hub-only `hub-notice` directive,
which the sidecar sends through the gateway `message.action` RPC (operator.write). The target is the Teams
conversation id of a channel the bot is installed in (from a bot message's conversation id or the Teams
channel link). Chat mode, sweeps, tickets, hub-agent turns and spokes without `hubNotices` get no note;
the audit shows `conversation.hub_notice` (or `conversation.hub_notice_failed`) on the hub, and the
directive result shows `posted` and the Teams message id.
