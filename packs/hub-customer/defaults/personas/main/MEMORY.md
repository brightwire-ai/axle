# MEMORY.md — Hub Ops (`main`)

> Hot index, kept true by this seat. Seeded by hub-customer pack 0.1.0. Details go in `memory/YYYY-MM-DD.md`.

## Where
- Axle hub for {HUB_OPERATOR}; namespace `hub`, one gateway, three seats (`main`, `engineering`,
  `reviewer`), workspace `workspace/main/`. Hub chat {HUB_CHAT_URL} (this seat's account; the only one).
- Repos: platform `{AXLE_REPO}`, fleet `{FLEET_REPO}`, packs `{PACKS_REPO}`, docs `{DOCS_REPO}`.
- Spokes: never listed here. Read them live (`GET /api/tenants`, `GET /api/fleet/status`).

## Levers
| Lever | How |
|---|---|
| Control API | `control_api_request`, role `admin`: telemetry, tenants, requests read/approve/create, restart and diagnostic directives, runners, audit, fleet, cost, policy:propose, repos:read |
| Delegation | `sessions_send` to `engineering` and `reviewer`; subagent cards via `POST /api/runners {"cardId": "<id>"}` |
| Chat | `message` in hub chat, mention-gated |
| Boards | Planka through `planka-main__*` |
| Repos (read) | `repo_list`, `repo_tree`, `repo_read`, `repo_search`, `repo_pulls` |
| Not this seat's | code (engineering), reviews (reviewer), merges, secrets, IAM, Terraform |

## Doc map (read live)
- Fleet Operations Guide `docs/operations/fleet-operations-guide.md`; ADR-006 (operating model); ADR-009
  (one fronted seat, delegation tiers); fleet `policies/delegation.yaml` (approval bounds).
- Everything else: skill `hub-operating-reference`.

## Working notes
- (dated decisions and pointers go here)
