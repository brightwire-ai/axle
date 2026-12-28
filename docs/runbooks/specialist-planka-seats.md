# Runtime specialist Planka seats

A runtime specialist keeps the shared tenant Planka client (`planka__planka_*` read tools, no persona header) for compatibility. This runbook turns on its own Planka identity, so once active the seat also reads and writes its boards as itself (`planka-<id>__` SEAT_READ_TOOLS + SEAT_WRITE_TOOLS) and board history names the seat, not the tenant key (runtime-specialists D13, website plan U13 / S4, P8).

Status: code and unit tests only. Nothing is enabled on any spoke. The live rows at the end are pending.

Casey approved (2026-11-03): the hub Control API may hold a per-spoke Planka admin key, used only for seat provisioning on spokes that explicitly opt in. Activation remains off and requires the configuration and live gates below. Revoke existing seats before removing a spoke opt-in; after opt-out the provisioner performs no admin or board cleanup calls even if its key remains mounted.

## What it does

| Piece | Where | Behaviour |
|---|---|---|
| Opt-in field | `POST /api/tenants/<slug>/specialists[/<id>]`, body `plankaSeat: {boards: ["<board id>", ...]}` and `plankaSeatRequestedBy` (the user's words) | A new seat, or a board it did not have, always waits for the approver (the spoke admin, or a hub admin when the spoke has no `spoke-admins` group). Fewer boards or `plankaSeat: null` apply at once. Refused when the feature is off for that spoke |
| Provisioner | `services/control-api/src/specialist-planka-seats.js`, run on approve, update, retire and Control API start, one run per seat at a time (Postgres advisory lock across replicas; every query of the run uses the lock's own connection, and a seat with no Planka identity takes no lock) | One Planka user `seat_<id>` (role exactly `boardUser`), its API key written as a new version of `int--planka--<slug>--SEAT_<ID>_API_KEY` and nowhere else, editor on the approved boards only, added through the governed gateway as persona `main` (`seatingPersona`; fresh installs have no tenant key). The row keeps identifiers and status only (`spoke_specialists.planka_seat`) |
| Operations | `POST /api/tenants/<slug>/specialists/<id>/planka-seat`, body `{"action": "reconcile" \| "rotate" \| "revoke"}` | People only. reconcile and rotate: the approver of that spoke. revoke: the same, or a hub admin at any time. Agents, tenant tokens and the hub token get 403 |
| Seat key to mcp-planka | `mcp.servers.planka.specialistSeats.<slug>: [<id>]` (axle-hub) | Mounts `<slug>__SEAT_<ID>_API_KEY`. mcp-planka reads it on every call, so rotate and revoke need no restart |
| Seat client | sidecar overlay `mcp.local.json5` key `planka-<id>`, header `X-Axle-Persona: <id>` | Projected only while `plankaSeat.status` is `active`. The seat gets the six mcp-planka `SEAT_TOOLS`: `planka_status`, `planka_get_card`, `planka_list_lists`, `planka_move_card`, `planka_create_comment`, `planka_create_card` (as `planka-<id>__…`) |
| Shared reads | `planka__planka_*` | Unchanged for compatibility: the tenant key, no persona |

Durable phases: a pending rotation or first key (`keyPending`) is saved before the mint and cleared only after the key is stored, so a failed write or a crash leaves the seat not `active` and the next run (or a fresh process) mints and stores a usable key. Every board is recorded before it is granted. Each step re-reads the latest approval; a retire, revoke or narrower approval that lands during a run wins. Every approval after a revoke starts a new credential generation: the revoke marker is cleared durably before the user is reactivated, so the next retire kills that generation's key again. Seat state is written only by the provisioner; ordinary row saves never overwrite it.

On Azure, Key Vault tags are per version: a new key version keeps the newest version's ownership tags (`axle-kind`, `axle-tenant`, `axle-persona`), read from version metadata, never from a payload.

Ownership: a user is adopted only by stored id or this seat's exact e-mail (which carries a hash of the raw id) and only with role `boardUser`; a secret only with labels `axle-kind: planka-seat`, `axle-tenant: <slug>`, `axle-persona: <id>`. Anything else is `conflict` and nothing is minted. The id `admin` (slot `SEAT_ADMIN_API_KEY`) is refused. A key slot stays reserved for its id after a revoke or retire, so `web--site` cannot take over `web-site`'s user or secret.

A seat never falls back to the tenant key. A missing key file, a revoked key, a file holding the tenant key, another tenant's seat, or a tool outside the seat set is refused in mcp-planka before any request.

## Prerequisites and order

1. #1254 (bound channel) merges first. This work rebases on it.
2. The governed gateway runs the specialist roster (`governedGateway.specialistRoster`, runtime-specialists D12), so a seat id is an allowed `X-Axle-Persona` for that tenant.
3. mcp-planka writes are on for the hub (`MCP_PLANKA_ALLOW_WRITES`), and the tenant is in `mcp.servers.planka.tenants`.
4. Pins: control-api, sidecar and mcp-planka images from the same release, then the axle-hub and planka module charts.

## Enable for one spoke

1. A human creates a dedicated Planka admin user on that spoke's Planka for provisioning, mints its API key, and stores it with Pulse secret entry as `int--planka--<slug>--SEAT_ADMIN_API_KEY`. The tenant key and pack persona keys are never used for this. Without this key the spoke stays off.
2. Hub values (fleet PR, class b):

   ```yaml
   controlApi:
     tenantJwt:
       enabled: true
     specialistPlankaSeats:
       enabled: true
       tenants: [<slug>]
       emailDomain: <mailbox-less domain for seat users>
   ```

   `controlApi.network.apiServerCidrs` must be set (it renders the Control API egress policy that this adds the Planka allow to). The chart refuses the render without `tenantJwt`, a domain, or the tenant in `mcp.servers.planka.tenants`.
3. Spoke modules values for the planka module:

   ```yaml
   seatProvisioner:
     ingressFrom:
       podLabels:
         app.kubernetes.io/name: control-api
   ```

4. The Control API needs create and add-version rights on `int--planka--<slug>--SEAT_*` (GCP prefix grant, or Key Vault Secrets Officer on the tenant vault on Azure). Terraform, needs-apply.

## Give a seat its identity

1. The user asks for it. Main sends `plankaSeat: {boards: [...]}` with `plankaSeatRequestedBy` set to the user's words. Board ids only (digits); at most 10.
2. The approver opens Pulse, Specialists, and approves. The response shows `plankaSeat.status`:

   | status | Meaning | Next step |
   |---|---|---|
   | `active` | user, key and boards in place | step 3 |
   | `failed` | a Planka, gateway or secret store call failed; `error` is redacted | fix the cause, then `{"action":"reconcile"}` (also runs on the next Control API start) |
   | `conflict` | `seat_<id>` (or its e-mail) belongs to someone else, has another role, or the secret exists with another `axle-kind` | resolve by hand; nothing was minted |
   | `revoked` | key cleared and user deactivated | if `pendingCleanup` lists boards, they are retried on reconcile and on the next start |
| `disabled` | shown when the spoke is no longer enabled (switch off, tenant removed, provisioner key gone); the seat client is not projected | revoke explicitly before turning the feature off, so the key dies in Planka too |

3. The approval response says `projection.plankaSeatClient: "add"`, `projection.plankaSeatKey: "fleet-sync-then-restart"` and `usableAfter: "restart"`: the seat cannot write after a reload. Add the seat id to `mcp.servers.planka.specialistSeats.<slug>` (fleet PR) and wait for the sync; the sidecar reconcile then adds the `planka-<id>` client and the gateway restarts between turns. Only then does the seat see `planka-<id>__planka_move_card`. Removing the identity (`plankaSeatClient: "remove"`) also needs that restart; a board-only change (`"unchanged"`) does not.

## Rotate and revoke

- Rotate: `{"action":"rotate"}`. Planka keeps one key per user, so the old key stops working at once; mcp-planka picks up the new version after the ExternalSecret refresh (`mcp.refreshInterval`). Seat writes fail closed in that window.
- Revoke: retire the seat, set `plankaSeat: null`, or `{"action":"revoke"}`. First one `PATCH /api/users/<id>` with `{apiKey: null, isDeactivated: true}` (Planka 2.1 users/update) kills the key and deactivates the user; if that fails nothing else happens and the seat shows `failed`. Then the seat leaves every board it may hold, best effort: deleted boards and boards already left count as done only when mcp-planka itself says so (a tool result: not a member, or Planka's own 404); a gateway or route 404 is a failure. The rest stay in `pendingCleanup`. The same rule holds when an approval drops a board: the seat is not `active` until the old membership is actually gone. The secret container stays (the Control API never reads or deletes payloads); remove the id from `specialistSeats` in the next fleet PR. Re-creating the seat reuses the same Planka user after a new approval.

## Live acceptance (pending)

| Check | Evidence | Status |
|---|---|---|
| Provisioner key stored for the canary spoke | Pulse Secrets shows `int--planka--<slug>--SEAT_ADMIN_API_KEY` with a version | pending (needs a human) |
| Approve a seat with one board | `plankaSeat.status: active`, user `seat_<id>` is `boardUser`, editor on that board only | pending |
| Seat key synced | `mcp-planka-cred-<slug>-seat-<id>-api-key` Ready | pending |
| The seat moves its own card | card history shows the move by `seat_<id>`, not the tenant user | pending |
| A non-seat tool as the seat | `planka-<id>` call to anything but move/comment refused, no request | pending |
| Rotate | old key 401, new key works after refresh | pending |
| Revoke | seat off the board, user deactivated, seat write refused | pending |
| Planka 2.1 accepts `PATCH /users/:id {apiKey: null, isDeactivated: true}` from the provisioner user | the old seat key gets 401 | pending |
| Planka username length | Planka accepts `seat_<id>` (ids longer than 11 characters use a hashed 16-character name) | pending |
