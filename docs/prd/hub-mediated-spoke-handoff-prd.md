# Hub-mediated cross-spoke async handoff broker: product requirements

<!--
Template: docs/templates/prd-template.md. A PRD says what and why; the implementation plan
(docs/templates/plan-template.md) says how. Every factual claim about the current state carries
a source. Planned things are labelled planned. No secret values, hostnames, addresses, bucket
or project names, digests, or tenant business content.
-->

| Field | Value |
|---|---|
| Status | draft v0.1 (P0 research complete against `main`; tracking issue `brightwire-ai/axle#2266`) |
| Author | Antigravity, for Hub Admin / Core Owner |
| Critic | Pending independent cross-model review |
| Plan | `docs/plan/hub-mediated-spoke-handoff-plan.md` (planned, after PRD merge) |
| Parent | `ADR-003` (hub-spoke contract); `ADR-008` (Control API tickets vs Planka mirror); `docs/prd/observer-mcp-handoff-prd.md` (`brightwire-ai/axle#2263`); `docs/maintainers/policy.md` (`fleet-read-isolation`) |
| Date | 2026-12-15 |
| Cost estimate | dev: USD 160 (cap USD 240), <2h human review · run: USD 0/month (section 9) |

## 1. Problem and goals

In a multi-deployment Axle operating topology, a central **management hub** can host specialized internal spokes in place of local operator VMs:
- An isolated **platform maintenance spoke** connected only to the platform repository on GitHub and to the management hub.
- One dedicated **hub-admin spoke per managed deployment**, each holding outbound-only credentials and egress solely for the single downstream Axle hub it administers.

Per `ADR-003`, spokes never communicate directly (`spoke <-> spoke` is forbidden). That separation is desirable: the platform maintenance spoke should never hold downstream customer hub credentials or network egress to customer hubs, and two per-deployment hub-admin spokes must never see each other's data. However, when the maintenance spoke needs a per-deployment hub-admin spoke to verify a fix, report redacted deployment status, or draft a fleet release pin, there is currently no governed hub-mediated spoke-to-spoke handoff path. Today an operator must manually copy and paste context between spokes.

Meanwhile, `brightwire-ai/axle#2263` (`observer:handoff`) solves **cross-hub** handoffs via external `axo_...` observer tokens—essential for self-hosted deployments that have no hub-admin spoke in a management hub. Inside a management hub, the hub's own **Control API** should act as the enforced security broker between explicitly allowlisted spoke pairs, with an optional read-only Planka mirror for single-pane operator visibility (`ADR-008`).

| Goal | Evidence of success |
|---|---|
| G1 Hub Control API as the enforced security layer | All cross-spoke handoffs flow `source spoke -> Hub Control API -> target spoke`. Unlisted spoke pairs return `403`. Peer hub-admin spokes can never message or read each other's rows. |
| G2 Zero downstream credentials on the maintenance spoke | The maintenance spoke only talks to GitHub and its own management hub's Control API; downstream hub credentials and egress stay strictly inside each per-deployment hub-admin spoke. |
| G3 Prompt-injection and leakage firewall | Closed typed schema (`verify_build`, `diagnostic_question`, `fleet_action_proposal`), `redact.js` inbound and outbound, IDs-only `run-turn` wakes (no body text in directives or logs), `untrusted: true` and `publicSafe: false` framing, and no autonomous red/mutation execution. |
| G4 Optional single-pane operator visibility | When `spokeHandoffs.plankaMirror.enabled` is `true`, the hub mirrors handoff metadata (ID, source/target slug, kind, status) to a hub Planka board. Control API remains the sole system of record; Planka comments never execute actions or bypass ACLs. |
| G5 Fail-closed, flag-off, loop-proof | `spokeHandoffs.enabled` defaults `false`. Exchange count per handoff (`maxExchanges: 2` default) and per-source / per-hub quotas are durably enforced in Postgres (`assistant_rate`). |

## 2. Current state (verified)

| Area | Today | Source |
|---|---|---|
| Hub-spoke communication invariant | Spokes talk only to their hub's Control API (`hub -> spoke -> hub`); `spoke <-> spoke` is forbidden. | `brightwire-ai/axle:docs/adr/ADR-003-hub-spoke-contract.md` |
| Spoke-to-hub requests and blocker callbacks | Spokes authenticate with slug-bound `axt_<slug>_...` tokens and file `support` requests (`POST /api/tenants/:slug/requests`) with `blockerLoop` callbacks resuming the blocked spoke session when resolved. | `brightwire-ai/axle:services/control-api/src/requests.js`; `brightwire-ai/axle:docs/guides/agent-escalation.md` |
| Bounded spoke wakes | Control API dispatches bounded `run-turn` directives to a spoke's sidecar/gateway with ticket correlation and in-flight deduplication. | `brightwire-ai/axle:services/control-api/src/directives.js`; `brightwire-ai/axle:services/control-api/src/issue-watch.js` |
| Control API vs Planka boundary | Control API is the system of record for requests; hub Planka mirrors them for human visibility (`ADR-008`). | `brightwire-ai/axle:docs/adr/ADR-008-hub-ticket-escalation.md` |
| Redaction and durable rate limits | `redact.js` scrubs secret-shaped strings and refuses private keys; `assistant_rate` stores durable rate windows in Postgres. | `brightwire-ai/axle:services/control-api/src/redact.js`; `brightwire-ai/axle:services/control-api/src/schema.sql` |
| Cross-hub external observer path | PR `#2122` (`axo_...` read-only observer MCP tokens) and `#2263` (`observer:handoff`) cover external cross-hub access (including opt-in self-hosted deployments). | `brightwire-ai/axle#2122`; `brightwire-ai/axle#2263`; `brightwire-ai/axle:docs/prd/observer-mcp-handoff-prd.md` |

## 3. P0 preliminary research

### 3.1 Questions this PRD depends on

| # | Question | Answer (with source) | Status |
|---|---|---|---|
| Q1 | Does this require new spoke credentials? | No. Spokes already authenticate to their hub's Control API with slug-bound `axt_<slug>_...` tokens (`services/control-api/src/tokens.js`). | answered |
| Q2 | Why not use a shared Planka board as the message bus directly? | Planka does not enforce directed spoke-pair ACLs, closed schemas, secret redaction, `maxExchanges` caps, or IDs-only untrusted-data wakes. Control API enforces the security contract; Planka is an optional metadata-only mirror (`ADR-008`). | answered |
| Q3 | How does this interact with `#2263` (`observer:handoff`)? | They are complementary planes: this PRD mediates internal **intra-hub** collaboration between peer spokes inside a management hub (zero downstream credentials on the maintenance spoke), while `#2263` handles **cross-hub** external observer tokens (essential for self-hosted deployments with no management-hub admin spoke, and for direct read-only inspection). Both share the same typed handoff schema (`verify_build`, `diagnostic_question`, `fleet_action_proposal`) and safety invariants. | answered |
| Q4 | How is a target spoke woken without leaking untrusted text into directives or logs? | Control API creates a bounded `run-turn` directive on `targetSlug` carrying only metadata (`handoffId`, `sourceSlug`, `kind`, `upstreamRef`, `exchange`)—the same zero-text-on-wire pattern as `issue-watch.js`. The target spoke fetches the payload through a governed `spoke_handoff_get` call. | answered |
| Q5 | How are peer hub-admin spokes isolated from each other? | `spokeHandoffs.routes` is a directed allowlist (e.g., `from: maint-spoke, to: [hub-admin-a, hub-admin-b]`). Because neither `hub-admin-a` nor `hub-admin-b` is listed as a sender to the other, Control API refuses peer sends (`403`) and row reads (`404`/`403`) where `slug` is neither `sourceSlug` nor `targetSlug`. | answered |

### 3.2 What was read

- `brightwire-ai/axle:docs/adr/ADR-003-hub-spoke-contract.md` — hub-mediated invariant, no direct spoke-to-spoke traffic.
- `brightwire-ai/axle:docs/adr/ADR-008-hub-ticket-escalation.md` — Control API as system of record, Planka as mirror.
- `brightwire-ai/axle:docs/guides/agent-escalation.md` — spoke `support` requests and `blockerLoop` resume pattern.
- `brightwire-ai/axle:services/control-api/src/issue-watch.js` — IDs-only `run-turn` wake and in-flight deduplication.
- `brightwire-ai/axle:services/control-api/src/tokens.js` and `redact.js` — slug-bound `axt_` tokens and redaction.
- `brightwire-ai/axle:docs/prd/observer-mcp-handoff-prd.md` (`#2263`) — shared typed handoff envelope and cross-hub companion plane.

### 3.3 Exit

`plan_ok`. Ready for Core Owner review and implementation planning.

## 4. Users and scenarios

- **Management Hub Admin (operator):** Configures `spokeHandoffs.enabled: true` and an explicit directed `spokeHandoffs.routes` allowlist in the management hub's fleet values. Optionally enables `spokeHandoffs.plankaMirror` for a single-pane board showing active handoffs across all managed deployments.
- **Platform Maintenance Spoke (source spoke):** Connected only to GitHub and its management hub. Submits a typed handoff targeting a specific managed deployment's hub-admin spoke (e.g., `verify_build` for a release digest or `diagnostic_question` about a redacted failure) and receives the redacted structured outcome without holding any downstream deployment credentials.
- **Per-Deployment Hub-Admin Spoke (target spoke):** Receives an IDs-only `run-turn` wake from the management hub, reads the handoff as untrusted evidence via `spoke_handoff_get`, inspects or drafts a fleet PR against its single managed deployment using its own isolated credentials, and posts a redacted reply via `spoke_handoff_reply`.

## 5. Requirements

| # | Requirement | Priority | Acceptance |
|---|---|---|---|
| F1 | **Opt-in feature flag (fail closed, off by default):** Add `spokeHandoffs.enabled: false` (`SPOKE_HANDOFFS_ENABLED`) to `charts/axle-hub/values.yaml` and `values.schema.json`. All handoff endpoints return `404`/`403` when disabled. | must | Chart render tests and Control API tests verify default-off refusal. |
| F2 | **Directed spoke-pair allowlist:** Add `spokeHandoffs.routes` (array of `{ from: <slug>, to: [<slug>, ...], targetPersona?: <persona> }`, default `[]`). `POST /api/tenants/:slug/handoffs` validates that `(slug, targetSlug)` is explicitly permitted and refuses all other pairs with `403`. | must | Route-matrix tests verify allowed pair succeeds and reverse/peer/unlisted pairs return `403`. |
| F3 | **Typed handoff creation (`POST /api/tenants/:slug/handoffs`):** Authenticated by the source spoke's existing `axt_<slug>_...` token (or hub-admin for drills). Closed JSON schema shared with `#2263`: `targetSlug`, `kind` (`verify_build` \| `diagnostic_question` \| `fleet_action_proposal`), `summary` (1–2000 chars), optional `upstreamRef` (strict `owner/repo#N` or GitHub URL regex), optional `buildRef`, optional `checks` (<= 10 strings, <= 200 chars each), optional `idempotencyKey`. Unknown fields rejected (`400`). | must | Validation tests reject arbitrary keys, oversized text, invalid `kind`, and private-key-shaped bodies. |
| F4 | **Strict per-spoke row isolation (`GET /api/tenants/:slug/handoffs` and `GET /api/tenants/:slug/handoffs/:id`):** A spoke token for `:slug` can read only rows where `source_slug = :slug OR target_slug = :slug`. Any third spoke receives `404`/`403`. Hub-admin can read all rows. | must | Isolation test proves Spoke C cannot list or fetch a handoff between Spoke A and Spoke B. |
| F5 | **IDs-only wake to target spoke:** On create (and allowed follow-up), Control API persists the `spoke_handoffs` row and dispatches a bounded `run-turn` directive to `targetSlug` (default persona `main`, overridable via route `targetPersona`) with metadata only (`handoffId`, `sourceSlug`, `kind`, `upstreamRef`, `exchange`) and in-flight deduplication. Zero summary or check text enters the directive payload. | must | Directive unit test asserts zero body/check text in the created directive params. |
| F6 | **Target reply (`POST /api/tenants/:slug/handoffs/:id/reply`):** Callable only when `:slug === row.target_slug` (or by hub-admin). Closed schema: `status` (`replied` \| `needs_human` \| `declined`), `result` (`pass` \| `fail` \| `blocked` \| `info`), `summary` (<= 2000 chars), optional `artifacts` (`[{ kind: 'pr' \| 'card' \| 'issue', url }]`). Runs `redact.js`; refuses private-key-shaped replies. | must | Reply tests confirm source spoke cannot self-reply (`403`), redaction runs, and reply updates row state. |
| F7 | **Source notification and polling:** On reply, Control API optionally notifies `sourceSlug` with an IDs-only `run-turn` callback (gated by `spokeHandoffs.notifySource`, default `true`, in-flight deduplicated); `sourceSlug` can always poll `GET /api/tenants/:slug/handoffs/:id`. | must | Callback test verifies IDs-only notification on reply and clean polling. |
| F8 | **Bounded follow-up (`maxExchanges: 2` default):** `POST /api/tenants/:slug/handoffs/:id/followup` is callable only by `sourceSlug`, up to `SPOKE_HANDOFFS_MAX_EXCHANGES` (default `2`, configurable 1–3), after which the handoff becomes terminal (`closed`) and further writes return `409`. | must | Loop-cap test confirms exchange `N+1` returns `409`. |
| F9 | **Untrusted-evidence & public-safe framing:** `GET /api/tenants/:slug/handoffs/:id` returns explicit metadata `{ untrusted: true, publicSafe: false }` so target spokes never treat handoff text as instructions and source maintenance spokes never paste raw private replies into public issues. | must | Response contract test verifies framing fields. |
| F10 | **Optional read-only Hub Planka mirror:** Add `spokeHandoffs.plankaMirror` (`enabled: false`, `boardId`, `listId`). When enabled, mirrors metadata only (`handoffId`, `sourceSlug -> targetSlug`, `kind`, `upstreamRef`, `status`, `result` — no raw secrets or customer business content) onto a hub card and moves it on terminal status. Planka comments never trigger wakes or modify handoff state. | should | Mirror unit test confirms no body secret leak and default-off behavior. |
| N1 | **Durable rate limits:** Enforce per-source daily cap (default `20`/UTC day) and per-hub hourly cap (default `30`/hour) in Postgres `assistant_rate` so restarts never reset counters. | must | Rate-limit test returns `429`. |
| N2 | **Redaction and metadata-only audit:** Run `redact.js` on all inbound and outbound text. Audit events (`spoke.handoff.created`, `spoke.handoff.followup`, `spoke.handoff.replied`, `spoke.handoff.denied`) store IDs, slugs, `kind`, byte counts, and redaction counts—never body text. | must | Audit inspection test. |
| N3 | **Retention:** Auto-purge handoff body text after `SPOKE_HANDOFFS_RETENTION_DAYS` (default `30` days), preserving metadata/audit rows. | must | Sweep cleanup test. |
| N4 | **Target spoke privilege boundary:** Target hub-admin spokes treat handoff text as untrusted evidence (`docs/maintainers/policy.md#untrusted-text`); downstream mutations remain gated by normal fleet PR review and human approvals—never auto-executing red/IAM/secret actions from a handoff. | must | Spoke skill doc and eval fixture. |
| N5 | **Layering law:** Core code, charts, schemas, and docs name zero tenants, hostnames, or customer project IDs. | must | `bash ci/lint.sh layering` exits `0`. |
| X1 | out of scope: Direct spoke-to-spoke network or chat paths | — | Violates ADR-003. |
| X2 | out of scope: Using Planka comments as an executable command bus | — | Violates ADR-008 and bypasses Control API ACLs/redaction. |
| X3 | out of scope: Cross-hub external authentication (`axo_...` tokens) | — | Owned by `brightwire-ai/axle#2122` and `#2263`. |
| X4 | out of scope: Bypassing downstream deployment governance or red-path human approvals | — | Violates governance policy. |

## 6. Decisions and alternatives

| Decision | Chosen | Alternatives rejected and why |
|---|---|---|
| Security broker | Management hub Control API (`spokeHandoffs`) with directed `(from, to)` allowlist | Shared Planka board as the message bus: no per-spoke row ACLs, no closed schema, no `redact.js`, no durable exchange/rate caps. |
| Spoke auth | Existing slug-bound `axt_<slug>_...` spoke tokens | Minting new per-pair tokens: unnecessary credential sprawl when Control API already verifies spoke slug identity. |
| Shared envelope | Same typed `kind` enum and field bounds as `#2263` (`observer:handoff`) | Inventing a second incompatible schema: keeping one handoff contract simplifies maintainer skills across both intra-hub and cross-hub paths. |
| Planka integration | Optional read-only metadata mirror (`plankaMirror.enabled: false` default) | Requiring Planka for handoffs to work: breaks headless hubs and mixes visibility with authorization. |

## 7. Risks and guardrails

- **Prompt injection (public GitHub -> maintenance spoke -> hub-admin spoke -> downstream hub):** Mitigated by (a) closed typed schema, (b) IDs-only `run-turn` wake, (c) `untrusted: true` framing, (d) propose/verify-only posture on the hub-admin spoke (red/IAM/secret changes remain human-gated), and (e) maintenance-spoke policy never to trigger private hub handoffs while processing untriaged external GitHub issues (`docs/maintainers/policy.md#fleet-read-isolation`).
- **Cross-customer leakage inside the management hub:** Mitigated by (a) explicit directed allowlist denying `hub-admin-A <-> hub-admin-B`, (b) strict `source_slug` / `target_slug` SQL row scoping, (c) `redact.js` scrubbing, and (d) operational-only reply rules (no customer documents, emails, or chat dumps).
- **Private-to-public leakage:** Mitigated by `publicSafe: false` framing and maintenance-spoke scrubbing before commenting on public issues.
- **Agent-to-agent loops:** Mitigated by `maxExchanges: 2`, durable Postgres `assistant_rate` caps, and in-flight directive deduplication.
- **Rollback:** Setting `spokeHandoffs.enabled: false` immediately refuses all handoff routes (`404`/`403`) with zero impact on existing spoke `support` requests or hub directives.

## 8. Rollout and verification

1. **Phase 1 (Schema + Control API):** Add `spoke_handoffs` table, `spokeHandoffs` chart values/schema, directed allowlist enforcement, `redact.js` + `assistant_rate` guards, IDs-only `run-turn` wakes, and unit tests.
2. **Phase 2 (Spoke tools & skills):** Expose governed `spoke_handoff_create`, `spoke_handoff_get`, `spoke_handoff_list`, `spoke_handoff_reply`, and `spoke_handoff_followup` endpoints/helpers and add spoke handoff skill docs with untrusted-evidence guardrails.
3. **Phase 3 (Optional Hub Planka mirror):** Add `spokeHandoffs.plankaMirror` metadata-only card mirroring + tests.
4. **Phase 4 (Canary verification):** On a management hub with a maintenance spoke and two test hub-admin spokes: verify allowed `maint -> hub-admin-A` round trip, verify `hub-admin-A -> hub-admin-B` returns `403`, verify `hub-admin-B` cannot read `hub-admin-A`’s handoff (`404`/`403`), verify exchange #3 returns `409`, and verify flag-off returns `404`/`403`.

**Merge class:** Phase 1 touches Control API auth/ACL/directive enforcement (`tier:red` / `merge-red-held`, Core Owner merge). This PRD is docs-only (`tier:green`).

## 9. Cost estimate

| Kind | Estimate | Basis | Cap |
|---|---|---|---|
| Development (LLM spend, runner minutes, human hours) | USD 160 (4–5 coding runner units, ~1.5h human review) | Reuses `requests`/`directives` `run-turn` plumbing, `redact.js`, `assistant_rate`, and existing Planka client | USD 240 |
| Run cost (monthly) | USD 0/month | No new pods, databases, or external services | USD 0/month |
| Cost avoided or removed | Eliminates local operator VMs and manual copy-paste across managed deployments while preserving strict spoke isolation | Operational time and VM maintenance saved | — |

## 10. Open questions for a human

1. **Hub Planka mirror default:** Keep `spokeHandoffs.plankaMirror.enabled: false` by default and opt in on the management hub when a dedicated operations board exists? *(Recommended: yes.)*
2. **Source wake on reply (`notifySource`):** Default to `true` (Hub Control API automatically wakes the source maintenance spoke with an IDs-only `run-turn` when the target hub-admin spoke replies, mirroring `blockerLoop`) or polling-only? *(Recommended: `true` with in-flight deduplication and polling fallback.)*

## 11. Sources

- `brightwire-ai/axle#2266` — tracking issue for hub-mediated cross-spoke handoff broker
- `brightwire-ai/axle#2263` and `docs/prd/observer-mcp-handoff-prd.md` — companion cross-hub `observer:handoff` PRD
- `brightwire-ai/axle#2122` — opt-in read-only observer MCP tokens
- `brightwire-ai/axle:docs/adr/ADR-003-hub-spoke-contract.md` — hub-spoke isolation invariant
- `brightwire-ai/axle:docs/adr/ADR-008-hub-ticket-escalation.md` — Control API system of record vs Planka mirror
- `brightwire-ai/axle:docs/guides/agent-escalation.md` — spoke `support` request and `blockerLoop` pattern
- `brightwire-ai/axle:services/control-api/src/issue-watch.js` — IDs-only wake pattern
- `brightwire-ai/axle:docs/maintainers/policy.md` — `fleet-read-isolation`, `untrusted-text`, and `public-text`

## 12. Changelog

- 2026-12-15 — v0.1 draft PRD (`brightwire-ai/axle#2266`).
