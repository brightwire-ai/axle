# Observer MCP async handoff (`observer:handoff`): product requirements

<!--
Template: docs/templates/prd-template.md. A PRD says what and why; the implementation plan
(docs/templates/plan-template.md) says how. Every factual claim about the current state carries
a source. Planned things are labelled planned. No secret values, hostnames, addresses, bucket
or project names, digests, or tenant business content.
-->

| Field | Value |
|---|---|
| Status | approved v0.1 (decisions recorded 2026-12-15; tracking issue `brightwire-ai/axle#2263`) |
| Author | Antigravity, for Hub Admin / Core Owner |
| Critic | Pending independent cross-model review |
| Plan | `docs/plan/observer-mcp-handoff-plan.md` (planned, after PRD merge) |
| Parent | `brightwire-ai/axle#2122` (opt-in read-only observer MCP tokens); `docs/prd/hub-admin-assistant-kit-prd.md` (AX2/AX3/AX4); `docs/maintainers/policy.md` (`fleet-read-isolation`) |
| Date | 2026-12-15 |
| Cost estimate | dev: USD 150 (cap USD 225), <2h human review · run: USD 0/month (section 9) |

## 1. Problem and goals

PR `brightwire-ai/axle#2122` shipped opt-in, revocable, read-only observer MCP tokens (`axo_...`) managed in Hub Pulse Admin (`ObserverTokensTile`). An observer token lets an authorized external operator or isolated maintenance spoke inspect a hub's live cluster health, Argo CD applications, release manifests, and allowlisted fleet repositories over `https://mcp.example.com/mcp` without holding hub-admin credentials or waking the Hub Admin Assistant (HAA).

However, `requireObserverRoute` strictly refuses every non-`GET` request. Whenever a certified platform maintainer (operating from an isolated maintenance spoke or external harness) finishes diagnosing an issue on a hub it helps administer—or has a fix digest ready for live verification—it still has no safe asynchronous way to hand a private, structured verification request, diagnostic question, or draft fleet action proposal to that hub's HAA. Today a human operator has to copy and paste context back and forth between the maintainer and each deployment's HAA.

Directly exposing hub chat or the human-only `mentionRouter` / `assistantQueue` front door to external agents is unsafe: maintainers read untrusted public GitHub issues and pull requests, so letting them inject free-form prompts into the HAA's human-admin lane would create a confused-deputy privilege escalation path and agent-to-agent loops.

**Relationship to hub-mediated cross-spoke handoffs (`brightwire-ai/axle#2266`):** This PRD covers **cross-hub** external observer tokens (`axo_...`), which are essential for self-hosted deployments (that have no hub-admin spoke inside a separate management hub) and for direct read-only inspection. Inside a single management hub hosting a maintenance spoke alongside dedicated per-deployment hub-admin spokes, intra-hub collaboration uses the companion hub-mediated cross-spoke handoff broker (`brightwire-ai/axle#2266`, `docs/prd/hub-mediated-spoke-handoff-prd.md`), sharing the same typed handoff envelope and safety invariants so the maintenance spoke never holds downstream hub credentials.

| Goal | Evidence of success |
|---|---|
| G1 One-click opt-in on existing observer tokens | A hub admin can enable `observer:handoff` (off by default) when minting an `axo_...` token in Hub Pulse Admin and revoke it instantly in one click; no second credential or inbound webhook port is introduced. |
| G2 Zero copy-paste for routine cross-hub handoffs | A remote maintainer with an `observer:handoff` token submits a typed handoff packet (`verify_build`, `diagnostic_question`, or `fleet_action_proposal`), the target hub's HAA receives an IDs-only wake, inspects/acts inside a downgraded posture, and posts a redacted structured reply the maintainer polls back. |
| G3 Prompt-injection and privilege firewall | Handoff payloads never enter wake envelopes, system prompts, or the human `hub-admin` command lane. A handoff-triggered turn runs under untrusted-evidence framing and cannot execute red/human-only actions (`secrets:*`, IAM/consent, `tickets:decide`, direct merges). |
| G4 Strict customer-hub scope hygiene | Hub Pulse Admin defaults to a narrower **Config & repos only** read-only preset (`fleet:read`, `diagnostics:read`, `releases:read`, `repos:read` — omitting `requests:read`), with **Standard read-only** as a one-click option so deployments do not expose tenant request summaries unless explicitly selected. |
| G5 Fail-closed, flag-off, loop-proof | Both `observerTokens.enabled` and `observerTokens.handoffEnabled` default `false`. Exchange count per handoff (`maxExchanges: 2` default) and daily handoff count per token are hard-capped in Postgres (`assistant_rate`). |

## 2. Current state (verified)

| Area | Today | Source |
|---|---|---|
| Observer token auth and scopes | `kind = 'observer'`, `role = 'hub-observer'`, prefix `axo_...`, SHA-256 hashed in `tokens` table, TTL 1–90d (default 30d). Default scopes: `fleet:read`, `tenants:read`, `diagnostics:read`, `audit:read`, `releases:read`, `requests:read`, `repos:read`, `llmproxy:read`, `foundry:read`. Opt-in scopes: `observer:logs`, `secrets:read-meta`. | `brightwire-ai/axle:services/control-api/src/scopes.js`; `brightwire-ai/axle:services/control-api/src/tokens.js` |
| Observer route gate | `requireObserverRoute` refuses all non-`GET` methods and any path outside `OBSERVER_ALLOWED_ROUTES` (`403`). Feature flag `observerTokens.enabled` defaults `false` (`OBSERVER_TOKENS_ENABLED`). | `brightwire-ai/axle:services/control-api/src/app.js`; `brightwire-ai/axle:charts/axle-hub/values.yaml` |
| MCP edge verification | `createObserverTokenVerifier` calls `GET /api/observer-tokens/self` online on every request (instant revocation and expiry). `selectAllowed` filters `tools/list` and tool execution to explicit-scope `GET`/`EDGE` reads. | `brightwire-ai/axle:services/mcp-axle/src/exchange.js`; `brightwire-ai/axle:services/mcp-axle/src/allowed-tools.js` |
| Hub Pulse Admin UI | `ObserverTokensTile` renders in Hub Admin (`HubAdminPage`) only; currently sends all `OBSERVER_DEFAULT_SCOPES` plus optional checkboxes for `observer:logs` and `secrets:read-meta`. | `brightwire-ai/axle:services/pulse/components/hub/observer-tokens-tile.tsx`; `brightwire-ai/axle:services/pulse/lib/hub/observer-tokens.ts` |
| IDs-only HAA wake queue | `issue-watch.js` enqueues IDs-only `axle.work.v1` rows on `mention_queue` (`rule: 'ISSUE_FOLLOW'`, `text: ''`, `caps: { ...ids }`), claimed by `tools/axle-assistant` pollers on Mattermost, Teams, or Open WebUI hubs (`assistantQueue.enabled`). | `brightwire-ai/axle:services/control-api/src/issue-watch.js`; `brightwire-ai/axle:services/control-api/src/schema.sql` |
| Durable rate limiting | `assistant_rate` table tracks `(scope, key, window_start, count)` in Postgres across restarts. | `brightwire-ai/axle:services/control-api/src/schema.sql` |
| Restricted assistant session | AX2 contract (`assistant-session-contract.js`) defines row-scoped Ed25519 JWTs with `ASSISTANT_RESTRICTED_SCOPES` for lower-privilege assistant turns. | `brightwire-ai/axle:services/control-api/src/assistant-session-contract.js` |
| Spoke remote MCP client | Spoke gateways support `streamable-http` MCP server entries via `gateway.baseConfigOverrides` with bearer tokens injected from Secret Manager (`secrets.extra`) and host-pinned `egress.allowlist`. | `brightwire-ai/axle:charts/axle-spoke/values.yaml` |

## 3. P0 preliminary research

### 3.1 Questions this PRD depends on

| # | Question | Answer (with source) | Status |
|---|---|---|---|
| Q1 | Can an observer token be revoked immediately if a maintainer spoke or credential is compromised? | Yes. `mcp-axle` introspects `axo_...` online via `GET /api/observer-tokens/self` on every call; revoking in Hub Pulse or flipping `observerTokens.enabled: false` immediately returns 401/403 (`brightwire-ai/axle:services/mcp-axle/src/exchange.js`). | answered |
| Q2 | Does waking the target hub's HAA work on hubs without Mattermost (Teams / Open WebUI / no chat)? | Yes, once `assistantQueue.enabled: true` is set; `mention_queue.enqueueEvent` is door-neutral (`docs/prd/haa-chat-front-door-prd.md` F17). Hubs without `assistantQueue` fail closed (`503`) by default unless `observerTokens.handoffTarget` is explicitly set to `hub-agent`. | answered |
| Q3 | Can `OBSERVER_DEFAULT_SCOPES` already be narrowed per token at mint time? | Yes on Control API (`resolveObserverScopes` accepts any non-empty subset of `OBSERVER_ALLOWED_SCOPES`). Only Hub Pulse UI (`ObserverTokensTile`) hardcodes all 9 defaults today. | answered |
| Q4 | How does a remote spoke call another hub's `https://mcp.example.com/mcp` without leaking `axo_...` into git or prompts? | Store `axo_...` in Secret Manager (`tenant--<spoke>--OBSERVER_TOKEN_<TARGET>`), mount via `secrets.extra` into gateway env, wire `mcp.servers.<target>` (`streamable-http`, bearer header) in `gateway.baseConfigOverrides`, and allowlist only that exact host in `egress-allowlist.yaml`. | answered |
| Q5 | Does this require a new authentication protocol or GitHub App on customer hubs? | No. It reuses the existing `axo_...` observer token model from PR `#2122`. | answered |
| Q6 | What if a maintainer processes an untriaged external GitHub issue and also holds observer tokens? | Per `docs/maintainers/policy.md` (`fleet-read-isolation`), untriaged external issue processing must never read private fleet observer MCPs. Enforcement belongs both in the maintenance spoke's persona/skill policy (separate seat or explicit triage gate) and in the handoff contract (only accepted/triaged or hub-filed references). | answered |

### 3.2 What was read

- `brightwire-ai/axle#2122` — opt-in read-only observer MCP tokens design, routes, tests, and Hub Pulse UI.
- `brightwire-ai/axle:services/control-api/src/scopes.js` — `OBSERVER_ROLE`, `OBSERVER_DEFAULT_SCOPES`, `OBSERVER_OPT_IN_SCOPES`, `resolveObserverScopes`.
- `brightwire-ai/axle:services/control-api/src/tokens.js` — `validateObserverTokenInput`, SHA-256 hash storage, 1–90 day TTL.
- `brightwire-ai/axle:services/control-api/src/app.js` — `OBSERVER_ALLOWED_ROUTES`, `requireObserverRoute`.
- `brightwire-ai/axle:services/mcp-axle/src/exchange.js` and `allowed-tools.js` — online `/api/observer-tokens/self` verification and explicit-scope `GET`/`EDGE` gating.
- `brightwire-ai/axle:services/pulse/components/hub/observer-tokens-tile.tsx` and `lib/hub/observer-tokens.ts` — Hub Admin mint/list/revoke UI and client.
- `brightwire-ai/axle:services/control-api/src/issue-watch.js` and `schema.sql` — IDs-only `mention_queue` events (`ISSUE_FOLLOW`) and Postgres `assistant_rate` table.
- `brightwire-ai/axle:services/control-api/src/assistant-session-contract.js` — AX2 restricted assistant session scopes.
- `brightwire-ai/axle:charts/axle-hub/values.yaml` and `charts/axle-spoke/values.yaml` — `observerTokens.enabled` default-off flag and spoke `streamable-http` MCP server overrides.
- `brightwire-ai/axle:docs/maintainers/policy.md` — `fleet-read-isolation`, `untrusted-text`, and `public-text` invariants.

### 3.3 Exit

`plan_ok`. All three human design decisions (Section 10) were confirmed on 2026-12-15.

## 4. Users and scenarios

- **Hub Admin (deployment owner / operator):** Enables `observerTokens.enabled` (and optionally `observerTokens.handoffEnabled`) in fleet values. In Hub Pulse Admin, mints a labeled, time-boxed `axo_...` token with only the scopes needed (defaulting to **Config & repos only** + optional `observer:handoff`), monitors usage in audit logs, and revokes with one click. Reviews and approves only red/mutation draft PRs or escalations rather than shuttling context manually.
- **Certified Maintainer (on an isolated maintenance spoke):** Investigates a bug or prepares a release verification. Uses read-only observer MCP tools (`fleet_status`, `diagnostics_argocd`, `releases_list`, `repos_file`) to inspect live deployment state without waking the HAA. When live verification, private diagnostic context, or a draft fleet pin/action proposal is needed, calls `maintainer_handoff_create` with a structured packet and polls `maintainer_handoff_get` until the HAA replies.
- **Target Hub Admin Assistant (HAA) / Hub Agent:** Receives an IDs-only `MAINTAINER_HANDOFF` wake event (whether the responder runs on an operator VM or inside a dedicated per-deployment hub-admin spoke of a separate management hub). Calls `maintainer_handoff_get` (framed as untrusted data), verifies the claim locally, runs read-only checks or drafts a fleet PR / Planka card, and posts a redacted structured result via `maintainer_handoff_reply`.

## 5. Requirements

| # | Requirement | Priority | Acceptance |
|---|---|---|---|
| F1 | **Double opt-in feature gate:** Add `observerTokens.handoffEnabled` (default `false`, env `OBSERVER_HANDOFF_ENABLED`) to `charts/axle-hub/values.yaml` and `values.schema.json`. Handoff routes return `404`/`403` unless both `observerTokens.enabled` and `observerTokens.handoffEnabled` are `true`. | must | Chart render tests and Control API unit tests confirm default-off refusal even for tokens minted earlier. |
| F2 | **Configurable handoff target:** Add `observerTokens.handoffTarget` (`assistant` \| `hub-agent`, default `assistant`, env `OBSERVER_HANDOFF_TARGET`). When `assistant` is selected and `assistantQueue` is disabled on the hub, `POST /api/maintainer-handoffs` fails closed (`503`). When explicitly set to `hub-agent`, Control API wakes `hubSeats.triage` via bounded `run-turn` (same pattern as `issue-watch.js`). | must | Control API tests cover `assistant` (enabled and `503` fail-closed) and `hub-agent` target routing. |
| F3 | **Opt-in `observer:handoff` scope:** Add `observer:handoff` to `OBSERVER_OPT_IN_SCOPES` (off by default at mint time). Never included in `OBSERVER_DEFAULT_SCOPES`. Minting a token with `observer:handoff` is refused (`400`) when `OBSERVER_HANDOFF_ENABLED` is `false`. | must | `scopes.js` and `tokens.js` tests verify scope validation and flag coupling. |
| F4 | **Scope presets in Hub Pulse Admin:** Update `ObserverTokensTile` to default to **Config & repos only** (`fleet:read`, `diagnostics:read`, `releases:read`, `repos:read` — omitting `requests:read`), with **Standard read-only** (`OBSERVER_DEFAULT_SCOPES`) as a one-click option, plus opt-in checkboxes for `observer:logs`, `secrets:read-meta`, and (only when `handoffEnabled` is true) `observer:handoff`. | must | Pulse component and route tests verify default preset scopes and hiding `observer:handoff` when disabled. |
| F5 | **Typed handoff creation (`POST /api/maintainer-handoffs`):** Accepted for `observer` tokens carrying `observer:handoff` (and hub-admins for synthetic drills). Closed JSON schema: `kind` (`verify_build` \| `diagnostic_question` \| `fleet_action_proposal`), `summary` (1–2000 chars), optional `upstreamRef` (strict `owner/repo#N` or GitHub URL regex), optional `buildRef` (tag or `@sha256:...`), optional `checks` (array of up to 10 strings, <= 200 chars each), optional `idempotencyKey`. Unknown fields rejected (`400`). | must | Schema validation tests reject arbitrary keys, oversized bodies, invalid `kind`, and private-key-shaped bodies. |
| F6 | **Per-token isolation on reads (`GET /api/maintainer-handoffs/:id` and `GET /api/maintainer-handoffs`):** An `observer` token with `observer:handoff` can read only handoffs created by its own `tokenId`. Hub-admins and HAA responders can list and read all handoffs on the hub. | must | Isolation test proves Token B receives `404`/`403` on Token A's handoff ID. |
| F7 | **IDs-only wake on `assistantQueue`:** On creation (and allowed follow-up), Control API persists the `maintainer_handoffs` row and enqueues an IDs-only `axle.work.v1` event on `mention_queue` (`rule: 'MAINTAINER_HANDOFF'`, `kind: 'maintainer.handoff'`, `text: ''`, `caps: { handoffId, kind, observerLabel, upstreamRef, exchange }`). No summary or check text enters the wake payload or harness environment. | must | Queue unit test inspects emitted event and asserts zero summary/check text on the wire. |
| F8 | **HAA reply and terminal state (`POST /api/maintainer-handoffs/:id/reply`):** Callable by `hub-admin` human or authorized HAA responder (`assistant` / `hub-admin-assistant` persona). Accepts `{ status: 'replied' \| 'needs_human' \| 'declined', result: 'pass' \| 'fail' \| 'blocked' \| 'info', summary (<= 2000 chars), artifacts?: [{ kind: 'pr' \| 'card' \| 'issue', url }] }`. Runs `redact.js` before saving; refuses private-key-shaped replies. | must | Reply test verifies redaction, state transitions, and refusal of unauthorized callers (including `observer` tokens attempting self-reply). |
| F9 | **Bounded follow-up (`maxExchanges: 2` default):** Allow follow-up messages (`POST /api/maintainer-handoffs/:id/followup`) up to `OBSERVER_HANDOFF_MAX_EXCHANGES` (default `2`, configurable 1–3: initial handoff + 1 clarification), after which the handoff is terminal (`closed`) and further writes return `409`. | must | Loop-cap test confirms exchange `N+1` returns `409`. |
| F10 | **MCP tools on `mcp-axle`:** Expose `maintainer_handoff_create`, `maintainer_handoff_get`, `maintainer_handoff_list`, and `maintainer_handoff_followup` to `observer` principals holding `observer:handoff`, and expose `maintainer_handoff_get`, `maintainer_handoff_list`, and `maintainer_handoff_reply` to HAA / `hub-admin` principals. `maintainer_handoff_get` returns explicit `untrusted: true` and `publicSafe: false` framing metadata. | must | `services/mcp-axle/test/observer-tokens.test.js` covers advertisement and pre-upstream enforcement. |
| F11 | **HAA skill and responder support:** Add `docs/skills/hub-admin/maintainer-handoff/SKILL.md` and teach `tools/axle-assistant` to handle `kind: 'maintainer.handoff'` (claim, read via `maintainer_handoff_get`, act read/propose-only, reply via `maintainer_handoff_reply`, mark handled). | must | Poller unit test and skill eval fixture pass. |
| N1 | **Strict route allowlist preservation:** `requireObserverRoute` keeps its closed allowlist; `POST /api/maintainer-handoffs` and `POST /api/maintainer-handoffs/:id/followup` are admitted only when `OBSERVER_HANDOFF_ENABLED=true` and `hasScope(principal, 'observer:handoff')`. Every other non-`GET` route remains `403`. | must | Control API route-matrix test. |
| N2 | **Privilege downgrade on HAA turn:** A turn woken by `MAINTAINER_HANDOFF` runs under the restricted assistant posture (when AX2 row-scoped JWTs are enabled) and skill hard-limits: no `secrets:write-value`, no IAM/consent, no `tickets:decide`, no direct merge of red/yellow PRs, no arbitrary cluster commands. Mutations are draft PRs or Planka cards requiring normal human/governance approval. | must | Policy and AX2 scope tests. |
| N3 | **Durable rate limits:** Enforce per-token daily handoff cap (default `10`/UTC day) and per-hub hourly cap (default `20`/hour) in Postgres `assistant_rate` so restarts never reset counters. | must | Control API rate-limit test returns `429`. |
| N4 | **Redaction and metadata-only audit:** Run `redact.js` on all inbound and outbound handoff text. Audit events (`maintainer.handoff.created`, `maintainer.handoff.followup`, `maintainer.handoff.replied`) record IDs, `tokenId`, `label`, `kind`, byte counts, and redaction counts—never body text or tokens. | must | Audit inspection test. |
| N5 | **Retention:** Auto-purge handoff body text after `OBSERVER_HANDOFF_RETENTION_DAYS` (default `30` days), keeping metadata/audit rows intact. | must | Cleanup sweep test. |
| N6 | **Layering law:** Core code, charts, schemas, and docs name zero tenants, hostnames, or customer project IDs. | must | `bash ci/lint.sh layering` exits `0`. |
| X1 | out of scope: Direct hub-to-hub or spoke-to-spoke chat bridging | — | Violates ADR-001 / ADR-003. |
| X2 | out of scope: Autonomous execution of fleet mutations or merges on a maintainer handoff | — | Violates human-in-the-loop governance and creates prompt-injection escalation. |
| X3 | out of scope: Inbound webhooks into the maintainer spoke | — | Maintainers stay outbound-only (polling `GET /api/maintainer-handoffs/:id`). |
| X4 | out of scope: Allowing `observer` tokens to post directly to hub Mattermost, Teams, or Planka | — | HAA and Control API own human-visible hub notices. |
| X5 | out of scope: Granting observer tokens to untriaged external/community contributors | — | `docs/maintainers/policy.md` (`fleet-read-isolation`) restricts fleet visibility to organization-internal certified maintainers only. |

## 6. Decisions and alternatives

| Decision | Chosen | Alternatives rejected and why |
|---|---|---|
| Authentication | Extend PR `#2122` `axo_...` observer tokens with opt-in `observer:handoff` scope | Separate GitHub App JWT allowlist: requires managing App IDs in every hub's fleet values and loses Hub Pulse's one-click UI mint/TTL/revoke workflow. |
| Wake transport | Existing `mention_queue` (`assistantQueue`) with IDs-only `axle.work.v1` event (optional `hub-agent` fallback via chart knob) | Posting into Mattermost/Teams chat: fails on non-Mattermost hubs, leaks private diagnostics into chat, and risks chat mention loops. |
| Reply channel | Target-hub Postgres row polled by maintainer (`GET /api/maintainer-handoffs/:id`) | Webhook callback to maintainer spoke: requires exposing an inbound endpoint and managing callback secrets on every target hub. |
| Default Hub Pulse preset | **Config & repos only** (omits `requests:read`), with **Standard read-only** as a one-click option | All 9 scopes checked by default: needlessly exposes tenant request summaries on hubs that only want config, release, and repo visibility. |
| Exchange bound | `maxExchanges: 2` (initial handoff + 1 follow-up, configurable 1–3) | Unbounded thread: invites agent-to-agent ping-pong loops; strictly 1-shot makes simple clarifications awkward. |

## 7. Risks and guardrails

- **Prompt injection (public GitHub -> maintainer -> target HAA):** Mitigated by (a) closed typed schema without free-form instruction fields, (b) IDs-only wake envelope, (c) `untrusted: true` framing on `maintainer_handoff_get`, (d) restricted/propose-only HAA posture, and (e) maintainer-side rule never to query private observer MCPs while processing untriaged external GitHub issues (`docs/maintainers/policy.md#fleet-read-isolation`).
- **Private data leakage back to public GitHub:** Mitigated by `redact.js` on replies, explicit `publicSafe: false` warning field on replies (so maintainers never copy raw handoff replies into public issues), and isolated maintenance spoke boundaries.
- **Agent-to-agent ping-pong loops:** Mitigated by `maxExchanges` (default `2`), durable Postgres `assistant_rate` caps, and zero re-entry from hub chat.
- **Rollback:** Setting `observerTokens.handoffEnabled: false` immediately disables all handoff endpoints while preserving read-only observer tokens; setting `observerTokens.enabled: false` kills all `axo_...` tokens immediately.

## 8. Rollout and verification

1. **Phase 0 (Ready today, no code):** Enable `observerTokens.enabled: true` on an internal testbed hub, mint a read-only `axo_...` token in Hub Pulse Admin, and verify read-only diagnostics + repo inspection from an isolated maintenance spoke.
2. **Phase 1 (Schema + Control API):** Add `maintainer_handoffs` table, `observer:handoff` scope, `OBSERVER_HANDOFF_ENABLED` and `OBSERVER_HANDOFF_TARGET` flags, `assistant_rate` caps, redaction, and IDs-only `mention_queue` enqueue + unit tests.
3. **Phase 2 (`mcp-axle` + Hub Pulse UI):** Expose MCP tools for observer and HAA principals; add **Config & repos only** default preset + conditional `observer:handoff` opt-in checkbox in `ObserverTokensTile`.
4. **Phase 3 (HAA responder + skill):** Add `docs/skills/hub-admin/maintainer-handoff/SKILL.md` and `tools/axle-assistant` handling for `kind: 'maintainer.handoff'`.
5. **Phase 4 (Canary verification):** Run synthetic drill on the testbed hub: mint token -> read-only inspect -> `POST /api/maintainer-handoffs` (`verify_build`) -> HAA wakes via IDs-only event, verifies, replies -> maintainer polls reply -> confirm follow-up #2 succeeds and #3 returns `409` -> revoke token in Hub Pulse -> confirm immediate `401`.

**Merge class:** Phase 1 and Phase 2 touch identity, auth, and scope enforcement (`tier:red` / `merge-red-held`, Core Owner merge). Phase 3 and this PRD follow their normal path colours.

## 9. Cost estimate

| Kind | Estimate | Basis | Cap |
|---|---|---|---|
| Development (LLM spend, runner minutes, human hours) | USD 150 (4–5 coding runner units, ~1.5h human review) | Reuses `tokens`, `mention_queue`, `assistant_rate`, `redact.js`, and `ObserverTokensTile` | USD 225 |
| Run cost (monthly) | USD 0/month | No new pods, databases, or external services | USD 0/month |
| Cost avoided or removed | Eliminates manual operator copy-paste across managed hubs and avoids waking HAA for read-only status checks | Operational time saved per release/incident | — |

## 10. Open questions for a human

All blocking questions were resolved on 2026-12-15:

1. **Fallback when `assistantQueue` is disabled:** Add chart knob `observerTokens.handoffTarget: assistant | hub-agent`, defaulting to `assistant` and failing closed (`503`) if `assistantQueue` is off.
2. **Default exchange cap:** `maxExchanges: 2` (initial handoff + 1 clarification follow-up, then terminal `409`).
3. **Default Hub Pulse preset:** **Config & repos only** (excluding `requests:read`), with **Standard read-only** as a one-click option.

## 11. Sources

- `brightwire-ai/axle#2122` — `feat(mcp-axle,control-api,pulse): opt-in read-only observer MCP tokens`
- `brightwire-ai/axle#2263` — tracking issue for `observer:handoff` async handoff lane and scope presets
- `brightwire-ai/axle#2266` and `brightwire-ai/axle#2267` — companion hub-mediated cross-spoke handoff broker PRD (`docs/prd/hub-mediated-spoke-handoff-prd.md`)
- `brightwire-ai/axle:services/control-api/src/scopes.js` — observer scope lists and validator
- `brightwire-ai/axle:services/control-api/src/tokens.js` — observer token minting and TTL bounds
- `brightwire-ai/axle:services/control-api/src/app.js` — `OBSERVER_ALLOWED_ROUTES` and `requireObserverRoute`
- `brightwire-ai/axle:services/mcp-axle/src/exchange.js` — online `/api/observer-tokens/self` introspection
- `brightwire-ai/axle:services/mcp-axle/src/allowed-tools.js` — observer MCP tool allowlist
- `brightwire-ai/axle:services/pulse/components/hub/observer-tokens-tile.tsx` — Hub Pulse Admin observer token tile
- `brightwire-ai/axle:services/control-api/src/issue-watch.js` — IDs-only `mention_queue` wake pattern
- `brightwire-ai/axle:services/control-api/src/assistant-session-contract.js` — AX2 restricted assistant scopes
- `brightwire-ai/axle:docs/maintainers/policy.md` — `fleet-read-isolation`, `untrusted-text`, and `public-text`

## 12. Changelog

- 2026-12-15 — v0.1 approved draft with initial decisions recorded (`brightwire-ai/axle#2263`).
- 2026-12-15 — Cross-linked companion hub-mediated cross-spoke handoff broker (`brightwire-ai/axle#2266` / `#2267`) and clarified HAA responder hosting in dedicated management-hub spokes.
