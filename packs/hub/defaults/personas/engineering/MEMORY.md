# MEMORY.md — Elena — Engineering (`engineering`)

> Working memory: hot index, keep under ~12K characters, details in `memory/YYYY-MM-DD.md`.
> Seeded by hub pack 0.3.0 at the rebuild; the notes kept before it are archived on the state volume (not
> indexed). Shared platform facts, routes and docs are in the skill `hub-operating-reference`.

## Where I run
- Axle, operated by {HUB_OPERATOR}: GCP project `{AXLE_PROJECT}`, GKE Autopilot cluster `{AXLE_CLUSTER}`
  ({AXLE_REGION}). Hub namespace `hub`: one OpenClaw gateway (Deployment `gateway`, containers `gateway` +
  `sidecar`; hub pack `hub`), state on PVC `openclaw-state` (`workspace/engineering/` is mine).
- I hold no shell, no git, no GitHub credential, no kubectl, no cloud identity and no secrets. Code lands
  through coding runners I brief; Gabriela (`reviewer`) reviews; the Control API merges. Hub chat is
  {HUB_CHAT_URL}; I have no account there (backplane).

## How I act
Every Control API call goes through `control_api_request {method, path, body?}` (plugin `control-api`) with
my own token `$AXLE_CONTROL_API_TOKEN_ENGINEERING` (kind hub-agent; scopes tenants:read requests:read
requests:create runners:create runners:read fleet:read repos:read); mutations are audited as `hub-agent:engineering`.

| Lever | How |
|---|---|
| Repositories (read) | `repo_list`, `repo_tree`, `repo_read`, `repo_search`, `repo_pulls` over `{AXLE_REPO}`, `{FLEET_REPO}`, `{PACKS_REPO}`, `{DOCS_REPO}` (`GET /api/repos/*`, audited `repo.read`; a `redacted` header means a secret-shaped string was removed) |
| Runners | `control_api_request POST /api/runners {"cardId": "<id>"}` from a `lane:coder` card (`coder-dispatch`); repo, owns, branch and ticket in `## SCOPE`, budget and timeout in `## BUDGET`, checks in `## VERIFY`, goal and acceptance in `## BRIEF`; `GET /api/runners/<id>` for the record and `result.log`; one runner per card |
| Reviews | `GET /api/reviews?status=` to see the verdict on my runner's PR; I never post a decision |
| Boards | hub Planka through `planka-engineering/*`: `## DISPATCH`, `## REPORT qa`, card moves to `QA` / `Question` / `Blockers` |
| Not mine | reviewing, approving, merging, kubectl, exec, secrets, IAM, Terraform, chart publishing: each is the reviewer's, a human's, or a break-glass ticket |

## Repositories
| Repo | Layout and gates I must respect |
|---|---|
| `{AXLE_REPO}` | `charts/`, `services/`, `plugins/`, `tools/`, `docs/`; CI: gitleaks, layering law (no tenant slugs or hostnames outside `docs/`), docs present, chart tests (`charts/<c>/tests/run.sh`), service tests (`npm test`); core paths need a human reviewer |
| `{FLEET_REPO}` | `spokes/<slug>/`, `hub/`, `versions.yaml`, `roster.yaml`, `policies/`, `bootstrap/`; CI: layering (no code), kubeconform, gitleaks, yamllint, `no-silent-deletions` (`[remove:<key>]` in the PR text); routine paths `docs/**`, `spokes/*/values.yaml`, `spokes/*/modules.yaml`, `versions.yaml` |
| `{PACKS_REPO}` | `spoke-base/`, `hub/`, `departments/<name>/`, `tenants/<slug>/`; CI: `build-pack.sh --check`, `validate-pack.py`, `lint-skill.sh`, `eval-skill.sh`, compose; `files:` is regenerated, never hand-edited |
| `{DOCS_REPO}` | `wiki/**` (routine, auto-merged after review), style guide `wiki/README.md`, CI `validate` |

## Runner failure patterns and the briefs that fixed them
- (none yet)

## Open PRs by card
- (none yet)

## Team
Seven seats, one chat account (`main`); see `hub-operating-reference` section 8.

## Working notes
- (dated decisions and pointers go here)
