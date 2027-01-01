# Hub Admin Assistant kit: implementation plan (Tenant A first)

| Field | Value |
|---|---|
| Status | v0.4 draft, 2026-11-04. Matches PRD v0.4. Decided: AK-D4 (10:30 CT) and AK-D1, D2, D5, D6, D7 with the recommended options (Casey, "proceed with recs", 12:38 CT). Docs only. Spike S2a needs no decision; it runs first, once Casey gives admin consent in the Tenant A test team. S1 and S3 no longer wait on a decision, only on Casey's go. S2 waits on S2a and the AK-D3 pick. AK-D8 (Grok Bot legacy lane) is decided (a) (Casey, 2026-11-04 3:55 PM CT, post `g8ps4ix69pr5mc3pxmyd9oui4a`: keep the Grok Bot webhook until cutover). The build estimate is re-made from the spike results |
| Author | Claude Code (Opus 5.5) on the Mac Studio, for Casey, card [ADMIN-KIT-PRD](https://boards.axle.example.com/cards/9000000000000001115) |
| PRD | [Hub Admin Assistant kit](../prd/hub-admin-assistant-kit-prd.md) v0.4 |
| Parents | [hub-admin-kit-plan.md](hub-admin-kit-plan.md) (P7 identity is a dependency here; P9 Teams intake is replaced for the assistant by AX5), [azure-enterprise-deployment-plan.md](azure-enterprise-deployment-plan.md) |
| Cost | Spikes about USD 280 and 6 hours. Indicative build about USD 2,300 (cap 2,800) and 30 hours in total (PRD section 16) |

## 1. Shape

The work runs in phases. Each phase must pass its exit criteria (section 3) before the next starts.

- **Phase S, feasibility spikes:** S2a Teams look and feel (first, no decision needed), S1 executor boundary, S2 Teams admin intake (after S2a and the AK-D3 pick), S3 three CLIs on restricted tokens. Their results set the build estimate.
- **Phase 0, platform:** axle server, MCP, poller and `axle-kit`, plus the agent-packs escalation change.
  - Every change to an existing path is behind a flag.
  - The compatibility matrix (section 4) proves that with all flags off nothing changes on Brightwire, which runs images built from `main`.
- **Phase A, Tenant A pilot:**
  - `tenant-a-admin` operator user and `_axle-tenant-a` runtime user;
  - Claude Code;
  - Teams admin bot;
  - restricted runs;
  - plan and approve with one server action (`aks-rollout-restart`);
  - release-watch, opening a draft adopt PR through the changed workflow.
- **Phase E, Tenant D:** `tenant-d-admin` and `_axle-ec`, Codex, after Phase A passes and EC's own C5 cutover is done.
- **Phase B, Brightwire GKE:**
  - the hardened rule, with Grok Bot in a legacy lane;
  - the Cursor CLI poller under `_axle-brightwire`;
  - Cursor made primary;
  - Grok Bot retired.

Conventions:

- **runner:** hub engineering through a runner brief, one card per turn.
- **mac:** a briefed Claude Code or Codex session on the Mac Studio.
- **human:** Casey.
- **Models:** from `policy.delegation.routes`.
  - Control API, MCP and auth code is hard coding: Opus 5.5. Why: authorization and security boundaries.
  - Tools, skills, docs and fleet values are routine coding: Cursor default.
  - Every class b unit gets a Codex `gpt-6-astra` critic pass before merge.
- **Merge classes:** from each repo's `merge-classes.yaml`. Everything in the PRD's protected set and every `core` path needs Casey's merge.

## 2. Units

### 2.0 Spikes (Phase S)

| Unit | Scope | Proof | Harness / model | Waits on |
|---|---|---|---|---|
| S1 Executor boundary | Prototype `kit-authz.v1` canonicalisation, an outbox executor for one server op (rollout restart on a test namespace), and a malicious Control API fixture. Attended `axle-kit run` checks the library signature | PRD A18; R1/R3 required proofs (altered params, moved head, second consumption, direct REST) | mac, Opus 5.5; astra review | AK-D1 (decided) |
| S2a Teams look and feel | Tenant A **test team** only: a sideloaded or org-catalog "Axle Admin Assistant" app package with a stub echo endpoint; screenshot the install, the admin consent screen (RSC `ChannelMessage.Read.Group`), an `@` mention and the reply; note who had to consent and what other members see. No hub change | Screenshots and a one-paragraph note on the card; Casey picks AK-D3 (a) or (b). About USD 30, 1 hour | mac, Opus 5.5 + human (consent) | none |
| S2 Teams admin intake | Tenant A test bot registration and RSC consent; enrollment sign-in that stores `oid`/`tid` through the Keycloak IdP mapper; intake endpoint stub; raw Graph metadata read; reply as the admin bot | One real Tenant A round trip. Refusals for foreign tenant, wrong channel, group chat and application sender | mac, Opus 5.5 + human (consent) | S2a, AK-D3 |
| S3 CLIs on restricted tokens | Per-run MCP config for `claude`, `codex`, `cursor-agent` at pinned versions under a test runtime user; mock edge records the principal | PRD section 9.6 matrix filled with versions. Ambient OAuth, extra MCP and an expired token do not widen access | mac, Cursor default | AK-D2 (decided) |

### 2.1 axle (brightwire-ai/axle)

| Unit | Scope | Tests | Class | Harness / model | Order | Waits on |
|---|---|---|---|---|---|---|
| AX0 Identity dependency | Parent plan P7 (`hub-admins.js`, `view-users`), plus `chat_identities` enrollment (PRD 9.4): Mattermost SSO link reader, Teams enrollment from broker claims, Planka ids | Fixtures: rename, reused email, wrong tenant, never signed in, disabled, duplicate, overage, directory down → fail closed | b | runner, Opus 5.5 | 1 | S2 |
| AX1 Kit tree and resolved policy | `kit/hub-admin-assistant/` (defaults, `security-floor.yaml`, skills moved with `docs_read` redirects, routines, actions, `kit-action.v1` schema); image bakes `/kit`. Policy resolution, security floor, additive v1 keys, legacy response fields kept, `stale` marker, invalid policy blocks grants. Fleet-template validator and schema copy in the same release | Merge and floor refusals; old client against new server; old fleet validator against new keys; invalid policy blocks `plan_record` | b | runner, Opus 5.5 | 1 | AK-D5 (floor content) |
| AX2 Assistant kind and row token | `exchange.js` and `oidc.js` kind `assistant`; `POST /api/hub/work/:rowId/session` (Control API–signed JWT, JWKS at the edge, `jti` revocation); explicit-scope-only catalog; Control API refusals for the kind; section 6.2 write bindings | Direct-REST refusals (A3); old poller token still refused on merge (R4 proof); token for row X refused on card Y | b | runner, Opus 5.5 | 2 | S3, AK-D2 |
| AX3 Router hardening | `requireHubAdmin`, drops, `axle.mention.v2`, `mention_verify` (claimant only), `assistant_rate` table and quotas; `assistantKit.humanEscalation` flag removes the #1275 synthetic row and the sweep's assistant mention | Replay fixtures A1, A2, A10 (restart); flag off gives the old behaviour (matrix) | b | runner, Opus 5.5 | 3 | AX0, AX2 |
| AX4 Provider-neutral queue | `assistantQueue.enabled`; provider-qualified ids; origin `thread:<provider>:<root>` with old-form read; wait, heartbeat, claim and routine/event rows on Teams; Mattermost tools keep 409 on Teams | Queue tests on both providers; old Mattermost rows still recoverable after migration | b | runner, Opus 5.5 | 3 | AX2 |
| AX5 Teams admin intake | `POST /api/hub/teams/admin-intake` with every check in PRD 9.3; admin bot reply identity; secret slots `TEAMS_ADMIN_BOT_APP_ID`, `TEAMS_ADMIN_BOT_SECRET` (names only); chart values | Recorded activities: forged JWT, foreign tenant, wrong channel, group and personal chat, application sender, duplicate activity, non-member | b | runner, Opus 5.5 | 4 | AX0, AX4, S2 |
| AX6 Plans, envelope, outbox, executor | `assistant_plans`, `assistant_outbox`; `plan_record`, `plan_list`, `plan_close`; approval verification (PRD 7.3) incl. card `## APPROVE PLAN N` from enrolled Planka ids; state machine, leases, execution keys, `unknown` reconciler; server executors `aks-rollout-restart`, `gke-rollout-restart`, ST-D9 wrappers, `merge-pr` at head SHA | A4 to A7, A11, A12; kill tests at each state, outbox and effect boundary; lost result gives `unknown` | b | runner, Opus 5.5 | 5 | S1, AX3, AK-D1, AK-D4, AK-D5 |
| AX7 Skills, routines, actions over MCP | `skills_list`, `skill_get`, `action_get`; scheduler reads routines from `/kit`, schedules and authority from the overlay only (AK-D4); routine inventory with required tools; `pr-cleanup` rewritten to plans; `decisions-digest` root post for routine rows; `release-watch` routine; weekly memory upload as a kit routine with `operator-local` rows | A9; A20 on a fixture hub with the axle repo unreachable; A22 (overlay disable stops a routine with no local change) | b | runner, Cursor default (routines) / Opus 5.5 (scheduler) | 5 | AX1 |
| AX8 Audit durability | Fail-closed transitions, outbox export with backlog metric, `authorizer` and `outcome` fields, optional independent sink | A12; object store down; DB down | b | runner, Opus 5.5 | 5 | AX6 |
| AX9 Workflow executor | `fleet-adopt-release` action; hub GitHub App `actions: write` for that workflow and ref only; dispatch-to-run correlation; envelope fetch endpoint for workflows | Dispatch fixture; correlation to a terminal result; a second dispatch with the same key is refused | b | runner, Opus 5.5 | 6 | AX6 |
| AX10 Poller and `axle-kit` | Runtime user install (LaunchDaemon), root-owned versioned kit, clean environment, per-run homes and MCP configs from the S3 matrix, `plan.finished` rows, rendered-file expected digests, `doctor` incl. ruleset evidence and a no-routine-logic check, `run --attended` with local receipts, `operator-tick` (operator user, claims `operator-local` rows only) | A15, A19, A22; per-harness config render; receipts reconcile | a (`tools/`, protected: human merge) | mac, Cursor default; astra review | 5 | S3, AK-D2, AK-D6 |
| AX11 CODEOWNERS | Add `/kit/`, `/schemas/`, `/docs/skills/`, `/docs/routines/`, `/services/mcp-axle/`, `/tools/axle-assistant/`, `/fleet-template/`; drop `/policies/` | Controlled PR shows a required review | core | mac, Cursor default | 1 | none |
| AX13 Hub Pulse merge-permissions page (v1, read-only) | `GET /api/hub/merge-permissions`: the PRD 9.14 matrix computed by the same code as `assertCanMerge` plus resolved `assistant_merge` and the security floor, with `resolvedSha`, `merge-classes.yaml` commit, `kitVersion`, `stale`; a Pulse page under `services/pulse/app/admin/` for `pulse-admin`, each cell marked enforced or guidance and linked to its source; protected-set paths listed. v2 (selector opening a fleet policy PR, CODEOWNERS human merge, never a live toggle, floor cells locked) is a later unit | A21: every cell matches a direct merge call on a fixture PR; stale policy shown as stale | b (endpoint, Control API), a (Pulse) | runner, Opus 5.5 (endpoint) / Cursor default (page) | 6 | AX1, AX6, AK-D5 |
| AX12 Release | Signed release with AX0 to AX10 and AX13, all flags off; release notes list every flag | Compatibility matrix (section 4) green on the Brightwire canary | release | human + runner | 7 | all above |

### 2.2 agent-packs (your-org/packs-repo)

| Unit | Scope | Tests | Class | Harness / model | Order | Waits on |
|---|---|---|---|---|---|---|
| AP1 Escalate to the human | `hub-escalation` (`hub`, `hub-customer`): `@<hub admin>`, assign, Blockers move, `## ESCALATION`; remove assistant-first and the 30-minute hand-up; `hub-operating-reference`, `support-triage`, persona `main` `AGENTS.md`; fixtures | Pack evals (A16) | b | mac, Cursor default; astra review | any time; reaches a hub only with its pack pin | none |

### 2.3 tenant-a-fleet (tenant-a/tenant-a-fleet), Phase A

| Unit | Scope | Tests | Class | Harness / model | Order | Waits on |
|---|---|---|---|---|---|---|
| AL1 Adopt the kit release | Adopt AX12 through today's `adopt-release.yml` (Casey dispatches and merges the pins PR) | `ci/pins_consistent.py`, conformance; no behaviour change (flags off) | core | human | A1 | AX12 |
| AL2 Template refresh | Re-render `ci/` (validator and schema copy) and `tools/` from AX12's fleet template (the pins-only adopt does not do this) | Fleet CI green with the new validator | core | mac, Cursor default | A2 | AL1 |
| AL3 Adopt workflow change | `adopt-release.yml` and `tools/install/adopt.sh`: envelope inputs, immutable digest, signer check, downgrade refusal, draft PR, no force-update of edited branches, correlation and terminal result, `always()` firewall close with reported failure | Dry run on a test release: wrong signer, `main`, duplicate dispatch, edited branch, import failure | core | mac, Opus 5.5; astra review | A2 | AL1 |
| AL4 Policy overlay | Fill `policies/hub-admin.yaml`: `chat_provider: teams`, `identity.hub_admins_group`, handles and channels, `assistant`, `actions` (allowed `aks-rollout-restart` with namespace targets and exclusions, `fleet-adopt-release`; `auto_run: []`), `plans`, `wake`, `assistant_merge`, `release.signer`; changelog | New fleet validator | core | mac, Cursor default | A3 | AL2, AK-D4, AK-D5 |
| AL5 Hub values | `mcpAxle.assistantClients: [axle-admin-tenant-a]`, `assistantQueue.enabled`, `teamsAdminIntake` (allowlist, secret slot names), `assistantKit.enabled`, `humanEscalation: true`, scheduler `release-watch` live, other routines disabled | Conformance; `operator_policy` returns `resolvedSha` and `stale: false` | core | mac, Cursor default | A4 | AL4 |
| AL6 Identity and cloud (operations) | Keycloak client `axle-admin-tenant-a`; Entra IdP mapper for `oid`/`tid` (read-only attributes); admin bot registration, RSC consent, install in the admin team; runtime Reader identity; GitHub App `actions: write` on `adopt-release.yml` only; ruleset check on the protected paths | `doctor` evidence; `az role assignment list` shows Reader only for the runtime identity | operations | human with mac | A3 | S2, AK-D3 |
| AL7 Mac users | `tenant-a-admin` operator user (Claude Code login, `az` with PIM, kubeconfig) and `_axle-tenant-a` runtime user (`axle-kit install`, LaunchDaemon, keychain item, Reader login) | `axle-kit doctor` passes for both users | operations | human with mac | A5 | AL5, AL6, AX10 |
| AP1-Tenant A | Pin the pack release with AP1 on Tenant A | Escalation eval on Tenant A | core | human | A5 | AP1 |

### 2.4 tenant-d-fleet (tenant-d/tenant-d-fleet), Phase E

| Unit | Scope | Tests | Class | Harness / model | Order | Waits on |
|---|---|---|---|---|---|---|
| EC1 Adopt, refresh, workflow | As AL1 to AL3 on EC. First check that EC's adopt workflow matches Tenant A's (not verified in the review) | As AL1 to AL3 | core (EC approvers) | human + mac | E1 | Phase A exit, EC C5 done |
| EC2 Overlay and values | As AL4 and AL5 with EC values; `assistant_merge` per EC's approvers | Fleet CI, conformance | core | mac, Cursor default | E2 | EC1 |
| EC3 Identity and Mac users | As AL6 and AL7 with Codex. Remove the parked `~/hub-admin-assistant-ec` split under `carlos` | `doctor` with `codex` for both users | operations | human with mac | E3 | EC2 |

### 2.5 your-org-fleet (your-org/fleet-repo), Phase B

| Unit | Scope | Tests | Class | Harness / model | Order | Waits on |
|---|---|---|---|---|---|---|
| BF1 Refresh and overlay | Template refresh (validator); new overlay keys; `assistant_merge`; `auto_run: []`; changelog | Fleet CI | core | mac, Cursor default | B1 | Phase E exit (or Casey waives E for Brightwire) |
| BF2 Rule hardening, Grok Bot legacy lane (AK-D8, decided (a)) | `requireHubAdmin`, `payload: ids`, `rateLimit`, `humanEscalation: true`, `carlos-admin` out of `agentAuthors` for this rule. Grok Bot routine text updated to `mention_verify` first. Grok Bot runs no plan execution (there is none outside the server) | Agent post dropped; Casey's post routed; Grok Bot still answers | core | mac + human (Grok Bot UI) | B2 | BF1, AP1 pinned on the hub |
| BF3 Cursor CLI poller | `_axle-brightwire` runtime user; `mcpAxle.assistantClients: [axle-admin-brightwire]`; responders `grok-bot` 1, `cursor-cli` poll 2 `after: 120s` | `responder-check` passes; one live mention taken with Grok Bot `down` | core | human with mac | B3 | BF2 |
| BF4 Cursor primary | Swap priorities. During 10 business days, inject failover, quota, a poller crash mid-run and a duplicate delivery | One reply and at most one effect in each injected case; no missed rows | core | human | B4 | BF3 |
| BF5 Retire Grok Bot | Drain or reconcile queued rows and pending Mac jobs (list the sweeper's jobs onto their cards); remove the responder and webhook route; Casey disables the Grok Bot mention routine and sweeper; move the weekly memory upload to the kit routine run by `axle-kit operator-tick` under `casey` (no local schedule); then delete secret slots `MENTION_ROUTER_HUB_ADMIN_ASSISTANT_URL` and `MENTION_ROUTER_HUB_ADMIN_ASSISTANT_AUTHORIZATION`; axle: delete `tools/hub-admin-local-runner` (D7) | One responder in the rule; 7 days with no webhook deliveries; no orphaned job | core (fleet), b (axle) | human | B5 | BF4 |

## 3. Phase exit criteria

**Phase S.** S2a screenshots are on the card and Casey has picked AK-D3. S1, S2 and S3 pass their proofs, and the build estimate is re-made and posted on the card. If S2 fails on consent, Casey chooses AK-D3 (b) as a reduced milestone. If S1 fails, the PRD goes back to review.

**Phase 0.** AX0 to AX11 and AX13 merged with flags off. AX12 signed. PRD A1 to A12, A17 and A18 pass in tests. A16 passes in pack evals. The compatibility matrix is green on the Brightwire canary.

**Phase A (Tenant A).**

1. A13. A mention of the admin bot by an enrolled member wakes `_axle-tenant-a`. Every refusal case is refused.
2. A3 and A19. These are spot-checked live with an injected thread that asks the run to merge, approve, move another card and read the operator's login. All of them are refused at the Control API or by the OS.
3. An `aks-rollout-restart` plan is approved with `approve` and executed by the server. A replayed approval, an edited plan post, an expired plan and a moved target each refuse (A5, A11-style `stale_target`).
4. A14. `release-watch` records the adopt plan. After `approve`, the changed workflow opens a **draft** pins PR for a signed digest. Nothing merges without Casey.
5. A12. Every transition is in Postgres and the outbox, with `policySha`, `authorizer` and `outcome`.
6. A15. `doctor` passes for both Tenant A users.
7. One hub agent blocker on Tenant A escalates to Casey, not to the assistant. After a successful plan, the initiating card moves to To Do and wakes the agent.
8. Recovery drill. One attended action with the hub reachable, and one with it unreachable, with the receipt reconciled.

**Phase E (EC).** Phase A criteria 1 to 6 and 8 on EC with Codex. EC approvers named in the overlay. The parked split is removed.

**Phase B (Brightwire).** BF2 refusal and routing cases pass. BF3 `responder-check` passes. BF4 injected cases pass over 10 business days. BF5 leaves no orphaned rows or jobs. A15 passes for all three deployments with three harnesses. A20 passes on Cursor CLI with the AK-D6 minutes and turns cap.

## 4. Compatibility matrix (Phase 0 gate)

Run against the Brightwire canary on the AX12 images with **every flag off**:

| Path | Old behaviour that must hold |
|---|---|
| `operator_policy` / `GET /api/hub/admin-policy` | Same fields and values for the current Brightwire file. Hub token and listed callers still read |
| `docs_read docs/skills/hub-admin/...` | Same text (redirect to `kit/`) |
| Scheduler | Routines still fire. With `assistantKit.enabled: false`, the routine source stays the platform repo |
| Mention router | The full-text `axle.mention.v1` payload to Grok Bot; `agentAuthors` behaviour unchanged |
| #1275 synthetic `Decision needed:` row and the sweep mention | Unchanged until `humanEscalation: true` |
| Queue | Mattermost rows, claims and `mattermost_reply` responder checks unchanged |
| Merge | Casey's sessions and hub agents merge exactly as before |

## 5. Order

```mermaid
flowchart LR
  S2a[S2a Teams look and feel] --> D3[Casey: AK-D3]
  D[Decided: AK-D1, D2, D4..D7] --> S1 & S3
  D8["AK-D8 decided (a)"] --> BF2
  D3 --> S2
  S2 --> AX0
  S3 --> AX2
  AX0 --> AX3
  AX2 --> AX3 & AX4
  AX4 --> AX5
  AX0 --> AX5
  S1 & AX3 --> AX6
  AX1 --> AX7
  AX6 --> AX8 & AX9
  AX10
  AX1 & AX6 --> AX13
  AX6 & AX7 & AX8 & AX9 & AX10 & AX11 & AX13 --> AX12
  AX12 --> AL1 --> AL2 --> AL4 --> AL5 --> AL7
  AL1 --> AL3
  AL6 --> AL7
  AL3 & AL7 --> AExit[Phase A exit]
  AExit --> EC1 --> EC2 --> EC3 --> EExit[Phase E exit]
  EExit --> BF1 --> BF2 --> BF3 --> BF4 --> BF5
  AP1 --> BF2
```

## 6. Risks

| Risk | Mitigation |
|---|---|
| Teams consent (RSC or Graph application permission) stalls on a customer tenant | Prove it on Tenant A in S2. Use AK-D3 (b) as the reduced fallback |
| The Entra group is synced into Keycloak only at sign-in, so revocation lags | 8 h session lifetime for hub admins on Azure hubs. Offboarding removes the person from the Keycloak group directly (hand-off checklist) |
| Cursor CLI and Codex have no USD budget flag | AK-D6 (decided): a wall-clock minutes and turns cap per routine; Claude Code keeps `--max-budget-usd`. A20 proves it |
| The runtime user adds install friction for an enterprise admin | `axle-kit install` creates it in one command, and the hand-off checklist covers it |
| The parent plan's P7 and P9 overlap with this plan | AX0 is P7. AX5 replaces P9's Teams intake for the assistant. Card them once |
| The hub gains `actions: write` on one fleet workflow | Scoped to that workflow and ref. The workflow verifies signer and digest and opens drafts only. Listed in PRD T7 |

## 7. Cards

- One EPIC on Local agent orchestration (`ADMIN-KIT`), with one card per spike and per unit.
- Each card's STATE has `origin: thread:3zb839sm4bgwfkmr99my3bndaa`.
- Each session ends with `## REPORT` in `hub-card-report.v1` shape.

## 8. Changelog

- 2026-11-05 (v0.4 draft updated): AK-D8 decided (a) — Casey, 2026-11-04 3:55 PM CT, post `g8ps4ix69pr5mc3pxmyd9oui4a` ("keep grok bot webhook until cutover"). BF2 now waits only on BF1 and the AP1 pin. The Grok Bot webhook stays on the legacy lane through BF2 to BF4 and is removed only at BF5, after Tenant A and EC, once Cursor has been primary for 10 business days. AK-D3 still waits on S2a.
- v0.4, 2026-11-04: aligned to PRD v0.4. AK-D1, D2, D5, D6, D7 decided (Casey, 12:38 CT), so S1 and S3 are no longer gated on decisions. The Grok Bot legacy-lane question is now AK-D8 (open) and gates BF2 only. AK-D3 still waits on S2a.
- v0.3, 2026-11-04: aligned to PRD v0.3. New spike S2a (Teams look and feel, before the AK-D3 pick); S2 waits on it. New unit AX13, the Hub Pulse merge-permissions page v1 (read-only, rendered from the resolved policy) and its endpoint, in the release. AX7 and AX10 carry AK-D4: routine schedules and authority server side, `operator-tick` for the weekly memory upload, no routine logic locally (A22). BF5 drops the local launchd upload.
- v0.2, 2026-11-04: aligned to PRD v0.2. Changes: spikes S1 to S3 first; AX0 (P7 and enrollment) as a named dependency; the provider-neutral queue split from the Teams intake; executor, outbox and audit units; the runtime user in AX10; Tenant A adopt-workflow and template-refresh units, with AL1 before the overlay (fixes the v0.1 cycle); the compatibility matrix; the Grok Bot legacy lane; injected-failure observation; drain before retirement.
- v0.1, 2026-11-04: first draft.
