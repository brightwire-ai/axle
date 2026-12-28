# Hub Mattermost hostname: `hub-threads.axle.example.com`

Casey locked the hub Mattermost public hostname to the slug-threads convention:
`hub-threads.axle.example.com`. Live today: `chat.axle.example.com`.

Spoke Mattermost already uses `module.hostnamePrefix: threads`
(`{slug}-threads.axle.example.com`). Spoke `*-chat` is **Open WebUI**, not Mattermost.
Do not rename spoke chat hosts as part of this work.

Internal names stay: Argo Application `hub-chat`, Secret Manager `platform--hub-chat--*`,
chart values key `chat.*`, `controlApi.chat`, table `hub_chat_credentials`.

## Chart

- Default public host: `hub-threads.<domain>` (`axle-hub.chatHostname`).
- Fleet sets `chat.hostname` explicitly.
- `chat.legacyHostnames` adds extra HTTPRoute hostnames during cutover (keep
  `chat.axle.example.com` until bookmarks and SSO are moved).

## Fleet (see your-org-fleet)

- `hub/values.yaml` `chat.hostname` + `chat.legacyHostnames`
- `bootstrap/values/hub-chat.yaml` `global.siteUrl`
- Keycloak hub-realm client `mattermost` redirect URIs / webOrigins (dual during cutover)
- `hub/agents-values.yaml` placeholder `HUB_CHAT_URL`

`controlApi.chat.url` is empty in fleet: `MATTERMOST_URL` follows `chat.hostname`.

## Apply (Casey gated)

Do **not** sync Argo or change DNS until the residual cutover checklist on the Hub
Operations card is approved. Wildcard cert/DNS `*.axle.example.com` already covers
`hub-threads`; no terraform cert PR is required for the new name.

1. Merge axle chart PR (helper default + `legacyHostnames`) and pin/sync hub chart if needed.
2. Merge fleet PR (hostname, dual Keycloak redirects, siteUrl, `HUB_CHAT_URL`, legacyHostnames).
3. Sync `hub` + `hub-chat` Applications. Confirm both hosts answer `/api/v4/system/ping`.
4. SSO canary on the new host; then remove legacy hostname + old Keycloak redirect in a follow-up.
5. Optional: HTTP 301 from `chat.axle` → `hub-threads` if bookmarks must keep working after legacyHostnames drop.
