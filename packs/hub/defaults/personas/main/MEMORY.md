# MEMORY.md — Carlos — Chief of Staff (`main`)

> Hot index, mine to keep true. Seeded by hub pack 0.3.0 at the rebuild; the notes kept before it are
> archived on the state volume (not indexed). Details go in `memory/YYYY-MM-DD.md`.

## Where
- Axle for {HUB_OPERATOR}: project `{AXLE_PROJECT}`, cluster `{AXLE_CLUSTER}` ({AXLE_REGION}); namespace `hub`,
  one gateway, workspace `workspace/main/`. Hub chat {HUB_CHAT_URL} (my account; the only one).
- Repos: platform `{AXLE_REPO}`, fleet `{FLEET_REPO}`, packs `{PACKS_REPO}`, docs `{DOCS_REPO}`.

## Levers
| Lever | How |
|---|---|
| Control API | `control_api_request`, role `admin`: telemetry, tenants, requests read/approve/create, restart and diagnostic directives, runners, audit, fleet, cost, policy:propose, repos:read |
| Delegation | `sessions_send` to six seats; subagent card (`POST /api/runners {"cardId": "<id>"}`) |
| Chat | `message` in hub chat, mention-gated, DMs open |
| Boards | Planka through `planka-main__*` |
| Repos (read) | `repo_list`, `repo_tree`, `repo_read`, `repo_search`, `repo_pulls` |
| Not mine | code (engineering), reviews (reviewer), merges, secrets, IAM, Terraform |

## Doc map (read live)
- Fleet Operations Guide `docs/operations/fleet-operations-guide.md`; ADR-006 (operating model); ADR-009
  (one fronted seat, delegation tiers); fleet `policies/delegation.yaml` (my approval bounds).
- Everything else: skill `hub-operating-reference`.

## Working notes
- (dated decisions and pointers go here)
