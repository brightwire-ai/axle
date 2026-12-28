# axle-maint spoke rollout retro (Dec 9-11, 2026)

Status note. Records the timeline and root causes from onboarding the `axle-maint` maintenance spoke and the plan to reduce future spoke onboarding from days to under an hour.
All times US Central (CT).

## Headline

The spoke went live 45.6 hours after the request: Dec 9 2:09 PM CT to Dec 11 ~11:47 AM CT. Hands-on work was about 8 hours.
The other ~37 hours were waits, and nearly all of them came from a gate, not from the work. No step needed new code
that should have taken more than minutes. The target is one class-b PR the hub agent opens, merges, and verifies in under 45 minutes,
with only the tenant's SSO and model sign-ins left to a person.

## Timeline

| When (CT) | Event | Source |
|---|---|---|
| Dec 9 2:09 PM | Owner posts the Stage 1 brief for `axle-maint` | deployments thread |
| Dec 9 2:12-2:22 PM | Deployment persona stops: onboarding edits `hub/values.yaml` and the bootstrap tenants list, which are core (red, human merge) | onboarding tracker |
| Dec 9 3:01-3:05 PM | Owner asks for "no red PRs". Hub admin assistant finds root cause; a coding agent builds the class-b registration mechanism | onboarding migration |
| Dec 9 3:32-3:35 PM | Registration aggregation PR, roster seed PR (stacked), and Terraform `roster_file` PR opened as drafts | platform PRs |
| Dec 9 3:47-8:15 PM | Owner approves red merges in the thread; hub admin assistant refuses (policy says a human merges red) until approval arrives through an approved owner control channel | deployments thread |
| Dec 9 4:40 PM | Merges refused: GitHub native stack ("Merging stacked PRs via this endpoint is not supported"). Terraform `plan` blocked by a stale state lock created Dec 8 11:52 AM CT | onboarding migration |
| Dec 9 9:21-9:38 PM | Owner merges registration and roster PRs; hub admin assistant clears the stale lock (authorized, backed up), Terraform plan passes, merged | platform PRs |
| Dec 9 9:39-9:51 PM | A coding agent opens the one-time migration PR (core) and the `axle-maint` spoke PR (class b, stacked). Pack signing missing: no `tenants/axle-maint` pack, no Cloud Build path | fleet PRs |
| Dec 9 9:52 PM - Dec 10 11:30 AM | Nothing moves. Green PRs had no owner overnight | deployments thread |
| Dec 10 11:36 AM - 3:01 PM | Tenant pack PR merged at 2:57 PM; pack-signing build signs it; pack-pin PR pins the digest (stacked again) | packs and fleet PRs |
| Dec 10 3 PM - Dec 11 8:51 AM | Migration PR held for a canary soak window (self-imposed hold, not a policy) | onboarding migration |
| Dec 11 8:51-9:03 AM | Owner waives soak window. Migration PR behind `main`: merge tool will not auto-update core, `update-branch` returns 403 on stacked PRs. Owner merges via async merge at 9:03 AM | fleet migration PR |
| Dec 11 9:03-9:51 AM | Migration PR breaks `axle-argocd-bootstrap`: the `tenant-projects` ApplicationSet uses `clusterResourceWhitelist`, which the installed Argo CD v3.1.0 CRD lacks. Live spoke AppProjects are pruned; apps go `InvalidSpecError` (workloads not deleted) | onboarding migration |
| Dec 11 9:33 AM | Pack-pin PR merged (carries the spoke files; prior stacked spoke PR closed) | fleet pack-pin PR |
| Dec 11 9:51 AM / 10:05 AM | Static AppProjects restore PR restores AppProjects including `axle-maint`; platform bootstrap chart fix makes the chart Argo CD 3.1.0-safe | fleet and platform PRs |
| Dec 11 10:09 AM | `axle-maint` apps `OutOfSync`/`Degraded`: tenant GSA/IAM absent because tenant Terraform was never applied. Owner selects manual bootstrap pending Terraform | deployments thread |
| Dec 11 10:19 AM | Bootstrap chart pin blocked: the Control API cannot see the published chart version | deployments thread |
| Dec 11 ~10:20-11:40 AM | GSA, IAM, buckets, and board secret containers created by hand, labeled `axle-managed-by=manual-pending-terraform` | cloud resource labels |
| Dec 11 11:42 AM | Bucket config PR sets Pulse dashboards, datasets, and docs buckets | fleet config PR |
| Dec 11 ~11:47 AM | Spoke live: 3 Argo apps `Synced`/`Healthy`, gateway 3/3 | hub operations channel |
| Dec 14 | Still open: model sign-ins, chat team setup, browse-port egress, Terraform import | closeout tracker |

## Waits and root causes

| # | Wait | Wall time lost | Root cause | Fix (below) |
|---|---|---|---|---|
| 1 | Red-path stop, then building the class-b mechanism | ~7 h (Dec 9 2:12-9:21 PM) | Per-spoke config lived in core files (`hub/values.yaml`, bootstrap tenants list); the hub agent's grant is green/a/b | F1 |
| 2 | Approval channel mismatch | ~4 h, overlaps 1 | Owner's thread approval was not recognized; standing permissions lived in chat, not in `policies/hub-admin.yaml` | F6 |
| 3 | GitHub native stacked PRs | ~1.5 h (Dec 9 PM, Dec 11 AM) | Agents stacked PRs; REST merge and `update-branch` refuse stacks; restack caused a conflict on the pack-pin PR | F5 |
| 4 | Stale Terraform state lock | ~5 h, overlaps 1 | A cancelled CI plan left a 33-hour-old lock; nothing detects or clears it | F3 |
| 5 | Overnight stall | ~13.5 h (Dec 9 9:52 PM - Dec 10 11:30 AM) | Green PRs had no owner and no watchdog card | F6 |
| 6 | No signed pack for a new tenant | ~3.5 h (Dec 10) | No Cloud Build trigger on agent-packs `tenants/**` | F4 |
| 7 | Self-imposed soak hold | ~18 h wall (Dec 10 3 PM - Dec 11 8:51 AM) | Canary soak applied to a new isolated spoke that cannot affect others | F6 |
| 8 | Argo CD CRD break from the migration PR | ~1 h + live AppProjects pruned | CI rendered Helm but never server-side dry-ran against the live CRDs | F2 |
| 9 | Tenant IAM missing, then hand-made resources | ~1.5 h + Terraform debt | Tenant Terraform apply is a manual human step; no add-only auto-apply | F3 |
| 10 | Chart version not visible for the pin | ~0.5 h | Control API release catalog did not list the published chart | F2 |
| 11 | Day-2 gaps (sign-ins, chat team, egress, heartbeat) | ongoing | New spokes copy an older "stable" set that lacks model-auth reporting and the heartbeat probe; template defaults are open web and no team | F7 |

Total: ~37 h of waiting in 45.6 h wall.

## Plan: a new spoke in minutes, class b only, one command

F1. **No core files per spoke.** Finish the spoke-onboarding migration: every per-spoke fact lives in `spokes/<slug>/**` (values, modules, egress, pulse, `hub-registration.yaml`) and `roster.yaml`. Move the bootstrap tenants list (currently updated by hand in core) to a class-b file derived from `roster.yaml`, or enable the `spokes/*` ApplicationSet generator once Argo CD supports it. A custom policy set stays core; the default does not.

F2. **Preflight in CI, before merge.** Fleet CI runs `kubectl apply --dry-run=server` of the rendered bootstrap/hub/spoke manifests against the live cluster CRDs (read-only identity), checks that every pinned chart version exists in the registry, and runs the registration isolation guard. The Argo CD CRD mismatch would have failed here.

F3. **Terraform from the roster, add-only auto-apply.** Set `roster_file` to the fleet `roster.yaml` after a no-destroy plan (clear any pre-existing spoke certificate drift first). CI auto-applies on a roster change when the plan only adds; any change or destroy fails closed to a human. Model every per-tenant resource the spoke needs (GSA, WI, buckets including dashboards/datasets/docs, KMS key, board secret containers, DB user) so nothing is hand-made. Add a stale-lock check: a lock older than 2 h with no running job is reported with its id, and cleared under the same `if-generation-match` procedure.

F4. **Pack signing on merge.** Cloud Build trigger on agent-packs `tenants/**`: signs on merge and opens the class-a `spoke-pack-pin` PR automatically.

F5. **No native stacks for automation.** Agents open independent PRs or sequential ones; merges go through the merge queue (`--auto`). "Behind main" is never a blocker. The hub merge tool uses the merge queue/async endpoint.

F6. **Ownership and holds.** One tracking card per onboarding, watched by the hub watchdog; a green PR is picked up within 15 minutes. Standing permissions (red merge on green, no soak for new isolated spokes) are written into `policies/hub-admin.yaml`, not left in chat.

F7. **Day-1 complete template.** Promote the "stable" spoke set in `versions.yaml` at least every two weeks, so a new spoke starts with model-auth reporting (hub Pulse `/models` sign-in) and the heartbeat probe sidecar. Template defaults: `gateway.browser.webAccess: allowlist` (open is an explicit opt-in), chat team and channel created by the module hook with the spoke bot joined, heartbeat on from day 1.

F8. **One command.** `make spoke-new SLUG=<slug> REFERENCE=<slug>` (hub agent skill `spoke-onboarding` calls the same script): writes the spoke files, roster line, and tenant pack, runs F2 preflight locally, opens one fleet PR (class b) and one packs PR (class b), merges on green, waits for Argo, runs `tools/migrate/test-spoke.sh`, and posts the result in the thread.

Target timing for the next spoke: PRs open in 5 min, CI 10 min, merge + pack sign + Terraform add-only apply 10 min, Argo sync 10 min, acceptance 5 min: about 40 minutes, with two human steps left (tenant SSO sign-in, model subscription sign-in), about 5 minutes.

Acceptance for the plan: the next spoke (or a re-run on a scratch slug such as `acme`) completes with only green/a/b PRs, no hand-made cloud resources, and no wait longer than CI.
