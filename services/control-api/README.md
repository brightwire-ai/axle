# Control API v1

The single runtime interface between actors and the platform (PRD 12, ADR-003). Successor of the
legacy Fleet API: the confirmation/support routes became `directives` and `requests`, the identity
was split (hub token vs. per-tenant tokens vs. per-persona hub-agent tokens), the dev-mode fallback
was removed, and every mutation lands in a per-tenant append-only audit stream.

## Resources (v1 subset of PRD 12.1)

| Resource | Routes | Notes |
|---|---|---|
| tenants | `GET/POST /api/tenants`, `GET /api/tenants/:slug` | Read model seeded from the roster ConfigMap (`ROSTER_PATH`) or a hub `POST` snapshot. Optional `namespace` override per tenant (the hub tenant carries `namespace: "hub"`); empty = `<TENANT_NAMESPACE_PREFIX><slug>` |
| directives | `POST/GET /api/tenants/:slug/directives`, `POST .../:id/result` | Hub creation, or a hub-agent persona by type scope (`restart` -> `directives:restart`; `run-diagnostic`, `reload-config` -> `directives:diagnostic`; other types hub-only). One in flight per tenant, written to the `axle.dev/directive` annotation of ConfigMap `axle-directives` in the tenant namespace; the sidecar posts the result. `requester` is `hub`, `hub-agent:<persona>` or `tenant:<slug>` |
| telemetry | `POST/GET /api/tenants/:slug/telemetry`, `GET/PUT .../expected-hashes` | Sidecar reports health, hashes, drift, pack version; hub sets expected hashes; server re-evaluates drift. Reads open to `telemetry:read` |
| audit | `GET/POST /api/tenants/:slug/audit` | One immutable object per event in `gs://<AUDIT_BUCKET_TEMPLATE>/audit/yyyy/mm/dd/...jsonl` (ifGenerationMatch=0) plus a Postgres mirror. `GET` needs `audit:read` for personas; it returns the newest events first (`limit`, default 100, capped at 1000) and filters in the query: `event` (exact), `prefix` (`token.`), `actor` (case-insensitive substring by default, a case-sensitive prefix with a trailing `*`, an exact match with a leading `=`; at most 120 characters), `q` (case-insensitive subject substring, at most 80 characters, LIKE metacharacters literal), `from`/`to` (ISO-8601, inclusive, at most 366 days apart) and `before` (an event id or a time, for the next older page); an invalid value is 400 with the reason; `POST` is for sidecars (`sidecar:<slug>`) and, by choice, for personas holding `requests:create` (actor `hub-agent:<persona>`; append-only, so a persona can annotate but never rewrite) |
| site review | `GET /api/tenants/:slug/site-review`, `…/inventory?groups=`, `…/history?env=&route=`, `…/compare?a=&b=` | Tenant website read model (`sitereview.js`, Pulse Website review plan 2.2): dev/prod manifests and `.source.json` snapshots from the tenant docs bucket (`website/**`, object read), changed routes, merged and open PRs and front matter from the content repo, audit history. Tenant token (own slug), `requests:read` for personas and tenant-bound operators. Appends `site.dev-built` once per new dev `sourceHash`, on a site-review read and on a watch (`SITE_DEV_WATCH_SECONDS`, default 60). The event time is the manifest `builtAt`. History also reports `ref` and `publishedAt` from the source snapshot, and shows `builtAt` even for a row that was written later. Status cached 30 s, inventory 60 s |
| source | `GET /api/tenants/:slug/source?path=` | One allowlisted text file from that tenant's content repository at `main` (the default) or at one 40-hex commit id (`ref`), plus that commit id and the file's git blob id (`source.js`). A branch name, a tag, or a short sha is refused. Default paths `site/**` and `.github/CODEOWNERS`; `sourcePaths` on the first `RUNNER_TENANT_REPOS` entry replaces them. Tenant token for its own slug, or the hub token. Hub-agent, runner, and other-tenant tokens are 403. Secret-shaped paths and binaries are refused. Body is secret-redacted. Audit `source.read` stores repo, path, sha, size and redaction count, never the bytes. Does not branch, push, merge, or publish. Not an operator route (`GET /api/repos/:repo/file` stays the hub allowlist) |
| site render | `GET /api/tenants/:slug/site-render` | One page raster (`siterender.js`). Tenant token for its own slug, or `requests:read`. Spoke personas call it through the sidecar loopback proxy. The proxy is GET only and the sidecar image appends `site-render` when a pinned resources list omits it. POST is refused there. Another tenant is 403. The image bytes are not stored |
| site promote | `POST /api/tenants/:slug/site-promote` | Deterministic promote-current-dev (`sitepromote.js`, plan pulse-request-publish-promote unit 2). `{action:"start"}` opens or reuses the exact-SHA promotion pull request `site-promote/<slug>-<sha10>` (base main) and returns its url and number with no check wait. `{action:"continue", sha?, pr?}` runs `promotionMergeGate` once: a green gate merges that sha and files exactly one needs-human `site-publish` on channel `promote` (never approved, never applied); red, pending, draft, or a missing non-author approval leaves the pull request open and returns the gate reason; a second continue of an already-merged promotion returns the same site-publish and files nothing new. The pull request number must be a promotion for that tenant. A dev build already on main files the publish directly. A diverged or unknown compare is 409 before a branch, a pull request, or a site-publish. The body-less call still composes start plus the inline gate wait (up to `PROMOTE_WAIT_SECONDS`, default 600). `{sha}` with no action stays the preview-sha path: one pull request from that preview commit, no merge and no site-publish. Authorization is unchanged: the relayed tenant service token (requester of record only; it cannot approve the site-publish) or the hub token. A runtime specialist persona is 403 before anything is created |
| requests | `POST/GET /api/tenants/:slug/requests`, `GET /api/requests`, `POST /api/requests/:id/{approve,reject,needs-human,applied}` | State machine open -> approved/rejected/needs-human, approved -> applied. **Approval applies** (PRD 12.3): `budget` (`payload.monthlyUsd` -> `spokes/<slug>/values.yaml`), `module-optin` (`payload.module` -> `spokes/<slug>/modules.yaml`), `policy` (`payload.policySet` -> `hub/values.yaml`) open a PR against the fleet repo on `request/<slug>/<id>` with the GitHub App installation token; the PR body carries request id, requester and approval record; a poller (60 s) flips the request to `applied` when the PR merges (closed unmerged -> `rejected`). `persona` (`payload.{id,name,model?,...}`) issues an `apply-overlay-patch` directive that the sidecar merges into `agents.local.json5` within the pack's persona limit; `applied` when the directive reports `done`, `needs-human` when it fails. **Delegated bounds**: a hub-agent approval (hub token without `approver`, or a persona token with `requests:approve`) is evaluated against fleet `policies/delegation.yaml` (`agentApprovable` kinds, `budget.maxIncreasePercent`/`maxMonthlyUsd` against the current fleet value, `module-optin.modules`); outside them the request moves to `needs-human` and the call answers 409. `approver: {kind: human, identity, ticket}` bypasses the bounds and is recorded (`decidedBy: human:<email>`); it is accepted from the hub token only (a persona sending one gets 403, so personas never take the human bypass). Without GitHub credentials the delegation policy cannot be read and hub-agent approvals fail closed. reject / needs-human / applied stay hub-only. **`site-publish`** (`payload.{sha, hostnames?, cardUrl?, approvalRef?}`; axle `modules/site`, docs/runbooks/site-module.md) is the production publish of the tenant website and is **never delegated** (workflow PRD D2(b): customer-facing): a hub-agent approval always lands in `needs-human`; a human approver record (hub token today, Pulse with the tenant admin's SSO identity later) creates the lightweight tag `site-v<sha8>-<request-hash12>` at `payload.sha` on the tenant's content repository (`RUNNER_TENANT_REPOS`) with the GitHub App, audits `site.published` and marks the request `applied`; the content CI publishes `website/src/release/<tag>/` plus `website/release.json`, and the module's prod build follows. **`integration` tool-grant** (`payload.{server, persona, tools: ["<server>/<tool>"]}`) opens a fleet PR that adds those bare names to `spokes/<slug>/values.yaml` `gateway.baseConfigOverrides.mcp.servers.<server>.toolFilter.include`, copying url, transport and the include list from the pack `defaults/mcp.local.json5` seed when that server has no override yet. The request is applied when that PR merges; Argo CD rolls the gateway. `tenants/<slug>/pack.yaml` `personas[].tools.allow` is edited only when it does not already cover the tool (`<server>/*` covers `<server>/<tool>`). `<server>/*` alone is not a filter entry. A grant opened on the older pack-then-pin path still finishes that pin |
| mcp-token | `POST /api/tenants/:slug/mcp-token`, `GET /api/mcp-token/public-key` | Short-lived (1h) EdDSA tenant JWT for the governed MCP gateway (`iss axle-control-api`, `aud axle-governed-gateway`, `sub tenant:<slug>`, `slug`); the sidecar mints for its own slug hourly; never stored; audit `token.mcp-jwt.issued` |
| Workspace requester bindings | `POST/GET /api/tenants/:slug/workspace-bindings`, `PATCH .../:id` | Hub-only pending/active/disabled registry with stable issuer+subject identity and revision-guarded transitions. This registry does not authenticate a user or workload, mint tokens, or enable data access; the separate WS04 exchange remains required. |
| hub planka | `POST /api/hub/planka` | Hub-admin Axle MCP proxy to hub Planka through the governed gateway. Tenant is pinned to `HUB_TENANT_SLUG`. Projects default to Axle platform and Hub operations. `HUB_PLANKA_ENABLED`, `HUB_PLANKA_ALLOW_WRITES`, and `HUB_PLANKA_HUMAN_WRITES` default off. Writes use the caller's Planka key (`HUMAN_*`, bound to the Keycloak subject and email) and fail closed when unbound; the hub tenant API key is not used for those writes. Spoke principals are refused on this route. Destructive tools are not forwarded. Audit stores the OIDC email, subject, ids, and field names, never values. See `docs/runbooks/axle-mcp-hub-planka.md` |
| hooks | `POST /api/hooks/litellm?secret=` | LiteLLM budget alerting webhook (no bearer; shared secret from `platform--llm-proxy--WEBHOOK_SECRET`). `budget_crossed` -> `budget.exceeded`, threshold/soft/projected -> `budget.alert` on the tenant resolved from `key_alias` `tenant-<slug>`; hub chat post via the `axle-control` bot |
| hooks | `POST /api/hooks/github`, `POST /api/github/webhooks` | Reconciled GitHub issue & PR webhook fast-path (no bearer; HMAC-SHA256 of exact raw bytes via `X-Hub-Signature-256` against `GITHUB_WEBHOOK_SECRET` / `GITHUB_WEBHOOK_SECRET_PREVIOUS`; empty or `GITHUB_WEBHOOK_MODE=off` = 503). Marks `X-GitHub-Delivery` seen only after audit and wake succeed (wake failures return 503 for redelivery); `pull_request` wakes are opt-in (`GITHUB_WEBHOOK_PR_WAKES_ENABLED=true` + non-empty `GITHUB_WEBHOOK_REPOS`), coalesce/daily-capped, and metadata-only (zero raw body/title/comment/label text logged or audited) |
| github hook | `GET /api/github/webhooks/status`, `GET /api/github/hook/config`, `POST /api/github/hook/config` | Hub-admin webhook status and explicit GitHub App hook drift inspection/repair (`repair: true`, optional `redeliverPing: true`). Secrets are never returned or logged |
| github spoke routing | `GET /api/github/spoke-routing/status`, `GET /api/github/spoke-routing/deliveries`, `POST /api/github/spoke-routing/bindings/:id/revoke`, `POST /api/github/spoke-routing/deliveries/:id/ack`, `POST /api/github/spoke-routing/deliveries/:id/turn-proof` | Hub-admin inspection, durable binding revocation, inbox acknowledgement, and verified tool-backed turn-proof endpoints for opt-in GitHub App event routing to scoped maintenance-spoke personas (`GITHUB_SPOKE_ROUTING_*`, off and dry-run by default). Persists only minimal identifiers and outcomes (zero raw issue/PR text, comments, secrets, or advisory details) |
| hooks | `POST /api/hooks/mattermost` | Hub Mattermost mention router (ADR-011, no bearer). Body `token` is `platform--control-api--MATTERMOST_OUTGOING_WEBHOOK_TOKEN`. Routes a matching `@` mention to a hub persona `run-turn` (model `agent`), an HMAC-signed harness POST (optional static auth header), a queue row, or several of those. A `hub-admin-assistant` mention routes like a human one. A thread loop guard (`MENTION_ROUTER_LOOP_GUARD_MAX`, default 6 agent/assistant exchanges with no human post, or a repeated message) stops the route, posts one note in the thread, and audits `mention.loop_guarded`; `mattermost_reply` applies the same guard outbound. A rule with no channel, or channel `*`, matches every delivered channel. When the router is on, a bot websocket feeds the same handler for public and private team channels the bot has joined. Off unless `MENTION_ROUTER_ENABLED=true`. See `docs/runbooks/mattermost-mention-router.md` |
| hub | `POST /api/hub/mentions` | Mention queue for Axle MCP (`mention_queue_list`, `mention_queue_ack`). Hub-admin human scopes `mentions:read` and `mentions:ack`, plus `mentionRouter.queue.callers` (the hub-admin-assistant persona). Not an operator route |
| breakglass | `POST/GET /api/tenants/:slug/breakglass`, `GET .../:id`, `POST .../:id/revoke` | Hub-only grant (identity email, ticket, reason, `durationMinutes` 1-60, default 15) and revoke; one active window per identity per tenant; the sweeper marks `expired`. Audit `breakglass.granted` / `breakglass.revoked` / `breakglass.expired` with the grant id as subject. **The API records and times the window only**: the elevation is a Terraform-managed IAM Condition (`request.time < expires_at`) on the requester's personal identity; this service holds no IAM rights and writes none. Changes made in the window are drift and Argo selfHeal reverts them (PRD 13.5) |
| lessons | `POST/GET /api/tenants/:slug/lessons`, `GET /api/lessons`, `GET /api/lessons/stats`, `GET /api/lessons/:id`, `POST /api/lessons/:id/decide` | Fleet self-improvement (docs/prd/fleet-self-improvement-prd.md F1-F3, F8, F9). A tenant persona files a lesson for its own slug (a hub persona with `requests:create` for any); the symptom and proposed change are redacted server-side and a redaction hit forces `scope: tenant`; a second occurrence of the same `dedupeKey` touches the open row (`recurrence`, `spokesSeen`, evidence) instead of adding one; three per tenant persona per UTC day. `support` requests with category `skill-bug` or `agent-feedback` are mirrored into a lesson on creation. `decide` moves a lesson to `proposed` (with its PR), `merged`, `rejected` or `retired` (hub personas; not an operator route yet). The sweeper expires once-seen lessons after 90 days. `stats` is the loop's scoreboard (filed by source and tenant, open, decisions, median days to merge, repeat rate) and the digest prints it as one line. Audit `lesson.filed` / `lesson.touched` / `lesson.decided` / `lesson.labelled` / `lesson.expired` |
| tokens (tenant) | `POST/GET /api/tenants/:slug/tokens`, `DELETE .../:id` | Hub-only. Random `axt_<slug>_...`, sha256 at rest, written to Secret Manager `tenant--<slug>--CONTROL_API_TOKEN` by default |
| tokens (hub-agent) | `POST/GET /api/tokens`, `DELETE /api/tokens/:id`, `GET /api/scopes` | Hub, or a hub-agent holding `tokens:mint` within the delegated-minting limits (below). `POST {kind: hub-agent, persona, role, scopes?, label?, return?, storeInSecretManager?, secretName?, grantMint?}` mints `axh_<persona>_...` for one persona with one role (see "Token kinds and scopes"), sha256 at rest on the hub tenant row (`HUB_TENANT_SLUG`, must exist -> 409), plaintext written to Secret Manager `platform--hub-agents--CONTROL_API_TOKEN_<PERSONA>` by default (`HUB_AGENT_TOKEN_SECRET_TEMPLATE`, or `secretName` matching `^(platform\|tenant)--[a-z0-9-]+--[A-Z0-9_]+$`). Audit `token.minted` `{kind, persona, role, scopes, storedIn}`, never the token. `GET /api/tokens?kind=hub-agent` lists metadata; `DELETE` revokes by id |
| secrets | `POST/GET /api/tenants/:slug/secrets`, `POST/GET /api/secrets` | Allowlisted Secret Manager **provision**, metadata only (provision plan `docs/plan/control-api-provision-plan.md` 4.2). `POST {name, kind: generate\|placeholder, bytes?, encoding?, ticket?, reason?}` creates the container and, for `generate`, one random version; `placeholder` leaves it empty (ESO shows the ExternalSecret unsynced until a human adds the value). Names: `tenant--<slug>--KEY` on the tenant route (tenant token or `secrets:provision`), `int--<server>--<slug>--KEY` when `<server>` is a key of fleet `hub/values.yaml` `mcp.servers` (persona scope, never a tenant token; hub route for `<slug>` = hub), `platform--<group>--KEY` on the hub route for a `SECRET_PROVISION_POLICY` `platformNames` prefix. Always denied and tested: `admin--*`, `platform--control-api--*`, `platform--hub--*`, `platform--llm-proxy--*`, `platform--governed-gateway--*`. Creation is project-level in IAM and cannot be conditioned, so this allowlist is the control on which containers exist. No `rotate`/`value`/`fromRef` fields (400): rotation is the `secret-rotate` request kind. Existing name -> 200 `{alreadyExists: true, versionCount}`. `GET` lists `{name, family, server, versionCount, createdAt, labels}`; no route returns a payload. `GET /api/secrets?view=metadata` (hub Pulse Secrets page; also a hub-admin human, the only secrets route on `HUMAN_ROUTES`) returns `{view, filter, count, truncated, items, missing, missingTruncated, unavailable}` for every `platform--`, `tenant--` and `int--` name, filtered by `prefix`, `tenant`, `q` and `migration` (a `migration` or `migrated-from` label value): allowlisted `axle-*` labels plus `migrated-from`/`migration`, version count and latest version state/time from `versions.list`, last rotation, rotation schedule, replication, `noEnabledVersion`, and `referencedBy` (ExternalSecrets whose `remoteRef`/`extract` key is the name, at most 20, `referenceCount` total). `missing` lists names expected by open `secret-rotate` requests (`payload.name` only; integration requests name no secret) or by ExternalSecrets in the diagnostics namespace allowlist that are absent or have no enabled version (PULSE-SECRETS.1). ExternalSecrets are read with `get`/`list` on `externalsecrets.external-secrets.io`, granted by the `axle-hub` chart's diagnostics ClusterRole (cluster-wide binding; names and remote keys only, never values; no SecretStores or core Secrets): `referencedBy` and the ExternalSecret half of `missing` work once the hub's `axle-hub` Application pins a chart with that rule. Without it (older pin, or `controlApi.diagnostics.enabled=false`) the answer carries `unavailable.externalSecrets` and rows `referencedBy: null`. Every list is audited `secrets.list` (filter and counts only). Rate limit `ratePerHour` per actor (429). Audit `secret.provisioned`, `secret.provision_noop`, `secret.provision_denied` on the tenant stream (`tenant--`, `int--*--<slug>--`) or the hub stream |
| secret entry | `POST /api/secrets/:name/value` | Casey, 2026-10-09 (PRD 12.3 as amended; `docs/prd/pulse-integrations-page.md` D1). The one route that stores a value a **person** typed (hub Pulse Secrets page; spoke Admin Integrations once spoke Pulse holds a human token). Humans only: a hub-realm `hub-admin` (any allowed name) or a tenant-realm `spoke-admin` (its own `int--<server>--<slug>--<KEY>` and `tenant--<slug>--<KEY>` placeholders); the hub token, hub-agent, tenant and runner tokens get 403 (`secret.value_denied`). Names: (a) an existing `axle-kind=placeholder` secret under `tenant--`/`platform--`/`int--`; (b) `int--<server>--<slug>--<KEY>` with the server in the fleet MCP catalog and `KEY` in its manifest `spec.credentials.keys` (`src/integration-keys.js`, drift-tested against `services/mcp/*/tools.yaml`), created when absent with labels `axle-kind=human`, `axle-managed-by=control-api`, `axle-entered-by`. Never `admin--`, the deny list, or `axle-kind=generate` (409: `secret-rotate`). One-use confirmation first: `POST /api/confirmations {action: "secret.value.set", name}` (answers `preview`), `POST /api/confirmations/:id/accept`, then `{value, confirmationId, note?}` (value at most 16 KiB). Answer `{name, version, createdAt}` only; the value is never logged, echoed, audited or quoted in an error. Audit `secret.value.set` {name, family, server, tenant, mode, version, created, size class, note}; `secret.value_failed` on a Secret Manager refusal. 60 attempts per person per hour. Not an MCP tool (mcp-axle exposes no value write) |
| releases | `GET /api/releases?kind=&name=&pack=&channel=&provenance=`, `GET /api/releases/:id`, `POST /api/releases` | The **artifact catalog** (provision plan 4.3): pack and service-image digests recorded from Cloud Build. Ingest is a Pub/Sub **pull** subscription (`RELEASES_SUBSCRIPTION`, Terraform `cloudbuild-events`) on the project's `cloud-builds` topic, polled every `RELEASES_POLL_SECONDS`: no webhook, no shared secret, no ingress, and every build counts (a trigger or a human `gcloud builds submit`). Only `SUCCESS` builds run by the build identity (`RELEASES_BUILD_SERVICE_ACCOUNT`, default `cloud-build@<GCP_PROJECT>`) with `results.images` (declare `images:` in the cloudbuild.yaml) become rows, keyed by build id + digest (redelivery is idempotent). Provenance: `trigger-main` (`buildTriggerId` in `RELEASES_TRIGGERS[kind]`, branch main), else `manual-submit` with `onMain` from a compare of the self-reported `_REVISION` against main of `RELEASES_SOURCES[kind]`; `POST` (hub token, ticket) records `manual-hub` rows for artefacts no build emits (charts). Reads: `releases:read` (or `repos:read` / `tenants:read`). `POST /api/releases/:id/adopt {target?}` (`requests:create`) opens the **`pack-pin`** / **`image-pin`** request for it (below); `GET /api/digest` stays the merged-PR digest. Audit `release.recorded`, `release.ignored` (terminal non-success or foreign builds) on the hub stream |
| runners | `POST/GET /api/runners`, `GET /api/runners/:id`, `POST .../:id/claim`, `POST .../:id/result`, `POST .../:id/ready` | Coding runners (PRD 9.3): one Kubernetes Job per record in `RUNNER_NAMESPACE`, output is a PR. Create needs hub or `runners:create`; list/read `runners:read`; claim/result only the runner's own bootstrap token. See "Runners" |
| requests: pins and rotation | kinds `pack-pin`, `image-pin`, `secret-rotate` (same routes as other requests) | Provision plan 4.2, 4.3. **`pack-pin`** `{releaseId, target: canary\|spoke:<slug>}` on the tenant row: approval resolves the release, checks the rules (the spoke pins its own tenant pack `tenants/<slug>`, ADR-007 (5); `manual-submit` / `manual-hub` provenance lands on the canary only; a sha known to be off main never lands; one in-flight pin per artefact) and opens `request/<slug>/<id>` editing **exactly** `pack.version` and `pack.image` in `spokes/<slug>/values.yaml`, the depth-0 `fleet-pin-bump` hunk shape of fleet `policies/merge-classes.yaml`, so the canary pin is class A. Delegated to hub agents only for the targets `delegation.pack-pin.targets` lists (`canary`). **`image-pin`** `{releaseId, target: <RELEASE_TARGETS name>}` on the hub row: one `image:` line of `hub/values.yaml` at the configured dotted path. **`secret-rotate`** `{name, restart?}`: one new random version, with the original size and alphabet, on a secret this API **generated** (labels `axle-managed-by=control-api`, `axle-kind=generate`; a human-filled `placeholder` is refused), audit `secret.rotated`, then the optional `restart` directive on the request's tenant; `applied` at once, the rotation recorded before the restart so a failed restart is noted (`directiveError`) and a re-approval can never add a second version. `image-pin` and `secret-rotate` are **not delegable in code** (`NOT_DELEGABLE_KINDS`, provision plan D2): listing them in `delegation.yaml` changes nothing. Before any pin PR opens, the edit is checked to have changed exactly the expected pin lines and nothing else (block scalars such as `image: >-` and trailing comments on a pin line are refused with 422) |
| digest | `GET /api/digest?since=&until=`, `POST /api/digest/post` (ad-hoc; not part of the daily flow since the wiki upkeep, guide section 13) | What merged across `DIGEST_REPOS` (title, repo, number, author, merged_at, labels, changed-path summary via the GitHub App) plus the Control API's own events (token, runner, review, request, directive, break-glass, budget) in the window, the **practice changes** a persona should fold into `docs/operations/fleet-operations-guide.md` (runbooks, ADRs, modules, Control API surface, fleet policies, hub pack skills; each with the target guide section), a ~15-line `text` rendering and a ready-made rolling `guideProposal` (branch `guide/rolling-digest`, `mode` append/open with the open PR, deduplicated `append-line` ops) for a runner. Default window 24 h, max 14 d, cached per window. Changed-path reads run at most 8 at a time and stop after 20 seconds, returning the gathered digest with `truncated: true` and the unread pull-request numbers in `omitted`. `POST .../post` posts the text to hub chat through the Control API bot and audits `digest.posted`. Read: `digest:read` (or `telemetry:read`); post: `digest:post` (or `requests:create`). See "Digest and docs" |
| docs | `GET /api/docs?repo=&path=&ref=`, `GET /api/docs/list?repo=&path=&ref=` | Read-only proxy of `.md`/`.yaml`/`.json5` files and directory listings from `DIGEST_REPOS` (unrestricted) and `DOCS_EXTRA_REPOS` (`owner/repo[:glob|glob]`, e.g. the docs repo's `wiki/**` for the product wiki) for personas without GitHub credentials. See "Digest and docs" |
| reviews | `GET /api/reviews`, `GET /api/reviews/:id`, `GET .../:id/diff`, `POST .../:id/decision` | Reviewer persona records for runner PRs. Auto review through LiteLLM when `REVIEWER_LLM_KEY` is set; manual decision by any persona with `reviews:post`. Approval only for routine paths (globs may be repo-scoped, `owner/repo:glob`); on PRs the posting App authored the verdict goes out as a comment (`postedAs`). After a well-formed no-blocker review on the current head, the reviewer dismisses its own earlier `CHANGES_REQUESTED` reviews (`REVIEWS_SELF_DISMISS_SUPERSEDED`, default on). Merges exactly one class of PR: approved product-wiki pages in a `REVIEW_AUTO_MERGE` repository, after CI (`merge`, `review.merged`). See "Reviews" |

`openapi.yaml` is the contract.

## Authentication

Bearer tokens only. Unauthenticated: 401 on every `/api` path (including unknown ones), except the inbound hooks registered in `createHandler`, which authenticate with their own shared secret (`POST /api/hooks/litellm`, `POST /api/hooks/mattermost`, `POST /api/tenants/:slug/hooks/planka`). A token on
a route it is not scoped for: 403. Unset `HUB_TOKEN`: the process exits 2 at startup.

A 401 or 403 body includes `code`, a short refusal reason (`missing_token`, `expired`, `wrong_audience`, `not_hub_admin`, `mfa_required`, and the rest of the list in `src/accesslog.js`). The access log records that same value as `reason`, and `principal` as `human`, `agent`, `service`, or `anonymous`. The line does not record the token, an email, or another personal identifier. See [Control API](../../docs/architecture/control-api.md).

| Kind | Token | Principal | Access |
|---|---|---|---|
| hub | `HUB_TOKEN` (Secret Manager `platform--control-api--HUB_TOKEN`) | `{kind: hub}` | Everything; the only identity for admin routes (token minting, tenant upsert, break-glass grant, expected-hashes `PUT`, request reject/needs-human/applied) |
| hub-agent | `axh_<persona>_...`, minted by `POST /api/tokens` | `{kind: hub-agent, slug: <hub tenant>, persona, role, scopes}` | By scope, per route (table below). Audit actor `hub-agent:<persona>`. Never slug-bound: a hub-agent token cannot use tenant routes (`POST telemetry`, `POST .../result`, `mcp-token`) |
| tenant | `axt_<slug>_...`, minted by `POST /api/tenants/:slug/tokens` | `{kind: tenant, slug}` | Exactly its own tenant's routes, unchanged from before Phase 6 |
| runner | `axr_<id8>_...`, minted with the runner record (Job env `RUNNER_BOOTSTRAP_TOKEN`) | `{kind: runner, runnerId, slug}` | Only `POST /api/runners/:id/claim`, `POST /api/runners/:id/result` and `GET /api/runners/:id` for its own id, while the runner is `queued|running` and the token has not expired |
| human | a Keycloak access token (JWT) from a realm in `OIDC_ISSUERS` (IT operator, ADR-010) | `{kind: human, binding: hub\|tenant:<slug>, role: hub-admin\|spoke-admin, scopes, coreApproval, email, subject, client}` | Only the operator route list (`HUMAN_ROUTES` in `src/app.js`, the `operator` scheme in `openapi.yaml`), by the role's scopes, filtered by the realm's binding (`spoke-admin` is tenant-bound with `secrets:write-value` only). Audit actor `human:<email> via <client>`. Unset `OIDC_ISSUERS`: every JWT is 401 |

### Human principal (IT operator, ADR-010 (1), plan OP03)

`src/oidc.js` verifies the token offline against the issuing realm's JWKS (cached 10 min, refreshed on an
unknown `kid` at most every 30 s, last good keys kept when the identity provider is down; RS/PS/ES/EdDSA,
never `none` or HMAC). Every check is pinned in configuration: the issuer is compared exactly and selects
the only key set that may verify the token and the binding (`hub` or `tenant:<slug>`); `aud` must contain
`OIDC_AUDIENCE`; `exp` required, `nbf`/`iat` not in the future (30 s skew); `typ` Bearer when present;
`sub` and `email` required, `email_verified: false` refused; `groups` (bare or full path, top level) mapped
by `OIDC_GROUP_ROLES`; MFA from `amr` (`OIDC_MFA_AMR`) or `acr` (`OIDC_MFA_ACR`). Invalid token 401; no group,
no MFA or no e-mail 403; a route off the list 403 `human principal not accepted on this route`; a
tenant-bound token on a hub-wide route 403.

A hub-realm `hub-admin` may also triage hub repos: post issue and pull-request comments
(`POST /api/repos/:repo/issues/:number/comments`, `.../pulls/:number/comments`; MCP `repos_comment`), open issues
(`POST /api/repos/:repo/issues`; `repos_issue_create` — on by default for every hub agent and hub admin
assistant, on every edge. `REPOS_ISSUE_ALLOWLIST` defaults to `brightwire-ai/axle`, `REPOS_ISSUE_FROM` is the
caller deployment id (`hub` applies `from:hub` and files directly; any other id, for example `acme`, applies the
neutral public label `src:hub`, records the caller privately in `issue_caller_links`, and also opens a hub support request), labels come
from `REPOS_ISSUE_LABELS`, title and body are secret-redacted, and the caller is capped at
`REPOS_ISSUE_DAILY_CAP` (default 50) per UTC day. MCP callers pass the bare repo name `axle`; the edge rejects `owner/name` because a slash is not a path parameter. There is no route to close an issue; `repos_pull_state` closes pull requests, and a person with access to the platform repository closes a test issue), set labels
(`.../issues/:number/labels`; `repos_labels`) and set draft/ready (`.../pulls/:number/draft|ready`;
`repos_pull_draft`, `repos_pull_ready`). No audit line: the GitHub App acts, the `repo.write` audit row names the
person, and a comment's body ends with a deployment handle: `— hub admin (<caller>), via Axle MCP`, or `— <handle> (<caller>), via Axle MCP` when `REPOS_PUBLIC_HANDLE` is a display name or chat handle. The handle is never an email address or the local part of one. The full email stays on the audit row. Reviews, state, branches and merge stay
hub-agent only (an App-posted review is never the reserved-human approval).

A customer edge (`REPOS_ISSUE_FROM` other than `hub`) does not call GitHub for a repository outside
`REPOS_ORG`. `repos_issue_create` and the platform reads (`repos_tree`, `repos_file`, `repos_search`,
`repos_issues`, `repos_issue`), `docs_read` and `docs_list` of the platform repo, and the spoke routes
below, are signed with that edge's existing fleet GitHub App key and posted to the platform hub
(`PLATFORM_REPOS_URL`, an https origin from fleet values, path `/platform-repos`). Unset, those calls
are refused. Documentation reads use `/platform-repos/doc` and `/platform-repos/doc-list`. The hub allows the App id only when `PLATFORM_REPOS_CALLERS` maps it to the edge
id (`src/platform-repos.js`), then uses its own fleet App. Redaction, the neutral `src:hub` label (stripping any legacy non-hub `from:`/`affects:` labels sent by older edges and recording private links in `issue_caller_links`, falling back to legacy labels only if link storage fails), the daily cap,
and a `repo.write` audit row happen on the edge and again on the hub. The platform hub's own routes are
unchanged. No PAT and no new secret.

`repos_issue_comment` (`POST /api/repos/:repo/issues/:number/coordination`, forwarded as
`POST /api/platform-repos/issues/:number/comments`) is the status comment on an issue linked to this
caller (`src:hub` with an `issue_caller_links` entry, or legacy `from:<this caller>` / `affects:<this caller>`
on an unmigrated issue). On any `issue_caller_links` read failure or lazy-seeding write failure,
authorization fails closed for both `src:hub` and non-hub legacy labels (only generic `from:hub` /
`affects:hub` continue unchanged), and filtered `repos_issues` queries return HTTP `503` rather
than falling back to legacy label listing. With no store wired (production `server.js` always wires
`PgIssueCallerLinkStore`), legacy non-hub labels are honored only on issues without `src:hub`. It is on by default (opt-out) for `hub` and every
verified caller in `PLATFORM_REPOS_CALLERS`, unless `REPOS_ISSUE_COMMENT_ENABLED` is off, the caller is
listed in `REPOS_ISSUE_COMMENT_OPT_OUT`, or a non-empty `REPOS_ISSUE_COMMENT_CALLERS` allowlist excludes
it. The body is redacted, at most 2000 characters, and capped by `REPOS_ISSUE_COMMENT_DAILY_CAP`
(default 15) per caller per UTC day. Both edges audit `repo.write` op `issue-comment`. Close, reopen,
relabel, assign, and edit are refused. The general-allowlist comment route is unchanged. Optional
`affects` on create, and `from` / `affects` on the issue list (with opaque `cursor` / `nextCursor`
continuation and `truncated` flag at GitHub's 100-page cap), are deployment ids. See
`docs/runbooks/cross-deployment-issue-coordination.md`.

Spoke repository access (`src/spoke-issue.js`, `GET /api/tenants/:slug/hub-repo/*`, `POST/GET /api/tenants/:slug/hub-issue`,
and internal `mcp-github` service calls): each spoke has a per-spoke repository policy (`SPOKE_REPO_DEFAULTS`,
`SPOKE_REPO_POLICIES`, plus its own `RUNNER_TENANT_REPOS` content repositories when `includeOwnContentRepos` is enabled)
and accesses GitHub through the hub's fleet GitHub App without holding any GitHub credential. Hub agents and hub admin
assistants use `/api/repos/:repo/*` (URL-encoded `owner%2Fname` or bare name in `REPOS_ORG`). Core defaults admit only
the platform repo (`brightwire-ai/axle`) plus each spoke's own content repositories (hard-isolated `403` from every other
spoke); `SPOKE_REPO_READ_ALLOWLIST` is a deprecated optional override whose code default is `brightwire-ai/axle` only.
`POST /api/tenants/:slug/hub-issue` defaults to `SPOKE_ISSUE_REPO` (optional `repo` checked against `file-issue`),
applies the neutral `src:hub` label server-side (recording the spoke slug privately in `issue_caller_links`, with legacy fallback only if link storage fails), redacts title and body, appends a `— spoke <slug> (persona <id>), via Axle MCP`
footer, and opens a linked `support` request; `GET` reads this spoke's filings back. Filing is on for every spoke unless
`SPOKE_ISSUE_ENABLED` is off or the slug is in `SPOKE_ISSUE_OPT_OUT`, capped per UTC day (`SPOKE_ISSUE_DAILY_CAP`,
default 10, overridable per spoke via `SPOKE_REPO_POLICIES.<slug>.dailyCap`), audited as `repo.write` op `spoke-issue`.
`GET /api/tenants/:slug/hub-repo/{repos,tree,file,search,issues,pulls}` and item/comment reads enforce the spoke's
effective policy and never fall back to the platform object when an explicit `repo` is denied (`403`). The platform issue
list stays open-only with pull requests omitted; other authorized repos support `state=open|closed|all`. A closed platform
issue is readable only when this spoke filed it or is affected by it (`src:hub` with a private `issue_caller_links` row, or legacy `from:<slug>` / `affects:<slug>` while unmigrated). Coordination writes
(`POST .../issues/:number/comments`, `PATCH`/`DELETE .../comments/:id` for own comments only, `POST .../issues/:number/labels`)
and policy-gated elevated writes (`POST .../pulls/:number/{draft,ready,reviews,state}`, `POST .../issues/:number/state`,
default-denied `403` unless explicitly granted in `SPOKE_REPO_POLICIES`) share the spoke daily write cap, redact secrets,
and are audited as `repo.write`. Callers and spokes cannot add or remove `from:*`, `affects:*`, or `src:hub`. Pushes, branch/ref writes, pull merges, and repository settings stay refused for spokes.
Legacy raw spoke `control_api_request` calls (`principal.kind === 'tenant'`) to `/api/tenants/:slug/hub-issue` and
`/api/tenants/:slug/hub-repo/*` emit a metadata-only deprecation log (`controlapi.deprecated_spoke_github_route`); adding
a migrated spoke's slug to `SPOKE_LEGACY_GITHUB_ROUTE_OPT_OUT` (comma-separated lowercase slugs, default empty) returns
HTTP `410` for `principal.kind === 'tenant'` while keeping the same routes permanently active for `principal.kind === 'mcp-github'`.

Automatic issue watching (`src/issue-watch.js`, `issue_watches` table, `GET /api/issues/watches`,
`POST /api/issues/watches/:id/mute`, `POST /api/issues/watches/:id/unmute`): opt-out by default
(`ISSUE_WATCH_ENABLED=true`). Issues filed through `repos_issue_create` or `hub_issue_file` are
registered automatically with their creator identity (`hub-agent` persona, `human`/`assistant`, or
`spoke`), and periodic discovery (`ISSUE_WATCH_DISCOVERY_ENABLED=true`) baselines existing
open issues linked to this caller (neutral `src:hub` issues via `issue_caller_links` and legacy
`from:<caller>` / `affects:<caller>` issues), following `nextCursor` across pages up to
`discoveryMaxPages` (default 20), without waking on historical comments. Every
`ISSUE_WATCH_INTERVAL_SECONDS` (default 600), Control API polls through `repos` (directly on the
platform hub, or delegated via `PLATFORM_REPOS_URL` on customer edges), ignores this deployment's
own comments, and wakes the creator with a metadata-only prompt (bounded `run-turn` on `hub` for
`hub-agent` or `hubSeats.triage`, `ISSUE_FOLLOW` mention-queue event for `human`/`assistant`).
Coalesce window (`ISSUE_WATCH_COALESCE_SECONDS`, default 600) and per-issue UTC-day cap
(`ISSUE_WATCH_MAX_WAKES_PER_DAY`, default 6) bound wakeups; polling stops after one terminal wake
when an issue closes. Set `ISSUE_WATCH_ENABLED=off` or `ISSUE_WATCH_OPT_OUT_REPOS` to opt out.
Where the platform hub is reachable by GitHub, `POST /api/github/webhooks` and `POST /api/hooks/github`
(`src/hooks/github.js`, optional — 503 unless `GITHUB_WEBHOOK_SECRET` is configured and
`GITHUB_WEBHOOK_MODE` is not `off`) share a single handler that verifies `X-Hub-Signature-256` on raw
wire bytes, deduplicates `X-GitHub-Delivery`, and invokes `issueWatcher.checkIssue(repo, number)` or
`issueWatcher.checkPullRequest(event)` for near-instant metadata-only wakeups.

Hub Firecrawl (`src/firecrawl.js`, MCP `web_scrape`, `web_map`, `web_crawl`, `web_extract`, `web_crawl_status`,
`web_crawl_schedule`, and `web_usage`; sidecar resource `web`): a spoke's tenant token proxies to a
self-hosted Firecrawl at `FIRECRAWL_URL` when `FIRECRAWL_ENABLED=true`. The tools supplement `web_fetch`,
`web_search`, and `browser`. They are off by default. Public pages are cached by URL and options. Auth
headers, cookies, uploaded documents, and non-public URLs are not cached. Private addresses are refused.
`web_crawl_schedule` records a schedule. A deterministic sweep in this process runs it when due, through the same proxy, and stores the pages as that spoke's reference material (`GET /api/tenants/:slug/web/references`). See `docs/runbooks/hub-firecrawl.md`.

Role `hub-admin` (`HUMAN_ROLES` in `src/scopes.js`, group `hub-admins`, never mintable as a hub-agent role; the `operators` alias was retired 2026-10-08): fleet:read,
tenants:read, diagnostics:read, llmproxy:read, foundry:read, audit:read, releases:read, requests:read, tickets:read,
repos:read, secrets:read-meta (hub Secrets page, `GET /api/secrets` only: names and metadata, never values;
PULSE-SECRETS), secrets:write-value (secret entry, below), requests:approve, tickets:decide, tickets:attest,
breakglass:write, mentions:read, mentions:ack. `hub-admin` includes `coreApproval: true` on the principal and on its approvals. No group
maps to `admin`. `tickets:decide`, `tickets:attest`, `breakglass:write`, and `secrets:write-value` are human-only: no hub-agent role,
`admin` included, carries them (`mentions:read` and `mentions:ack` are also off every hub-agent role). A tenant-realm `spoke-admins` member is a `spoke-admin` principal (`SPOKE_ADMIN_SCOPES`, not a `HUMAN_ROLES` entry) with `secrets:write-value` only (its own tenant's names) and no operator routes or core approval.

Human-as-data fields come from the token: `POST /api/requests/:id/approve` records the signed-in `hub-admin` as the human
approver (identity, subject, client; ticket optional, default `request:<id>`; `decidedBy: human:<email> via
<client>`); `POST /api/tenants/:slug/breakglass` takes the `hub-admin`'s own e-mail as `identity` (another typed
identity is 403) and records the requester as that human principal. Break-glass writes and approvals are hub-bound.

### Token kinds and scopes (PRD 9.2, 12.2)

The closed scope set (`src/scopes.js`, `GET /api/scopes`): `telemetry:read`, `tenants:read`,
`requests:read`, `requests:create`, `requests:approve`, `requests:triage`, `requests:cancel`, `directives:restart`,
`directives:diagnostic`, `runners:create`, `runners:read`, `audit:read`, `fleet:read`, `cost:read`,
`policy:propose`, `reviews:post`, `digest:read`, `digest:post`, `repos:read`, `repos:write`, `secrets:provision`, `secrets:read-meta`,
`releases:read` (the last three from the provision plan, `docs/plan/control-api-provision-plan.md`; their routes land
with P0.3b and P0.6), `diagnostics:read` (read-only cluster state, `docs/plan/hub-agent-capabilities-plan.md` 4.2),
`llmproxy:read`, `llmproxy:reconcile` (LiteLLM management, `docs/plan/llm-proxy-management-plan.md`).
A hub-agent token has one role; its scopes are the role's scopes
(optionally narrowed with an explicit `scopes` array at mint time, never widened).

| Role | Scopes |
|---|---|
| `admin` | every scope except `tokens:mint` and the human-only `tickets:decide`, `tickets:attest`, `breakglass:write` |
| `reliability` | telemetry:read, tenants:read, requests:read, requests:create, directives:restart, directives:diagnostic, runners:create, runners:read, fleet:read, audit:read, digest:read, digest:post, repos:read, repos:write, secrets:read-meta, releases:read, diagnostics:read, llmproxy:read |
| `deployment` | tenants:read, telemetry:read, requests:read, requests:create, runners:create, runners:read, fleet:read, directives:diagnostic, digest:read, repos:read, repos:write, secrets:provision, secrets:read-meta, releases:read, diagnostics:read, llmproxy:read |
| `modelops` | telemetry:read, tenants:read, cost:read, policy:propose, runners:create, runners:read, requests:create, digest:read, repos:read, repos:write, releases:read, diagnostics:read, llmproxy:read, llmproxy:reconcile |
| `support` | telemetry:read, tenants:read, requests:read, requests:approve, requests:create, requests:triage, directives:diagnostic, runners:create, runners:read, digest:read, repos:read, repos:write, secrets:read-meta, releases:read, reviews:write, diagnostics:read, llmproxy:read |
| `governance` | audit:read, policy:propose, cost:read, fleet:read, requests:read, requests:create, runners:create, runners:read, reviews:post, tenants:read, telemetry:read, digest:read, digest:post, repos:read, repos:write, releases:read, reviews:write, llmproxy:read |
| `reviewer` | reviews:post, fleet:read, audit:read, runners:read, digest:read, repos:read, repos:write, releases:read |

Tokens store their scopes at mint time, so a persona token minted before `digest:*` existed does
not carry them; the digest routes therefore also accept `telemetry:read` (read) and
`requests:create` (post). Re-mint (`DELETE /api/tokens/:id`, `POST /api/tokens`) to get the exact set.

Route -> scope for hub-agent tokens (hub always passes; tenant tokens keep their slug rule):

| Route | Scope |
|---|---|
| `GET /api/tenants`, `GET /api/tenants/:slug` | tenants:read |
| `POST /api/tenants/:slug/directives` | directives:restart (`restart`); directives:diagnostic (`run-diagnostic`, `reload-config`); other types hub-only |
| `GET .../directives`, `GET .../directives/:id`, `GET .../telemetry`, `GET .../expected-hashes` | telemetry:read |
| `GET .../audit` | audit:read |
| `POST .../audit` | requests:create (actor `hub-agent:<persona>`) |
| `GET /api/requests`, `GET /api/requests/:id`, `GET .../requests` | requests:read. Each row includes `outcome` (plain language). `rejected` is `Refused by Hub Admin.` `closed` is `Closed by Hub Admin, not refused...` Spoke agents read `outcome` before treating a ticket as refused. `GET /api/requests/:id` also includes `comments` (oldest first). List responses omit the bodies and carry `commentCount`, `lastCommentAt`, and `lastCommentBy`. `status` takes one state or a comma-separated list (`open,needs-human`). `order=oldest` lists oldest first (default `newest`). Guidance: `docs/skills/spoke/request-outcomes/SKILL.md` |
| `GET /api/requests/:id/comments` | The comment list. Hub token, a hub agent (any role), or a human hub-admin bound to hub with `requests:read`. The owning spoke may also read: its tenant token, or a human spoke-admin bound to `tenant:<slug>`. A spoke user is not a principal |
| `POST /api/requests/:id/comments` | Append one markdown comment (`body`, 1–4000 characters). Author is the verified token: `hub-admin:<email>`, `hub-agent:<persona>`, or `hub`. Secrets are redacted before storage. No edit and no delete. Does not update the requests row, so status, decision, `payloadHash`, and `updatedAt` stay valid for a preview already taken. Hub token, hub-admin bound to hub, or any hub agent. Spoke agents, spoke admins, and spoke users are 403. Axle MCP tools `requests_comment` and `requests_comments` |
| `POST .../requests` | requests:create (requester `hub-agent:<persona>`) |
| `POST /api/requests/:id/approve` | requests:approve (delegated bounds always apply; `decidedBy: hub-agent:<persona>`) |
| `POST /api/requests/:id/cancel` | requests:cancel on every hub-agent role (not implied by requests:approve; a hub agent is not an admin). The hub token and a human hub-bound hub-admin pass without that scope. A human spoke-admin passes only when the token binding is `tenant:<slug>` of the request row. Spoke agents and tenant workloads are 403. Pending site-publish only (`open`, `needs-human`, `approved` with no release tag); `applied` is 409 and production is not touched. A second cancel is a no-op. Audit `request.cancelled` is actor, tenant, request id and reason |
| `POST /api/requests/:id/close` | Hub token or a human hub-admin bound to hub (`requests:approve`). A hub agent closes kind `support` only (no new scope; the kind is the grant) with a required note and, for `tracked_elsewhere` and `completed_elsewhere`, a `trackingRef` that is a GitHub pull request URL or a request id. `other` stays a human reason. A spoke agent and a spoke user are 403. Body `{closeReason, note?, trackingRef?, channel?, payloadHash?, updatedAt?, confirmationId?}`. Human `closeReason` is `superseded`, `tracked_elsewhere`, `duplicate`, `no_longer_needed`, `completed_elsewhere`, or `other`. Status becomes `closed` from `open`, `needs-human`, `approved`, or once from `rejected` (audit `request.closed` with `correction: true`; actor `hub-agent:<persona>` when an agent closed it). `applied` and `cancelled` are 409. Compare-and-set uses the preview hash and `updatedAt`. `site-publish` and every non-support kind stay human. Closing does not revert an in-flight application |
| `POST /api/requests/:id/needs-human` | requests:triage for a hub-agent; hub token otherwise. `applied` stays hub-only |
| `POST /api/runners` | runners:create |
| `GET /api/runners`, `GET /api/runners/:id` | runners:read |
| `POST /api/runners/:id/ready` | runners:create (the briefing persona only) |
| `GET /api/reviews`, `GET /api/reviews/:id` | reviews:post or runners:read |
| `GET /api/reviews/:id/diff`, `POST /api/reviews/:id/decision` | reviews:post |
| `GET /api/digest` | digest:read or telemetry:read |
| `POST /api/digest/post` | digest:post or requests:create |
| `GET /api/docs` | tenants:read |
| `GET /api/repos`, `GET /api/repos/:repo/*` | repos:read, or the older tenants:read. Pull lists take `page`, `per_page`, `state`, `head`, `base`, `sort`, `direction`. `GET .../pulls/:number` is one pull request (draft, merged, mergeable, head sha, checks, reviews) |
| `POST /api/repos/:repo/*` | repos:write (every hub-agent role; not grandfathered; humans, spoke agents and tenant tokens are 403). Audit line `Hub agent (<name>) for <person>`. Merge is the merge-class gate, not auto-merge |
| `GET /api/diagnostics/*`, `GET .../pods`, `GET .../pods/:pod/logs`, `GET .../events` | diagnostics:read or directives:diagnostic (tenant aliases also admit the tenant's own token) |
| `GET /api/llm-proxy/{health,models,keys,allowlist}` | llmproxy:read, or the older cost:read / directives:diagnostic |
| `POST /api/llm-proxy/reconcile`, `POST /api/llm-proxy/probe` | llmproxy:reconcile, or the older policy:propose |
| `POST /api/tokens`, `GET /api/tokens` (kind hub-agent), `DELETE /api/tokens/:id` | tokens:mint (delegated minting, below) |
| `fleet:read` | reserved for the fleet resource (not yet served here); minted so persona tokens need no re-issue when it lands |

**Delegated minting (`tokens:mint`).** No role carries `tokens:mint`; only the hub token adds it,
on top of `admin`, with `POST /api/tokens {..., role: "admin", grantMint: true}`. A holder may mint,
list (kind hub-agent only) and revoke hub-agent tokens, within these limits (403 otherwise):

- the new token's scopes are a subset of the caller's, and never include `tokens:mint`;
- never for the caller's own persona (no self re-mint, no self revoke);
- stored in the persona's default Secret Manager secret only: no `return: true`, no `secretName`;
- never replaces or revokes a persona whose live token holds a scope the caller lacks or `tokens:mint`;
- revoke reaches hub-agent tokens only (tenant token ids answer 404).

Audit actor and `created_by` are `hub-agent:<persona>`. Rotating a `tokens:mint` holder is hub-only.

`POST /api/tokens` example (hub token):

```json
{ "kind": "hub-agent", "persona": "reliability", "role": "reliability", "label": "hub reliability agent" }
```

answers `201 {id, slug: "hub", kind: "hub-agent", persona, role, scopes: [...], label, secret: {name: "platform--hub-agents--CONTROL_API_TOKEN_RELIABILITY", version}}`;
with `"return": true` the plaintext `token` is included once. The hub tenant row (`HUB_TENANT_SLUG`,
default `hub`) must exist: add `- slug: hub` with `namespace: "hub"` to the roster or `POST /api/tenants`.

## Runners (PRD 9.3, 9.4)

Runners are disabled unless `RUNNER_JOB_TEMPLATE_PATH` is set and the Kubernetes client is enabled
(`POST /api/runners` answers 503). The GitHub App is also required (repo-scoped tokens).

**Job template contract.** `RUNNER_JOB_TEMPLATE_PATH` points at a **JSON** file (the chart renders a
ConfigMap key, e.g. `/config/runners/job.json`) holding a complete `batch/v1 Job` skeleton:
`kind: Job`, `spec.template.spec.containers[]` with image, command, resources, securityContext,
serviceAccountName, restartPolicy, networking labels, `backoffLimit`, `ttlSecondsAfterFinished`. The
API touches only:

- `metadata.name` = `runner-<id8>`, `metadata.namespace` = `RUNNER_NAMESPACE`;
- labels on the Job and the pod template: `axle.dev/component: runner`, `axle.dev/runner-id: <id>`,
  `axle.dev/requester: <requester sanitised to a label value>` (template labels are kept);
- `spec.activeDeadlineSeconds` = `RUNNER_TIMEOUT_SECONDS` if the template does not set it;
- env appended to **every** container (same-named template entries are replaced):
  `AXLE_CONTROL_API_URL` (= `CONTROL_API_INTERNAL_URL`), `RUNNER_JOB_ID`, `RUNNER_BOOTSTRAP_TOKEN`,
  `RUNNER_REPO`.

Image, command, securityContext, serviceAccount and resources are never influenced by the request.

**Flow.**

1. `POST /api/runners` (hub or `hub-agent` with `runners:create`) and `POST /api/tenants/<slug>/runners`
   (tenant token or hub) accept a card-only body enforced by `assertCardOnlyDispatch`:
   `{"cardId": "123456"}` (1–32 ASCII decimal digits as a JSON string, trimmed of surrounding whitespace before matching; JSON numbers are 400 so snowflake ids
   are not rounded) and/or `{"card": "https://boards.example.com/cards/123456"}` (canonical/loose HTTPS Planka
   card URL or bare 1–32 decimal-digit string; both must match when both are provided; any extra key is 400).
   `POST /api/hub/runners` (human hub-admin via Axle MCP) receives the Axle MCP tool-call envelope (fields `name` and `arguments` for `runners_create`, `runners_get`, and `runners_list`): `runners_create` requires a strict HTTPS `card` URL (`https://<host>/cards/<id>`, max 300 chars; no bare `cardId` and no inline brief fields) and optionally takes `pullRequest: false` with `branch: "site-preview/<slug>"` for a card-backed direct preview push.
   The sole cardless dispatch body is spoke `site_preview_push` on `POST /api/tenants/<slug>/runners`
   (`pullRequest: false`, `branch: "site-preview/<slug>"`, `base: "main"` if set, `repo` omitted or the
   tenant's primary content repo, `title` 3–120 chars, `reason` 3–500 chars, optional `body` <= 8 KiB,
   `review: false` if set, no `card`/`cardId`/`pull`/`task.draft: true`, optional `owns` 1–20 normalized globs
   under `site/`, and `task.kind: "edit"` with 1–20 ops strictly under `site/`, pre-checked against site-builder
   copy/import rules by `site-push-check.js`; opens no PR and requests no review).
   A `runner: subagent` card (`SCOPE` `agent: <seat>`) queues a `run-subagent`
   directive on the hub tenant with audit actor `hub-agent:<persona>` and creates no Kubernetes Job (so it works
   even when coding runner Jobs are disabled). Hub-agent tokens are always refused (`403`) on
   `POST /api/tenants/<slug>/runners` and directed to `POST /api/runners`. From a `runner: coding` card (`BRIEF`,
   `SCOPE`, optional `VERIFY`, `BUDGET`), the Control API records an `llm` task run (`branch` defaults to
   `card/<cardId>-<slug>`, or `SCOPE` existing `branch:`/`pr:` head, or `site-preview/<slug>` for tenant card
   preview delivery when `SCOPE.repo` is the primary content repo, `publish.yml` has `publish-preview:`, and
   the card is an ordinary `site/` edit without `pr:` / `promote: true` / `pullRequest: true`; `review: true`
   on pull-request runs and `review: false` on preview pushes).
   Card section limits enforced before Job creation: `## BRIEF` >= 20 chars, <= **7,500 UTF-8 bytes**
   (`RUNNER_BRIEF_MAX_BYTES`, refused with 400, never truncated — reserving room for `\n\nCard: <url>` up to
   182 bytes inside the 8 KiB `MAX_BODY` runner PR body; first non-empty line is title 3–120 chars); `## SCOPE`
   `repo` (`owner/repo`), `agent` (`^[a-z0-9][a-z0-9-]{0,40}$`), `base`/`branch` (1–100 chars), `owns` (1–20
   normalized globs <= 200 chars, no `<`/`>`), `ticket` (<= 120 chars); `## VERIFY` <= 20 lines (<= 500 chars
   each; commands restricted to optional `cd <dir> &&` plus `npm ci`, `npm test`, `python[3] <script.py>`,
   `python[3] -m unittest [target]`, or `[python[3] -m] pytest [target]`; prose lines not run); `## BUDGET`
   `budget_usd` (> 0 <= `RUNNER_MAX_BUDGET_USD` default 500; >= 8 for `model_tier: max`), `timeout_seconds`
   (60..`RUNNER_TIMEOUT_SECONDS`, default `min(3600, ceiling)` for coding cards), `tier` (`budget`|`premium`),
   `model_tier` (`plan`|`review`|`coding`|`max`), `runner` (`coding`|`subagent`), `resume` (boolean, default
   `true`).
   `repo` must be in `RUNNER_ALLOWED_REPOS` (403 otherwise) and, when `RUNNER_REPO_POLICIES` names it, card `OWNS`
   (and every edit op on a preview push) must match its policy (`{"owner/docs-repo": {"paths": ["wiki/**"], "ops": ["write"]}}`: the product-wiki repo
   accepts `write` under `wiki/**` only; 403 otherwise). A policy may carry `principals` (the principal kinds it
   binds; `["hub-agent"]` leaves the hub token unrestricted), `draft: true` (the runner opens a draft PR and the
   API converts a ready one with GraphQL, audit `runner.pr-drafted`) and `requireSources: true` (a body that cites
   no `owner/repo#N`, `ADR-00N`, `docs/status/*.md` or `owner/repo:path` source is 400 before a Job exists). The
   planning-PR class: hub personas write drafts under `docs/plan/**`, `docs/prd/**`, `docs/status/**` of the
   platform repo; Gabriela reviews (routine `docs/**`), a human marks ready and merges (ADR-006 Stage 1). For
   `site_preview_push`, `task.ops` (1..20) are deterministic
   edits: `{op: "append-line", path, line}`, `{op: "write", path, content, allowShrink?}`,
   `{op: "replace", path, find, replace, all?}`, `{op: "delete", path}`; paths relative and normalised (no `..`), total
   content <= 64 KiB (`MAX_TASK_CONTENT`; distinct from the 7,500-byte card `BRIEF` cap). Binary media (plan WR15): `{op: "fetch", path: "site/media/<file>", url, sha256?}`, opt-in per
   policy or tenant entry (`ops` must list `fetch`); the Control API downloads the https URL at brief time (public
   addresses on 443 only, image/*, application/pdf or font/*, magic bytes checked, 10 MiB per file, 30 MiB per brief,
   optional sha256), uploads it as a GitHub blob and stores `{blob, size, contentType, sha256, host}` (never the URL
   or bytes); the runner commits that blob. The same op accepts `sharepoint: {drive_id, item_id}` instead of `url`
   only when that tenant's `RUNNER_TENANT_REPOS` entry sets `fetchSources: ["sharepoint"]` (absent means off, including
   every hub brief). Bytes are read with the tenant's mcp-sharepoint `sharepoint_download_file` as the brief's tenant:
   the Control API sends the tenant JWT it already mints for the governed gateway, and the gateway sets `X-Axle-Tenant`
   and the signature. A spoke brief filed during a user's turn also forwards that turn's `X-Axle-Actor` (the Entra
   object id the gateway already signs for mcp-sharepoint) on the download, so the user's own ACL applies. The brief
   cannot name an actor; a missing or non-guid header is not filled in. A hub-agent turn sends `hub-agent`, the audit line `Hub agent (<name>) for <person>`, and a fetch grant for that op's drive, item, and `site/media/` path, so mcp-sharepoint will not download any other item for this actor. The drive must be one `sharepoint_list_drives` returns for that tenant; another tenant's drive
   is refused before download. No sharing link is created or followed. The same size, sniff, extension and sha256
   checks apply, and the stored op is still `{blob, size, contentType, sha256, host}` with `host: "sharepoint"`
   (drive id, item id and bytes are not stored). Refusals: 400 shape, 403 private address or SharePoint opt-in/drive,
   413 size, 415 type, 422 digest, 503 when the tenant JWT signer is off. A `write` whose whole content is a placeholder word (`PLACEHOLDER`, `TODO`, `TBD`,
   `FIXME`, a one-line `TODO: ...`) is 400 unless `allowShrink: true`; the runner also
   refuses a write that guts an existing file (placeholder or blank content, or a shrink past
   `RUNNER_MAX_SHRINK_RATIO`), and an llm task opts out with `task.allowShrink` (`true` or globs). The record is `queued`
   (`slug` = hub tenant for hub/hub-agent requesters, `requester` = `hub` | `hub-agent:<persona>`),
   the Job is created, audit `runner.created`, chat post. On a
   Kubernetes failure the record is `failed`, audit `runner.failed`, answer 502.
2. The Job starts with `RUNNER_BOOTSTRAP_TOKEN` (`axr_<id8>_...`): the single secret the Job
   carries. It resolves only to this runner, only while `queued|running`, expires after
   `RUNNER_BOOTSTRAP_TTL_SECONDS` if never claimed (extended to `RUNNER_TIMEOUT_SECONDS` on claim so
   the result can be posted), and is nulled on completion or timeout. It is stored as sha256 on the
   runner row, never in `tokens`.
3. `POST /api/runners/:id/claim` (bootstrap token; single-shot, 409 afterwards): `queued -> running`,
   audit `runner.claimed`. The API mints a GitHub installation token scoped to that one repository
   with `contents: write, pull_requests: write, metadata: read` (never cached, never stored) and
   answers `{id, repo, base, branch, title, body, task, commitMessage: title, author: {name, email}, github: {token, expiresAt}, controlApiUrl}`.
   `author` is the deployment's runner identity (`RUNNER_AUTHOR_NAME`, `RUNNER_AUTHOR_EMAIL`; chart `runners.author`).
   The default name is `axle-runner[bot]` and the default email is `axle-runner@noreply.invalid`, which is not a mailbox.
   Set the email to `<bot-user-id>+axle-runner[bot]@users.noreply.github.com` after GitHub assigns the axle-runner App a user id, so GitHub links the commit to that App.
4. The runner applies the ops, commits as that author, pushes `branch`, opens the PR against
   `base`, then `POST /api/runners/:id/result` with
   `{status: "succeeded" | "failed", pr?: {url, number, branch?, sha?}, push?: {sha, ref}, error?, log?}`
   (`pr` required for `succeeded` unless this brief is a preview push; `url` must be a
   `https://github.com/.../pull/N`). Audit `runner.succeeded` /
   `runner.failed` `{requester, jobName, repo, pr, sha?, ref?, error}`, chat post, bootstrap invalidated. With
   `review: true` and a PR, a review is requested (fire-and-forget).
   `pullRequest` defaults to true. `false` is allowed only when `branch` is exactly `site-preview/<slug>`
   and `repo` is that tenant's content repository (`RUNNER_TENANT_REPOS`). The runner pushes that branch
   and posts `push: {sha, ref}` with no pull request and no review. `main`, tags, and every other branch
   are 400. The installation token stays `contents: write, pull_requests: write, metadata: read`; branch
   protection on `main` is unchanged. A promotion onto `main` is a separate brief that opens a pull request.
   `site-publish` still refuses a sha that is not on `main`. The preview branch is shared across cards.
5. `POST /api/runners/:id/ready` (`runners:create`; only the persona that briefed the runner, or the hub
   token): a draft PR opened under a `RUNNER_REPO_POLICIES` policy with `readyPaths` is marked ready for
   review (GraphQL `markPullRequestReadyForReview`) when the runner `succeeded` and **every** file the PR
   changes is under both the policy `paths` and `readyPaths`; audit `runner.pr-ready`, then a fresh review is
   requested for it (fire-and-forget), so an approve can merge it under `REVIEW_AUTO_MERGE`. 403 without
   `readyPaths` or with any file outside them (a human marks it ready), 409 without a PR; an already-ready
   PR answers `already: true` and requests nothing. Used by the planning skills (`prd-draft`,
   `implementation-plan`) when the documents provider is `repo`: the draft is the working copy while the
   card review runs, the author marks it ready after the card's `## REVIEW approve`.
6. Sweeper (every `DIRECTIVE_SWEEP_SECONDS`): `queued|running` older than `RUNNER_TIMEOUT_SECONDS`
   -> `timed-out`, audit `runner.timed-out`, Job deleted (best effort, background propagation).

Kubernetes rights needed (PRD 9.4): create/get/delete/list `batch/v1 jobs` in `RUNNER_NAMESPACE`
(chart/IAM change, not made here).

## Tenant-scoped runners and reviews (spoke wiki)

`docs/runbooks/spoke-wiki.md`. A tenant token (the spoke sidecar's; its personas reach the API through the
sidecar's loopback proxy, which forwards the persona id as `x-axle-persona`, audited as
`tenant:<slug>/<persona>`) may `POST /api/tenants/<slug>/runners` against its own content repository only
(`RUNNER_TENANT_REPOS`), `write` on `wiki/**` (`RUNNER_TENANT_OPS` / `RUNNER_TENANT_PATHS`), review always on;
list and read them under the same prefix. The same token may `GET /api/tenants/<slug>/source?path=` for one
allowlisted file on `main` of that content repository, or at one 40-hex commit id (`ref`; a branch, a tag, or a
short sha is refused; default paths `site/**` and `.github/CODEOWNERS`) before it briefs the runner. The review of a tenant runner is recorded on the tenant, is
**never** auto-reviewed by the hub reviewer (tenant content stays in the tenant; hub personas get 403 on it
and do not see it in `GET /api/reviews`), and is decided by the tenant's own reviewer persona through
`GET /api/tenants/<slug>/reviews[/<id>[/diff]]` and `POST /api/tenants/<slug>/reviews/<id>/decision`. An
`approve` on a routine tenant review (every file under `RUNNER_TENANT_PATHS`) runs the tenant auto-merge
(`REVIEW_TENANT_AUTO_MERGE`) with the same wait-for-checks and audit as the product wiki's.

## Reviews (reviewer persona)

`Runners.complete` -> `reviews.requestForRunner`: the changed files are listed; `routine` is true
when every file matches a `REVIEW_ROUTINE_PATHS` glob (`**` any depth, `*` one segment; default
`docs/**,spokes/*/values.yaml,spokes/*/modules.yaml,versions.yaml`; an entry `owner/repo:glob` applies to
that repository only, e.g. `<org>/axle-docs:wiki/**` is how the product wiki becomes routine
without making `wiki/**` routine elsewhere). A `pending` review is recorded (audit `review.requested`
`{runnerId, pr, routine, files}`).

**Auto review** (when `REVIEWER_LLM_KEY` is set and `REVIEWER_AUTO` is not `false`): the diff (capped
200 KiB) goes to `POST ${LLM_PROXY_URL}/v1/chat/completions` (`model: REVIEWER_MODEL`, temperature 0,
`response_format: json_object` with a plain-text fallback) as the governance reviewer persona; the
answer `{"verdict": "approve"|"comment"|"request_changes", "summary", "findings": [], "no_blockers": boolean}` is posted as a
GitHub PR review (`APPROVE | COMMENT | REQUEST_CHANGES`). `no_blockers` is taken only from that boolean
field, never inferred from the summary or findings text. A finding that contains an explicitly
delimited blocking-severity label (`blocking`, `blocker`, `important`, `critical`, `high`, `major`,
`P0`, or `P1` — bracketed, parenthesized, bold, colon-prefixed, or `Severity: <level>`) upgrades an
`approve` or `comment` verdict to `request_changes`. A leading non-blocking label does not hide a
later blocking label. Unlabeled prose and findings whose only delimited labels are non-blocking
(`nit`, `minor`, `informational`, `non-blocking`, etc.) do not upgrade the verdict or block dismissal. Outside routine paths an `approve` is
downgraded to `comment`. When `REVIEWS_SELF_DISMISS_SUPERSEDED` is omitted or `true` (chart
`controlApi.reviewer.selfDismissSuperseded`, default true; any other value disables it), a real posted
review (`postedAs: review`) dismisses this posting App's own earlier `CHANGES_REQUESTED` reviews only
when the model answer is well-formed, `no_blockers` is true, no finding has an explicitly delimited
blocking-severity label (`blocking`, `blocker`, `important`, `critical`, `high`, `major`, `P0`, or
`P1` — the same severity threshold that produces `CHANGES_REQUESTED`), the review
was not downgraded except for `non_routine_paths`, the reviewed input was complete, and the pull
request head still equals the pinned sha. Nit, minor, informational, and other non-blocking findings
do not prevent dismissal. Only reviews strictly older than the new review and submitted
against a different commit are dismissed. A change request on the same commit is never dismissed
automatically. Manual decisions do not dismiss earlier change requests. The head is re-read before
each dismissal. Another reviewer's review is left in place. The review sweep also catches up an
already-decided no-blocker head that still has leftover change requests; that catch-up is idempotent
and rate-limited, and only non-manual hub reviews with a recorded `dismissEligible: true` on their
`review.posted` audit event dismiss directly. Older hub reviews without a recorded `dismissEligible`
are never used to dismiss directly: when the pull request still has a strictly older own
`CHANGES_REQUESTED` review on a different commit, the sweep requests at most one fresh automatic
review of that head (audited `review.rerequested` with reason `self-dismiss-legacy-catchup`), which
records `dismissEligible` and goes through the normal post-time dismissal path. Refusals (pending,
changes requested on this head, approved head, or fresh-review limit) are skipped without retrying
that head in the same process.
Dismissal is audited `review.dismissed`; a failed dismissal is
audited `review.dismiss-failed`, logged, and does not fail the review. Non-routine paths are still not approved. The review body starts with
`**Reviewer:** ${REVIEWER_DISPLAY} (hub reviewer persona \`${REVIEWER_PERSONA}\`) · model \`<model>\` via LiteLLM · runner \`<id8>\` · review \`<id8>\``,
then summary and findings, then `Routine paths: yes|no — approval counts only for routine paths.` followed by
`This review never merges.` or, on the auto-merge class, `Auto-merge path: on approval the Control API merges
this PR once its checks pass (REVIEW_AUTO_MERGE).` Status becomes `approved | commented |
changes-requested`, reviewer `hub-agent:<persona>`, `verdict`, `postedAs`, audit `review.posted`
`{runnerId, pr, verdict, postedAs, prAuthor, model, routine}`, chat post. Any error -> `failed`, audit
`review.failed`, `summary` = the error including GitHub's truncated, token-redacted response body; never
thrown to the caller.

**Advisory review on `tier:green` and `tier:yellow` (`brightwire-ai/axle`):** When the hub reviewer
persona would submit `REQUEST_CHANGES` on `brightwire-ai/axle`, the Control API reads the pull
request's current labels from GitHub at posting time. If the pull request carries exclusively
`tier:green` or `tier:yellow`, the review is posted as an advisory `COMMENT` from the same reviewer
identity with all findings visible and a short advisory note, recorded as `comment` / `commented`
with `downgradedReason: "advisory_tier"` (and `advisory: true`, `advisoryTier`, `originalVerdict:
"request_changes"` on `review.posted`), and does not post `axle/independent-review=failure`, dismiss
earlier blocking reviews, trigger kickback wakes/lessons, or manufacture an approval or auto-merge.
`tier:red`, unlabeled pull requests, conflicting tier labels (any `tier:red` wins), label lookup
failures, approvals, plain comments, tenant reviewers, and other repositories are unchanged (fail
closed to `REQUEST_CHANGES`).

**Reviewer identity.** Runner PRs are authored by the fleet GitHub App (`<app-slug>[bot]`), and GitHub
refuses `APPROVE` / `REQUEST_CHANGES` from the PR's own author (`422 Unprocessable Entity`,
`errors: ["Review Can not approve your own pull request"]`). Before posting, the service compares the PR
author (`GET /pulls/{n}` `user.login`) with the posting App's login (`GET /app` slug + `[bot]`, cached):
when they match, an approve / request_changes verdict is posted as a `COMMENT` review whose body starts
with `**Reviewer verdict: APPROVE|REQUEST_CHANGES** (posted as a comment: same GitHub identity as the
author; a separate reviewer App is a Casey item)`, and the record keeps the true `verdict` with
`postedAs: comment` (status still `approved` / `changes-requested`). A 422 self-review refusal that slips
past the check (renamed App) is retried once as that comment. When the author differs, or when
`REVIEWER_GITHUB_APP_{ID,INSTALL_ID,PRIVATE_KEY}` name a second App (`axle-reviewer`, see
`docs/runbooks/hub-agents.md`), the real event is posted (`postedAs: review`) and approvals count.

**Manual decision**: a persona with `reviews:post` reads `GET /api/reviews/:id/diff` (`{diff}` proxied,
no GitHub credentials needed) and posts `POST /api/reviews/:id/decision {event, body, model?}`; approve
on a non-routine review answers 400 `approval is limited to routine paths`. Same header, persona =
the caller, audit `review.posted` with actor `hub-agent:<persona>`. The latest decision wins. For
automatic LiteLLM reviews under independent verification (`REVIEW_REQUIRE_VERIFIED=true`), the
reviewer's model family is taken strictly from server-side per-call LiteLLM provenance headers
(`x-axle-served-model`, or exact `model_info.id` lookup for `x-litellm-model-id`, including failover),
never from gateway seat defaults or catalog alias names alone; `POST /api/reviews` accepts
`{repo, prNumber, fresh: true, headSha?, reason?}` to request a fresh independent review on the same
head SHA when the prior row is `commented`, `failed`, or timed out.

**Product-wiki reviews (the auto-merge class).** When the PR's repository has a `REVIEW_AUTO_MERGE` entry and
every changed file matches its `paths`, the auto review is a wiki review: the prompt adds the wiki
instructions (pages must follow from the cited sources, nothing planned described as live, the six
sections present, no code / hostnames / bucket or project names / digests / secrets, only wiki pages
touched), the PR title and body, and a "Sources" block built by resolving the body's citations
(`owner/repo#N` → title and changed files through the GitHub App, capped at eight; `#N` in the same
repo; `ADR-00N`; `docs/status/*.md`). A wiki PR whose body cites no source at all is answered
deterministically with `request_changes` (`model: rule:wiki-sources`, no LLM call): an unsourced page
cannot be checked, so it cannot merge.

**Auto-merge (`REVIEW_AUTO_MERGE`).** JSON per repository, `{"owner/docs-repo": {"paths": ["wiki/**"],
"method": "squash", "waitSeconds": 600}}`; empty = the service never merges anything. After an `approve`
(auto or manual) on a routine review of a listed repository whose files all match `paths`, a background
task re-lists the files, reads the PR (open, not a draft, not merged), waits up to `waitSeconds`
(polling every 15 s) for the head commit's check runs and statuses to finish, and merges at exactly that
sha with the fleet App (`PUT /pulls/{n}/merge`, `merge_method`, commit title `<PR title> (#n)`). Outcome on
the review record as `merge` (`{status: merged, sha, method, at}` or `{status: skipped, reason, ...}`) and
in the hub audit stream as `review.merged {pr, sha, method, checks}` or `review.merge-skipped {pr,
reason}`: files outside the paths, checks failed, checks still pending after the wait, head moved,
draft/closed/already merged, GitHub refusal (405/409), GitHub App absent. Nothing else merges (ADR-006 (3));
branch protection on the repository still applies to the App like to anyone else.

## Digest and docs (ADR-006, `docs/operations/fleet-operations-guide.md`)

`GET /api/digest?since=<iso>&until=<iso>` is the hub personas' daily read of what changed. For every
repository in `DIGEST_REPOS` (default: `RUNNER_ALLOWED_REPOS`, else `FLEET_REPO`) the GitHub App lists
the PRs merged in the window (closed PRs newest-updated first; the walk stops at the first page whose
last entry was updated before `since`, so a quiet day is one request per repository) and, for up to 80
of them, their changed files. The response carries per PR `{repo, number, title, author, mergedAt, url,
labels, changedPaths: {count, groups: [{prefix, count}]}}`, the Control API's audit events of the window
grouped by resource (`token`, `runner`, `review`, `request`, `directive`, `breakglass`, `budget`,
`digest`; counts per event name and up to eight notable lines each), and `practiceChanges`: files whose
change means the guide or a persona's doctrine may be stale, classified by repository role (platform
repo: `docs/runbooks/*.md` -> runbook, `docs/adr/*.md` -> decision, `modules/<n>/module.yaml` ->
module, `services/control-api/{openapi.yaml,src/scopes.js,README.md}` and `services/runner/**` ->
protocol; fleet repo (`*-fleet`): `policies/**` -> policy, `roster.yaml` -> roster, `hub/*.yaml` ->
hub-config, `docs/migration/cutover-*.md` -> cutover; packs repo (`*packs`): `hub/skills/*/SKILL.md`
-> hub-skill, `hub/pack.yaml` -> hub-pack, other `*/skills/*/SKILL.md` -> skill). Each practice change
names the guide section that should absorb it. `text` is the ~15-line chat rendering and
`guideProposal` is the rolling guide-change-log proposal: `branch` is the fixed rolling branch
`guide/rolling-digest`, `mode` is `append` with `pr: {number, url}` of the one open PR on that
branch (a new PR is proposed only when none is open, `mode: open`, `pr: null`), and `ops` are
`append-line` runner ops (one per practice change) against `DIGEST_GUIDE_PATH` in
`DIGEST_GUIDE_REPO` (default: the platform repository among `DIGEST_REPOS`), deduplicated by
`date + repo#number + kind` against the guide's change log on `main` and on the open rolling PR's
branch (and within the window), so consecutive or overlapping windows never re-propose a line;
practice changes of one PR with the same kind collapse to one op. Digests are cached per window
for `DIGEST_CACHE_SECONDS` (300).

`POST /api/digest/post {since?, until?, note?}` posts `text` (plus the note) to the hub chat channel
through the Control API's bot and appends `digest.posted` (actor = caller) to the hub tenant's audit
stream. Since the product wiki (guide section 13) it is **ad-hoc only**: the daily flow is the hub pack
skill `wiki-upkeep` (Carlos, 13:00 UTC), which reads the digest, reads the wiki pages through the docs
proxy, rewrites the pages a functional change affects and briefs one runner against the docs repo
(`write` ops on `wiki/**`); the reviewer approves and the Control API auto-merges ("Reviews"). Guide
amendments still come from `practiceChanges` / `guideProposal.ops` as a runner PR against the platform
repo on the fixed rolling branch `guide/rolling-digest` — `guideProposal.mode` says `append` to the
one open rolling PR (`guideProposal.pr` carries its number and url) or `open` when none is open —
human-merged. The judgment stays with the persona.

`GET /api/docs?repo=&path=&ref=` reads one `.md`/`.yaml`/`.yml`/`.json`/`.json5` file (<= 512 KiB) from
an allowlisted repository at a branch or tag (default `main`), for personas that hold no GitHub
credentials: the guide, a runbook, `roster.yaml`, `versions.yaml`, `policies/delegation.yaml`, or a wiki
page. Hub skills are the copy shipped with this hub: repo `platform`, paths under `docs/skills/` only
(Axle MCP `docs_read` / `docs_list`; no separate skills tool). Any other path on that repo is 403.
The read does not call GitHub. `repo` for a Git repository is `owner/name` or a repository name
that matches one served repository. Allowlist: `DIGEST_REPOS` (any documentation file)
plus `DOCS_EXTRA_REPOS` (`owner/repo[:glob|glob]`; a file outside the repo's globs is 403; the docs repo
is served as `wiki/**` only). Paths are
validated like runner task paths (relative, normalised, no `..`); code files are refused. A hub-admin
principal (binding `hub`, scope `tenants:read`) may call the route. A tenant-bound human receives 403
(`tenant-bound operator token on a hub route`).
`GET /api/docs/list?repo=&path=&ref=` lists a directory (`{repo, path, ref, count, entries: [{name, path,
type: file|dir, size, sha}]}`, documentation files and sub-directories only, filtered to the repo's globs,
cached like files): how `wiki-upkeep` learns the current page set.

## Repositories (`/api/repos/*`)

Hub personas read and write allowlisted GitHub repositories through the fleet GitHub App (`your-org-agent`).
They hold no GitHub credential of their own. The client mints an installation token from
`platform--control-api--GITHUB_APP_ID`, `GITHUB_APP_INSTALL_ID` and `GITHUB_APP_PRIVATE_KEY` and does not
narrow it: the token has whatever the App installation was granted. Spoke agents and tenant tokens never
read or write these routes.

Reads use `repos:read`, or the older `tenants:read` for tokens minted before that scope existed.
`GET /api/repos` lists the repositories of `REPOS_ALLOWLIST` (names in `REPOS_ORG`, globs such as
`ghost-theme-*`, or `owner/name`) the App can reach. `GET /api/repos/{repo}/tree?path=&ref=` lists a directory
(every file type). `GET /api/repos/{repo}/file?path=&ref=` reads one text file (<= `REPOS_MAX_FILE_BYTES`,
256 KiB; binary extensions and bytes are 415; larger is 413) with gitleaks-style secret patterns replaced by
`[redacted:<rule>]` (`src/redact.js`). `GET /api/repos/{repo}/search?q=&kind=code|issues&page=&per_page=` is
search scoped to the repository (`kind` defaults to code; page is at most 10, so older hits are reachable).
`GET /api/repos/{repo}/pulls` lists pull requests. `state` is `open`, `closed` or `all`. `page` and `per_page`
(1-100) are sent to GitHub; omitting them used to repeat GitHub's default of the 30 newest rows, and a second
page repeated that same page. `head` is `owner:branch`, `base` is the base branch, `sort` is `created`,
`updated`, `popularity` or `long-running`, `direction` is `asc` or `desc`.
`GET /api/repos/{repo}/pulls/{number}` is one pull request, including a draft that is not on the first page:
`draft`, `merged`, `mergeable`, `mergeableState`, `headSha`, check totals and reviews.
`.../files`, `.../diff`, `.../comments` and `.../reviews` are the changed files, the unified diff, and the
comment and review threads. `GET /api/repos/{repo}/issues` and `.../issues/{number}` are issues.
`GET /api/repos/{repo}/commits` and `.../branches` are commits and branch refs. `{repo}` is a name in the org
or an URL-encoded `owner/name`; anything outside the allowlist is 403 before GitHub is asked. Reads are
audited on the hub tenant as `repo.read`. Bodies are redacted. Cached for `REPOS_CACHE_SECONDS` (120).

Writes use `repos:write`, which is on every hub-agent role and is not grandfathered onto `tenants:read`.
Humans are not accepted on these routes. A hub-agent call must carry the audit line
`Hub agent (<name>) for <person>` in `x-axle-hub-agent-audit` or `body.audit` (the same line the runner
sidecar already forwards). The hub token may omit it. Every write is audited as `repo.write` with that
line and who it was for; the comment or diff text is not stored on the event. A write clears the read cache.
`POST /api/repos/{repo}/pulls/{number}/comments` and `POST .../issues/{number}/comments` comment.
`POST /api/repos/{repo}/pulls` opens a pull request from a branch that already exists (`draft` defaults to
true; this route does not push commits). File pushes stay on `POST /api/runners`.
`POST .../pulls/{number}` with `{state: open|closed}` closes or reopens. `POST .../draft` and `POST .../ready`
mark draft or ready. `POST .../reviewers` requests reviewers. `POST .../reviews` submits a review as the
fleet App (`APPROVE`, `COMMENT`, `REQUEST_CHANGES`); that review does not count as the hub reviewer and
does not call auto-merge. `POST .../issues/{number}/labels` adds or removes labels.
`POST .../pulls/{number}/update-branch` updates the head from its base. `POST /api/repos/{repo}/branches`
creates a branch ref. `POST .../pulls/{number}/merge` squash-merges, or enqueues when the base branch has a merge queue, only when the merge-class policy allows
it (`src/repomerge.js`). The class is recomputed from the files on the current head (`colourOf`),
not from a cached review class. Green (a `green` glob, or a tenant routine path when no higher class
matches) and class `a` (yellow) need an approving review from the reviewer GitHub App (`axle-reviewer`,
login `<slug>[bot]`) or from `REPOS_MERGE_REVIEWER_LOGINS` or `REPOS_MERGE_HUMAN_LOGINS`, plus green checks
on the head (at least one completed check, none pending, none failed). When the base branch has a
merge queue, the same call enqueues the pull request (`enqueuePullRequest`) and returns the queue
position with `merged: false`. A behind head is not updated first. The queue's merge group run is
the up-to-date test, and strict status checks stay on. A failed merge group or a removal from the
queue is 409 and is not merged directly. When the repository has no merge queue, the response says
so and the call squash-merges. A head GitHub reports BEHIND, with those checks already green, is
updated once from the base when the class is green or `a` and the merge is refused (409) until the
new head's checks pass. Class `b` and `core` are not updated on that path. A hub agent, a hub-admin human,
and the hub token all use that rule for green and class `a`. Class `b` and `core` (Casey-reserved
core paths included) are refused for hub agents. A hub-admin human may merge those. A hub token may
merge them only when `REPOS_MERGE_HUMAN_LOGINS` names a login that has already approved, and that login
is not the author. On `POST /api/runners`, every dispatch is card-only (inline briefs, including inline
`pull` repairs, are refused with 400 before a Job exists). To repair or update an open green or class `a`
pull request, a hub agent sets `pr:` (or `branch:`) under the card's `## SCOPE` and dispatches the card on
`POST /api/runners` (`{"cardId": "123456"}`); the runner checks out that existing head and pushes normally
without marking the pull request draft.
An empty list fails closed. This route does not read `REVIEW_AUTO_MERGE` and does not widen it. GitHub
401 or 403 from the App is 502: the installation is missing a permission. A persona cites what it read as
`owner/repo:path` (or `owner/repo@ref:path`); `extractSources` (`src/sources.js`) recognises the form.

## Diagnostics and bounded Argo refresh (`/api/diagnostics/*`)

Hub personas never hold kubectl (ADR-006 (3)); the PRD 9.2 Kubernetes row ("read-only: get, list, watch, logs on
tenant and platform namespaces") is served here as summaries (`src/diagnostics.js`; hub-agent capabilities plan 4.2).
`GET /api/diagnostics/namespaces` lists the readable namespaces: every tenant's (`namespace` override, else
`<TENANT_NAMESPACE_PREFIX><slug>`) plus `DIAG_PLATFORM_NAMESPACES`; any other namespace is 404 whether or not it exists.
`GET /api/diagnostics/namespaces/{ns}/pods` summarises pods (phase, `ready n/m`, restarts, node, owner, the
`app.kubernetes.io/name|instance` and `axle.dev/component|layer` labels, conditions, per-container image/state/exit code/
last termination); `GET .../pods/{pod}/logs?container=&tailLines=&sinceSeconds=&previous=true` returns the log tail
(`tailLines` default 200, max `DIAG_LOG_MAX_TAIL_LINES`; `sinceSeconds` <= 86400; `limitBytes` = `DIAG_LOG_MAX_BYTES`,
`truncated: true` when hit) with the same gitleaks-style redaction as `/api/repos` (`[redacted:<rule>]`, counts per rule);
`GET .../events?limit=` returns events newest first (default 100, max 500; messages redacted, 500 chars);
`GET /api/diagnostics/argocd/applications[?name=]` and `GET .../applications/{name}` summarise Argo CD Applications in
`DIAG_ARGOCD_NAMESPACE` (project, source, sync/health/operation state, conditions, up to 25 resources that are out of
sync or unhealthy, counts). Never returned: env, volumes, command/args, annotations, service accounts, Secrets, raw
objects. Tenant aliases `GET /api/tenants/{slug}/pods`, `.../pods/{pod}/logs`, `.../events` resolve the slug's
namespace. Scope `diagnostics:read` (admin, reliability, deployment, modelops, support) or the older
`directives:diagnostic`; a tenant token reads its own namespace through the aliases only (spoke self-diagnosis via the
sidecar proxy). Log reads are audited as `diagnostics.logs` on the tenant (tenant namespace) or the hub (platform
namespace) with `{tailLines, sinceSeconds, previous, bytes, redactions}`, never the text. Kubernetes 403 answers 502
(`cluster role`), 404 answers 404; `DIAG_ENABLED=false` or no Kubernetes client answers 503.

`POST /api/diagnostics/argocd/applications/{name}/refresh {"reason":"...","ticket":"..."}` is HC10's
bounded action for a stale Argo comparison. Hub or a hub-agent with `directives:diagnostic` may request it; a
tenant, reviewer or human operator token cannot. The Control API verifies that the named Application exists in
`DIAG_ARGOCD_NAMESPACE`, refuses a running sync or a pending hard refresh (409), patches only
`argocd.argoproj.io/refresh: hard`, and records a request before patching plus an applied or failed result.
It cannot issue Argo sync, edit the Application spec, or write any other annotation.

## LiteLLM management (`/api/llm-proxy/*`)

For a newly provisioned spoke, Carlos-admin (the `admin` hub persona with both
`secrets:provision` and `llmproxy:reconcile`) or the attended hub operator may call
`POST /api/tenants/{slug}/llm-key {"reason":"...","ticket":"..."}` after the
tenant row, fleet `budgets.monthlyUsd`, and allowlist are present. The Control API mints alias
`tenant-{slug}` with that budget and allowlist, writes the key directly into Secret Manager name
`tenant--{slug}--LLM_PROXY_KEY`, and returns metadata only. The secret-provision policy must be on.
An existing hand-minted secret is not adopted; a partial alias/secret state returns 409 for manual
recovery. The route never hands key material to a persona, runner or API caller. Model Ops can manage
the allowlist and reconcile existing keys, but cannot mint a tenant credential without the admin role.

`docs/plan/llm-proxy-management-plan.md` (PRD 12.1 policies). The fleet's `policies/model-allowlist.yaml` (tier
`LLM_PROXY_ALLOWLIST_TIER`, `default`) is the source of truth for what the tenant and hub-agent virtual keys may
call; the Control API now reconciles it onto managed keys automatically, and hub
agents (no shell, PRD 9.2 / ADR-006 (3)) waited. The Control API now owns that reconciliation with the same admin
key the `llm` runner tasks use (`LITELLM_ADMIN_KEY`; empty = every route 503) and reads the allowlist from
`FLEET_REPO@FLEET_BASE_BRANCH` through the GitHub App (cached `LLM_PROXY_CACHE_SECONDS`, 60). `src/llmproxy.js`.

| Route | Answer |
|---|---|
| `GET /api/llm-proxy/health` | `{ready, live, readiness: {httpStatus, status, db, litellmVersion}, liveliness: {httpStatus}, url, at}` from `/health/readiness` and `/health/liveliness` only (never `/health`: it calls every provider and costs money); an unreachable proxy is `ready: false`, not a 502 |
| `GET /api/llm-proxy/models` | `/model/info` stripped to `{name, provider, upstream, inAllowlist, costs, limits, tenantVisible}`; only `litellm_params.model` is read, so provider credentials never cross, and the answer is run through `redactSecrets` as well |
| `GET /api/llm-proxy/keys` | every virtual key by alias: `{alias, managed, models, modelCount, maxBudget, spend, budgetResetAt, expires, blocked, teamId, createdAt, drift}`; `drift` = `{missing, extra, inSync}` against the allowlist for managed keys, `null` otherwise. `token`, `key`, `key_name` and anything derived from them are never returned |
| `GET /api/llm-proxy/allowlist` | `{tier, models, path, sha, fetchedAt}`; 503 when the GitHub App, `FLEET_REPO` or the file is missing, 500 when the tier is absent |
| `POST /api/llm-proxy/reconcile` `{dryRun?, aliases?}` | `{dryRun, tier, allowlistCount, sha, checked, changed, failed, keys: [{alias, changed, added, removed, error?}], at}`; `dryRun: true` reports without writing (`changed` then counts the keys that would change); `aliases` (<= 50, `^[a-z0-9][a-z0-9-]{0,60}$`) narrows to those managed aliases and never widens |
| `POST /api/llm-proxy/probe` `{model, maxTokens?}` | one `ping` chat completion through the proxy with the admin key, tagged `control-api:probe`, `max_tokens` 1 (<= 32): `{ok, status, latencyMs, model, id, usage, error}`; the upstream verdict is the answer (a provider 4xx is `ok: false` with a redacted message capped at 300 chars); `model` must be a catalog alias or an allowlist entry (400); `LLM_PROXY_PROBE_PER_HOUR` (30) per actor, 429 beyond |

Scopes: reads take `llmproxy:read` (every role but `reviewer`) or, for persona tokens minted before the scope
existed, `cost:read` or `directives:diagnostic`; reconcile and probe take `llmproxy:reconcile` (`modelops`, `admin`) or
the older `policy:propose`. Tenant and runner tokens never.

What reconcile does: loads the allowlist tier, lists the keys, and for every managed key whose `models` differ
POSTs `/key/update {key, models: <the whole tier>}`, then audits. What it never does: touch a key whose alias is
outside `LLM_PROXY_MANAGED_ALIASES` (`tenant-*`, `hub-agents`; `*` only wildcard) or inside `LLM_PROXY_EXCLUDE_ALIASES`
(`reviewer` keeps its own model alias map; exclusion wins even over `*`); blank keys (an allowlist tier with no valid
model is 409 `allowlist is empty; refusing to blank keys`); change budgets, expiry or metadata (only `models` is sent);
overlap itself (a second call while one runs is 409 `reconcile in progress`); return, log or audit a key or token (the
hashed token from `/key/list` is used for the update call in-process and nowhere else). Model names are validated
(`^[A-Za-z0-9][A-Za-z0-9._:/-]{0,79}$`); anything else in the file is dropped with a warning, never posted.

Sync modes (`LLM_PROXY_SYNC_MODE`): `off` (reads and probe only; reconcile still answers when called), `manual`
(default; reconcile on request), `auto` (a loop every `LLM_PROXY_SYNC_SECONDS`, 300, runs a full compare-and-apply as
actor `control-api`, so hand-edited keys drift back; it needs the GitHub App and `FLEET_REPO`). `auto` replaces
`tools/llm-proxy-sync-keys.sh`, which stays as break-glass until the fleet enables it.

Audit events (hub tenant): `llmproxy.reconciled` `{dryRun, auto, checked, changed, failed, tier, sha, aliases}` on every
manual call, and on an automatic pass only when something changed or failed (no row per idle tick);
`llmproxy.key.updated` `{alias, added, removed, tier, sha}` per key actually rewritten (subject = alias);
`llmproxy.probe` `{model, ok, status, latencyMs}`. Actors: `hub`, `hub-agent:<persona>`, or `control-api` for the loop.
Every LiteLLM failure is 502 `llm-proxy unavailable` with the upstream status in the body and never its text.

## Hub fleet read models (`/api/fleet/*`, `/api/llm/keys`)

Hub Pulse pages Fleet, Spend and Projects and their datasets (`docs/plan/hub-pulse-plan.md` section 3, 4.5; card
HP03). Read-only joins of the read models above; no new client or RBAC. Each takes `shape=rows` for the flat array
the dataset producer's `kind: rows` reads, is a hub operator route (`human` hub-admin), and is audited on the hub
stream with counts only.

| Route | Scope | Answer |
|---|---|---|
| `GET /api/fleet/status` | `fleet:read` | per tenant: registry, latest telemetry (pack / observed & chart OpenClaw / sidecar version, age, expected-hash drift), `versions.yaml` pins (docs proxy), Argo sync / health (diagnostics lane); per hub component (every Application no spoke claims) Argo state, llm-proxy readiness on its row. A source that fails is named in `unavailable` (`pins`, `argo`, `llmProxy`). `fleet.read`. `src/fleetstatus.js` |
| `GET /api/fleet/spend?since=24h\|48h\|7d\|30d` | `fleet:read` or `cost:read` | 24h / 7d / 30d: LiteLLM daily aggregates (`/user/daily/activity`, `LITELLM_ADMIN_KEY`; exact, whole UTC dates: 24h = yesterday + today, 7d / 30d = 7 / 30 dates) grouped tenant x key alias x model, persona `unattributed` (`notes.persona`: the rollup has no end_user); falls back to one spend-log pass (`LITELLM_SPEND_KEY`, capped, slow) only when the aggregate fails (`unavailable.aggregate`). `since=48h` always walks spend logs (exact 48 hours) and returns `seats` and `jobs` for gateway keys (`hub-agents` and exact `tenant-<slug>`; not chat, runner, or reviewer). Each seat is `{tenant, persona, spendUsd, requests, tokens, models}`. `byPersona` follows `agent:<seat>`, including `main`; `byJob` follows `job:<key>`. `source` = `aggregate` \| `spend-logs`; per-tenant budget (fleet `budgets.monthlyUsd` else registry, LiteLLM team, key `max_budget` / `budget_duration` / spend, soft alert, hard stop); cached 60 s per window; 503 when neither source answers, or when 48h is asked without `LITELLM_SPEND_KEY`. `spend.read`. `src/fleetspend.js`, `src/spendaggregate.js`. Table: `node tools/hub-seat-spend.mjs` |
| `GET /api/fleet/cloud-power` | hub token; hub-realm hub admin or hub-bound hub agent with `fleet:read` or `cloud-power:read`; restricted assistant with `assistant:cloud-power-read` | the cloud power inventory `cloud-power-inventory.v1` (`src/cloudpower.js`, Azure adapter `src/cloud/azure-power.js`). Azure lists resources that carry this installation's ownership mark, each with its live state and support-matrix row, and whether a power runner is installed. Another provider answers `reason: not supported yet` and is not queried. Spoke agents, spoke admins, and tenant tokens are refused. Audited `cloud-power.read` (counts only). No stop or start call. The runbook is `docs/runbooks/cloud-power-inventory.md` |
| `GET /api/fleet/cloud-cost?since=30d` | `fleet:read` or `cost:read` | the cloud cost report `cloud-cost-report.v1` (cloud cost review CC1, `docs/prd/cloud-cost-review-prd.md`; `src/cloudcost.js`, `src/cloud/gcp-cost.js`): spend by day x service x SKU group x namespace from the BigQuery billing export through read-only `jobs.query` calls (fixed parameterized SELECTs only, so no DML is possible; a negative test pins it), `unattributed` when the `k8s-namespace` label is absent, derived unit prices (vCPU / GiB-month from the window's billed usage), `other_lines` (the configured service set plus the legacy project line while it bills) and a summary with 30d / 7d pairs, deltas and `data_complete_through` (the last complete export day; the window end day is still filling in). Every source degrades independently into `unavailable.<key>` with a reason: absent settings answer **200** with the reasons, not 503. `shape=rows` returns the flat `cloud-cost` dataset array (row kinds `spend` and `summary`; the later units register workload, model, database, logging, finding and alert through the row-kind registry). Cached 60 s per window. Audited `cost.read` (counts only, never a table ref value). Settings: `GCP_BILLING_EXPORT_TABLE_REFS` |
| `GET /api/fleet/projects` | `fleet:read` | the sweep read model per swept tenant x board, counts only (by list, waiting on human + oldest age, stalled, over estimate / cap, runners in flight); never card titles, descriptions or comment text; 503 without `SWEEP_TENANTS`. `fleet.read`. `src/fleetprojects.js` |
| `GET /api/llm/keys` | `fleet:read` or `llmproxy:read` | the `/key/list` rows as `{alias, tenant, teamId, maxBudget, spend, budgetDuration, budgetResetAt, models, blocked, expires}`; never a key value; 503 without `LITELLM_ADMIN_KEY`. `llm.read`. `src/llmkeys.js` |

## Configuration

| Env | Purpose |
|---|---|
| `HUB_TOKEN` | required, >= 32 chars |
| `PORT`, `LOG_LEVEL` | HTTP listen port (default `8080`) and structured log level (default `info`) |
| `DB_HOST`, `DB_PORT`, `DB_USER`, `DB_NAME`, `DB_PASSWORD`, `DB_SSL_CA` | `DATABASE_URL` is assembled in-process with `sslmode=require` (default `DB_PORT` `5432`); when `DB_SSL_CA` is set (required on Azure), verifies the server certificate chain and hostname (`verify-full`) against that CA bundle |
| `AXLE_CLOUD_PROVIDER`, `GCP_PROJECT`, `AZURE_SUBSCRIPTION_ID`, `AXLE_KEYVAULT_PREFIX`, `AZURE_KEYVAULT_DOMAIN`, `AZURE_CONTENT_PUBLISHER_CLIENT_ID`, `AZURE_PUBLISH_RUNNER` | cloud provider selection (`gcp` default or `azure`); `GCP_PROJECT` enables GCP Secret Manager (empty disables token storage); on Azure, `AZURE_SUBSCRIPTION_ID`, `AXLE_KEYVAULT_PREFIX` (3-6 lowercase alphanumerics), `AZURE_KEYVAULT_DOMAIN` (default `vault.azure.net`), optional `AZURE_CONTENT_PUBLISHER_CLIENT_ID` (site publish workflow variable), and optional `AZURE_PUBLISH_RUNNER` (VNet-attached publish runner label written at site opt-in; 1–64 chars `[A-Za-z0-9._-]`) configure Workload Identity, Key Vault, and Azure APIs |
| `GCP_BILLING_EXPORT_TABLE_REFS`, `GCP_BILLING_RESOURCE_EXPORT_TABLE_REFS`, `GCP_BILLING_LEGACY_PROJECT`, `GCP_COST_OTHER_SERVICES`, `GCP_BILLING_NAMESPACE_LABEL` | GCP cloud cost report (`GET /api/fleet/cloud-cost`): comma-separated BigQuery billing export table refs (`dataset.table`, one or more), optional resource-level BigQuery billing export table refs for `allocation` (Cloud SQL and backup bucket attribution), the legacy project id (its own `other_lines` and `legacy: <project>` row while it bills), the `other_lines` service set (default Secret Manager, Compute Engine, Monitoring) and the namespace label key (default `k8s-namespace`); empty refs = `unavailable.billingExport` and the route still answers 200 with the reasons. Prerequisite for Cloud Logging byte-count allocation: grant `roles/monitoring.viewer` to the `control-api` service account if missing (read-only; report degrades cleanly when absent) |
| `AZURE_COST_SCOPE`, `AZURE_COST_API_VERSION`, `AZURE_COST_TENANT_TAG`, `AZURE_COST_PLANE_TAG`, `AZURE_COST_OTHER_SERVICES` | Azure cloud cost report (`GET /api/fleet/cloud-cost?provider=azure`): Cost Management query scope (default `/subscriptions/<AZURE_SUBSCRIPTION_ID>`), API version (default `2023-11-01`), resource tag keys for tenant and plane attribution (defaults `axle-tenant`, `axle-plane`), and comma-separated `other_lines` service set (default `Key Vault, Azure Monitor, Log Analytics, Container Registry, Azure Database for PostgreSQL`) |
| `CLOUD_COST_ALERT_DAILY_SPIKE_X`, `CLOUD_COST_ALERT_WOW_7D_PCT`, `CLOUD_COST_ALERT_DELTA_30D_PCT` | cloud cost anomaly alert thresholds (`GET /api/fleet/cloud-cost`): daily spend spike multiple over trailing baseline (default `2.0`), 7-day week-over-week percent delta (default `20`), and 30-day percent delta (default `15`) |
| `CLOUD_POWER_WORKFLOW_ID` | optional Azure Logic App resource id for the out-of-cluster cloud-power runner (`cloud-power-pause` / `cloud-power-resume` kit actions); empty (default) refuses cloud-power plans; callback URLs are fetched at run time and never configured here |
| `CLOUD_POWER_INSTALLATION`, `CLOUD_POWER_TAG_KEY`, `CLOUD_POWER_RUNNER_WORKFLOW_ID`, `CLOUD_POWER_RUNNER_WORKFLOW_NAME` | cloud power inventory (`GET /api/fleet/cloud-power`): ownership-mark value (default `AXLE_KEYVAULT_PREFIX`), tag key (default `axle-installation`), and the power runner workflow id and name. An empty workflow id means no runner is installed. The id and name are Terraform outputs `hibernation_workflow_id` and `hibernation_workflow_name` |
| `AUDIT_BUCKET_TEMPLATE`, `AUDIT_HUB_BUCKET` | object storage audit destination: per-tenant template (e.g. `<project>-{slug}-audit` or `az://<account>/audit-{slug}`; empty keeps the Postgres mirror only) and optional hub-specific bucket/URL override (`AUDIT_HUB_BUCKET`) |
| `SITE_BUCKET_TEMPLATE`, `AXLE_EDGE_HOSTNAME`, `AXLE_EDGE_ADDRESSES`, `FLEET_PLATFORM_VALUES_PATH` | tenant docs bucket for site-review reads (`<project>-{slug}-docs`, default `AUDIT_BUCKET_TEMPLATE` with `-audit` replaced by `-docs`), edge frontend FQDN/IPs for custom-domain site provisioning, and fleet platform values path (default `bootstrap/values/axle-platform.yaml`) |
| `ROSTER_PATH` | roster file (fleet `roster.yaml` shape or `tenants:` list; entries may carry `namespace`) |
| `TENANT_NAMESPACE_PREFIX`, `DIRECTIVES_CONFIGMAP`, `DIRECTIVE_ANNOTATION`, `DIRECTIVE_TIMEOUT_SECONDS`, `RUN_TURN_AGENT_CHAIN`, `RUN_TURN_MAX_TIMEOUT_SECONDS`, `MODEL_AUTH_SPOKE_WRITES` | directive channel (a tenant's `namespace` overrides the prefix) and timeout (default `900` s); `RUN_TURN_AGENT_CHAIN` (default on; `0`/`false`/`off`/`no` pins `litellm/default`), `RUN_TURN_MAX_TIMEOUT_SECONDS` (default `600`, max `3600`), and `MODEL_AUTH_SPOKE_WRITES` (`on` default, `off` disables spoke Pulse model-auth writes) |
| `HUB_TENANT_SLUG`, `HUB_HOSTNAME`, `HUB_DEPLOYMENT_TIER`, `HUB_TRIAGE_PERSONA`, `HUB_DEPLOYMENT_PERSONA`, `HUB_PULSE_PERSONA` | hub identity and seat routing: hub tenant row (`hub`), hub ingress hostname (Teams manifest `validDomains`), deployment tier (`production` default or `testbed`), triage/deployment seat persona overrides, and hub Pulse persona (`pulse`) |
| `RELEASES_INGEST`, `RELEASES_SUBSCRIPTION`, `RELEASES_POLL_SECONDS`, `RELEASES_GITHUB_WORKFLOWS`, `RELEASES_GITHUB_AUDIENCE`, `RELEASES_GITHUB_JWKS_URL` | release intake mode (`pubsub` default, `github`, or `both`): Pub/Sub pull subscription (`RELEASES_SUBSCRIPTION`, poll default `60` s; empty disables ingest while catalog routes serve manual rows) and GitHub Actions OIDC intake (`POST /api/releases/intake`: comma-separated `owner/repo/.github/workflows/<file>`, audience default `axle-releases`, JWKS URL default `https://token.actions.githubusercontent.com/.well-known/jwks`) |
| `GITHUB_WORKFLOW_TOKEN_GRANTS`, `GITHUB_WORKFLOW_TOKEN_AUDIENCE`, `GITHUB_WORKFLOW_TOKEN_JWKS_URL` | scoped GitHub Actions OIDC token exchange (`POST /api/github/workflow-token`, #2052): JSON grant array (empty default fails closed), dedicated audience (default `axle-workflow-token`, must differ from `RELEASES_GITHUB_AUDIENCE`), and JWKS URL (defaults to `RELEASES_GITHUB_JWKS_URL` / `https://token.actions.githubusercontent.com/.well-known/jwks`) |
| `RELEASE_TARGETS`, `FLEET_ROSTER_PATH`, `RELEASES_BUILD_SERVICE_ACCOUNT`, `RELEASES_SOURCES`, `RELEASES_WORKFLOWS`, `RELEASES_TRIGGERS` | release adoption and build dispatch: JSON release-name -> dotted `image:` path map, fleet roster path (`roster.yaml`), Cloud Build service account (`cloud-build@<GCP_PROJECT>`), JSON kind -> `owner/repo` sources, JSON kind -> GitHub workflow files (`RELEASES_WORKFLOWS`, preferred over deprecated `RELEASES_TRIGGERS`) |
| `SECRET_PROVISION_POLICY` | secret provision (`secrets` routes): JSON `{"platformNames": ["platform--hub-agents--*"], "deny": ["prefix--"], "ratePerHour": 10}`; empty or `off` = routes 503. The built-in deny list applies whatever the value; the int-- server list comes from fleet `hub/values.yaml` (`FLEET_REPO`, GitHub App) |
| `TENANT_TOKEN_SECRET_TEMPLATE`, `HUB_AGENT_TOKEN_SECRET_TEMPLATE` | Secret Manager names: `tenant--{slug}--CONTROL_API_TOKEN`, `platform--hub-agents--CONTROL_API_TOKEN_{PERSONA}` (`{PERSONA}` = upper-cased, `-` -> `_`) |
| `GATEWAY_AUDIT_TOKEN_FILE`, `GATEWAY_ALERTS_CHANNEL`, `GATEWAY_ALERTS_INTERVAL_SECONDS`, `GOVERNED_GATEWAY_URL` | governed-gateway integration: optional >=32-char ingest token file for `POST /api/specialist-audit`, gateway alerts channel (empty disables alert watcher) and poll interval (default `60` s, 30..3600), and internal gateway URL (default `http://governed-gateway.platform.svc.cluster.local:8080`) |
| `NODE_EXTRA_CA_CERTS` | set to the in-cluster CA so `fetch` trusts the API server |
| `GITHUB_APP_ID`, `GITHUB_APP_INSTALL_ID`, `GITHUB_APP_PRIVATE_KEY`, `GITHUB_API_URL` | GitHub App for fleet PRs, runner repo-scoped tokens and PR reviews (`platform--control-api--GITHUB_APP_*`); all unset disables PR application, runners and reviews. `GITHUB_API_URL` must be `https:` and defaults to `https://api.github.com` |
| `GITHUB_APP_SLUG` | Slug of that App, named in GitHub 401/403 errors (`controlApi.fleet.appSlug`). Default the hub's GitHub App. A deployment sets the slug of the App installed on its repositories |
| `GITHUB_DEPLOYMENT_APP_ADMIN_ENABLED`, `GITHUB_DEPLOYMENT_APP_CONTENT_REPOS` | Hub Pulse admin deployment GitHub App onboarding and drift view (`GET/POST /api/hub/github/deployment-app/*`, #1875): default-off boolean (`false`), plus optional comma-separated same-org `<org>/<repo>` content repos managed by the `control-api` App |
| `GITHUB_WEBHOOK_SECRET`, `GITHUB_WEBHOOK_SECRET_PREVIOUS`, `GITHUB_WEBHOOK_MODE`, `GITHUB_WEBHOOK_URL`, `GITHUB_WEBHOOK_REPOS`, `GITHUB_WEBHOOK_PR_WAKES_ENABLED`, `GITHUB_WEBHOOK_BOT_LOGIN`, `GITHUB_WEBHOOK_REPLAY_WINDOW_SECONDS`, `GITHUB_WEBHOOK_REPAIR_ON_START`, `GITHUB_WEBHOOK_INGRESS`, `GITHUB_WEBHOOK_POLL_FALLBACK` | Reconciled GitHub webhook config (`POST /api/hooks/github` & `/api/github/webhooks`; empty secret or `mode=off` = 503). `previous` supports rotation overlap; `prWakesEnabled` defaults `false` (and requires `GITHUB_WEBHOOK_REPOS`); `botLogin` defaults to `github.botLogin()`; `repairOnStart` and `ingress` default `false`; `pollFallback` controls polling fallback |
| `GITHUB_SPOKE_ROUTING_ENABLED`, `GITHUB_SPOKE_ROUTING_DRY_RUN`, `GITHUB_SPOKE_ROUTING_BINDINGS`, `GITHUB_SPOKE_ROUTING_REPLAY_WINDOW_SECONDS`, `GITHUB_SPOKE_ROUTING_TURN_TIMEOUT_SECONDS` | Opt-in GitHub App event routing to scoped maintenance-spoke personas (#2580). Defaults strictly off (`enabled=false`) and dry-run (`dryRun=true`). `BINDINGS` is a JSON array of explicit `(installationId, repositoryId, repository, tenantSlug)` bindings with optional persona names, reviewer/engineering identities, hold labels, and explicit `dependencySignals` access (`unknown` / `denied` / `granted`). Replay window defaults `86400` s; turn timeout defaults `300` s |
| `REVIEWER_GITHUB_APP_ID`, `REVIEWER_GITHUB_APP_INSTALL_ID`, `REVIEWER_GITHUB_APP_PRIVATE_KEY` | optional second GitHub App (`axle-reviewer`: pull_requests:write, contents:read) that posts the PR reviews so approvals on App-authored PRs count (`platform--control-api--REVIEWER_GITHUB_APP_*`); unset: same App, verdict posted as a comment (`postedAs: comment`) |
| `FLEET_REPO`, `FLEET_BASE_BRANCH`, `FLEET_DELEGATION_PATH` | `<org>/<fleet-repo>`, `main`, `policies/delegation.yaml` |
| `REQUEST_POLL_SECONDS` | PR-merge / directive-result poll (60) |
| `SITE_PUBLISH`, `SITE_PUBLISH_GATE` | JSON per-tenant site-publish config (empty = hub human approval only) and default gate (`tenant-user` default or `open`) |
| `RUNNER_JOB_TEMPLATE_PATH`, `RUNNER_NAMESPACE`, `RUNNER_TIMEOUT_SECONDS`, `RUNNER_HEARTBEAT_LEASE_SECONDS`, `RUNNER_NOTIFICATIONS_RECONCILE_SECONDS`, `RUNNER_BOOTSTRAP_TTL_SECONDS`, `CONTROL_API_INTERNAL_URL` | coding runner Job execution: JSON `batch/v1 Job` skeleton (unset disables coding runner Jobs), namespace (`runners`), job timeout (`1800` s), heartbeat lease TTL (`300` s, min `60`), durable terminal-notification reconciliation interval (`30` s, clamped `5..60` s for the `<= 2` min SLA), bootstrap token TTL (`900` s), and internal Control API URL (`http://control-api.platform.svc.cluster.local:8080`) |
| `RUNNER_AUTHOR_NAME`, `RUNNER_AUTHOR_EMAIL` | git author of runner commits, checked at startup. Default `axle-runner[bot]` and `axle-runner@noreply.invalid` (not a mailbox). Set the email to `<bot-user-id>+axle-runner[bot]@users.noreply.github.com` once the axle-runner App has a user id. The `Signed-off-by` trailer uses the same name and email. Chart `runners.author` |
| `RUNNER_ALLOWED_REPOS`, `RUNNER_REPO_POLICIES`, `RUNNER_HUB_POLICY_DEFAULTS`, `RUNNER_MAX_BUDGET_USD`, `RUNNER_MAX_ACTIVE_CODING` | hub runner allowlist (default `FLEET_REPO`), per-repo JSON path/op/principal/draft/requireSources policies, chart-injected hub policy defaults JSON, max `budget_usd` per card (default `500`), and optional cap on concurrent queued+running coding runs across all slugs (unset = uncapped) |
| `RUNNER_LLM_ENABLED`, `RUNNER_LLM_MODEL`, `RUNNER_LLM_KEY_GRACE_SECONDS`, `RUNNER_CODER_COMMAND`, `RUNNER_CODER_ENGINE`, `RUNNER_CARD_REPORTS`, `RUNNER_REPORT_PERSONA`, `RESULT_DELIVERY` | LLM coding runner tasks: enable flag (default `false`), LiteLLM model alias (default `coder`), virtual key grace period (default `300` s), optional coder argv and engine (`claude` or `openclaw`; with LLM tasks on and neither set, the engine is `claude`), card status reports (default `true` when tenant JWT signer exists) as `RUNNER_REPORT_PERSONA` (default `coding-agent`), and optional requester-session `RESULT` delivery (`RESULT_DELIVERY`, default `false`) |
| `RUNNER_FORCE_DRAFT`, `RUNNER_POLICY_FAIL_CLOSED`, `RUNNER_CHILD_SCOPE`, `RUNNER_BRIEF_IS_DATA`, `RUNNER_EGRESS_ALLOWLIST`, `RUNNER_SPEND_CEILING`, `RUNNER_PACKAGE_MIRROR_ONLY`, `RUNNER_AUDIT_RECORD`, `RUNNER_CODER_VERSION` | Secure Software Factory runner hardening flags (all default `false` except `RUNNER_CODER_VERSION`, default `2.1.278`): force draft PRs, fail closed without binding policy, enforce child scope limits, treat brief fences as data, enforce egress allowlist, add LiteLLM `max_budget` ceiling, enforce package mirrors only, and write append-only pre-Job run audit records |
| `SF_ENABLED`, `SF_EVIDENCE_LOG`, `SF_EVAL_GATE`, `SF_PLAYBOOKS`, `SF_SIGNALS`, `SF_READY_QUEUE`, `SF_REMEDIATION` | Software Factory master switch (`SF_ENABLED`, default `false`) and phase feature flags (all default `false`, each active only when `SF_ENABLED=true`): evidence log, eval gate, playbooks, signals, ready queue, and remediation |
| `REPOS_ORG`, `REPOS_ALLOWLIST`, `REPOS_WORKFLOW_ALLOWLIST`, `REPOS_MAX_FILE_BYTES`, `REPOS_CACHE_SECONDS` | repository access for hub personas (`/api/repos/*`): org (default fleet repo owner), comma list of allowed repos/globs (empty = 503), JSON array of allowlisted `{repo, workflow, ...}` pairs for `POST /api/repos/:repo/workflows/:workflow/dispatch` and run listing (default `[]`), file cap (`262144`; 4 KiB..1 MiB), and cache TTL (`120` s) |
| `REPOS_ISSUE_ALLOWLIST`, `REPOS_ISSUE_LABELS`, `REPOS_ISSUE_FROM`, `REPOS_ISSUE_DAILY_CAP`, `REPOS_PUBLIC_HANDLE`, `REPOS_ISSUE_COMMENT_ENABLED`, `REPOS_ISSUE_COMMENT_CALLERS`, `REPOS_ISSUE_COMMENT_OPT_OUT`, `REPOS_ISSUE_COMMENT_DAILY_CAP` | platform issue filing and coordination comments: allowed repos (default `brightwire-ai/axle`), allowed labels (default `bug,docs,enhancement,question`), caller label id (`hub`), daily issue cap (`50`), public handle, and coordination comments (enabled by default; optional caller allowlist, opt-out list, and daily cap `15`) |
| `PLATFORM_REPOS_URL`, `PLATFORM_REPOS_CALLERS`, `PLATFORM_REPOS_TESTBED_CALLERS` | cross-edge platform-repo proxy: platform hub origin URL (customer edge; unset disables relay), verified edge caller definitions JSON (platform hub; `/api/platform-repos/*`), and comma-separated testbed caller ids allowed to post `hub-verify` reports and transition `verify:testbed` / `verify:failed` labels |
| `SPOKE_ISSUE_ENABLED`, `SPOKE_ISSUE_REPO`, `SPOKE_ISSUE_OPT_OUT`, `SPOKE_ISSUE_DAILY_CAP`, `SPOKE_LEGACY_GITHUB_ROUTE_OPT_OUT` | spoke platform-issue filing (`/api/tenants/:slug/hub-issue`): enabled by default, target repo (`axle`), opted-out spoke slugs, daily cap per spoke (`10`), and opt-out list for legacy tenant `control_api_request` GitHub routes |
| `PRODUCT_DECISION_TENANT`, `PRODUCT_DECISION_PERSONA`, `PRODUCT_DECISION_DAILY_CAP`, `PRODUCT_DECISION_GITHUB_APP_ID`, `PRODUCT_DECISION_GITHUB_APP_INSTALL_ID`, `PRODUCT_DECISION_GITHUB_APP_PRIVATE_KEY` | bounded product-director issue decisions (`POST /api/tenants/:slug/hub-issue/:number/decision`): off (`403`, audited) unless both tenant and persona are set; configurable UTC daily cap (default `30`); dedicated GitHub App credentials (Issues R/W, Metadata R only; `503` if missing when caller is enabled) |
| `SPOKE_REPO_READ_ALLOWLIST` | deprecated optional comma-separated `owner/name` override for spoke hub-repo access; default `brightwire-ai/axle` only (prefer `SPOKE_REPO_DEFAULTS` / `SPOKE_REPO_POLICIES`) |
| `SPOKE_REPO_DEFAULTS` | JSON `{platformRepo?, platformAccess?, includeOwnContentRepos?, ownContentAccess?}` baseline for per-spoke repository isolation; fail-closed at startup |
| `SPOKE_REPO_POLICIES` | JSON `{"<slug>": {includeOwnContentRepos?, ownContentAccess?, dailyCap?, repos?: {"owner/name": [ops]}}}` per-spoke repository policy overrides; fail-closed at startup |
| `MCP_GITHUB_TOKEN_FILE`, `MCP_GITHUB_TOKEN` | optional dedicated >=32-char service credential for internal `mcp-github` calls (`principal.kind = 'mcp-github'`); restricted to `/api/tenants/:slug/hub-repo/*`, `/api/tenants/:slug/hub-issue`, and (with `X-Axle-Tenant: hub`) `/api/repos/*` |
| `MCP_PLANKA_TOKEN_FILE`, `MCP_PLANKA_TOKEN` | optional dedicated >=32-char service credential for internal `mcp-planka` calls (`principal.kind = 'mcp-planka'`); restricted to `POST /api/tenants/:slug/issue-ownership/{reserve,bind-card,handoff,release,verify}` with `X-Axle-Tenant === :slug` |
| `RUNNER_ISSUE_OWNERSHIP_ENABLED`, `RUNNER_ISSUE_CLAIM_TTL_SECONDS`, `RUNNER_ISSUE_RESERVATION_TTL_SECONDS`, `RUNNER_ISSUE_OWNERSHIP_TENANTS`, `RUNNER_ISSUE_OWNERSHIP_BOARDS` | opt-in write-time canonical GitHub issue ownership guard (`#2408`, `#2461`, `#2575`, chart `runners.issueOwnership`): enable flag (default `false`), claim freshness TTL aligned with the 4-hour maintainer claim rule (`14400` s, min `60`), pre-write reservation TTL (`300` s, min `30`), and optional comma-separated tenant slug and board ID/name filters (empty guards all issue-backed cards when enabled; non-issue cards and unrelated boards stay unaffected) |
| `REPOS_MERGE_HUMAN_LOGINS`, `REPOS_MERGE_REVIEWER_LOGINS` | comma-separated GitHub logins. Human logins let a hub token merge class `b` and `core` after that login has approved. Reviewer logins count as the hub reviewer for green and class `a`, in addition to the reviewer App's `<slug>[bot]` login. Empty fails closed. Hub agents never merge class `b` or `core`. Neither list widens auto-merge. Pull repair is a Control API gate, not a values switch |
| `DIAG_ENABLED`, `DIAG_PLATFORM_NAMESPACES`, `DIAG_ARGOCD_NAMESPACE`, `DIAG_LOG_MAX_BYTES`, `DIAG_LOG_MAX_TAIL_LINES` | diagnostics lane (`GET /api/diagnostics/*`): enable flag (`false` = 503; also 503 without K8s client), allowed non-tenant namespaces (`platform,argocd,runners`), Argo CD namespace (`argocd`), and pod log caps (`65536` bytes, 4 KiB..1 MiB; `1000` tail lines, 10..5000) |
| `FOUNDRY_RESOURCE_GROUP`, `FOUNDRY_ACCOUNT`, `FOUNDRY_LOCATION`, `FOUNDRY_PROJECT` | Azure AI Foundry read-only catalog/quota routes (`GET /api/foundry/*`): resource group, account, location (required with `AXLE_CLOUD_PROVIDER=azure` and `AZURE_SUBSCRIPTION_ID`; unset = 503), and optional project name |
| `RUNNER_TENANT_REPOS` | JSON map from `<slug>` to `"owner/repo"` or a list of policy entries (`repo`, `paths`, `ops`, optional `fetchSources`, `sourcePaths`, `readyWhenGreen`, `autoMerge`). The first entry is the content repository a tenant token may target via `POST /api/tenants/<slug>/runners` and read via `GET /api/tenants/<slug>/source`. `sourcePaths` is optional, first entry only; absent means `site/**` and `.github/CODEOWNERS`. Unset or absent slug -> 403 |
| `RUNNER_TENANT_PATHS`, `RUNNER_TENANT_OPS` | globs and ops a tenant brief may carry (default `wiki/**`, `write`); enforced before a Job exists |
| `REVIEW_ROUTINE_PATHS`, `REVIEW_AUTO_MERGE`, `REVIEW_CORE_REQUIRES_HUMAN`, `REVIEW_REQUIRE_VERIFIED`, `REVIEW_ALL_PR_SOURCES`, `REVIEWS_SELF_DISMISS_SUPERSEDED`, `REVIEW_TENANT_ROUTINE_PATHS`, `REVIEW_TENANT_AUTO_MERGE` | PR review and auto-merge policy: routine globs (`docs/**,spokes/*/values.yaml,spokes/*/modules.yaml,versions.yaml`), hub auto-merge JSON (empty = never), core-requires-human / independent-verification / all-PR-sources gates (all default `false`), self-dismiss of this reviewer's superseded `CHANGES_REQUESTED` reviews (default on; omitted or `true` enables it; `false` and any other value leave them in force), tenant routine globs (`wiki/**,datasets/**,dashboards/**,content/**`), and tenant auto-merge JSON (default `{"paths":["wiki/**"],"method":"squash","waitSeconds":600}`, `off` disables) |
| `STALE_DRAFT_ENABLED`, `STALE_DRAFT_DRY_RUN`, `STALE_DRAFT_REPOS`, `STALE_DRAFT_EXEMPT_LABELS`, `STALE_DRAFT_WARN_DAYS`, `STALE_DRAFT_CLOSE_DAYS`, `STALE_DRAFT_INTERVAL_SECONDS` | stale-draft PR sweeper: explicit opt-in (`STALE_DRAFT_ENABLED`, default `false`), dry-run mode (`STALE_DRAFT_DRY_RUN`, chart default `true` so candidates are confirmed before writes), explicit comma-separated `owner/repo` scope (`STALE_DRAFT_REPOS`, never falls back to digest/runner/fleet repos; intersected with `policy.pr_cleanup.repos` and `REPOS_ALLOWLIST` when configured), additional exempt labels (`STALE_DRAFT_EXEMPT_LABELS`, always preserves mandatory holds `human-review`, `needs-human`, `human-gated`, `needs-casey`, `hold`, `on-hold`, `keep-open`, `do-not-close`), inactivity warn/close thresholds (`7` / `14` days, `closeDays > warnDays`), and sweep interval (`86400` s, min `3600`) |
| `REVIEWER_AUTO`, `REVIEWER_MODEL`, `REVIEWER_PERSONA`, `REVIEWER_DISPLAY` | auto-reviewer settings: `REVIEWER_AUTO` (default `true` when `REVIEWER_LLM_KEY` is set), LiteLLM alias (`reviewer`), persona id (`governance`), display name (`Gabriela — Governance`) |
| `DIGEST_REPOS`, `DOCS_EXTRA_REPOS`, `DIGEST_GUIDE_REPO`, `DIGEST_GUIDE_PATH`, `DIGEST_CACHE_SECONDS` | digest and docs proxy: comma list of `owner/repo` (default `RUNNER_ALLOWED_REPOS` else `FLEET_REPO`), extra docs repos (`owner/repo[:glob\|glob]`), guide repo and path (`docs/operations/fleet-operations-guide.md`), and cache TTL (`300` s) |
| `LLM_PROXY_URL`, `REVIEWER_LLM_KEY`, `LITELLM_ADMIN_KEY`, `LLM_PROXY_ALLOWLIST_PATH`, `LLM_PROXY_ALLOWLIST_TIER`, `LLM_PROXY_MANAGED_ALIASES`, `LLM_PROXY_EXCLUDE_ALIASES`, `LLM_PROXY_SYNC_MODE`, `LLM_PROXY_SYNC_SECONDS`, `LLM_PROXY_PROBE_PER_HOUR`, `LLM_PROXY_CACHE_SECONDS`, `LITELLM_WEBHOOK_SECRET` | LiteLLM proxy management (`/api/llm-proxy/*`, `/api/hooks/litellm`): base URL (`http://llm-proxy.platform.svc.cluster.local:4000`), reviewer and admin keys, allowlist path (`policies/model-allowlist.yaml`) & tier (`default`), managed/excluded key alias globs (`tenant-*,hub-agents` / `reviewer`), sync mode (`manual` default; `off`/`auto`, period `300` s min `60`), probe rate (`30`/hr), cache (`60` s), and webhook secret |
| `LITELLM_SPEND_URL`, `LITELLM_SPEND_KEY`, `LITELLM_SPEND_LOGS_PATH`, `LITELLM_SPEND_CACHE_SECONDS`, `LITELLM_SPEND_MAX_WINDOW_DAYS`, `LITELLM_SPEND_DEFAULT_WINDOW_HOURS` | tenant and fleet LiteLLM spend logs (`GET /api/tenants/:slug/spend`, `GET /api/fleet/spend`): base URL (default `LLM_PROXY_URL`), read/admin key (empty = 503), logs path (`/spend/logs/ui`), cache (`60` s), max window (`31` days, 1..366), and default window (`24` h) |
| `LLM_BUDGET_SYNC_MODE`, `LLM_BUDGET_SYNC_SECONDS`, `LLM_BUDGET_ALERT_PERCENT`, `LLM_BUDGET_HUB_VALUES_PATH`, `LLM_BUDGET_HUB_SHARED_ALIASES`, `LLM_BUDGET_HUB_PERSONA_PREFIX`, `LLM_BUDGET_HUB_SERVICE_KEYS`, `LLM_BUDGET_KEY_CAP_ALERT_COOLDOWN_SECONDS` | LiteLLM budget control plane (`/api/llm-proxy/budgets*`): sync mode (`off` default, `manual`, `auto`), loop period (`300` s, min `60`), soft alert percent (`80`, 1..99), hub values path (`hub/agents-values.yaml`), shared aliases (`hub-agents`), hub persona prefix (`hub-`), JSON service-key budget map (e.g. `reviewer`), and capped-key alert cooldown (`21600` s, min `60`) |
| `MATTERMOST_URL`, `MATTERMOST_BOT_TOKEN`, `MATTERMOST_TEAM`, `MATTERMOST_CHANNEL`, `HUB_CHAT_PROVIDER`, `HUB_CHAT_TEAMS_SERVICE_URL`, `HUB_CHAT_TEAMS_OPS_CONVERSATION_ID`, `HUB_CHAT_TEAMS_ALERTS_CONVERSATION_ID`, `HUB_CHAT_TEAMS_TEAM_ID`, `HUB_CHAT_TOOLS_ENABLED`, `HUB_CHAT_TOOLS_ALLOW_WRITES` | hub chat notifications and tools: Mattermost connection (any empty disables) or Teams transport (`HUB_CHAT_PROVIDER`: `mattermost` default, `teams`, or `none`) with Bot Framework service URL, ops/alerts conversation IDs, ops team group ID, and `hub_chat_*` tool flags (default to `HUB_MATTERMOST_*`) |
| `HUB_MATTERMOST_ENABLED`, `HUB_MATTERMOST_ALLOW_WRITES`, `HUB_MATTERMOST_HUMAN_WRITES`, `HUB_MATTERMOST_ASSISTANT_TOKEN`, `HUB_MATTERMOST_CHANNELS`, `HUB_PERSONA_MM_ACCOUNTS` | hub Mattermost MCP tools (`POST /api/hub/mattermost`, `/api/conversations`): enable/write/per-person-write flags (all default `false`), assistant bot token (writes fail closed if unset), optional channel list, and comma-separated persona IDs with `HUB_PERSONA_MM_TOKEN_<ID>` tokens |
| `HUB_PLANKA_ENABLED`, `HUB_PLANKA_ALLOW_WRITES`, `HUB_PLANKA_HUMAN_WRITES`, `HUB_PLANKA_PROJECTS`, `HUB_PLANKA_HUMAN_BINDINGS`, `HUB_RUNNERS_ENABLED`, `HUB_RUNNERS_ALLOW_WRITES`, `HUB_MEMORY_ENABLED`, `HUB_MEMORY_NOTES_PER_DAY` | hub MCP tools: Planka flags (all default `false`), project list (default `Axle platform,Hub operations`), per-person Planka bindings JSON; hub runners MCP flags (default `false`); and hub admin memory queue (`HUB_MEMORY_ENABLED` default `false`, daily note cap `50`) |
| `HUB_ADMIN_POLICY_ENABLED`, `HUB_ADMIN_POLICY_REPO`, `HUB_ADMIN_POLICY_PATH`, `HUB_ADMIN_POLICY_CALLERS` | hub admin policy (`GET /api/hub/admin-policy`): enable flag (default `false`), fleet repo (default `FLEET_REPO`), policy path (default `policies/hub-admin.yaml`), and JSON array of allowed non-human callers |
| `ASSISTANT_KIT_ENABLED`, `ASSISTANT_KIT_HUMAN_ESCALATION`, `ASSISTANT_KIT_PLANS_ENABLED`, `PLANS_GITHUB_OIDC_AUDIENCE`, `PLANS_INDEPENDENT_AUDIT_SINK_URL` | Hub Admin Assistant Kit (`/api/hub/kit/*`, `/api/hub/plans*`): kit catalog/routines flag, human-escalation flag, and plans workflow flag (all default `false`); when plans are enabled, restricted assistants (`assistant:cloud-power-request`) and hub-bound `hub-agent` personas (owner decision D2) may record `cloud-power-pause` / `cloud-power-resume` plans only (never approve) via `cloud_power_request`; GitHub OIDC audience for plan envelope/workflow-result hooks (default `axle-plan-envelopes`) and optional independent audit sink URL (empty disables) |
| `ASSISTANT_QUEUE_ENABLED`, `ASSISTANT_QUEUE_DOORS`, `ASSISTANT_QUEUE_CALLERS`, `ASSISTANT_QUEUE_ASSISTANT_ACCOUNTS` | provider-neutral hub assistant turn queue (`/api/hub/assistant/turns*`, `/api/hub/assistant/links`, `/api/hub/assistant/followups*`, `/api/hub/chat-agents*`): enable flag (default `false`), JSON door definitions, allowed queue callers, and JSON array of assistant human accounts (default `[]`) |
| `ASSISTANT_SCHEDULER_ENABLED`, `ASSISTANT_SCHEDULER_MODE`, `ASSISTANT_SCHEDULER_RULE`, `ASSISTANT_SCHEDULER_ROUTINES_REPO`, `ASSISTANT_SCHEDULER_MISS_AFTER_SECONDS`, `ASSISTANT_SCHEDULER_MISS_NOTICE` | hub admin routine scheduler: enable flag (default `false`), mode (`shadow` default or `live`), mention-queue rule (`hub-admin-assistant`), routines repo override, miss threshold (`1800` s, min `300`), and missed-routine chat notice (default `true`) |
| `MENTION_ROUTER_ENABLED`, `MENTION_ROUTER_WEBHOOK_TOKEN`, `MENTION_ROUTER_SIGNING_SECRET`, `MENTION_ROUTER_RULES`, `MENTION_ROUTER_LISTENER`, `MENTION_ROUTER_IGNORE_USERNAMES`, `MENTION_ROUTER_ASSISTANT_USERNAMES`, `MENTION_ROUTER_AGENT_AUTHORS`, `MENTION_ROUTER_LOOP_GUARD_MAX`, `MENTION_ROUTER_REPLAY_SECONDS`, `MENTION_ROUTER_RATE_AUTHOR`, `MENTION_ROUTER_RATE_CHANNEL`, `MENTION_ROUTER_QUEUE_CALLERS`, `MENTION_ROUTER_QUEUE_MAX_PENDING`, `MENTION_ROUTER_QUEUE_MAX_WAIT_SECONDS`, `MENTION_ROUTER_QUEUE_RETENTION_HOURS` | hub Mattermost mention router and queue (`/api/hooks/mattermost`, `/api/hub/mentions*`): enable flag (default `false`), inbound webhook token(s), outbound HMAC signing secret, JSON rules, WebSocket listener (`true` when enabled), ignore/assistant/agent username lists (assistant default `hub-admin-assistant`), loop-guard max exchanges (`6`, 1..50), replay window (`600` s), per-author/channel rates (`6` / `30`), queue callers, max pending (`500`), long-poll max wait (`25` s), and retention (`168` h) |
| `TEAMS_ADMIN_INTAKE_ENABLED`, `TEAMS_ADMIN_BOT_APP_ID`, `TEAMS_ADMIN_BOT_SECRET`, `TEAMS_ADMIN_INTAKE_TENANT_ID`, `TEAMS_ADMIN_INTAKE_ALLOW`, `TEAMS_ADMIN_INTAKE_RULE` | Teams admin intake hook (`POST /api/hub/teams/admin-intake`): enable flag (default `false`), Bot Framework app ID & secret, Entra tenant GUID (falls back to `HUB_MSTEAMS_TENANT_ID`), JSON allowlist, and mention-queue rule (default `hub-admin-assistant`) |
| `KEYCLOAK_ADMIN_URL`, `KEYCLOAK_HUB_REALM`, `KEYCLOAK_HUB_ADMINS_GROUP`, `KEYCLOAK_DIRECTORY_CLIENT_ID`, `KEYCLOAK_DIRECTORY_CLIENT_SECRET`, `KEYCLOAK_DIRECTORY_MATTERMOST_BINDINGS`, `ENTRA_ALLOWED_TENANT_ID` | Keycloak hub-admin directory & identity enrollment (`/api/hub/identity/*`): Keycloak admin base URL, hub realm (default `hub`), hub-admins group (default `hub-admins`), read-only directory client ID/secret (unset disables directory, fail closed), fleet-declared JSON Mattermost user bindings, and allowed Entra tenant GUID for Teams enrollment |
| `AGENT_PROFILES_ENABLED`, `AGENT_GIT_PUSH_ENABLED`, `AGENT_GIT_ALLOWED_REPOS`, `AGENT_GIT_MAX_MINTS_PER_HOUR`, `CODING_AGENT_CLIENTS` | coding-agent profile catalog & git token broker (`/api/hub/agent-profile*`, `/api/hub/agent-git/token`): profiles flag (default `false`), git push broker flag (default `false`, requires profiles enabled), comma-separated allowed repos, hourly mint cap (`20`, 1..200), and allowed Keycloak coding-agent client IDs |
| `AGENT_HEARTBEAT_ENABLED`, `AGENT_HEARTBEAT_INTERVAL_SECONDS`, `AGENT_HEARTBEAT_FAILURES`, `AGENT_HEARTBEAT_REMINDER_SECONDS`, `AGENT_HEARTBEAT_STALE_AFTER_SECONDS`, `AGENT_HEARTBEAT_AGENT`, `AGENT_HEARTBEAT_CHANNEL`, `AGENT_HEARTBEAT_MENTIONS`, `AGENT_HEARTBEAT_RULE`, `AGENT_HEARTBEAT_WAKE_ON_RECOVERY`, `AGENT_HEARTBEAT_TENANTS` | tenant sidecar agent liveness monitor: enabled by default (`false` disables), probe interval (`180` s, 60..300), consecutive failures threshold (`2`, 1..10), reminder interval (`1800` s), staleness threshold (`interval*2+120` s), target agent (`main`), alert channel (`hub-ops`), mentions (`casey,hub-admin-assistant`), escalation rule (`hub-admin-assistant`), wake on recovery (`false`), and JSON per-tenant overrides |
| `SWEEP_MODE`, `SWEEP_INTERVAL_SECONDS`, `SWEEP_TENANTS`, `SWEEP_THRESHOLDS`, `SWEEP_PERSONA_ALIASES`, `FASTPATH_ENABLED`, `FASTPATH_INTERVAL_SECONDS`, `FASTPATH_COOLDOWN_SECONDS`, `FASTPATH_CARD_BASE_URL`, `FASTPATH_ASSISTANT_ROUTE`, `PLANKA_WEBHOOK_SECRET` | project board sweep and Planka fastpath (`/api/tenants/:slug/sweep`, `/api/tenants/:slug/hooks/planka`): sweep mode (`report` default, `comment`, `act`), interval (`3600` s, min `300`), swept tenants, threshold/alias JSON; fastpath poll flag (default `true`), interval (`300` s), card cooldown (`900` s), card base URL, assistant route (`off` default, `shadow`, `live`), and Planka webhook shared secret |
| `ISSUE_FOLLOW_ENABLED`, `ISSUE_FOLLOW_BOARD_ID`, `ISSUE_FOLLOW_MODE`, `ISSUE_WATCH_ENABLED`, `ISSUE_WATCH_INTERVAL_SECONDS`, `ISSUE_WATCH_COALESCE_SECONDS`, `ISSUE_WATCH_MAX_WAKES_PER_DAY`, `ISSUE_WATCH_DISCOVERY_ENABLED`, `ISSUE_WATCH_OPT_OUT_REPOS` | GitHub issue follow & watcher (`/api/issues/watches*`): board follow flag (default `false`), numeric Planka board ID, mode (`inherit`/`report`/`act`); issue watcher (default `true`), poll interval (`600` s), coalesce window (`600` s), daily wake cap (`6`, 1..50), discovery (default `true`), and opted-out repos |
| `THREAD_LOOP_ENABLED`, `THREAD_LOOP_FOLLOWUP`, `THREAD_LOOP_STALE_HOURS`, `THREAD_LOOP_DIGEST_CHANNEL`, `THREAD_LOOP_DIGEST_HOUR`, `THREAD_LOOP_DIGEST_TIMEZONE`, `THREAD_LOOP_DIGEST_WEEKDAYS`, `TICKET_ESCALATION`, `TICKET_FOLLOWUP_ENABLED`, `TICKET_FOLLOWUP_EXCLUDE_IDS`, `TICKET_FOLLOWUP_EXCLUDE_SLUGS`, `TICKET_BOARD_ID`, `TICKET_BOARD_LIST_IDS`, `TICKET_BOARD_ENSURE_LISTS` | card-to-thread loop and ticket escalation/follow-up: thread loop flag (default `false`), follow-up mode (`post` default or `wake`), stale threshold (`24` h, 1..720), digest channel (`hub-ops`), hour (`8`), timezone (`America/Chicago`), weekdays-only (`true`); `TICKET_ESCALATION` (`default` or `assistant`), `ASSISTANT_AUTO_MODE_LEGACY_FALLBACK` (default `true`: an unstored Auto mode setting still follows `TICKET_ESCALATION=assistant`; a stored admin value always wins; set the exact string `false` to make an unstored setting resolve off; any other value stays true), quiet-ticket follow-up flag (`false`), excluded ticket IDs/slugs, and optional Hub tickets Planka board mirror reconciliation (`TICKET_BOARD_ID`, JSON `TICKET_BOARD_LIST_IDS` mapping wire statuses such as `needs-human` to stable list IDs, and `TICKET_BOARD_ENSURE_LISTS` default `false`) |
| `SPECIALIST_PLANKA_SEATS`, `SPECIALIST_PLANKA_SEAT_TENANTS`, `SPECIALIST_PLANKA_SEAT_EMAIL_DOMAIN`, `SPECIALIST_PLANKA_SEAT_ADMIN_DIR`, `SPECIALIST_PLANKA_SEAT_URL_TEMPLATE`, `SPECIALIST_PLANKA_SEAT_SEATING_PERSONA` | per-seat Planka identity provisioning for runtime specialists: `on`/`off` (default `off`), enabled spoke slugs, seat email domain, mounted provisioner key directory, Planka URL template, and board seating persona (`main`) |
| `RENDER_URL`, `RENDER_TIMEOUT_MS`, `RENDER_AUTH`, `RENDER_ID_TOKEN_AUDIENCE`, `RENDER_COLD_START_RETRIES`, `RENDER_TENANTS`, `RENDER_DAILY_CAP`, `PULSE_URL_TEMPLATE` | hub render service (`/api/tenants/:slug/render/*`) and Pulse render (`/api/tenants/:slug/pulse-render`): render service URL (empty = 503), timeout (`90000` ms), auth (`none` default or `gcp-identity`), Cloud Run ID-token audience, cold-start retries (`0`, 0..3), tenant allowlist for diagram renders, daily cap (`0` = uncapped), and Pulse URL template (empty = 503) |
| `FIRECRAWL_ENABLED`, `FIRECRAWL_URL`, `FIRECRAWL_API_PREFIX`, `FIRECRAWL_API_KEY`, `FIRECRAWL_CACHE_TTL_SECONDS`, `FIRECRAWL_RATE_PER_MINUTE`, `FIRECRAWL_PAGES_PER_DAY`, `FIRECRAWL_MAX_CRAWL_PAGES`, `FIRECRAWL_SCHEDULE_CONCURRENCY` | self-hosted Firecrawl web proxy (`/api/tenants/:slug/web/*`): enable flag (default `false`), base URL, API prefix (`/v2`; legacy `/v1` logs a startup deprecation warning), optional API key, cache TTL (`3600` s), rate limit (`20`/min), daily page cap (`200`), max crawl pages (`25`), and schedule concurrency (`1`, 1..8) |
| `REMOTE_MCP_ENABLED`, `REMOTE_MCP_ALLOWED_HOSTS`, `REMOTE_MCP_ALLOW_WRITE_TOOLS` | per-tenant remote MCP server registry and OAuth broker (`/api/tenants/:slug/remote-mcp*`): enable flag (default `false`), comma-separated allowed hostnames, and write-tool opt-in (default `false`) |
| `TESTBED_VERIFICATION_ENABLED`, `TESTBED_VERIFICATION_INTERVAL_SECONDS`, `TESTBED_VERIFICATION_WEBHOOK_WAKE` | opt-in serialized testbed Hub Admin Agent verification runner (double-gated on `HUB_DEPLOYMENT_TIER=testbed`; default off): enables the scheduled `verify:testbed` poller and locks observer write/auto-verify flags off (Phase 2), sets poll interval (`300` s, 60..86400), and enables optional signed GitHub webhook wake-ups |
| `OBSERVER_TOKENS_ENABLED`, `OBSERVER_TESTBED_AUTO_VERIFY`, `OBSERVER_TESTBED_LEASE_ENABLED`, `OBSERVER_ALLOW_WORKFLOW_DISPATCH`, `OBSERVER_ALLOW_REPO_WRITES`, `OBSERVER_HANDOFF_ENABLED`, `OBSERVER_HANDOFF_TARGET`, `OBSERVER_HANDOFF_MAX_EXCHANGES`, `OBSERVER_HANDOFF_DAILY_CAP`, `OBSERVER_HANDOFF_HOURLY_CAP`, `OBSERVER_HANDOFF_RETENTION_DAYS` | opt-in read-only observer MCP tokens (`axo_*`, `/api/observer-tokens*`), testbed verification leases (`/api/testbed/leases*`, `#2529`), and async maintainer handoffs (`/api/maintainer-handoffs*`): all feature flags default `false` (testbed verify/lease/workflow/repo-write flags additionally require `HUB_DEPLOYMENT_TIER=testbed`); handoff target (`assistant` default or `hub-agent`), max exchanges (`2`), daily per-token cap (`10`), hourly hub cap (`20`), and retention (`30` days) |
| `SPOKE_HANDOFFS_ENABLED`, `SPOKE_HANDOFFS_ROUTES`, `SPOKE_HANDOFFS_MAX_EXCHANGES`, `SPOKE_HANDOFFS_DAILY_CAP`, `SPOKE_HANDOFFS_HOURLY_CAP`, `SPOKE_HANDOFFS_RETENTION_DAYS`, `SPOKE_HANDOFFS_NOTIFY_SOURCE`, `SPOKE_HANDOFFS_PLANKA_MIRROR_ENABLED`, `SPOKE_HANDOFFS_PLANKA_BOARD_ID`, `SPOKE_HANDOFFS_PLANKA_LIST_ID`, `SPOKE_HANDOFFS_PLANKA_DONE_LIST_ID` | hub-mediated cross-spoke async handoffs (`/api/spoke-handoffs`, `/api/tenants/:slug/handoffs*`): enable flag (default `false`), directed route allowlist JSON, max exchanges (`2`), daily source cap (`20`), hourly hub cap (`30`), retention (`30` days), source notification (`true`), and optional Planka mirror (default `false`) with board/list/done-list IDs |
| `AUTOMATIONS_SELF_SERVICE_ENABLED`, `AUTOMATIONS_ALLOWED_TENANTS`, `AUTOMATIONS_MAX_JOBS_PER_PERSONA`, `AUTOMATIONS_MAX_JOBS_PER_TENANT`, `AUTOMATIONS_ALLOW_EXTERNAL_SEND`, `AUTOMATIONS_ALLOW_DESTRUCTIVE`, `AUTOMATIONS_MAX_ESTIMATED_MONTHLY_USD`, `AUTOMATIONS_MIN_INTERVAL_SECONDS` | governed self-service scheduled automations for hub and spoke personas (`/api/tenants/:slug/automations*`, `#2404`): enable flag (default `false`, fail closed), optional comma-separated tenant allowlist, per-persona job cap (`5`, 1..50), per-tenant job cap (`25`, 1..500), external send gate opt-in (`false`), destructive action gate opt-in (`false`), per-persona estimated monthly spend ceiling (`25` USD), and minimum schedule interval floor (`300` s, 60..86400) |
| `TENANT_JWT_SIGNING_KEY`, `TENANT_JWT_TTL_SECONDS` | Ed25519 PEM (`platform--control-api--TENANT_JWT_SIGNING_KEY`), 3600 |
| `OIDC_ISSUERS` | human principal realms, `<binding>=<issuer>,...` (`hub=https://auth.<domain>/realms/hub`, `tenant:<slug>=...`); empty = no human token accepted |
| `OIDC_JWKS_URLS` | optional `<binding>=<url>,...`; default `<issuer>/protocol/openid-connect/certs`; plain http only to a `.svc` host |
| `OIDC_AUDIENCE`, `OIDC_ASSISTANT_CLIENTS`, `CONFIRM_OIDC_ISSUER`, `CONFIRM_OIDC_CLIENT_ID` | required with `OIDC_ISSUERS`: `aud` a human token must carry (`mcp-axle`), optional comma/space-separated assistant OIDC client IDs (`OIDC_ASSISTANT_CLIENTS`), and optional confirmation page OIDC issuer & client ID (`GET /confirm`) |
| `OIDC_GROUP_ROLES` | `<group>=hub-admin,...`; default `hub-admins=hub-admin` (the `operators` group was retired 2026-10-08; no group maps to `admin`) |
| `OIDC_MFA_REQUIRED`, `OIDC_MFA_AMR`, `OIDC_MFA_ACR` | require MFA claims on human OIDC tokens (`OIDC_MFA_REQUIRED`, default `true`; `false` for IdP-backed SSO-only hubs), `amr` values counted as a second factor (`mfa,otp,hwk,swk`), and `acr` values counted as MFA (none). The hub `broker-mfa` flow puts `otp` on an authenticator app or a recovery code and `hwk` on a passkey or security key. `mfa` and `swk` stay accepted |
| `KEYCLOAK_ADMIN_BASE_URL`, `KEYCLOAK_ADMIN_REALM`, `KEYCLOAK_ADMIN_CLIENT_ID`, `KEYCLOAK_ADMIN_CLIENT_SECRET`, `KEYCLOAK_ADMIN_GROUP` | hub-realm client for `POST /api/hub/identity/mfa-resets` (file a needs-human reset), `POST /api/hub/identity/mfa-resets/:id/approve`, and `GET /api/hub/identity/mfa`. Empty secret: the routes answer 503 and the reset removes nothing. The client is `control-api-mfa` (realm role `manage-users`), not a hub-admin |
| `OUTLOOK_EXCHANGE_PROBE_URL`, `OUTLOOK_SUBSCRIPTION_PROBE_URL`, `OUTLOOK_MAIL_SERVICE_URL`, `OUTLOOK_ROUND_TRIP_VERIFIER_URL`, `OUTLOOK_PROBE_BEARER_FILE`, `OUTLOOK_AGENT_MAILBOX_REQUIRE_ACTIVATION` | optional HTTPS-only probes for `/api/tenants/:slug/integrations/outlook-agent-mailbox*` (`#345`): all remote probes and the round-trip verifier must echo `{ slug, tenantId, appId, servicePrincipalObjectId }` alongside their targets (Exchange RBAC probe echoes probed mailbox `target`/`resource`/`mailbox` and `inScope`, requires a distinct `canaryDeniedMailbox`; mail-flow echoes `mailboxAddress` + rule names; subscription and governed reply-path echo `mailboxObjectId`; round-trip verifier echoes `mailboxAddress` + `mailboxObjectId` and returns `503` when unset so `Ready` cannot be self-attested), optional rotating bearer token file, and `OUTLOOK_AGENT_MAILBOX_REQUIRE_ACTIVATION=true` (default `false`: pre-existing unmanaged `EMAIL_TURN_BINDINGS` without a row remain compatible unless `requireActivation: true` is set on the binding; managed rows always enforce activation and passing checks) |
| `PARTNER_TELEMETRY_ENABLED` | `true` enables read-only partner telemetry access when explicitly opted in via `partnerTelemetry.enabled`; defaults `false` (fail-closed) |
| `GITHUB_PLATFORM_EXTENSIONS_ENABLED`, `GITHUB_PLATFORM_EXTENSIONS_SUB_ISSUES_LINK_ENABLED` | opt-in Phase 3 GitHub Platform Extensions (`/api/repos/:repo/{projects,issues/:number/sub-issues,commits/:ref/check-runs,deployments,discussions}`): both default `false` (fail-closed); sub-issue linking requires both flags `true` |
| `ANTIGRAVITY_BRIDGE_ENABLED`, `ANTIGRAVITY_BRIDGE_SPOKE_SLUG`, `ANTIGRAVITY_BRIDGE_ALLOWED_REPOS`, `ANTIGRAVITY_BRIDGE_WEBHOOK_URL`, `ANTIGRAVITY_BRIDGE_WEBHOOK_SECRET` | opt-in maintenance-spoke Antigravity external coding harness bridge (`POST /api/hub/antigravity/dispatch`): enable flag (default `false`), isolated maintenance spoke slug (default `axle-maint`), comma-separated `owner/repo` allowlist (falls back to `AGENT_GIT_ALLOWED_REPOS`), optional webhook URL, and HMAC signing secret (from Kubernetes Secret) |
| `GITHUB_GOVERNANCE_ENABLED`, `GITHUB_GOVERNANCE_REPOS`, `GITHUB_GOVERNANCE_POLICY_REPO`, `GITHUB_GOVERNANCE_POLICY_PATH`, `GITHUB_GOVERNANCE_OWNER_EMAILS`, `GITHUB_GOVERNANCE_SPOKE_SLUGS`, `GITHUB_GOVERNANCE_STALLED_HOURS` | opt-in Pulse GitHub Governance dashboard & owner-gated auto-merge policy PRs (`/api/hub/github/governance*`, `/api/tenants/:slug/github/governance`): enable flag (default `false`), comma-separated tracked `owner/repo` list, policy repo & path (default `.github/maintainer-policy.yml`), owner emails allowed to propose policy PRs, opted-in spoke slugs, and stalled-claim threshold (`4` h, 1..168) |

Kubernetes rights (PRD 9.4): get/patch ConfigMaps named `axle-directives` (ClusterRole with
`resourceNames`), list namespaces, create/get/delete/list Jobs in `RUNNER_NAMESPACE`, and for the
diagnostics lane (PRD 9.2) get/list pods and `pods/log`, list events in tenant and `DIAG_PLATFORM_NAMESPACES`
namespaces, and get/list `applications.argoproj.io` in `DIAG_ARGOCD_NAMESPACE`. No Secrets, no Deployments,
no writes beyond the directive annotation and runner Jobs.

Network: fleet PRs, runner tokens and PR reviews go to `api.github.com:443`, chat posts to the hub
chat hostname through the edge (both covered by the platform internet:443 egress); the reviewer
reaches `llm-proxy` in-namespace; LiteLLM reaches `/api/hooks/litellm` in-namespace (axle-hub
renders the ingress allow from `llm-proxy` pods); runner Jobs reach `CONTROL_API_INTERNAL_URL`.

Release catalog (provision plan P0.6): `release.recorded`, `release.ignored`. Pins and rotation (P0.5/P0.7): `request.pr.opened` for pin PRs, `secret.rotated`.

Secret provision (provision plan P0.3b): `secret.provisioned`, `secret.provision_noop` (existing name, or a create race: `race: true`), `secret.provision_denied` (also the 429 when the actor's hourly budget is spent; every call, denied or not, counts), `secret.provision_failed` (container created, version add failed; a `secret-rotate` fills it). Data carries the name, kind, family, server, version count and ticket; never a value. The hub tenant row's `int--` names take the hub route only.

Audit events added in Phase 6: `token.minted` (kind hub-agent), `token.revoked`, `runner.created`,
`runner.claimed`, `runner.succeeded`, `runner.failed`, `runner.timed-out`, `review.requested`,
`review.posted`, `review.dismissed`, `review.failed`, `review.merged`, `review.merge-skipped`. Digest loop (ADR-006): `digest.posted`. Repository reads: `repo.read`; planning drafts: `runner.pr-drafted`. Diagnostics log reads: `diagnostics.logs`. Log redaction covers `axt_`, `axh_`, `axr_` and `ghs_` tokens. LiteLLM management: `llmproxy.reconciled`, `llmproxy.key.updated`, `llmproxy.probe`. Log redaction covers `axt_`, `axh_`, `axr_` and `ghs_` tokens.

## Delegation policy (fleet `policies/delegation.yaml`)

```yaml
delegation:
  agentApprovable: [budget, persona, module-optin]   # kinds hub agents may approve alone
  budget:
    maxIncreasePercent: 25                            # against the current spokes/<slug>/values.yaml value
    maxMonthlyUsd: 500
  persona:
    withinPackLimit: true                             # the sidecar enforces maxPersonas at apply time
  module-optin:
    modules: [planka, twenty]
  pack-pin:
    targets: [canary]                                 # provision plan 4.3: only the roster canary's pin is delegated;
                                                      # customer spokes, image-pin and secret-rotate stay human decisions
```

## Develop

```
npm ci && npm test
```

Tests run against in-memory fakes (`test/fakes.js`: `FakePool` string-matches the directives SQL;
`MemPool` interprets the small INSERT/UPDATE/SELECT subset the tokens, runners and reviews modules
issue). Image: `services/control-api/build.yaml` (GitHub Actions `build-images`: test, build, smoke,
push, cosign sign). `cloudbuild.yaml` stays for a break-glass hand build.

### Trusted specialist actor audit

WEB-U3 adds optional ingest-only gateway authentication, a tenant metadata view, and per-specialist source-read counts in the existing digest. See [provisioning, trust boundaries, weekly tool call and delivery gaps](../../docs/runbooks/specialist-actor-audit.md). Collection defaults off and does not enable actor passthrough.
