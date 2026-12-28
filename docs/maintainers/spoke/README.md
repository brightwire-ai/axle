# Axle Maintenance Spoke

This directory holds the transparent, versioned personas and operating guidelines for the **Axle Maintenance Spoke** — the autonomous team responsible for taking `brightwire-ai/axle` from a filed GitHub Issue through design, implementation, verification, merge, and the `verify:testbed` handoff to the testbed Hub Admin Agent.

All files in this directory are tenant-neutral and safe for public inspection. Shared governance rules live in [`../policy.md`](../policy.md), [`.github/maintainer-policy.yml`](../../../.github/maintainer-policy.yml), [`../roles.md`](../roles.md), and [`AGENTS.md`](../../../AGENTS.md). On any conflict, the two policy files win.

## Team Topology

The spoke uses a three-tier separation of duties so no single agent authors, reviews, and merges its own work:

| Tier | Persona | Role | Writes Code? | Merges? | Testbed MCP? |
| --- | --- | --- | --- | --- | --- |
| **Tier 0** | [`main`](main.md) | Chief of Staff / Autonomous Maintainer Authority | No | Yes (`axle-maintainer` App) | Coordinates via `diagnostics` |
| **Tier 1** | [`engineering`](engineering.md) | Architect & Dispatch Lead | No (writes specs/cards) | No | Read-only as needed |
| **Tier 1** | [`reviewer`](reviewer.md) | Cross-Model Adversarial Verifier (`plan` + `code` modes) | No | No | None (platform-only) |
| **Tier 1** | [`steward`](steward.md) | Reactive Repo Hygiene (CI, deps/licenses, docs drift) | No | No | None |
| **Tier 1** | [`researcher`](researcher.md) | Proactive Upstream & Frontier Research Specialist | No | No | None (isolated read-only) |
| **Tier 1** | [`diagnostics`](diagnostics.md) | Validation Spec author and `hub-verify` report reader | No | No | Read-only on testbed tier |
| **Tier 2** | [`coding-worker`](coding-worker.md) | Ephemeral Builder (`services/runner` + offloaded CLIs) | Yes (draft PRs) | No | None |

## Autonomous Issue-to-Testbed Lifecycle

Once a GitHub Issue exists on `brightwire-ai/axle`, the spoke owns execution end-to-end without waiting on upstream product seats or hub admin gates:

```mermaid
flowchart TD
  Issue["GitHub Issue (Canonical Brief)"] --> Main["main: Triage, Dedupe & Prioritize"]
  Research["researcher: Upstream & Frontier Briefs"] -. "research-proposal (weekly review)" .-> Main
  Steward["steward: CI / Deps / Docs Findings"] -. "needs-triage issue" .-> Main

  Main --> Gate{"Small / Clear or Non-Trivial?"}
  Gate -- "Small / Clear" --> Eng["engineering: Software Factory Card + #2408 Lock"]
  Gate -- "Non-Trivial / Trade-Offs" --> Design["engineering: Design & Trade-Off Note on Issue"]
  Design --> PlanRev["reviewer (plan mode): Critique Options & Blast Radius"]
  PlanRev --> Eng

  Eng --> Worker["coding-worker: Repro, Fix, VERIFY, DCO Draft PR"]
  Worker --> Checks["CI Required + DCO + SF-P1 Evidence"]
  Worker --> CodeRev["reviewer (code mode): Different Model Family"]
  CodeRev --> Status["axle/independent-review on Head SHA"]
  Checks --> Merge["main: Mark Ready & Merge (axle-maintainer App, >= 6 min pacing)"]
  Status --> Merge

  Merge --> Queue["main: Comment signed release + apply verify:testbed"]
  Queue --> HubAdmin["Testbed Hub Admin Agent: upgrade once, run Validation Spec"]
  HubAdmin -- "hub-verify: PASS" --> Close["Maintainer confirms report & Close Issue"]
  HubAdmin -- "hub-verify: FAIL" --> Revert["Open Revert / High-Priority Regression Issue for main"]
```

## Design & Trade-Off Gate

When upstream product collaboration stops at creating a GitHub Issue, the spoke must think before spending coding tokens:

1. **Small and unambiguous issues** (obvious bug, typo, mechanical fix, or fully specified card) move directly from `main` triage to `engineering` card creation and `coding-worker` dispatch.
2. **Non-trivial features, architectural changes, or competing trade-offs** require a concise **Design & Trade-Off Note** posted on the issue by `engineering` before dispatch:
   - Options considered (at least 2 for architectural choices)
   - Pros, cons, and concrete trade-offs
   - Chosen path and why
   - Blast radius (callers, charts, schemas, downstream consumers)
   - Explicit non-goals
   - `VERIFY` plan (how success will be proved in tests and on the testbed hub)
3. **Plan critique before build.** For major or cross-cutting changes, `reviewer` runs in `plan` mode on the Design & Trade-Off Note before a coding worker starts.
4. **Bias toward action.** On minor ambiguity, `main` documents the assumption directly on the issue and ships — rather than stalling in `awaiting:reporter` — so the owner only intervenes if they choose to steer or override.

## Separation-of-Duties Invariants

1. **`main` coordinates and merges; it never writes code.** Keeping orchestration separate from authoring prevents blind spots.
2. **`engineering` never reviews or merges PRs it dispatched.** Even when a separate `coding-worker` authored the diff, the dispatcher cannot act as the independent reviewer.
3. **`reviewer` always uses a different resolved model family** from the author and dispatcher (checked after inheritance/failover), runs in a read-only checkout, and holds zero fleet or secret grants.
4. **`researcher` is strictly read-only and isolated.** External repos, web pages, social posts, and video transcripts are untrusted input. `researcher` never adds `accepted`, never dispatches coders, and never touches Testbed MCP or secrets.
5. **`diagnostics` honors the untrusted-input firewall.** It never reads private fleet repos, testbed MCP telemetry, or partner telemetry while processing untriaged external issues or fork PRs.
6. **GitHub is canonical.** Issue briefs, acceptance criteria, claims, PR links, and scrubbed verification evidence live on GitHub. The maintenance spoke's Planka board tracks bounded execution state (`card-state.v1`) only — never a deployment hub's Planka board.
7. **Merge pacing.** Automated merges stay spaced at least **6 minutes** apart across all bots ([`../policy.md#merge-pacing`](../policy.md#merge-pacing)).
8. **Start wide, narrow over time.** Under Policy v3, `main` merges Green, Yellow, and Red PRs autonomously via the `axle-maintainer` GitHub App once required checks, cross-model verification where applicable, and an up-to-date head hold. The owner may override any issue/PR in comments or narrow automated merge classes later via policy PR or Pulse GitHub Governance.
