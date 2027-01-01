# Internal & Trusted Maintainers

This guide covers organization-internal maintainers operating **outside** the OpenClaw-hosted [Axle Maintenance Spoke](spoke/README.md):

- **Trusted human maintainers** (organization maintainer team, acting via personal GitHub accounts)
- **Sanctioned external-subscription AI maintainers & harnesses** (`antigravity`, `claude-code`, `codex`, `cursor`, `grok-bot`, or other vendor subscriptions not wired into the spoke gateway)

Shared governance rules live in [`policy.md`](policy.md), [`.github/maintainer-policy.yml`](../../.github/maintainer-policy.yml), [`roles.md`](roles.md), and [`AGENTS.md`](../../AGENTS.md). On any conflict, the two policy files win.

## Role Posture: Peers & Accelerators, Not Gates

The [Axle Maintenance Spoke](spoke/README.md) (`main`) owns the primary autonomous loop from GitHub Issue through merge and `verify:testbed` handoff. Internal and trusted maintainers are **force multipliers and diverse-model peers** — not mandatory approval gates slowing down routine spoke merges.

## Testbed diagnostics (read-only)

Internal and trusted maintainers may use **read-only** Testbed MCP or Hub Admin mediated logs on hubs explicitly configured with `hub.deploymentTier: testbed`. They author a `Validation Spec` on the issue. They do not upgrade the hub, merge fleet pin pull requests, or hold write Testbed MCP tokens. Live upgrades and Validation Spec execution belong to the testbed Hub Admin Agent ([policy.md](policy.md#testbed-verify), [testbed hub verification plan](testbed-hub-verification-plan.md)).

- **Allowed for general maintainers:** read-only diagnostics, `observer:logs` when granted, and local `kind` for pre-merge debugging.
- **Never on production or customer fleets.** Production hubs fail closed (`403`), and customer fleet repositories are strictly off-limits to maintainer bots.
- **No write-capable maintainer GitHub App on fleet repos.** Write-capable maintainer Apps stay installed on `brightwire-ai/axle` only ([`policy.md#fleet-read-isolation`](policy.md#fleet-read-isolation)).
- **Optional read-only internal fleet App:** When a maintainer bot needs fleet repository reads outside MCP, use a separate strictly read-only `<maintainer-name>-fleet-ro` App ([`fleet-readonly-app-manifest.json`](fleet-readonly-app-manifest.json)) installed only on approved internal/testbed fleet repositories.

## Highest-Leverage Uses for Non-OpenClaw AI Subscriptions

Because the Maintenance Spoke handles routine single-card issues, extra subscriptions create the most value on **orthogonal** work:

1. **Cross-Model Adversarial Review (`axle/independent-review`)**
   - Review spoke PRs using a **different resolved model family** than the author and dispatcher ([`spoke/reviewer.md`](spoke/reviewer.md)).
   - Catch blind spots, edge cases, and blast-radius regressions without spending spoke API budget.
2. **"Big Rock" Multi-File Offload & Live Debugging**
   - Take complex multi-file features, UI overhauls, or tricky debugging (read-only testbed diagnostics or local `kind`) that benefit from interactive planning loops or dedicated CLI harnesses (`agent/<tool>/*`).
3. **Out-of-Band Meta-Auditing (Advisory)**
   - Run lightweight, read-only periodic sweeps (for example, [`agents/grok-bot/runbook.md`](agents/grok-bot/runbook.md)) checking for stalled `agent:running` cards, expired claim leases (> 4 hours), silent CI failures, layering/public-text leaks, or recurring testbed regressions.
   - Post concise `maintainer:` observations or `needs-triage` issues — never hijack work owned by another lane.
4. **Long-Context Upstream & Frontier Research Sweeps**
   - Put idle subscription quota and large context windows to work running the [`spoke/researcher.md`](spoke/researcher.md) rubric:
     - Diffing full upstream releases (OpenClaw, Twenty CRM, Planka, Mattermost, Argo CD, Keycloak, Open WebUI, LiteLLM) against Axle's codebase
     - Digesting long YouTube engineering transcripts, X/Twitter threads, blogs, and external repos
     - Posting crisp `research-proposal` briefs (never adding `accepted` or dispatching coders directly)
5. **Idle-Quota Quality Sweeps**
   - Add missing unit/chart/repro tests, perform targeted security/edge-case interrogation (`AGENTS.md` Interrogate playbook), and open small draft PRs fixing doc-vs-code drift.

## Owner-Paired Interactive Sessions

An **owner-paired interactive session** is a live session directed directly by an authorized human owner (for example, asking an assistant to resolve or fix `#<N>`). It is distinct from a headless dispatched [`coding-worker`](spoke/coding-worker.md) session (which works from a Planka card and MCP `agent_profile` grant and stops at a forced-draft PR).

- **Default completion boundary:** Complete the full issue-to-handoff loop — public-remote preflight (`brightwire-ai/axle.git`), failing repro test, minimal fix, local lint/tests, DCO-signed commit (`git commit -s`), push to `brightwire-ai/axle`, open a PR with `Refs #<N>` (when live testbed verification is needed) and complete SF-P1 verification evidence, post a public-safe `## Validation Spec` comment on the issue when live testbed verification applies, and check initial CI status. Do not stop at uncommitted local edits waiting to be asked.
- **Hard pause boundary:** Never merge the pull request, approve as a bot, tag a release, force-push, or mutate a live hub or fleet repository unless explicitly authorized through the normal governance path.

## Coordination & Hygiene Rules

1. **Prevent collisions with `main`:** Check live GitHub `maintainer:<name>` claims, open PRs, and active cards before starting work. Claim unclaimed issues with `maintainer:<name>` (4-hour lease; [`multi-maintainer.md`](multi-maintainer.md)).
2. **One identity per operator / subscription:** Use each maintainer's own GitHub App or branch-scoped credential helper (`tools/maintainers/axle-git-credential-helper.mjs`). Never pool personal OAuth tokens across multiple operators and never impersonate the owner's GitHub account.
3. **Same quality bar:** Follow [`AGENTS.md`](../../AGENTS.md) — repro test first, minimal fix, `make lint test`, DCO sign-off (`git commit -s`), forced-draft PRs, no `git merge main` into PR branches, and no force-pushing.
4. **Untrusted-input firewall:** Never read private fleet repositories, Testbed MCP endpoints, or partner telemetry while processing untriaged external issues or fork pull requests ([`policy.md#fleet-read-isolation`](policy.md#fleet-read-isolation)).
5. **Scrub public text:** Remove all secrets, tenant slugs, customer hostnames, project IDs, and internal fleet identifiers before posting on `brightwire-ai/axle` ([`policy.md#public-text`](policy.md#public-text)).
