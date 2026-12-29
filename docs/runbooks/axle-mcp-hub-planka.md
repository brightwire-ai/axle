# Hub Planka on Axle MCP

Hub-admin assistants (Cursor, Claude, Codex, Grok via Cursor) read and write Hub Planka through `https://mcp.axle.example.com/mcp`. They do not get a local Planka MCP install. Spoke agents keep using the governed gateway and in-cluster mcp-planka. This edge cannot name a spoke tenant.

The assistant recipe is the skill [planka-desk](../skills/hub-admin/planka-desk/SKILL.md) ([hub-admin skills](../skills/hub-admin/README.md)). This runbook is the operator depth: flags, credentials, enable order, and AuthZ. Skills do not replace it.

## Role ladder

This route is the hub-admin rung of the human role ladder ([human role ladder](../prd/human-role-ladder-prd.md), [MCP decision surface](../prd/operator-mcp-decisions-prd.md)). Hub admin is the only hub person. Membership is the Keycloak group `hub-admins` in the hub realm. The legacy `operators` group was retired on 2026-10-08 and no longer maps to any role.

The assistant is that hub admin for the whole session. It shares the human's Keycloak identity with Planka: the OIDC subject and verified email must match a binding, and a write uses that person's Planka key. The shared hub tenant key is the sweep's credential. It is not a human author.

Spoke user and spoke admin are the planned tenant rungs. Their Axle MCP sign-in is the Planka card [Spoke sign-in — Pulse edits the Keycloak group](https://boards.axle.example.com/cards/1877043990558148052) (planned). That card puts spoke-user and spoke-admin membership in the tenant realm, and Pulse edits the Keycloak group. This pull request does not build that sign-in.

A spoke principal must not use hub Planka writes on this edge. `POST /api/hub/planka` admits a human `hub-admin` whose binding is `hub`. A tenant-realm token, a `tenant:<slug>` binding, a spoke user, and a spoke admin receive 403 (`spoke principals cannot use hub Planka on this edge`) and no write is sent. Spoke board work stays on that spoke's governed gateway.

## Design

Three options were considered:

| Option | What it would do | Why it was not chosen |
|---|---|---|
| A. mcp-axle calls mcp-planka directly | Forward `planka_*` with `X-Axle-Tenant: hub` | mcp-planka trusts only a gateway signature. Giving the edge the signing key, or skipping it, would let a bug name any tenant |
| B. Reimplement Planka writes on the Control API | New REST routes that talk to Planka | Duplicates `services/mcp/planka` and a second credential path |
| C. Mint a governed-gateway token for the human | Hand the assistant a tenant JWT | `tokens:mint` is forbidden for the human role, and a tenant JWT can be pointed at a spoke |

The chosen path is a typed proxy:

1. Axle MCP advertises `planka_*` tools when the catalog flag is on.
2. The edge posts `{ name, arguments }` to `POST /api/hub/planka` with the exchanged Control API token. The caller's MCP token is not forwarded.
3. The Control API accepts only a human `hub-admin` whose binding is `hub`, the same Keycloak user the assistant is signed in as. Only the `hub-admins` group maps to `hub-admin`; the retired `operators` group is refused. Spoke principals, other tenant-bound humans, the hub token, and hub-agent tokens are refused before a write. The OIDC client (`azp`) must be `mcp-axle`, `cursor`, `claude-code`, or `codex`. A self-registered MCP client is not a new `azp`: standard token exchange issues the control-api token with `azp` `mcp-axle`, and the person's groups are unchanged. Do not add dynamic client ids to this list.
4. Reads may call mcp-planka through the governed gateway as tenant `hub` with no persona header, on the hub tenant API key (`int--planka--hub--API_KEY`). That key is the sweep's. It is not used for a human-driven write or comment.
5. Writes and comments call mcp-planka only after the OIDC subject and verified email match a binding. The Control API mints a short-lived token with audience `axle-governed-gateway-human` and claim `{ sub, email }`. The gateway signs `X-Axle-Human-Subject` and `X-Axle-Human-Email` (`h1`). mcp-planka uses `int--planka--hub--HUMAN_<LOCAL>_<HASH>_API_KEY` for that email and never falls back to the tenant key. Planka then shows that person's user as the author.
6. Every tool that names a project, board, list, or card must land in an allowlisted project. The default is **Axle platform** and **Hub operations**. Other hub projects are removed from list and mention results.
7. Audit events `hub.planka.call`, `hub.planka.denied`, and `hub.planka.error` store the OIDC email (`data.email`), the Keycloak subject (`data.oidcSubject`), ids, and field names. They do not store comment text, descriptions, or secrets. The actor string stays `human:<email> via <client>`. mcp-planka's `mcp.mutation` line names the same email when the write used that person's key.

## Flags

Both default off. Set them in fleet `hub/values.yaml` under `hubPlanka` (chart `charts/axle-hub/values.yaml`). The chart renders the same switches into control-api and mcp-axle.

| Values key | Env | Effect |
|---|---|---|
| `hubPlanka.enabled` | `HUB_PLANKA_ENABLED`, `MCP_AXLE_PLANKA_ENABLED` | Catalog and route. Off: tools are absent from `tools/list` and calls are refused |
| `hubPlanka.allowWrites` | `HUB_PLANKA_ALLOW_WRITES`, `MCP_AXLE_PLANKA_ALLOW_WRITES` | Write tools. Off: reads still work when `enabled` is true |
| `hubPlanka.projects` | `HUB_PLANKA_PROJECTS` | Exact project names. Default `Axle platform,Hub operations` |
| `hubPlanka.humanWrites` | `HUB_PLANKA_HUMAN_WRITES` | Per-person write path. Off: a write fails closed and does not call the gateway. On only after this release's mcp-planka and gateway are running |
| `hubPlanka.admins` | `HUB_PLANKA_HUMAN_BINDINGS` | `{email, subject, plankaUserId}` for each hub admin. `plankaUserId` is optional and a quoted string (Planka ids are 64-bit and lose digits as numbers); without it `planka_list_mentions` returns `answered: null`. Empty: every write fails closed. Also mounts that admin's key into mcp-planka when `hub` is a planka tenant |

Upstream `MCP_PLANKA_ALLOW_WRITES` on mcp-planka still applies. If it is not `true`, mcp-planka refuses the write and changes nothing. This edge does not bypass that switch.

## Authorship

Each hub admin's assistant is that person. Planka (and, later, [Mattermost](./axle-mcp-hub-mattermost.md)) must show the Keycloak user, not a shared hub account.

| | Credential | Shows up as |
|---|---|---|
| Sweep, fast path, and Axle MCP reads used to check the allowlist | `int--planka--hub--API_KEY` | The Planka user that owns the tenant key. Not a human write |
| Axle MCP write or comment | `int--planka--hub--HUMAN_<LOCAL>_<HASH>_API_KEY` | The Planka user the human-admins hook minted that key for |

`<LOCAL>` is the email's local part, lower-cased, with non-alphanumeric runs turned into `_`, trimmed, and cut at 32 characters. `<HASH>` is the first 8 hex characters of SHA-256 of the whole lower-cased email, upper-cased. `casey@example.test` is `HUMAN_CASEY_D4CCFA84`. The secret name is `int--planka--hub--HUMAN_CASEY_D4CCFA84_API_KEY`. The file on mcp-planka is `hub__HUMAN_CASEY_D4CCFA84_API_KEY`.

The binding matches Keycloak `sub` and verified `email` together. Email alone, or subject alone, is not enough. A caller cannot pass `persona`, `slug`, or another person's subject.

`HUB_PLANKA_HUMAN_WRITES` stays false in this chart until the gateway and mcp-planka from this release are the ones serving traffic. An older gateway rejects the human-audience token, so the write does not run as the tenant key. Turn the flag on only after that rollout. An older mcp-planka would ignore the human headers and use the tenant key; do not enable the flag before this image is running.

## Generated hub: the tenant key

A generated Azure hub does not start with `int--planka--hub--API_KEY`. The identities hook
(`modules/planka/chart/scripts/identities.sh`) mints one key per persona
(`int--planka--hub--MAIN_API_KEY`, and the other seats) and never mints the tenant key. Axle MCP
reads and the project sweep call Planka with that tenant key and no persona. Until it exists, every
`planka_*` read fails with `Planka tenant key for 'hub' is not configured`.

Planka 2.1 holds one API key per user. The tenant key and the `main` persona key are the same value
stored under two names. They are not two keys, and they are not a human's key. The Planka user that
owns them on a generated hub is `main`, the user the identities hook creates. A human admin's writes
use `int--planka--hub--HUMAN_<LOCAL>_<HASH>_API_KEY` and stay fail-closed until that separate user
exists. The Azure order is the next section. Standing projects are in
[Argo CD bootstrap](argocd-bootstrap.md) under "Standing projects".

On Azure the vault name uses dashes. The logical name `int--planka--hub--API_KEY` is the secret
`int--planka--hub--API-KEY`, tagged `axle-name=int--planka--hub--API_KEY`. The main persona key is
`int--planka--hub--MAIN-API-KEY`.

`tools/install/hub-keys.sh` copies the main persona key into the tenant key when the tenant key is
absent. It does not print the value. If the main key is not in the vault yet (hub-boards has not
synced), it logs that and exits 0; run it again after hub-boards is Synced and Healthy. If the
tenant key is already present, the script calls Planka `GET /api/users/me` with `X-Api-Key` and logs
only the HTTP status:

| Status | Meaning |
|---|---|
| 200 | The key is accepted. Do not rotate it. |
| 401 | The key is stale. Planka has no user for it. |
| other / unreachable | The script does not change the key. |

Rotation, when the status is 401:

1. Set `identities.rotate: true` on the hub boards for one sync, then set it back to false. The hook
   treats a 401 tenant key as "nothing to protect" and mints a new key for `main` into
   `MAIN_API_KEY`. That replaces `main`'s only Planka key. A tenant key whose owner cannot be
   decided (vault 403, or any Planka status other than 200 or 401) mints nothing that run.
2. Run `hub-keys.sh` again. It copies the new main key onto the tenant key.
3. Do not set `identities.keepKeys` until the user already exists. `keepKeys: [main]` fails the hook
   when that Planka user is missing. `identities.usernames` adopts an existing username (Brightwire's
   hub uses `{main: carlos}`). A generated hub has no such user; leave `usernames` and `keepKeys`
   empty and let the hook create `main`.
4. `mcp.servers.planka.personaKeyAliases.hub.main: API_KEY` is the Brightwire shape, where `main`
   already is the user who owns the tenant key. On a generated hub the copy above makes the two
   names the same value, and mcp-planka reads `MAIN_API_KEY` for persona `main` and `API_KEY` for
   the no-persona calls. Add the alias only after the tenant key is the 200 key, if you want persona
   `main` to read that name instead.

Detect the same 401 without the script from any pod that can open `planka.hub:1337`. Read the key
from the vault into a file the command does not print, send it as `X-Api-Key`, and keep the body
off the log. Spoke keys returning 200 does not say anything about the hub key: they are different
secrets.

The chart renders NetworkPolicy `mcp-planka-egress-planka` in the platform namespace when
`mcp.servers.planka` is enabled. It allows `app.kubernetes.io/name: mcp-planka` to reach pods
labelled `axle.dev/component: planka` on port 1337 in namespace `hub` and in namespaces labelled
`axle.dev/tenant`. That is the same allow as the fleet workaround of the same name. NetworkPolicy
allows add, so both objects can exist during an upgrade. Delete the fleet copy after this chart is
the one Argo syncs.

## Azure hub and spoke

Azure has no empty Secret Manager container to create first. The identities, projects, and human-admins hooks write Key Vault versions through `modules/planka/chart/scripts/secret-store.sh`. The hook identity needs Key Vault Secrets Officer on that vault (`ss_grant_hint`). The logical name `int--planka--<slug>--HUMAN_<LOCAL>_<HASH>_API_KEY` is stored with dashes in the key segment and tagged `axle-name` with the logical name. The hub's names stay in the platform vault. A spoke's names stay in that tenant's vault. Do not point a human binding at a persona key or at the tenant sweep key.

Order for a hub admin who should write as themselves:

1. Pin a gateway and mcp-planka that load human keys from the mounted directory on each call. A key that appears after the process started is read from the file. A restart is only the fallback for an older image that cached keys at startup. Do not rotate a valid key to clear that cache.
2. The person signs in to Planka once so the user exists, unless `humanAdmins.createMissing` is set. The random password is not printed.
3. Set `humanAdmins.apiKeys: true` and sync `hub-boards`. The hook mints `HUMAN_<LOCAL>_<HASH>_API_KEY` only when that secret has no version. It never mints for the user who owns `API_KEY`.
4. Confirm the hook log, not only Argo Synced. `kubectl -n hub logs job/module-planka-human-admins` should end in `human-admins ok` and should not say `no Planka user` for someone who has signed in.
5. Wait until the ExternalSecret is Ready and the key file is visible in the mcp-planka pod. Secret Ready can precede the kubelet projection.
6. Set `hubPlanka.admins` to `{email, subject, plankaUserId}`. `subject` is the Keycloak `sub`. `plankaUserId` is the Planka user id as a quoted string. Then set `hubPlanka.enabled`, `allowWrites`, and `humanWrites` together. `enabled` alone leaves writes off.
7. Call a write as that person and read the card back. The audit actor is the bound human. An unbound subject, a wrong scope, or a missing key is denied and does not fall through to the sweep key.

Spoke project creation is not a missing route. A persona left as `boardUser` sees no projects and `POST` a project returns HTTP 404 `E_NOT_FOUND`, because Planka allows project creation for an admin or a project owner. `projects.enabled` with `projects.items[].managers` and `boardRole: editor` raises those personas to project owner on the named projects and makes them board editors. It does not make them global admins. Board membership is separate from the project-manager role: a board created after the human-admins hook has run is covered on the next sync, which adds the humans and `managerPersonas` as editors. Check membership on the board, not only the project role.

Diagnostics, each left fail-closed:

| What you see | What it means |
|---|---|
| Writes refused, flags off | `allowWrites` or `humanWrites` is false. Existing cards do not prove writes. |
| `E_NOT_FOUND` creating a project | The caller is a `boardUser`, not a project owner or admin. |
| No projects listed | The persona is not a member. Provision `projects.items`, then sync. |
| Binding mismatch | `hubPlanka.admins[].subject` is not the token's Keycloak `sub`. |
| Human key not configured, file absent | The hook has not minted, or the ExternalSecret is SecretDeleted. |
| File present, still not configured, on an image that does not re-read | Restart mcp-planka once. Do not rotate the key. |
| Persona `GET /api/users/me` is 401 after a database restore | The vault key does not match the restored database. That is not the startup cache. One `identities.rotate: true` sync, then set it back to false, then confirm the hook minted. A second sync should keep keys. |

A restored-database 401 and a startup cache are different repairs. Synced alone does not prove the hook ran.

Product delivery and the customer workflow live on the corporate spoke's boards. Shared platform prerequisites live on the hub's boards. Link the cards. Do not keep one board as the system of record for both.

Generation: `tools/fleet/new-fleet.py` writes `hubPlanka` into the `hub/values.yaml` install block with `enabled: true`, and writes `humanAdmins` into the `bootstrap/values/hub-boards.yaml` install block (`enabled`, and `humans` from the install answers' admin emails). It does not invent hub-boards `projects`. When that same key is already set outside the install block, the generator leaves it there and omits it from the block, so the file has the key once.

Operator-owned values are the other `humanAdmins` fields (`apiKeys`, `createMissing`, and any field besides `enabled` and `humans`), hub-boards `projects`, and the other `hubPlanka` fields (`admins`, `allowWrites`, `humanWrites`, `projects`, and an `enabled` value already on the key). Put the whole key outside the install block, including the generated fields you still want (`hubPlanka.enabled`, `humanAdmins.humans`). The outside value is the one the next render keeps. A key that is still only inside the block is rendered again: `humanAdmins.enabled` and `humanAdmins.humans` are refreshed from the answers, and every other field already on that key is kept. The whole `hubPlanka` mapping and hub-boards `projects` already inside the block are kept, including write switches and admin bindings. Removing both marker lines adopts the block; the generator then leaves it alone. A re-render, including generated-block drift on adopt, follows these rules.

## Migration

Existing hub admins are the humans already listed on the hub Planka module (`humanAdmins.humans`), the same people as the Keycloak `hub-admins` group.

1. Apply Terraform `hub_planka_human_keys` (`terraform/gcp/envs/example-cloud/hub-planka-human-keys.auto.tfvars.json`). The hub admin does that with the skill [terraform-apply](../skills/hub-admin/terraform-apply/SKILL.md). It creates one empty Secret Manager container per admin, named `int--planka--hub--HUMAN_<LOCAL>_<HASH>_API_KEY`, and grants hub-gateway@ (the human-admins hook's KSA) `secretVersionAdder` and `secretmanager.viewer` on `int--planka--hub--HUMAN_`, plus mcp-planka@ `secretAccessor` on that prefix. `viewer` is required because the hook lists versions before it adds one, and `secretVersionAdder` does not include that. No secret version is written. Until that apply is in, leave `humanAdmins.apiKeys` false. Turning it on earlier fails the human-admins hook and does not mint anything.
2. Each admin signs in to Hub Planka once so SSO creates their user (matched by email). `humanAdmins.createMissing` can create the user sooner; the random password is not printed.
3. Set `humanAdmins.apiKeys: true` and sync. The hook mints a key into the container the first time the container has no version. A later sync keeps it. `HUMAN_KEYS_ROTATE=true` mints again and replaces the key (Planka 2.1 holds one key per user).
4. The Planka user that owns `int--planka--hub--API_KEY` is not minted. Replacing that key would break the sweep. That admin's Axle MCP writes stay fail-closed until they have a separate Planka user. Do not point their binding at the tenant key.
5. Set `hubPlanka.admins` to `{email, subject, plankaUserId}` for each admin. `subject` is the Keycloak `sub` from a token or the admin console. `plankaUserId` is the admin's Planka user id as a quoted string. Casey's is `"1869929279530206645"` (Planka username `casey`); his entry is in the fleet repo's `hub/values.yaml`. The chart writes `HUB_PLANKA_HUMAN_BINDINGS` and, when `hub` is in `mcp.servers.planka.tenants`, mounts the key as an optional ExternalSecret. A missing secret does not block the pod; the write fails closed.
6. After this release is running, set `hubPlanka.humanWrites: true` together with `enabled` and `allowWrites`.

Unbound, or bound to a different subject than the token, `POST /api/hub/planka` returns 403. The body says the hub admin is not bound (or is bound to a different Keycloak subject), names the expected secret, and says nothing was modified. The audit row is `hub.planka.denied` with `email` and `oidcSubject`. No write is sent to the gateway.

Bound, but `humanWrites` is still false: 403, `the per-person Planka credential is not loaded`, nothing was modified, and the hub tenant key is not used.

Bound, flag on, and mcp-planka has no key file: the tool errors with `not configured; nothing was modified` and does not call Planka.

The destructive tier (`planka_delete_card`, `planka_delete_list`, `planka_delete_label`, `planka_delete_board`, `planka_delete_project`) is not advertised and not forwarded. The governed gateway requires an approval record for that tier on every tenant, the hub included, and this edge does not mint one (Casey, 2026-10-08: Planka deletes stay approval-gated). mcp-planka implements the deletes for the gateway's approval path only.

`planka_archive_board` is answered by this edge and is never forwarded under that name. The gateway's own `planka_archive_board` stays destructive for agents. On the edge it is a write for the hub-admin human only. The edge reads `planka_board_summary` with the hub tenant key and checks the one `reason` the caller gives. `epic_done` needs the EPIC `## STATE` status `done`, `closed`, `cancelled`, or `superseded`. `all_cards_done` needs every card on a Done-type list. `idle` needs no card change for `idleDays`, at least 30. `superseded` needs `supersededBy`, another allowlisted board that is not archived. The rules are `HUB_PLANKA_ARCHIVE_RULES` in `hub-planka-contract.js`. When the rule holds, the edge sends `planka_rename_board` as that person, renaming the board `[ARCHIVED yyyy-mm-dd] <name>`. When it fails, the answer is 409 and nothing is written. `dryRun: true` checks the rule and writes nothing. The audit row `hub.planka.call` carries `archive.reason`, `archive.eligible`, `archive.evidence`, and `supersededBy`. To undo, call `planka_rename_board` with the `previousName` from the result. Nothing is deleted.

To turn writes off during an incident, set `hubPlanka.allowWrites: false` (or `enabled: false` to remove the tools) and sync the hub. No workstation config change is required.

## Tool matrix

Tiers match `services/mcp/planka/tools.yaml`, except `planka_archive_board`, which this edge composes (above). "Axle MCP" means advertised on `tools/list` when the flags above allow it. The governed gateway column is unchanged for hub agents and spoke agents.

| Tool | Tier | Axle MCP (hub-admin, tenant hub) | Governed gateway |
|---|---|---|---|
| `planka_status` | read | when enabled | yes |
| `planka_list_projects` | read | when enabled; filtered to the allowlist | yes |
| `planka_list_boards` | read | when enabled; allowlisted project only | yes |
| `planka_list_cards` | read | when enabled; allowlisted board only | yes |
| `planka_get_card` | read | when enabled; allowlisted board only | yes |
| `planka_list_lists` | read | when enabled; allowlisted board only | yes |
| `planka_list_labels` | read | when enabled; allowlisted board only | yes |
| `planka_list_comments` | read | when enabled; allowlisted board only | yes |
| `planka_board_summary` | read | when enabled; parses `card-state.v1` | yes |
| `planka_search_cards` | read | when enabled; allowlisted board or project | yes |
| `planka_list_mentions` | read | when enabled; mentions outside the allowlist are dropped. `forMe: true` reads the calling hub admin's own notifications with their per-person key (bound, `HUB_PLANKA_HUMAN_WRITES` loaded). `unanswered: true` needs `forMe` and drops a mention that person commented on the card after; `answered` is null when the binding has no `plankaUserId` | yes |
| `planka_list_admin_review` | read, edge only | when enabled; reads `planka_board_summary` per allowlisted, unarchived board with the hub tenant key and returns cards on `Admin Review` and legacy `Human Review` lists deduplicated by `cardId`, oldest change first, with `listId`, `list`, `listKind`, `hold`, additive `reviewTarget` (`human`, `admin`, or `return`), and short STATE fields. A failing board is listed in `errors`. mcp-planka has no tool by this name | no |
| `planka_list_human_review` | read, edge only | legacy alias for `planka_list_admin_review` with identical dual-list scanning, `cardId` deduplication, and output shape | no |
| `planka_list_board_members` | read | when enabled; allowlisted board only | yes |
| `planka_create_card` | write | when enabled and allowWrites | yes, if `MCP_PLANKA_ALLOW_WRITES=true` |
| `planka_update_card` | write | when enabled and allowWrites | yes, same kill switch |
| `planka_move_card` | write | when enabled and allowWrites | yes, same kill switch |
| `planka_create_comment` | write | when enabled and allowWrites | yes, same kill switch |
| `planka_add_label` | write | when enabled and allowWrites | yes, same kill switch |
| `planka_remove_label` | write | when enabled and allowWrites | yes, same kill switch |
| `planka_set_due_date` | write | when enabled and allowWrites | yes, same kill switch |
| `planka_assign_member` | write | when enabled and allowWrites | yes, same kill switch |
| `planka_add_checklist_item` | write | when enabled and allowWrites | yes, same kill switch |
| `planka_set_checklist_item` | write | when enabled and allowWrites; `cardId` is required | yes, same kill switch |
| `planka_create_board_from_template` | write | when enabled and allowWrites; allowlisted project only; adds `main`, `engineering`, and `reviewer` as editors | yes, same kill switch |
| `planka_rename_board` | write | when enabled and allowWrites | yes, same kill switch |
| `planka_create_list` | write | when enabled and allowWrites; allowlisted board only | yes, same kill switch |
| `planka_update_list` | write | when enabled and allowWrites; rename and/or position only, the list never leaves its board | yes, same kill switch |
| `planka_archive_list` | write | when enabled and allowWrites; refuses a list with cards; closes, prefixes `[ARCHIVED yyyy-mm-dd]`, moves last; never deletes | yes, same kill switch |
| `planka_create_project` | write | when enabled and allowWrites; `name` must be on the project allowlist | yes, same kill switch |
| `planka_update_project` | write | when enabled and allowWrites; allowlisted project only; a new `name` must also be allowlisted | yes, same kill switch |
| `planka_create_board` | write | when enabled and allowWrites; allowlisted project only; empty board, adds `main`, `engineering`, and `reviewer` as editors | yes, same kill switch |
| `planka_create_label` | write | when enabled and allowWrites; allowlisted board only; Planka palette color | yes, same kill switch |
| `planka_update_label` | write | when enabled and allowWrites; allowlisted board only; the label must be on `boardId` | yes, same kill switch |
| `planka_add_board_member` | write | when enabled and allowWrites; allowlisted board only; role `editor` or `viewer`; a member already present (409) is not an error | yes, same kill switch |
| `planka_remove_board_member` | write | when enabled and allowWrites; allowlisted board only | yes, same kill switch |
| `planka_add_project_manager` | write | when enabled and allowWrites; allowlisted project only; the manager role, not a global role change | yes, same kill switch |
| `planka_remove_project_manager` | write | when enabled and allowWrites; allowlisted project only | yes, same kill switch |
| `planka_archive_board` | destructive on the gateway; edge-composed write here | when enabled and allowWrites; hub-admin human; checks `reason` against the board, then `planka_rename_board` as that person; `dryRun`; 409 and no write when the rule fails; never deletes | approval required |
| `planka_delete_card` | destructive | withheld | approval required |
| `planka_delete_list` | destructive | withheld | approval required |
| `planka_delete_label` | destructive | withheld | approval required |
| `planka_delete_board` | destructive | withheld | approval required |
| `planka_delete_project` | destructive | withheld | approval required; refuses while boards remain, no cascade |

`operator_capabilities` always reports this matrix in `planka`, including tools that are not advertised. Withheld rows also appear in `withheld`.

## Cursor reconnect

The server URL stays `https://mcp.axle.example.com/mcp`. Do not add a second MCP server for Planka.

After the fleet values change and mcp-axle has rolled:

1. In Cursor, reconnect the Axle MCP server (MCP settings, toggle the server off and on, or the MCP reconnect command).
2. `tools/list` then includes the `planka_*` tools the flags allow. With `enabled` only, the read tools. With `allowWrites` as well, the write tools. Archive and delete do not appear.
3. Call `operator_capabilities` and read `planka.enabled`, `planka.allowWrites`, and `planka.tools`.

A client that cached the old catalog keeps the previous tool list until it reconnects.

## Canary

Do this only after Casey sets `hubPlanka.enabled` and `hubPlanka.allowWrites`, and after confirming mcp-planka has `MCP_PLANKA_ALLOW_WRITES=true` for the hub. This environment did not run the canary: it has no hub Planka credentials and the flags ship off.

1. `planka_list_projects`. Expect only Axle platform and Hub operations.
2. `planka_create_board_from_template` with `project` `Hub operations`, `kind` `project`, and `name` `CANARY axle-mcp-planka <date>`. Expect seven lists (Backlog through Done) and an EPIC card.
3. `planka_create_card` on the Backlog list id from that result. Name it `C06 canary`.
4. `planka_move_card` with `listName` `In Progress`.
5. `planka_create_comment` on that card. Text starts with `## REPORT` and a short result line. The comment author in the Planka UI is the signed-in hub admin, not the sweep user.
6. `planka_board_summary` on the new board. The EPIC's state parses as `card-state.v1`.
7. Leave the board in place. Do not call archive or delete. If the canary is finished, `planka_rename_board` to `[CANARY done <date>] <name>`.

## Upgrading boards from `Human Review` / `needs-human` to `Admin Review` / `needs-admin`

New template boards created by `planka_create_board_from_template` and `modules/planka` seed `Admin Review` and `needs-admin` (`pumpkin-orange`). Existing boards carrying legacy `Human Review` and `needs-human` continue working seamlessly without interruption:

- **Dual-name runtime compatibility**: `planka_list_admin_review` and `planka_list_human_review` scan both `Admin Review` and `Human Review` and deduplicate by `cardId`; `planka_move_card` falls back cleanly on single-review-list boards (`Admin Review` <-> `Human Review`) and refuses ambiguous mixed boards; `planka_add_label` recognizes both `needs-admin` and legacy `needs-human` with `pumpkin-orange`; `modules/planka/chart/scripts/identities.sh` treats legacy and canonical names as equivalent so re-syncing never creates duplicate lists or labels.
- **Repeatable in-place migration**: after deploying the upgraded images, preview and apply in-place renames with [tools/migrate/README.md](../../tools/migrate/README.md):
  1. Dry-run (0 writes): `node tools/migrate/migrate-planka-admin-review.mjs --dry-run`
  2. Apply in-place renames (preserves Planka list/label IDs, card positions, history, attachments, and active claims): `node tools/migrate/migrate-planka-admin-review.mjs --apply` (add `--include-hub-tickets` to rename legacy `Hub tickets` decision lists to `Needs Admin`)
  3. Re-run `--apply` to confirm idempotency (`writesCount: 0`).
- **Mixed boards**: boards with both `Admin Review` and `Human Review` hold without automatic merges or deletes. Move remaining cards to `Admin Review`, verify 0 cards remain on the legacy list, then archive the empty legacy list with `planka_archive_list`.
- **Human-only gates**: explicit human-only markers (`human-only`, `protected`, `core-approval`, `hard-limit`, `site-publish`, `owner_type: "human"`, C72 topology) stay human-only regardless of list name. See [hub-admin-approvals-and-support.md](../architecture/hub-admin-approvals-and-support.md).

A refused write should say the edge flag or `MCP_PLANKA_ALLOW_WRITES` is off, and the board should be unchanged.

## AuthZ negatives

- A hub-agent or a tenant token receives 403. Spoke writes stay on that spoke's gateway.
- A spoke user, a spoke admin, or any `tenant:<slug>` binding receives 403 and cannot use this edge for hub Planka writes. That sign-in is the planned card [Spoke sign-in — Pulse edits the Keycloak group](https://boards.axle.example.com/cards/1877043990558148052).
- A hub admin with no binding, or with a binding for a different Keycloak subject, receives 403 and Planka is unchanged. The shared hub key is not used for that write.
- `arguments` may not include `slug`, `tenant`, `url`, or `persona`.
- A board, list, or card outside Axle platform and Hub operations is refused before the write.
- Every `planka_delete_*` tool is refused with no gateway call.
- `planka_archive_board` with a rule that does not hold (for example `idle` on a board changed last week) returns 409 and sends no rename. The gateway never receives `planka_archive_board` from this edge.
