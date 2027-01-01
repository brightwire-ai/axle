# Versioned agent profiles

This directory holds the versioned role profiles, runbooks, and tool-specific skills served to local CLI coding agents through the Axle MCP `agent_profile` tool. The external auditor and researcher lane (`grok-bot`, `independent-auditor`) instead reads these files directly from the public repository, so it needs no hub credential.

Shared governance rules live in [roles.md](../roles.md), [policy.md](../policy.md), and [AGENTS.md](../../../AGENTS.md). Transparent Maintenance Spoke personas live in [spoke/README.md](../spoke/README.md). Shared cross-vendor engineering, release, and testbed verification skills live in [engineering-guardrails.md](../engineering-guardrails.md), [release-and-adoption.md](../release-and-adoption.md), and [testbed-mcp-verification.md](../testbed-mcp-verification.md). Do not duplicate policy or shared skill rules in per-tool files; link them. This directory names no customer, tenant, deployment hostname, secret, or personal identity.

## Contract

Every tool directory under `docs/maintainers/agents/<tool>/` contains three versioned files baked read-only into the Control API image and returned with SHA-256 digests by `agent_profile`:

| File | Purpose |
| --- | --- |
| `profile.yaml` | Machine-readable metadata: `tool`, `lane` (`coding-agent` or `independent-auditor`), `branchPrefix` (`agent/<tool>/` or empty for read-only lanes), allowed/forbidden capabilities, and `sfContract` metadata. |
| `runbook.md` | Session startup checklist, branch and worktree hygiene, Software Factory card contract (`## BRIEF`, `## SCOPE`, `## BUDGET`, `## VERIFY`, `card-state.v1`), and escalation rules. |
| `skills.md` | Tool-specific commands, verification recipes, and harness conventions for that CLI. |

## Mandatory invariants

1. **Zero local routines or private rule copies.** Agents load their role, runbooks, and skills from `agent_profile` at the start of every session (the external auditor and researcher lane instead reads these files directly from the public repository, so it needs no hub credential). Recurring work runs as hub cron jobs or cards on the maintenance spoke's own Planka board — never ad-hoc local memory.
2. **Board isolation.** Local CLI coding agents read and update only GitHub Issues and the **maintenance spoke's own Planka board** — never a deployment hub's Planka board.
3. **Zero owner impersonation.** Every local CLI coding agent authenticates with its own dedicated Keycloak service client and pushes only through short-lived, branch-scoped GitHub App tokens (`agent/<tool>/*`) via `tools/maintainers/axle-git-credential-helper.mjs` — never a personal access token or the owner's GitHub account. The external auditor and researcher lane holds no Keycloak client or push token, and none is provisioned for it.
4. **Forced-draft pull requests.** Coding agents push signed-off commits (`git commit -s`), open **draft** pull requests referencing the issue and acceptance criteria, and never approve, merge, enqueue, force-push, or edit repository settings/secrets.

## Available profiles

- [`claude-code`](claude-code/runbook.md) — Local Claude Code CLI (`coding-agent` lane, branch prefix `agent/claude-code/`).
- [`antigravity`](antigravity/runbook.md) — Local or cloud Antigravity harness (`coding-agent` lane, branch prefix `agent/antigravity/`).
- [`grok-bot`](grok-bot/runbook.md) — External read-only auditor and researcher (`independent-auditor` lane, files `research-proposal:` issues or GitHub Discussions, zero hub/testbed access).

## Harness placement

Placement matches [internal-maintainers.md](../internal-maintainers.md#harness-and-subscription-placement) and [roles.md](../roles.md):

- **Maintenance Spoke gateway personas** handle in-loop work; the spoke `main` agent (GitHub identity `axle-maintainer`) is the primary internal maintainer and performs mark-ready and merges.
- **Out-of-band coding sessions on dedicated maintainer workstations** (for example, `claude-code` and `antigravity` sessions) are secondary internal maintainers: they push `agent/<tool>/*` branches and open draft PRs only, and never merge.
- **External auditor and researcher (`grok-bot`)** performs read-only public repository audits and `research-proposal:` filing with zero Axle hub, testbed, fleet, or partner-telemetry credentials.
- **Public contributors** work from forks and need no GitHub App.

## Enforcement of the auditor boundary

The `capabilities` lists in `profile.yaml` are declarative and grant or revoke nothing at runtime (`services/control-api/src/agent-profiles.js` serves `profile.yaml` as metadata only). For any hub-issued `auditor`-lane client, runtime scopes and MCP tool grants come from `AUDITOR_SCOPES` and `AUDITOR_ALLOWED_MCP_TOOLS` in `services/control-api/src/coding-agent-contract.js`. No `auditor`-lane principal exists unless one is listed in `agentProfiles.clients` in `charts/axle-hub/values.yaml`, which is empty by default; a listed client receives its lane grants whether or not `agentProfiles.enabled` is set. The external auditor and researcher lane (`grok-bot`) is operated without a hub client, reading public repository state directly. No `auditor`-lane client may be provisioned on a hub whose deployed contract still grants tenant, fleet, diagnostics, or testbed access to that lane.

## Branch-scoped git push helper setup

Configure Git in a coding-agent worktree to use `tools/maintainers/axle-git-credential-helper.mjs` instead of any personal access token:

```bash
git config --local credential.useHttpPath true
git config --local credential.https://github.com.helper '!node /path/to/axle/tools/maintainers/axle-git-credential-helper.mjs'
```

Set `AXLE_AGENT_TOOL`, `AXLE_CONTROL_API_URL`, `AXLE_OIDC_TOKEN_URL`, `AXLE_OIDC_CLIENT_ID`, and `AXLE_OIDC_CLIENT_SECRET_FILE` in the CLI environment. The helper refuses locally before any network call if `HEAD` is detached or does not start with `agent/<tool>/`, and never writes tokens to disk.
