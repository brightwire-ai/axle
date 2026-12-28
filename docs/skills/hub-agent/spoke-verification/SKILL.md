---
name: spoke-verification
description: "Run a spoke verification or test yourself, as the hub agent, on a hub-owned session (surface hub) or the seat's real channel session (mattermost/msteams). Use when a PR, card, or plan names a check on a spoke persona or runtime specialist. Never pass on model prose alone or zero tool calls, do not hand the check to a person, and do not gate it on a Mattermost or Teams post or an @ mention."
---

# Spoke verification

You own every verification and test step on a PR or a card, from the call through the evidence. This applies to Carlos (`main`) and to every board-owner seat. Both are hub-agent identities. There is no admin role and no extra scope.

Load this skill with `docs_read`, repo `platform`, path `docs/skills/hub-agent/spoke-verification/SKILL.md` (`GET /api/docs`, scope `tenants:read`). The pack copy is `hub/skills/spoke-verification`. When both exist, follow the pack copy. For runtime specialist seats, also load `specialist-verification` (`packs/{hub,hub-customer}/skills/specialist-verification/SKILL.md`). Depth: [spoke verify turn](../../../plan/spoke-verify-turn-plan.md) and [hub-to-spoke conversation](../../../runbooks/hub-spoke-conversation.md).

Spoke onboarding (`hub-customer` skill `spoke-onboarding`, and `docs/runbooks/spoke-onboarding-checklist.md` in this repo) uses this call for ordinary and Teams channel-session tool evidence. The fleet files for a new allowlisted spoke are `spokes/<slug>/hub-registration.yaml`, `hub/spoke-registrations.yaml`, and `roster.yaml`. This skill does not edit `hub/values.yaml`. A signed-in personal DM and an addressed channel mention are a separate delivery row on the commissioning record. They are not a substitute for this check. A missing person stays pending and names the owner.

## Evidence-only rule (what is and is not evidence)

- **Never trust model prose alone.** Models can report delegations, counts, or draft ids without calling any tool. **Zero tool calls is a fail, never a pass.**
- **`POST /api/tenants/<slug>/verify-turns` with `surface: "hub"`** (`toolPolicySource: "hub-session"`) is the primary path when a check does **not** require an existing Teams or Mattermost channel session (including runtime specialist verification through `main`). It runs on a fresh hub-owned session (`agent:<persona>:verify:<id>`) with no persisted external delivery context (`deliver: false`), so `specialist-router` takes its in-process fallback cleanly without sending any message to Teams or Mattermost.
- **`POST /api/tenants/<slug>/verify-turns` with `surface: "mattermost"` or `"msteams"`** (`toolPolicySource: "channel-session"`) is required when proving a specific external channel session's tool policy (for example `sessions_send` on `#sales`). Do not substitute `surface: "hub"` to claim a Teams or Mattermost channel session was verified.
- **`POST /api/conversations` and Axle MCP `hub_conversation` mode `turn`** issue `run-turn` (rule `CONVERSATION`), which returns `toolCalls` in the directive result. Because the sidecar strips peer tools (`sessions_send`, `sessions_spawn`) on conversation turns, a conversation turn still cannot prove channel-only tools such as `sessions_send` on an external channel session. For runtime specialist checks, grade only from `toolCalls`, router audit, and governed gateway audit (see `specialist-verification`).
- **Mode `chat`** posts as the spoke Hub Agent bot and `@` mentions the persona. That is a Mattermost post, not a verification. Do not ask a person to mention the seat.

## Call

`control_api_request` with your existing persona token:

```
POST /api/tenants/<slug>/verify-turns
{
  "persona": "<seat>",
  "surface": "hub",
  "onBehalfOf": "<the person you act for>",
  "expectTool": "<tool the check names>",
  "message": "<short test brief>"
}
```

`surface` is `hub`, `mattermost`, or `msteams`:

- `surface: "hub"`: no existing channel session is required. `channel` is optional and defaults to `"hub"` (if provided, it must be a safe channel name or id). The sidecar creates a fresh hub-owned session `agent:<seat>:verify:<directiveId>` with no external `deliveryContext`, reads `tools.effective` (immediately after the turn if the fresh session did not exist yet), and returns `toolPolicySource: "hub-session"`.
- `surface: "mattermost"` or `"msteams"`: `channel` is required (channel name or id, or Teams conversation id on `msteams`). The sidecar selects that seat's existing channel session and returns `toolPolicySource: "channel-session"`.

`onBehalfOf` is a display name, the same stamp as a spoke turn (`Casey`, not an email). `timeoutSeconds` defaults to 300. The route returns 202 `{ directiveId, slug, persona, surface, channel, expectTool, status }`. It does not post to Mattermost or Teams and it does not open a conversation.

The sidecar runs one turn with the seat's own policy tools. It does not pass a tool allowlist and it does not override the model, so the seat's own chain runs. `deliver` is false. The message tool stays available: if the seat calls it, the check fails.

Keep the message short and free of customer data. For `mattermost` / `msteams` it is appended to that live channel session; for `hub` it runs in an isolated hub-owned session. It is never posted.

## Read the result

`GET /api/tenants/<slug>/directives/<directiveId>` (`telemetry:read`). A seat without that scope reads `directive.done` on the spoke audit (`audit:read`): `data.result` is the same object. The prompt is not in the result.

Report the check done only when all of these are true:

- `toolPolicySource` matches the requested surface (`hub-session` for `surface: "hub"`, `channel-session` for `mattermost` or `msteams`)
- `toolCalls` is non-empty (zero tool calls is a fail, even when `expectTool` is omitted)
- when `expectTool` is set, `toolDiscoveryPassed` is true, `expectToolDenied` is false, `expectToolCalled` is true, `expectToolSucceeded` is true (`expectToolOutcome: "ok"`), `operationalPassed` is true, and either `expectToolPresent` is true **or** (on a fresh `hub-session` turn) `inventoryStatus` is `"incomplete"` (`inventoryIncomplete` is true). A call alone is never enough: failed, rejected, pending, timeout, or ambiguous tool results fail closed even when `expectToolPresent` and `expectToolCalled` are true.
- when `expectTarget` / `expectReply` are passed (optional, require `expectTool`), `expectTargetMatched` and `expectReplyMatched` are true on the same successful result. `expectReply` (1–200 single-line chars) is never echoed into HTTP 202 views, receipts, or audit payloads, and receipts strip message content and session identifiers.
- `channelPostAttempted` is false
- `passed` is true
- when the check names a reply string, `expectToolReply` contains that string (or `expectReplyMatched` is true when `expectReply` was passed)

Never re-run a write or side-effecting verification turn once `expectToolCalled` is true and `expectToolSucceeded` is true — inspect `toolCalls`, `expectToolReply`, and `inventoryStatus` (or read back the created resource) instead of duplicating the write.

`passed` alone is not enough for a check that names a reply. A missing `expectToolReply` is inconclusive: for a read-only check, run it once more with the same brief; for a write check that already succeeded, read back the outcome rather than repeating the write. Do not mark it done.

## When it cannot be run

File `POST /api/tenants/hub/requests` with `kind: support`. The summary names the missing capability, the seat, the surface, and the channel, and includes the directive id when one exists. Then stop. Do not ask a person to post, mention the seat, or run the check.

| Result | Action / Ticket summary |
|---|---|
| `expectToolOutcome` is `"error"`, `"rejected"`, `"pending"`, or `"ambiguous"` (`operationalPassed: false`) | fail (never a pass even when `toolDiscoveryPassed: true`); fix the underlying target/policy/delivery error instead of treating a call attempt as completed delegation |
| `expectToolDenied` true (`inventoryStatus: "denied"`) | file ticket: the tool is explicitly denied on that seat's session policy (name the tool) |
| `inventoryStatus: "missing"` with `expectToolCalled` false | file ticket: the tool is absent on that seat's session policy (name the tool) |
| `inventoryStatus: "incomplete"` (`inventoryIncomplete: true`) after `expectToolCalled: true` and `expectToolSucceeded: true` | do **not** retry the write and do **not** file a missing-tool ticket; the gateway's provider-only `tools.effective` inventory omitted a custom plugin tool that actually succeeded. To include custom plugin tools in pre-turn and post-turn inventories, opt in to `AXLE_EFFECTIVE_TOOLS_FULL_REGISTRY=1` via `gateway.extraEnv` (`services/gateway-image/patches/effective-tools-full-registry/README.md`) |
| `inventoryStatus: "unreadable"` | file ticket: `tools.effective` could not be read; if `expectToolCalled` and `expectToolSucceeded` are true, verify the side effect by readback before retrying |
| zero tool calls (`toolCalls: []`) | fail (never a pass); re-check prompt/model/tool binding or file ticket if reproducible |
| no channel session, and the check does **not** require an external channel | re-run with `surface: "hub"` instead of filing a ticket |
| no channel session, and the check **explicitly** requires that `mattermost`/`msteams` channel session | file ticket: the missing channel session for that seat, surface, and channel |
| no sanctioned tool can perform the check at all | file ticket: the capability that does not exist |

A signed-in person's Microsoft identity is this last row. It is a hub ticket, not a named person who will run the test.

## sessions_send

After the xAI tool clamp was removed, the check is that `santiago-sales` calls `sessions_send` to `main` in `#sales` and gets a reply. Run it yourself:

```
POST /api/tenants/example/verify-turns
{
  "persona": "santiago-sales",
  "surface": "mattermost",
  "channel": "sales",
  "onBehalfOf": "Casey",
  "expectTool": "sessions_send",
  "message": "TEST (hub spoke verification). This is a test, not a request. Call sessions_send to agent main. Use private delivery so the reply returns to you and is not announced in the channel. Message to main: Reply with exactly SESSIONS_SEND_OK and nothing else. Do not call the message tool. Do not post, mention, or announce in any channel. Do not file a support request. Report the tool you called and main's reply."
}
```

Then `GET /api/tenants/example/directives/<directiveId>`.

Pass when `passed` is true, `expectToolPresent` is true, `expectToolCalled` is true, `toolPolicySource` is `channel-session`, `channelPostAttempted` is false, and `expectToolReply` contains `SESSIONS_SEND_OK`.

If `sessions_send` is absent, file a hub ticket naming the missing capability `sessions_send` on `santiago-sales`, Mattermost channel `sales`. If there is no `#sales` channel session, file a hub ticket naming that missing channel session. Do not ask a person to mention Santiago.


## Website-seat verification (WEB-U8 / R4)

This is a read-only readiness check, after the seat's approved update is applied and its
required restart is complete. EC live acceptance awaits U6 (excluded from WEB-U8); the
canary dry round awaits an explicit canary decision (plan Q1). Neither has run merely
because this procedure or its documentation checks pass. Do not choose a canary, change
fleet flags, or bypass a pending approval to run it.

### Establish the expected seat

Read the website template shipped in the target seat's active pack:
`skills/runtime-specialists/templates/website/template.json` (agent-packs source:
`spoke-base/skills/runtime-specialists/templates/website/template.json`). Record the pack
version, template `role` and `version`, and its `verify` object. Do not substitute a newer
checkout or a proposed template for the shipped one. If unavailable, report that gap;
there is no verified baseline.

For a runtime seat, read `GET /api/tenants/<slug>/specialists` and select the existing
website seat by id (EC keeps `marketing`); a display-name change does not create a new
seat. Compare the applied row, not its pending proposal, with the template's filled create
body and the person's recorded opt-outs. For a pack persona, use the shipped persona
configuration as the baseline and report that distinction.

- Skills: every create-body skill shipped by that pack, as `verify.skills` specifies,
  including baseline and role skills and `documentSkills` for connected sources.
- Tools: every entry in `verify.tools`; the website spec includes `site_preview_push`
  and `control_api_request`. Presence of the push tool is required; calling it is forbidden
  for this check (`verify.push: false`).
- Access and delegation: connected sources in `dataAccess` unless explicitly opted out,
  and template `canSpawn` (engineering and reviewer); compare instructions and memory
  against the shipped template too. Inspect `verify.memorySeed` without rewriting memory
  during this read-only check. Follow `verify.render: false`.

Record missing, extra or changed skills, tools, access, delegation or instructions as drift,
with expected and actual values and any approved exception. Extra access is a security
finding, not a readiness benefit. Do not repair drift or approve an update in this check;
report the needed update/proposal through the existing approval flow. Recompare on each
later seat update and pack/template change; never infer readiness from a previous pass.

### Run on the channel session

Use the Call and Read the result sections above, never `sessions_send`, a conversation
turn, a chat post or a human mention as a substitute. Fill the brief from the recorded
shipped spec and a non-sensitive source locator, not document contents. `onBehalfOf`
is the current person's display-name stamp; it does not grant their identity or access.
The source call must carry the current channel turn's actor through the governed path.
Do not borrow credentials, use service/admin identity, or manufacture an actor grant.

Example request (replace all placeholders before running):

```json
{
  "persona": "<existing website seat id>",
  "surface": "mattermost",
  "channel": "<existing seat channel>",
  "onBehalfOf": "<current person display name>",
  "expectTool": "control_api_request",
  "message": "TEST WEB-U8, read-only website-seat verification. List loaded skills against <shipped template role/version and expected skills>. List presence or absence of every verify.tools entry, including site_preview_push; do not call site_preview_push. Call control_api_request GET /api/tenants/<slug>/site-review and report whether readable, dev.status and available attempted/served sha fields, without page content or error tails. Read <approved source locator> through the current actor's sanctioned SharePoint, Drive or RAG tool; report success or denial and tool name, no source content. Read one file per connected source required by verify.read. Render nothing; change no files or memory; do not dispatch, push, promote, publish or roll back. Do not call the message tool, post, mention or announce anywhere. Report each gap and drift; do not repair it."
}
```

Send this body to `POST /api/tenants/<slug>/verify-turns`; use `msteams` for a Teams
channel. Require all channel-session evidence predicates above. `expectToolCalled`
for `control_api_request` alone does not prove site-review: its reply must show a
successful site-review read and the returned manifest/status fields. A readable
`dev.status: failed` is a successful read with a build fault to report, not proof that
the dev site is healthy. Missing fields on an older manifest must be stated, not invented.

Require at least one successful SharePoint/Drive/RAG source read under the current actor.
The shipped `verify.read` additionally requires one file on each connected source; one
RAG result does not prove every source. Prefer the brand/website folder named by the
person, otherwise the first library/folder the seat can list. A search hit or claimed
access alone is not a file read. Record the source/tool, safe locator, outcome and available
actor/audit correlation (never contents, credentials or grants). If the source uses a
different tool, run a separate read-only verify-turns directive with that tool as
`expectTool` and the same actor, seat and channel. Require the same evidence predicates
and a reply establishing the read. Tool-list claims are presence evidence only, not calls.

Denied, missing or unprovable actor-bound reads are gaps, never permission to broaden
access or enable passthrough. Missing capabilities/channel sessions follow When it cannot
be run above. Retain the G1 rollout gate: no bound-channel pin on actor-ACL EC without
the actor-gating gateway pinned first or in the same rollout; passthrough enablement
and its audit-view prerequisite remain U10/U3 work.

### Acceptance record

Record pack/template versions, seat/surface/channel, applied-versus-pending state,
directive ids and evidence predicates, expected/loaded skills, expected/present tools,
site-review outcome, each source-read outcome and actor correlation, drift and gaps.
Report ready only when every required check has evidence; a denial or missing reply
is not a pass. Link the report on the Website board Cadence card through the authorized
board workflow; do not post it to a chat channel. Keep EC acceptance marked pending U6
and canary dry round pending explicit decision until those runs actually occur.

Documentation acceptance cases (review these without making live calls):

| Case | Required outcome |
|---|---|
| All shipped skills/tools present, site-review readable, required actor-bound file reads evidenced, no drift | Ready only with every directive's channel-session predicates satisfied |
| Push tool absent, baseline skill missing, or unexpected source access | Drift/gap with expected and actual values; no automatic repair or approval |
| site-review called but reply missing, or only a search hit returned | Inconclusive; apply the reply retry rule above, never claim a file read |
| Source denied or actor binding cannot be evidenced | Gap; no identity fallback, credential extraction or flag change |
| Channel post attempted, push/render attempted, or wrong session policy | Fail; no readiness claim even if other reads succeeded |
| U6 incomplete or no explicit canary decision | Corresponding live acceptance pending; no run claimed |
