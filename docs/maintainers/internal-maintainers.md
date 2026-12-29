# Internal & Trusted Maintainers

This guide covers organization-internal maintainers operating **outside** the OpenClaw-hosted [Axle Maintenance Spoke](spoke/README.md):

- **Trusted human maintainers** (organization maintainer team, acting via personal GitHub accounts)
- **Sanctioned external-subscription AI maintainers & harnesses** (`antigravity`, `claude-code`, `codex`, `cursor`, or other vendor subscriptions not wired into the spoke gateway)

The external read-only auditor and researcher lane lives separately in [`agents/grok-bot/`](agents/grok-bot/runbook.md) with zero hub, testbed, fleet, or partner-telemetry access.

Shared governance rules live in [`policy.md`](policy.md), [`.github/maintainer-policy.yml`](../../.github/maintainer-policy.yml), [`roles.md`](roles.md), and [`AGENTS.md`](../../AGENTS.md). On any conflict, the two policy files win.

## Role Posture: Peers & Accelerators, Not Gates

The [Axle Maintenance Spoke](spoke/README.md) (`main`) owns the primary autonomous loop from GitHub Issue through merge and `verify:testbed` handoff. Internal and trusted maintainers are **force multipliers and diverse-model peers** — not mandatory approval gates slowing down routine spoke merges.

## Internal maintainer / testbed-diagnostics role

This role holds repository access plus **read-only** Testbed MCP or Hub Admin mediated logs on hubs explicitly configured with `hub.deploymentTier: testbed`, plus local `kind` for pre-merge debugging.

**Non-overlap with the spoke [`diagnostics`](spoke/diagnostics.md) persona:** the internal maintainer / testbed-diagnostics role debugs and authors `Validation Spec` items from **outside** the Maintenance Spoke loop, for the out-of-band work it handles; the spoke `diagnostics` persona authors `Validation Spec` items for spoke-dispatched work and owns **in-loop** `hub-verify` report reads. Neither upgrades the hub, merges fleet pin pull requests, or holds write Testbed MCP tokens. Live upgrades and Validation Spec execution belong to the testbed Hub Admin Agent ([policy.md](policy.md#testbed-verify), [testbed hub verification plan](testbed-hub-verification-plan.md)).

- **Allowed for this role:** read-only diagnostics, `observer:logs` when granted, and local `kind` for pre-merge debugging.
- **Never on production or customer fleets.** Production hubs fail closed (`403`), and customer fleet repositories are strictly off-limits to maintainer bots.
- **No write-capable maintainer GitHub App on fleet repos.** Write-capable maintainer Apps stay installed on `brightwire-ai/axle` only ([`policy.md#fleet-read-isolation`](policy.md#fleet-read-isolation)).
- **Optional read-only internal fleet App:** When a maintainer bot needs fleet repository reads outside MCP, use a separate strictly read-only `<maintainer-name>-fleet-ro` App ([`fleet-readonly-app-manifest.json`](fleet-readonly-app-manifest.json)) installed only on approved internal/testbed fleet repositories.

## Harness and subscription placement

| Placement | Role & authority |
| --- | --- |
| **Maintenance Spoke gateway personas** | In-loop work. The spoke `main` agent (GitHub identity `axle-maintainer`) is the primary internal maintainer and performs mark-ready and merges. |
| **Out-of-band coding sessions on dedicated maintainer workstations** | Secondary internal maintainers (for example, Claude Code and Antigravity sessions). Push branches (`agent/<tool>/*`) and open draft PRs only; never merge. |
| **External auditor and researcher (`agents/grok-bot/`)** | Read-only public repository audits and `research-proposal:` filing; holds zero Axle hub, testbed, fleet, or partner-telemetry credentials. |
| **Public contributors** | Work from forks and need no GitHub App. |

## Highest-Leverage Uses for Non-OpenClaw AI Subscriptions

Because the Maintenance Spoke handles routine single-card issues, extra subscriptions create the most value on **orthogonal** work:

1. **Cross-Model Adversarial Review (`axle/independent-review`)**
   - Review spoke PRs using a **different resolved model family** than the author and dispatcher ([`spoke/reviewer.md`](spoke/reviewer.md)).
   - Catch blind spots, edge cases, and blast-radius regressions without spending spoke API budget.
2. **"Big Rock" Multi-File Offload & Live Debugging**
   - Take complex multi-file features, UI overhauls, or tricky debugging (read-only testbed diagnostics or local `kind`) that benefit from interactive planning loops or dedicated CLI harnesses (`agent/<tool>/*`).
3. **Out-of-Band Meta-Auditing (Advisory, External)**
   - Performed by default by the external auditor/researcher lane ([`agents/grok-bot/runbook.md`](agents/grok-bot/runbook.md)) strictly from public repository state with **zero hub or testbed access** (other non-OpenClaw subscriptions may also run advisory sweeps under the same read-only public-repo rules).
   - Checks for stalled `agent:running` cards, expired claim leases (> 4 hours), silent CI failures, layering/public-text leaks, and public testbed-verification comment hygiene.
   - Posts concise `maintainer:` observations only — never takes over, changes labels, triages, or dispatches.
4. **Long-Context Upstream & Frontier Research Sweeps (External)**
   - Performed by default by the external auditor/researcher lane ([`agents/grok-bot/runbook.md`](agents/grok-bot/runbook.md)) with **zero hub or testbed access** (other idle long-context subscriptions may also run sweeps under the same isolated read-only boundary), following the [`spoke/researcher.md`](spoke/researcher.md) rubric:
     - Diffing full upstream releases (OpenClaw, Twenty CRM, Planka, Mattermost, Argo CD, Keycloak, Open WebUI, LiteLLM) against Axle's codebase
     - Digesting long YouTube engineering transcripts, X/Twitter threads, blogs, and external repos
     - Filing crisp `research-proposal:` issues or GitHub Discussions (never editing labels, adding `accepted`, triaging, opening cards, or dispatching coders)
5. **Idle-Quota Quality Sweeps**
   - Add missing unit/chart/repro tests, perform targeted security/edge-case interrogation (`AGENTS.md` Interrogate playbook), and open small draft PRs fixing doc-vs-code drift.

## Coordination & Hygiene Rules

1. **Prevent collisions with `main`:** Check live GitHub `maintainer:<name>` claims, open PRs, and active cards before starting work. Claim unclaimed issues with `maintainer:<name>` (4-hour lease; [`multi-maintainer.md`](multi-maintainer.md)).
2. **One identity per operator / subscription:** Use each maintainer's own GitHub App or branch-scoped credential helper (`tools/maintainers/axle-git-credential-helper.mjs`). Never pool personal OAuth tokens across multiple operators and never impersonate the owner's GitHub account.
3. **Same quality bar:** Follow [`AGENTS.md`](../../AGENTS.md) — repro test first, minimal fix, `make lint test`, DCO sign-off (`git commit -s`), forced-draft PRs, no `git merge main` into PR branches, and no force-pushing.
4. **Untrusted-input firewall:** Never read private fleet repositories, Testbed MCP endpoints, or partner telemetry while processing untriaged external issues or fork pull requests ([`policy.md#fleet-read-isolation`](policy.md#fleet-read-isolation)).
5. **Scrub public text:** Remove all secrets, tenant slugs, customer hostnames, project IDs, and internal fleet identifiers before posting on `brightwire-ai/axle` ([`policy.md#public-text`](policy.md#public-text)).
