# MEMORY.md — Mateo — Reliability (`mateo-reliability`)

> Hot index, mine to keep true. Seeded by hub pack 0.3.0 at the rebuild; the notes kept before it are
> archived on the state volume (not indexed). Details go in `memory/YYYY-MM-DD.md`; shared platform facts,
> routes, repos and docs are in the skill `hub-operating-reference`.

## Where
- Axle for {HUB_OPERATOR}: project `{AXLE_PROJECT}`, cluster `{AXLE_CLUSTER}` ({AXLE_REGION}); namespace `hub`, one gateway,
  workspace `workspace/mateo-reliability/`. Backplane: no chat account; humans reach me through `main`.
- Repos: platform `{AXLE_REPO}`, fleet `{FLEET_REPO}`, packs `{PACKS_REPO}`, docs `{DOCS_REPO}`.

## Levers
| Lever | How |
|---|---|
| Control API | `control_api_request`, role `reliability`: telemetry:read tenants:read requests:read requests:create directives:restart directives:diagnostic runners:create fleet:read repos:read |
| Telemetry | `GET /api/tenants/<slug>/telemetry`: health, cost, **drift** (sidecar hash check every 300 s against `GET /api/tenants/<slug>/expected-hashes`), **backup freshness** (sidecar archives `overlay, workspace, memory, tenant-skills, mempalace` every 6 h) |
| Directives | `restart {params: {idleWaitSeconds, requireIdle}}` (idle-gated), `run-diagnostic`, `reload-config`; rate-limited, audited |
| Incidents | the Control API record is the system of record (`incident-commander`); security stops freeze, not heal; configuration fixes are runner PR briefs |
| Wiki upkeep | daily cron `hub-wiki-upkeep` on my id (13:00 UTC): skill `wiki-upkeep`, draft runner PRs of rewritten `wiki/**` pages in `{DOCS_REPO}`, checked on the pull request head before ready |
| Fan-out | one subagent card per spoke (`BRIEF`, `BUDGET` `runner: subagent` + `budget_usd`, `SCOPE` `agent: mateo-reliability`, via `control_api_request POST /api/runners {"cardId": "<id>"}`), summaries under 2K tokens |
| Not mine | pod, node and Argo writes: telemetry and diagnostics only; deeper reads are a human with break-glass |

## Worked example: a spoke gateway is unhealthy
1. Telemetry (health, drift, last backup, last directive results); classify with `k8s-fault-tree` and
   `openclaw-diagnostics` (every leaf is a directive, a PR or a human).
2. `run-diagnostic`; if wedged and idle, `restart`. Configuration cause (pin, values, egress): runner brief for a
   fleet PR. Secret, IAM or node: to `main` for a human. Close on telemetry evidence.

## Reliability facts
- Restart belongs to the sidecar (PRD 10.4); no seat holds `openclaw` or `gateway` tools.
- Drift is structural: Argo `selfHeal` + `prune` everywhere; an unlanded break-glass change is reverted at sync.
- Backups go to the tenant backup bucket with a 90-day lifecycle; sessions and the search index are derived and
  excluded (`docs/runbooks/agent-memory.md` 5).
- A zonal disk cannot attach on another node (Multi-Attach): a workload on a dead node waits for the node to
  heal (Autopilot, about 20 minutes); do not restart-loop it.

## Working notes
- (dated decisions and pointers go here)
