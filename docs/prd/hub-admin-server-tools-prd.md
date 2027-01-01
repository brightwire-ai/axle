# Hub admin server-side tools: product requirements

| Field | Value |
|---|---|
| Status | v0.2 accepted 2026-10-22: ST-D1 to ST-D16 with amendments A1 to A4 (plan section 8). Accepting the decision list applies nothing |
| Author | Cursor, 2026-10-22 |
| Critic | Reviewer seat on `docs/**` (a different session) |
| Plan | [hub-admin-server-tools-plan.md](../plan/hub-admin-server-tools-plan.md) |
| Date | 2026-10-22 |
| Cost estimate | Development USD 420, cap USD 630. Human review about 6 hours across the program. Run cost stays inside existing build budgets. This pull request is docs only |

Parents: [Hub admin permissions](hub-admin-permissions-prd.md) (accepted `brightwire-ai/axle#934`). [Mention responders](../guides/mention-responder-escalation.md) D8 (accepted `brightwire-ai/axle#947`). [Operator MCP decisions](operator-mcp-decisions-prd.md) X3 and N3.

## 1. Problem and goals

Hub-admin work that the control plane does not yet expose is done on a workstation with `gcloud`, `kubectl`, `terraform`, and `gh`. Each command becomes a local permission rule. A second machine, a tenant's assistant, or the mention poller does not have those rules. `brightwire-ai/axle#947` D8 moved the MCP tool list to the server for the poller. The CLI rules and the interactive per-tool allow list are still local. HP-D6 published that per-tool list.

| Goal | Evidence of success |
|---|---|
| G1 One client allow | An interactive hub-admin session allows `mcp__axle__*` and no Axle tool id, and no `gcloud` / `kubectl` / `terraform` / `gh` rule. The poller still takes names only from `GET /me` |
| G2 The role is the permission | A tool the hub-admin role does not have is refused. A hub agent, a spoke admin, a spoke user, and a tenant token are refused on the new tools |
| G3 No secret bytes in the tool result | A tfvars patch, a secret version add, and an image build return ids, counts, and a digest. They do not return a value, a file body, or a build log |
| G4 Irreversible deletes stay with the hub admin | Terraform destroy or replace, a DNS delete, and a tfvars key removal do not run on a card id alone |
| G5 The pack build and egress stay put | The pack-build trigger IAM and `_TAG=auto` are the same after the image tool ships. An egress change is still a fleet pull request |

## 2. Current state (verified)

The inventory, with a source on every row, is the plan's section 2.1. The short form:

| Area | Today | Source |
|---|---|---|
| Tool names | The poller uses `GET /me`. Interactive Claude Code uses one allow per id in the repo-edits skill | `brightwire-ai/axle#947` D8; `docs/skills/hub-admin/repo-edits/SKILL.md`; HP-D6 |
| GitHub | Update-branch and merge are already MCP tools with the merge-class gate. Close is `repos_pull_state`, with no check that a needs-apply plan was a no-op. `~/bin/axle-merge` is still local | `services/control-api/src/hub-repos-contract.js`; fleet guide §2 |
| Terraform | Plan and apply of an operator-supplied GCP environment root (this repository ships `terraform/gcp/modules/` only) are GitHub Actions or a laptop impersonating `terraform@`. Tfvars live in GSM secret `tf--example-cloud--tfvars`, uploaded from the laptop | `docs/runbooks/terraform-ci.md`; `docs/skills/hub-admin/terraform-apply/SKILL.md` |
| Cluster | Argo status is `diagnostics_argocd`. Rollout restart, ExternalSecret force-sync, and Argo sync are `kubectl`. Hard refresh exists and a hub-admin session is refused | `docs/skills/hub-admin/hub-diagnostics/SKILL.md`; `services/control-api/src/app.js` refresh route |
| Images | `services/runner` is a hand `gcloud builds submit` or a trigger at `main`. `POST /api/releases/build` is not on hub-admin and can run any allowlisted trigger. Digests belong in the release catalog | `services/runner/cloudbuild.yaml`; `services/control-api/src/releases.js`; `docs/prd/operator-mcp-decisions-prd.md` N3 |
| Shell | Forbidden as an MCP tool | `docs/prd/operator-mcp-decisions-prd.md` X3 |

## 3. P0 preliminary research

### 3.1 Questions this PRD depends on

The plan's section 3.1 answers Q1 through Q6. They are answered. The open items are the decisions in section 6, which a human accepts.

### 3.2 What was read

The plan's section 3.2. This PRD adds no source the plan does not cite.

### 3.3 Exit

`prd_ok` for review. ST-D1 through ST-D16 are proposed. This pull request does not merge itself.

## 4. Users and scenarios

A hub admin, or that person's assistant signed in as them, asks for a tenant slug, a runner image, a rollout restart, or a Terraform apply. The assistant calls one Axle tool. It does not ask the workstation for permission to run a CLI. The server checks the role, the fleet allowlist, the Planka card, and, where section 5 says so, Casey's approval. The assistant polls the job and posts the redacted summary.

A hub agent with a stuck ExternalSecret asks on a card. It does not receive `externalsecrets_sync`. The hub-admin session runs that tool against the card.

A tenant's assistant with the same blanket allow receives only that tenant's tools. The glob does not import hub-admin scopes.

## 5. Requirements

| # | Requirement | Priority | Acceptance |
|---|---|---|---|
| F1 | Interactive clients use one Axle allow, `mcp__axle__*`. The poller keeps `GET /me` and refuses a local tool list | must | A session whose settings name a single tool id is the old shape. A call the role refuses still fails |
| F2 | New actions are typed tools. There is no shell tool and no tool that takes a CLI string | must | Contract tests reject an operation whose arguments are a command |
| F3 | New mutations are audited jobs, except the repository writes HP-D4 already specified | must | The HTTP result is a job id. The audit names the person and the card |
| F4 | Secret values, tfvars bodies, plan JSON, and build logs are not tool results | must | A stored job summary for a tfvars patch has no secret assignment |
| F5 | `repos_pull_merge` keeps the merge color classes from HP-D4 | must | Class `b` and `core` still refuse a hub agent |
| F6 | Cluster writes, the tfvars patch, image build, Terraform dispatch, and legacy DNS require an approved Planka card id, checked as a label on an allowlisted board | must | A card id that is missing, archived, or unlabeled is 403 before a job exists |
| F7 | Terraform apply dispatches the existing workflow and does not approve the `terraform-apply` environment. Destroy, replace, a tfvars removal, and a DNS delete or traffic move also need the confirmation page | must | A test caller cannot approve the environment or accept the confirmation |
| F8 | The new scopes exist only on the hub-admin human role | must | A hub-agent mint with `cluster:operate` fails |
| F9 | Allowlists live in fleet values. The chart default is empty | must | A render with no fleet file allows no restart and no image trigger |
| F10 | `images_build` does not run the pack trigger, does not pass substitutions, and does not change that trigger's IAM or `_TAG=auto` | must | The pack trigger id is 403. The IAM policy document is unchanged by the image-tool deploy |
| F11 | Egress changes only by fleet pull request. No direct database edits. No `kubectl exec`, workload delete, or scale to zero | must | The tool schemas have no such arguments |
| F12 | Argo status stays `diagnostics_argocd` and `diagnostics_argocdOne` | must | No second status tool |
| F13 | A needs-apply pull request closes through `terraform_pr_close` only when the latest plan summary is all zeros | must | A non-zero summary is 409 |
| N1 | Job results survive a process restart for the job's lifetime | must | A restart while a job is running returns the same job id and does not start a second effect |
| N2 | The local remainder is the plan's section 4.7 and is not given standing CLI permission rules | must | The workstation setup note does not contain `Bash(gcloud:*)` |
| X1 | Out of scope: changing HP-D1 through HP-D5, HP-D7, or HP-D8 | | Those decisions stay as accepted on `brightwire-ai/axle#934`. ST-D16 amends only the published client list (HP-D6) |
| X2 | Out of scope: editing the pack-build trigger, its IAM, or `_TAG=auto` | | F10 |
| X3 | Out of scope: a fleet egress edit, an IAM binding tool, or an org-policy tool | | F11 and the plan's section 4.7 |
| X4 | Out of scope: merging this pull request into a cluster change | | Docs only |

## 6. Decisions and alternatives

The plan's section 8 is the full text. Summary for acceptance:

| Decision | Proposal |
|---|---|
| ST-D1 | Role on the server. One interactive allow, `mcp__axle__*`. Poller stays on `GET /me` |
| ST-D2 | Typed tools. No shell and no CLI-string tool |
| ST-D3 | New mutations are audited jobs. Existing repo writes stay synchronous |
| ST-D4 | Color class on merge. Planka card on the new writes. Casey's environment and confirmation page on apply and irreversible deletes |
| ST-D5 | New scopes are hub-admin human only |
| ST-D6 | Empty chart lists, names in fleet values |
| ST-D7 | Tfvars patch never returns the file. First upload stays local |
| ST-D8 | Image builds do not touch the pack trigger, its IAM, or `_TAG=auto` |
| ST-D9 | Restart, force-sync, Argo sync, and hard refresh. Status tools stay. No exec or delete |
| ST-D10 | Terraform plan and apply dispatch the existing workflow. Apply does not self-approve |
| ST-D11 | No-op needs-apply close is guarded. Update-branch and merge stay the current tools |
| ST-D12 | Egress only by fleet pull request |
| ST-D13 | No direct database edits |
| ST-D14 | Local remainder is the plan's section 4.7 |
| ST-D15 | Legacy apex DNS becomes a tool. Axle zone stays Terraform. Customer zones stay with the customer |
| ST-D16 | After one proof, the published per-tool list (HP-D6) becomes the one glob |

## 7. Risks and guardrails

The plan's section 8. The ones that bound the product: a fleet list that is too wide, a tfvars version that must roll back to the previous GSM version, an image tool that must not be able to name the pack trigger, and a Terraform environment that must already have a required reviewer before dispatch.

## 8. Rollout and verification

Phases are the plan's section 5. This pull request is phase 0. No chart pin and no fleet merge is part of accepting the list.

| Phase | Proves | Approves |
|---|---|---|
| This pull request | ST-D1 through ST-D16 are readable | Casey |
| Skill and the one glob | `GET /me` still wins | Casey, one session |
| Close guard, cluster jobs, tfvars, Terraform dispatch, image build, DNS | The acceptance lines in section 5 | Casey on each proof. Class `b` where the chart or workflow changes |

## 9. Cost estimate

The plan's section 7. This pull request adds no run cost.

## 10. Open questions for a human

ST-D1 through ST-D16. Accept or amend each one. Accepting the list does not change a cluster, a chart, or a fleet file.

## 11. Sources

The plan's section 9. Parents: `brightwire-ai/axle#934`, `brightwire-ai/axle#947`.

## 12. Changelog

- 2026-10-22 — v0.1 draft for Casey's review. Docs only.
- 2026-10-22 — v0.2: Casey accepted ST-D1 to ST-D16 with amendments A1 (build order), A2 (CI apply on before unit 5), A3 (Secret Manager tfvars canonical), A4 (a card label is not the human gate). Full text in the plan, section 8.
