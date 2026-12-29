# Maintainer coordination, Software Factory & multi-subscription consolidation plan

| Field | Value |
|---|---|
| Status | Draft for owner review |
| Date | 2026-12-18 |
| Author | Antigravity coding-agent session (`agent/antigravity/maintainer-coordination-plan`) |
| Related issues | `#2160`, `#2165`, `#2288`, `#2323`, `#2325`, `#2329`, `#2354`, `#2358`, `#2377`, `#2378`, `#2401`, `#2408`, `#2412`, `#2416`, `#2417` |
| Related PRs | `#1717`, `#1718`, `#1722`, `#1730`, `#1732`, `#1841`, `#1844`, `#1923`, `#2162`, `#2356`, `#2375`, `#2381`, `#2384`, `#2387`, `#2411` |
| Supersedes / reconciles | Consolidates the parallel coordination threads in `#1717`, `#2377`, `#2401`, `#2329`, `#2323`, and `#2325` into one execution sequence |

---

## 1. Problem & Goal

Maintainer coordination, Software Factory execution, and external-subscription runner work are currently split across multiple documents, open issues, and draft pull requests:

- [Fleet roles](../maintainers/roles.md) places primary maintenance on the **Axle maintenance spoke agents**, while [MAINTAINER.md](../../MAINTAINER.md) still calls `axle-maintainer` (a cloud Grok Bot) the chief of staff, and [Grok Bot profile](../maintainers/agents/grok-bot/profile.yaml) restricts Grok Bot to the read-only `independent-auditor` lane (denying triage).
- [Antigravity profile](../maintainers/agents/antigravity/profile.yaml) covers only the `coding-agent` lane (`agent/antigravity/*`), while [current policy](../maintainers/policy.md#route-work) still routes mechanical work to Gemini and harder work to Cursor, with no consolidated model for external AI subscriptions outside OpenClaw Gateway.
- [Policy](../maintainers/policy.md#fleet-read-isolation) and [Roles](../maintainers/roles.md) separate internal/testbed read access from external reviewers, and human review gates still stall routine work even where Software Factory deterministic checks and cross-model verification can validate changes automatically.

This plan defines:
1. A **cost-only human gate** automation model (removing routine human review bottlenecks while protecting token and cloud spend);
2. Clean separation between **coordination (`axle-maint`)**, **authoring (Software Factory & external harnesses)**, **SF-P3 independent review**, **external audit (`grok-bot`)**, **testbed verification**, and **opt-in partner telemetry**;
3. The proposed **highest-and-best token routing strategy** for external AI subscriptions outside OpenClaw;
4. Concrete **verification & rollout criteria** and a **phased consolidation roadmap**.

---

## 2. Target Architecture & Cross-Role Topology

```mermaid
flowchart TD
  Owner["Core Owners (Human: Cost Impacts, Policy & Releases)"]
  Trusted["Trusted Maintainers (External Fork Gate / Sandbox Auth)"]
  OSS["External OSS Collaborators & Token Donors (Fork PRs / Advisory Review)"]
  Auditor["Independent Auditor (External Read-Only, Advisory Only - Grok Bot)"]

  subgraph MaintSpoke["Axle Maintenance Spoke (OpenClaw + Planka + Software Factory)"]
    CoS["Tier 0: main (Chief of Staff Coordinator)"]
    Eng["Tier 1: engineering (Card Briefs & Runner Dispatch)"]
    Rev["Tier 1: reviewer (Different Model Family - critical-review)"]
    Diag["Tier 1: Diagnostics Specialist (Internal Testbed MCP)"]
    PartnerRead["Tier 1: Partner Telemetry Reader (Telemetry-Only Allowlist)"]
    Prod["Tier 1: Product & dependency-steward"]
    Runners["Software Factory Runners (services/runner, card/*)"]
  end

  subgraph ExtSubs["Organization External-Subscription Runners & Peer Maintainers (Outside OpenClaw)"]
    AgyM["Antigravity / Claude Code / Codex / Cursor (axle-assistant failover)"]
  end

  subgraph SFRev["Platform-Only SF-P3 Independent Verifier (Zero Fleet Grants)"]
    IndRev["axle/independent-review (Resolved Model Family != Author)"]
  end

  subgraph GitHub["GitHub (Canonical Repository State)"]
    Issues["Issues, Labels, Sub-Issues & Projects v2"]
    PRs["Draft PRs -> CI + Check Runs + Merge Queue -> main"]
  end

  subgraph Hubs["Testbeds & Consenting Partner Hubs"]
    Testbed["Testbed Hub (Scoped Observer MCP)"]
    Partner["Opt-In Partner Hub (Revocable Telemetry-Only Endpoint)"]
  end

  Owner -->|"Cost-impact approvals, policy/workflow/auth holds, v* tags"| PRs
  Owner <-->|"awaiting:maintainer (cost/policy escalations only)"| CoS
  Trusted -->|"Triaged external fork approval & sandbox auth"| PRs
  OSS -->|"Fork draft PRs, DCO, advisory external triage/review"| GitHub
  Auditor -->|"Read-only audit -> owner & advisory maintainer: comments"| GitHub

  CoS -->|"sessions_send"| Eng
  CoS -->|"sessions_send"| Diag
  CoS -->|"sessions_send"| PartnerRead
  CoS -->|"sessions_send"| Prod
  Eng -->|"POST /runners (cardId + #2408 write-time lock)"| Runners
  Runners -->|"Forced-draft PRs (card/*)"| PRs
  PRs -->|"PR wake / diff review"| Rev
  PRs -->|"Read-only checkout diff check"| IndRev

  CoS <-->|"GitHub Issues/PRs + proposed #2323 bridge"| AgyM
  AgyM -->|"## Cross-review, agent/<tool>/* forced-draft PRs"| GitHub

  Diag <-->|"maintainer_handoff_* / spoke-handoff / testbed:verify"| Testbed
  PartnerRead -->|"Telemetry-only read (no repos, no handoffs, no testbed:verify)"| Partner
```

### Standing Invariants
1. **GitHub is canonical (`#2377`).** Issue briefs, acceptance criteria, `maintainer:<name>` claims, PR links, and closure evidence live on GitHub Issues/PRs. The maintenance spoke Planka board tracks multi-issue projects, Software Factory card execution (`card-state.v1`), and cost/human gates—never a duplicate issue tracker.
2. **Verify outside the authoring loop ([Software Factory for platform maintenance](../maintainers/software-factory-maintenance.md)).** No actor approves, cross-reviews, or merges work it authored **or dispatched** (covering `engineering` dispatching a card for a separate runner).
3. **Separate review authority from audit and diagnostics.**
   - **`independent-auditor` (`grok-bot`)** is strictly **read-only and advisory** (`profile.yaml` denies triage, dispatch, and merges); it holds no blocking SF-P3 merge authority.
   - **SF-P3 (`axle/independent-review`)** runs as a **platform-only, read-only verifier with zero fleet grants**, plus separate peer or required review. It compares **actual resolved model families** after inheritance/failover (`#2381`, `#2384`), blocks unknown or matching families, and invalidates prior review evidence whenever the PR head SHA changes.
4. **Separate partner telemetry from testbed actions.** Opt-in partner telemetry uses a **dedicated, revocable, default-off telemetry-only allowlist**—separate from the testbed [read tools](../maintainers/testbed-mcp-verification.md#2-what-a-general-maintainer-may-call). Telemetry consent alone **must not** grant `repos:*` reads, `maintainer_handoff_*` agent wakes, or `testbed:verify` execution.
5. **Untriaged external-issue firewall.** Sessions or sub-agents reading untriaged external issues or fork PRs must not read private fleet repositories, testbed diagnostic MCPs, or partner telemetry endpoints ([policy.md#fleet-read-isolation](../maintainers/policy.md#fleet-read-isolation)).
6. **Write-time ownership lock (`#2408`).** Duplicate-work prevention is enforced atomically at the write/dispatch boundary (checking live GitHub claims, active Planka cards, and open PRs) before card creation, runner launch, or failover retry.

---

## 3. Automation & Cost-Only Human Gate Model (Proposed Policy Target)

To eliminate human review bottlenecks while preventing runaway token or cloud bills, the proposed Phase 1 policy update separates **automated Software Factory delivery** from **human cost-impact gates**:

### Automated Without Waiting on a Human
Once deterministic CI (`ci required`, `DCO sign-off`), `sf-evidence`, cross-model `axle/independent-review` (with resolved model-family verification), peer `## Cross-review`, and Merge Queue pass on the head SHA:
- Backlog triage, duplicate clustering (`#2401`), priority assignment, and card dispatch run autonomously through `axle-maint`.
- **Green, Yellow, and non-cost/non-policy Red changes** merge automatically through the maintainer GitHub App / Merge Queue without waiting for manual human PR sign-off (evolving the current buildout override in [roles.md](../maintainers/roles.md) into permanent ruleset-enforced Software Factory automation, surfaced via `#2325`).

### Human Review Reserved Strictly for Cost Impacts & Root-of-Trust Self-Modification
1. **Cloud & Infrastructure Cost Impacts (Human Gate):**
   - Changes in `terraform/**` or fleet/cluster configs that create, resize, or enable billable cloud resources, node pools, NAT/egress gateways, or paid external quotas/SKUs.
2. **Token & Concurrency Cost Impacts (Human Gate + Hard Circuit Breakers):**
   - Any change raising per-card `budget_usd`, `RUNNER_MAX_BUDGET_USD`, daily board `cap_usd`, runner concurrency limits, or default seat tiers to higher-cost metered models.
   - **Programmatic cost controls required alongside automation:** Turn on `runners.spendCeiling` (`RUNNER_SPEND_CEILING=true`), resolve the `coding`-alias zero-usage accounting gap so spend is metered and hard-stopped on every runner turn, and enforce board-level daily `cap_usd`.
3. **Self-Modification & Root-of-Trust Guard (Owner-Held):**
   - Changes to cost ceilings, `.github/maintainer-policy.yml`, `docs/maintainers/policy.md`, `.github/workflows/**`, `CODEOWNERS`, auth/IAM/OIDC, or `v*` release tags remain owner-held so automated agents cannot raise their own budgets or weaken cost/security gates.
   - Untriaged external fork PRs remain zero-secret until triaged by a Trusted Maintainer or validated by deterministic zero-secret CI + cross-model review.

---

## 4. Proposed Token Strategy for Non-OpenClaw Subscriptions

*(Note: [Current policy](../maintainers/policy.md#route-work) routes mechanical work to Gemini and harder work to Cursor, and `#2323` is still `needs-triage`. The routing changes below are **proposed** for the Phase 1 owner-merged policy PR, and superseding `#1718` / `#1730` is conditional on `#2323` acceptance and a working verified replacement.)*

Keeping **`axle-maint` (`main` Chief of Staff)** as the central planner and default work router avoids split-brain queues. External AI subscriptions that cannot be wired into OpenClaw Gateway pods (individual Antigravity OAuth per [antigravity.md](../../tools/axle-assistant/guides/antigravity.md), Claude Code subscriptions, Grok Bot on xAI, Codex, Cursor) are best used in **four complementary roles**:

1. **Heavy Multi-File Coding Offload (proposed `#2323` + `tools/axle-assistant` failover):**
   - Keep `services/runner` (`card/*`) for well-scoped, routine single-card fixes.
   - Offload expensive multi-file features, Pulse UI work, and interactive `/plan` or `/goal` loops from metered runner APIs onto external **Antigravity and Claude Code subscriptions** via `#2323` and `tools/axle-assistant` ([failover.py](../../tools/axle-assistant/failover.py)).
   - Enforce **subscription eligibility and single-operator licensing on every fallback** (individual Antigravity OAuth is never pooled across multiple operators).
   - Require **server-side** destination-ref (`agent/<tool>/*`) and draft-only PR enforcement alongside the local credential helper, and recheck `#2408` ownership/existing draft work before each retry so quota exhaustion after a push cannot create duplicate drafts.
2. **Cross-Model SF-P3 Independent Review (`axle/independent-review`):**
   - Use an external subscription whose **actual resolved model family** differs from the author/dispatcher (verified after inheritance/failover `#2381`/`#2384`) as a platform-only, read-only SF-P3 reviewer with zero fleet grants.
3. **External Read-Only Independent Auditor (`grok-bot`):**
   - Keep **Grok Bot** strictly in the external **Independent Auditor** lane (advisory `maintainer:` comments, policy-slip / stall / silent-CI / public-text watch) rather than competing for issue claims or holding blocking review authority.
4. **Interactive Cross-System Debugging:**
   - Use local or devbox Antigravity / Claude Code sessions wired via `axle-mcp-stdio-bridge.py` (not included in this repository) with scoped `observerTokens` for complex root-cause debugging before handing a crisp, redacted issue spec back to `axle-maint`.

---

## 5. Role & Code-Authoring Matrix

| Role / Lane | Writes Production Code? | Identity & Quota | Scope & Responsibilities |
|---|---|---|---|
| **Software Factory Runners (`services/runner`, `card/*`)** | **Yes (Default coder)** | Scoped job token (`contents: write`, `pull_requests: write`), per-run spend key | Executes `bug-fix`, `feature`, `refactor`, and `babysit` cards in sandboxed Jobs with `owns:` path guards, command `VERIFY`, and forced-draft PRs. |
| **External Coding Harnesses (proposed `#2323`: `antigravity`, `claude-code`, Cursor)** | **Yes (Complex/multi-file offload)** | Branch-scoped `agent/<tool>/*` token; own eligible subscription | Executes multi-file briefs via `agent_profile` + `card-state.v1`; server-enforced `agent/<tool>/*` and forced-draft PRs; never approves or merges. |
| **External OSS Collaborators & Token Donors** *(proposed tier)* | **Yes (Fork PRs) + Advisory Triage/Review** | Personal GitHub account / fork; contributor's own tokens | Submits DCO-signed fork draft PRs, reproduces public bugs, and posts advisory `## Cross-review` comments. Zero org Apps, zero fleet/MCP access, zero sandbox OIDC. |
| **`axle-maint` `main` (Chief of Staff Coordinator)** *(formalized)* | **No** | Maintenance spoke `main` seat (`ADR-009` Tier 0) | Central intake, backlog clustering (`#2401`), priority/WIP control (`#2377`), cost-only escalations (`awaiting:maintainer`), and delegation. |
| **`axle-maint` `engineering`** | **No** *(writes briefs)* | Maintenance spoke backplane seat (`ADR-009` Tier 1) | Owns issue-to-PR loop (`coder-dispatch`): inspects repo via `mcp-github`, authors exact `owns:`/`VERIFY` cards, enforces `#2408`, monitors runs, retries once. Never merges PRs it dispatched. |
| **`axle-maint` `reviewer`** | **No** | Maintenance spoke backplane seat (**different model family**) | Runs `critical-review` (`prd`, `plan`, `code` modes) against diff and acceptance criteria. Reconcile PR `#2411` so `reviewer` and `engineering` never merge self-authored or self-dispatched PRs. |
| **`axle-maint` Diagnostics, Partner Telemetry, `dependency-steward`, & Product** | **No** | Maintenance spoke backplane seats (`ADR-009` Tier 1) | Diagnostics accesses testbed observer MCP. Partner Telemetry uses a separate telemetry-only allowlist (no repos/handoffs/`testbed:verify`). `dependency-steward` (`#2412`) reads repo/board/memory/RAG. Product seat sets feature priority/criteria. |
| **SF-P3 Independent Reviewer (`axle/independent-review`)** | **No** | Platform-only read-only reviewer App (zero fleet grants) | Compares resolved model families (`#2381`/`#2384`), interrogates diffs/blast radius, invalidates on head changes, posts `axle/independent-review` status/Check Run. |
| **Independent Auditor (`grok-bot`)** | **No** | External read-only service/App outside all deployments | Strictly advisory audit watch for policy slips, duplicate claims, stalled `agent:running`, expired 4-hour leases, missing DCO, and public-text leaks. No triage, no claims, no blocking review gate. |
| **Watchers (Pipeline, Dependency, Docs)** | **No** | Dedicated watcher bots + deterministic pollers | Run `pipeline-watcher-poll.mjs` and periodic sweeps; file `needs-triage` issues only. |
| **Hub Agents (`hub-agent`)** | **No** *(reports only)* | Deployment hub identity | Posts post-merge testbed verification (`testbed-verified` / `testbed-failed`), files `from:<caller>` issues, and answers `maintainer_handoff_*` / `spoke-handoff`. |
| **Core Owners & Trusted Maintainers (Humans)** | **Cost/Policy/TCB gates** | `@brightwire-ai/core-owners` & org maintainers | Approve **cost-impacting** infra/token PRs, policy/workflow/auth holds, external fork gates, and signed `v*` releases. |

---

## 6. Sub-Agents, Communication & GitHub Platform Upgrades

### Inside `axle-maint` (`ADR-009` 4-Tier Delegation)
- **Tier 0 (`main` Chief of Staff):** Thin router and human front door; routes work and synthesizes status.
- **Tier 1 (Backplane specialists via `sessions_send`):** `engineering`, `reviewer`, Diagnostics (testbed observer MCP), Partner Telemetry Reader (isolated telemetry-only allowlist), `dependency-steward` (`#2412`), and the Product seat.
- **Tier 2 / Tier 3 (`sessions_spawn`):** Ephemeral specialists and bare workers for parallel codebase searches, duplicate clustering (`#2401`), and CI log triage (`< 2,000` token summaries).

### Cross-Role Communication & GitHub Tooling
1. **Unify webhook ingress (`#1722`, `#1732`, `services/control-api/src/hooks/github.js`):** Reconcile `/api/hooks/github` and `/api/github/webhooks`, expand signed events to `pull_request` (`opened`, `ready_for_review`, `synchronize`), `pull_request_review`, and `check_suite.completed`, and verify deduplication so one signed PR event produces at most one metadata-only wake even on redelivery.
2. **Adopt GitHub Check Runs (`checks: write`) & validate Merge Queue (`merge_group`):** Emit structured Check Runs for `axle/independent-review` and `sf-evidence`. Because `.github/workflows/sf-evidence.yml` is currently advisory on `pull_request`, prove trusted results on the **merge group SHA** for both single-PR and multi-PR batches (including stale constituent review invalidation) before making any new check required in rulesets.
3. **GitHub Projects v2 (GraphQL), Sub-Issues, Discussions & Deployment Statuses:** Sync `Status`, `Priority`, `Lane`, `Merge Tier`, and epic decomposition directly on GitHub; route unvetted OSS Q&A/RFCs through Discussions; record testbed soaks via Deployment Statuses.

---

## 7. Phased Consolidation Roadmap & Verification Gates

### Phase 0 — Unblock Foundations & Safety Locks
1. Land deterministic write-time ownership verification (**`#2408`**) before rolling out updated maintenance packs.
2. Complete `axle-maint` provisioning (**`#2416`**), Planka credential/board-visibility verification (**`#2417`** — proving each intended persona can see its assigned board after projection), and `dependency-steward` read-only projection (**`#2412`**).
3. Review and land **`#2411`** with an explicit test of the *dispatcher != author* invariant (`engineering` dispatches a card, a different runner authors the PR, then `engineering` is blocked from merging it), plus **`#2381` / `#2384`** (model inheritance/overrides), **`#2387`** (SF rollback doc), and **`#2375`** (`GH-01 mcp-github` plan).
4. Reconcile stale claims such as **`#2160`** / **`#2165`**.

### Phase 1 — Unify Coordination & Cost-Only-Gate Policy (Owner-Merged Red PR)
1. Consolidate **`#2377`** (`issue-work-coordination.md`) and **`#2401`** (`maintainer-planning.md`) into one non-duplicative workflow, and close/supersede draft PR **`#1717`** while incorporating **`#2162`** onboarding items.
2. Open one owner-merged Red PR updating [policy.md](../maintainers/policy.md), [`.github/maintainer-policy.yml`](../../.github/maintainer-policy.yml), [roles.md](../maintainers/roles.md), and [MAINTAINER.md](../../MAINTAINER.md) to:
   - Formalize **`Axle Maintenance Spoke Chief of Staff`** (`main`), the Product seat, **External OSS Collaborators**, and **advisory-only** `independent-auditor` (`grok-bot`);
   - Propose the **cost-only human gate** model (automated merges across Green, Yellow, and non-cost/non-policy Red once deterministic CI + resolved-family `axle/independent-review` + `merge_group` checks pass, paired with `RUNNER_SPEND_CEILING=true` and token metering fixes);
   - Propose the updated multi-subscription routing rules (replacing Gemini-mechanical/Cursor-harder once `#2323` is ready);
   - Define the **telemetry-only, revocable, default-off partner allowlist** and add negative tests proving telemetry consent cannot read repos, create handoffs, or trigger `testbed:verify`;
   - Land and verify closure evidence for **`#2329`** (6-minute merge spacing + transitional override sunset path), **`#2288`** (behind-without-conflict rule), and **`#2354`** (updating `tools/hub-admin-vm/templates/AGENTS.md.template` [not included in this repository], skills, and packs so issue/comment writes are no longer gated under "Ask first").

### Phase 2 — Event-Driven Wakes & Multi-Subscription Harness Wiring
1. Triage, accept, and implement **`#2323`** (`axle-maint` Antigravity bridge) with `tools/axle-assistant` (`failover.py`) and `agent_profile`:
   - Enforce server-side destination refs (`agent/<tool>/*`) and draft-only PR creation;
   - Enforce subscription eligibility on every fallback;
   - Test quota exhaustion after a partial push and verify `#2408` rechecks existing drafts/ownership before each retry so only one draft PR is created.
2. Only after `#2323` + `axle-assistant` failover pass end-to-end verification, close/supersede **`#1718`** and **`#1730`**.
3. Reconcile and land **`#1722` / `#1732`** with `services/control-api/src/hooks/github.js` (verifying single metadata-only wake per signed PR event even on redelivery), plus **`#2356`** (`hub-admin` tier) and **`#1841` / `#1844` / `#1923`** as prioritized.

### Phase 3 — Pulse Governance UI & GitHub Platform Extensions
1. Implement **`#2325`** (Pulse GitHub dashboard + audited cost/auto-merge policy toggles to manage the cost-only human gates and sunset transitional overrides).
2. Enable **Projects v2 GraphQL**, **Check Runs** (after proving trusted `merge_group` single-PR and multi-PR batch behavior including stale review invalidation), **Sub-Issues**, **Discussions**, and **Deployment Statuses**.
