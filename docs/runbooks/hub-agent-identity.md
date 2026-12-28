# Hub agent identity

Each spoke has one hub agent identity, named `hub-agent-<spoke>`, labeled Hub agent. Hub Ops (agent id `main`), a board-owner hub agent, and the hub-admin assistant share that identity when they send a direct turn to a spoke agent through `hub_conversation`. The audit line is `Hub agent (<name>) for <person>`.

This is not a Microsoft Teams post and not the Mattermost bot. Nothing is posted in Teams by default. The Mattermost bot username `hub-agent` is a different account; see `docs/runbooks/spoke-hub-agent.md`.

The identity is not an admin. Admin is a human role. An agent display name that is `admin` or `hub-admin` is refused.

## No separate credential

Nothing new is created, rotated, or stored for this identity. This record is not an Entra application. Graph permissions for an Azure deployment are [the permissions manifest](entra-consent-manifest.md). Do not add a Graph role to this identity.

`hub_conversation` already authenticates the caller to the control API: a hub-admin person, or a hub agent that names the person it acts for. Microsoft actions use the spoke's existing consented Entra application (app-only). No Microsoft user account and no Microsoft license are added. No broker-held secret is required.

Fail closed stays on the identity record. `state` other than `ready`, or `killSwitch: true`, refuses a spoke turn before transport. SharePoint `hubAgent: false` refuses the Microsoft calls before Graph.

## What is stored

`spokes/<spoke>/values.yaml` carries only:

```yaml
hubAgentIdentity:
  state: declared
  killSwitch: true
```

`state` is `declared`, `ready`, `disabled`, or `revoked`. `killSwitch: true` refuses before transport. Any other key is refused. The file never holds a credential.

SharePoint tool policy is separate, on the hub, under `mcp.servers.sharepoint.tenantPolicy.<spoke>`:

- `hubAgent: false` (default) is the tool kill switch. `true` means the switch is off.
- When the switch is off, a stamped turn may call `sharepoint_list_sites` and `sharepoint_list_drives` for read-only site and drive metadata. When the tenant site allowlist is set, those lists are already limited to it. No new fleet value is required.
- `sharepoint_download_file` on that turn is not a general download. It is allowed only for a `drive_id` / `item_id` pair named on the stamp or on the active fetch directive, and only when the file is a media type the runner fetch accepts (`site/media/<file>` with an image, PDF, or font extension; SVG and Office files stay refused by runner grants). The control-api runner sends that pair as it downloads the one file the brief named. A direct call for any other item fails closed before Graph. The refusal names the reason and the audit line `Hub agent (<name>) for <person>`. The call is app-only.
- `hubAgentTemplates` lists site templates `sharepoint_create_site` may use for this actor. The existing site-create gates still apply.

Private `hub_conversation mode=turn` on a spoke also grants a narrow Office path. The sidecar mints an expiring capability only for `CONVERSATION` run-turns whose correlation matches the conversation UUID. Chat, verification, mention, and board turns do not receive it. The exact-session actor plugin strips caller-supplied `x-axle-private-office` headers, then emits the live stamp capability. The governed gateway checks its tenant, expiry and audit line and signs all fields with actor signature `a4`; SharePoint verifies that signature. `a1`/`a2` cannot grant Office authority.

This path allows `sharepoint_list_folder` and `sharepoint_get_item` metadata for destination discovery, and `sharepoint_upload_file` for a new `.docx` with `conflict: fail` (the upload behind `office_document_save`). Text uploads, replace/rename conflicts, non-DOCX formats, invalid Word packages and macro/binary packages refuse. The existing write switch, per-tenant credentials, site/drive allowlist and byte caps still apply. No folders are created, no existing files are overwritten, and no sharing or delete grant is added. Allowed and refused calls retain `hub-agent.audit` with the requesting person.

`sharepoint_download_file` can retrieve only a DOCX successfully saved by this same tenant and conversation turn. A bounded in-process receipt binds site, drive, returned item id and SHA-256 of the saved bytes. Changed bytes or a different turn/item refuse. Receipts are not credentials and expire with the capability (at most two hours). A SharePoint restart, eviction or request landing on another replica fails closed; keep save and retrieval in one turn and on the same server process. This does not grant access to pre-existing Word files or alter runner fetch policy.

Roll out the SharePoint verifier, governed gateway signer, sidecar mint and gateway actor plugin together before using the private Office path. Mixed/older versions grant no Office authority; the draft PR is a core change requiring human merge under ADR-006.

The sidecar MCP proxy forwards the Office scope only on its SharePoint route, for the exact hub-agent actor, and when the scope, tenant and audit line match a private turn currently executing in that sidecar. Merely supplying a correctly shaped header does not qualify. Clearing or replacing the stamp revokes the transport grant; expiration, process restart, a different tenant, a human actor or another MCP route drops it. The proxy continues to strip caller tenant and signature headers. The hub gateway still validates and signs the forwarded scope.

The actor plugin is delivered in the signed agent pack (`pack.plugins`), not by rebuilding the gateway image. Publish and adopt the sidecar's scope mint **and MCP proxy transport**, plus the SharePoint verifier and governed-gateway signer, before adopting the actor-plugin pack and running the private Office check.

The fetch that puts a file into the dev site is not a SharePoint tool. It is the runner op the spoke agent already files:

```json
{"op": "fetch", "path": "site/media/<file>", "sharepoint": {"drive_id": "<id>", "item_id": "<id>"}}
```

That op runs only when the tenant runner policy lists `fetchSources: ["sharepoint"]`. The path has to be a media file under `site/media/`. The drive has to belong to that spoke. The audit line on `runner.created` is the same `Hub agent (<name>) for <person>` line. The download the runner makes is the same pair and the same media file; it is not permission to read every file the spoke's Entra app can see.

Teams has no hub-agent action. Every Teams tool refuses this actor. A human turn and a spoke-agent turn are unchanged: their SharePoint calls do not use this grant.

The gateway plugin puts that actor on a loopback `/mcp/` or `/control-api/` call only for the tool call that is in flight. The session is the one on that tool call. A call with no in-flight session, or with two different sessions in flight at once, sends no actor header. The previous turn's session is not used.

## Create

A new spoke gets the block above from `tools/migrate/provision-spoke.sh`. That is a declaration, not a commission. `state` stays `declared` and `killSwitch` stays `true`, so spoke turns fail closed.

Commissioning is config, after the declaration exists. In the spoke values file set `state: ready` and `killSwitch: false`. On the hub SharePoint policy set `hubAgent: true`, and `hubAgentTemplates` if site creation is in scope. On the tenant runner policy set `fetchSources: ["sharepoint"]` if the fetch into `site/media/` is in scope. Do not combine declaration and commissioning.

## Rotate

There is no credential to rotate. Leave the identity as it is.

## Revoke

Set `state: revoked` and `killSwitch: true`. Revoked refuses before the kill switch and before any transport. Set SharePoint `hubAgent: false`. Do not delete the identity block; a missing block is `identity_not_ready`, which is a different fact from revoked.

`disabled` is the temporary stop: same fail-closed result, and restore is allowed. `revoked` is the retirement.

## Restore

- From `disabled`: set `state: ready` and `killSwitch: false`. Set SharePoint `hubAgent: true` only for the actions Casey has approved, and `fetchSources: ["sharepoint"]` only if the runner fetch should run.
- From `revoked`: Casey decides whether the identity is commissioned again. The same files change. A revoked identity is not restored by turning the kill switch off alone; `state` has to leave `revoked`.

Teams stays refused. No Microsoft user is created.
