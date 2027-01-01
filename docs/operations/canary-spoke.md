# The canary spoke (Brightwire Cloud hub)

| Field | Value |
|---|---|
| Status | **Superseded in part on 2026-12-07 by [ADR-017](../adr/ADR-017-tenant-a-is-the-feature-testbed.md).** The roster canary is `brightwire`, and Tenant A is the feature testbed. The customer-canary rules below still apply to any customer spoke that receives a candidate first. A rewrite for a canary that is not a customer is pending. Earlier status: proposed 2026-11-04. Takes effect when your-org-fleet `roster.yaml` `canary: tenant-c` merges (the PR named "roster: tenant-c is the fleet canary"). |
| Decision | Casey, 2026-11-04 3:18 PM CT, #fleet-health (post nq3pt4h3ojdm7r6djajzoh9qcy): "make tenant-c the canary spoke". Recorded as [ADR-016](../adr/ADR-016-tenant-c-is-the-canary.md). |
| Owner | Casey (decision and customer relationship). Hub agents and the hub admin assistant run the rollout ([rollout-pins](../skills/hub-admin/rollout-pins/SKILL.md)). |
| Card | Hub Planka 9000000000000001117 (parent 9000000000000001116) |

## 1. Summary

**Tenant C (`tenant-c`) is the fleet canary on the Brightwire Cloud GKE hub.** Every spoke chart, module
chart, gateway/sidecar/Pulse image and tenant-pack candidate lands on Tenant C first. It soaks there, then is
promoted to the other spokes in `roster.yaml` `order`. Tenant C is a paying customer, so this canary runs on
customer rules: changes land in its business day with a named watcher, the soak is longer (240 minutes), no hub agent
approves a canary pin alone, and rollback is a re-pin of the previous digest.

This replaces two earlier designs. The first was `tenant-a`, Brightwire's demo spoke (ADR-007), which moved to its
own Azure installation on 2026-11-02 and is being retired from GKE. The second was a fresh generic tenant,
`fleet-canary` (ADR-012 decision 1), which was never provisioned.

## 2. Every canary that exists or was planned

| Canary | Where it runs | Roster status | Purpose | Owner | Lifecycle |
|---|---|---|---|---|---|
| **`tenant-c`** | GKE `example-project-b`, namespace `spoke-tenant-c` | `canary` and first in `order` (fleet PR "GKE retire 2/3") | Fleet canary for every spoke-side candidate | Casey; hub agents operate | Current. Revisit if Tenant C leaves, or if a generic canary is funded again |
| `tenant-a` (GKE) | `spoke-tenant-a`; gateway 0/0 since an earlier fleet change, module pods still up | Was `canary` (ADR-007). Now `retired: migrated`, removed by an earlier fleet change | Was the demo plus canary | None on this hub; owned by the Tenant A Azure hub | Retiring: generic-canary CN13 / gate G3, runbook in an earlier fleet change, Terraform an earlier change |
| Tenant A on Azure | Separate installation, `tenant-a/tenant-a-fleet` (AKS); its own roster `canary: tenant-a` | Not on this hub | Azure canary, product demo, Tenant D rehearsal (U17b) | Tenant A Azure hub admin | Standing. Never shares a release lane with this hub (ADR-012 consequences) |
| `fleet-canary` ("Axle Canary") | Never provisioned: no Terraform slug, namespace, roster or seed entry | None | Planned generic canary (ADR-012) | Was hub engineering | **Superseded by ADR-016.** Built artifacts are in section 6 |
| `canary` (legacy) | Removed 2026-10-07. It was dropped from the Terraform CI tfvars `tenant_slugs` then | Control API row `decommissioned` | Phase 5 test bed | None | Done. Leftovers: KMS key name `tenant-canary` (cannot be deleted) and a retention-locked audit bucket |
| `brightwire` as ad-hoc canary | `spoke-example` | Second in `order` | Used as the live canary on 2026-11-04 for WEB-U10 and FR-P2-5 while Tenant A was down (Casey approved Brightwire-only steps) | Casey | Ends with this change. Brightwire is the **second** stage, and the module canary where Tenant C lacks the module (section 4.4) |
| EC delegation canary namespace | Not found | None | Named in the brief. No such namespace, PR, plan or card was found in your-org-fleet, axle, agent-packs, the hub-admin job notes or the archived memory (searched 2026-11-04) | n/a | Nothing to retire. If Casey means a specific proposal, link it on the card and it gets a row here |
| The hub | `hub`, `platform` | n/a | The hub is its own canary for hub charts (guide section 9) | Casey | Unchanged |

### Why fleet-health counted 9 tenants while GKE had 7 spoke namespaces

- GKE has 7 `spoke-*` namespaces (tenant-a, brightwire, tenant-b, tenant-c, tenant-d, tenant-e,
  tenant-f) plus `hub`.
- The Control API seed (`platform/control-api-roster`, read 2026-11-04) has 8 rows: `hub` plus those 7.
- Fleet-health counts the rows of `GET /api/tenants`, which are every row not `decommissioned`. A 9th live row can
  only come from `POST /api/tenants` (`source: api`). The roster seed never retires such a row
  (`services/control-api/src/tenants.js` only retires `source = 'roster'` rows). This session could not call
  `tenants_list` (Axle MCP was not permitted), so the 9th slug is **unverified**. Check `tenants_list`. If the extra
  row is a test or legacy slug, decommission it through the API, or add it to the fleet roster if it is real.
- After an earlier fleet change the seed has 7 rows (hub plus 6 spokes) and `tenant-a` reads `decommissioned`. After the follow-up fleet change and the runbook, GKE has 6 spoke namespaces.

## 3. What "Tenant C is the canary" means

- **Gets changes first.** Candidate pins go only in `spokes/tenant-c/values.yaml` (`chartVersion`, `images.*`,
  `pack.*`) and `spokes/tenant-c/modules.yaml` (entry `version`). Nothing else changes in that PR. The stable
  pin (`versions.yaml`, then the other spokes in `order`) moves only after promotion.
- **Order after the canary:** `brightwire`, `tenant-b`, `tenant-f`, `tenant-d`, `tenant-e`
  (`roster.yaml` `order`). Argo has no per-spoke sync waves. The `spokes` ApplicationSet syncs a spoke as soon as its
  own files change, so the order is enforced by which file a PR pins, not by Argo.
- **Not delegated.** `policies/delegation.yaml` `pack-pin.targets` and `seat-activation.targets` are `[]`, so a canary
  pin or seat is a human decision. With `[canary]`, hub agents would approve pins on a customer spoke alone.
- **Merge class b.** `spokes/tenant-c/**` stays class b. The old demo canary's class-a rule leaves with it.
  An earlier fleet change (pack-pin PRs class a, hub agent merges) would reopen this for all spokes, so it is a
  separate decision.
- **Pack.** The canary soaks the recomposed, signed `tenant-tenant-c` pack (ADR-007 decision 5). A spoke-base
  release reaches it the same way.
- **Lessons.** Lesson settling reads the canary from the roster. It no longer has `tenant-a` built in.

## 4. Soak, promotion and rollback (proposed)

### 4.1 Window

Land a canary pin **Monday to Thursday, 08:00 to 11:00 America/Chicago**, after the idle check in
[spoke-diagnostics](../skills/hub-admin/spoke-diagnostics/SKILL.md) ("Before a pin": no active agent turn). The soak
then runs through Tenant C's working day, with real use and a watcher present. No canary pins on Friday,
weekends, US holidays, or after 11:00 CT. Hub-only changes (hub charts, the hub pack) are outside this rule.

### 4.2 Soak length

`roster.yaml` `soakMinutes: 240` (was 60 on the demo canary). A gateway, sidecar or spoke-chart change also waits
for the next business morning before promotion, so it has run through one full business day.

### 4.3 Promotion criteria (all must hold; record them in the promotion PR body)

1. Argo `Synced/Healthy` for `spoke-tenant-c` and each module Application.
2. `GET /api/tenants/tenant-c/telemetry?history=20` `ok`, no hash drift.
3. Edge backend: `tenant-c.axle.example.com` and every module hostname answer 200 from outside. Argo health
   is not edge health (guide section 9).
4. One live agent turn on the Teams channel through `POST /api/tenants/tenant-c/verify-turns`
   ([spoke-acceptance](../skills/hub-admin/spoke-acceptance/SKILL.md)). For a module pin, that module's acceptance check.
5. During the soak: no new hub ticket, lesson or support request from Tenant C that traces to the change, no
   new RED in fleet-health, and no spend spike on the tenant key.
6. Named watcher on the card: the hub admin assistant or Casey. For gateway and chart changes, Casey confirms on
   the card that the customer reported nothing.

The promotion PR title keeps the guide's form: `pins: <artifact> <old> -> <new> (canary soaked <n>h)`.

### 4.4 Coverage gaps

Tenant C runs planka, twenty, rag-api, akaunting, docs and site, with **Teams** as its channel. The Mattermost
module and channel are off, and it has no open-webui or documenso. For a candidate that touches only those paths, the
first spoke in `order` that runs the path is its canary: `brightwire` for documenso, the Mattermost channel and
open-webui. It gets the same soak and criteria. The PR states which spoke canaried it and why.

### 4.5 Rollback

Re-pin the previous digest or version in `spokes/tenant-c/*` with one PR that says why
([rollout-pins](../skills/hub-admin/rollout-pins/SKILL.md) "Roll back"). Merge it as soon as checks are green, at any
hour, because a broken customer canary is an incident. Verify with 4.3 items 1 to 4. Then open a card for the cause.
Do not revert the platform change first. If Tenant C users saw the breakage, Casey tells them (section 7).

### 4.6 Before the first canary release

Tenant C is **behind** the fleet: spoke chart `0.0.0-dev.20261019214117`, while `versions.yaml` has
`0.0.0-dev.20261028170748` and Brightwire runs `0.0.0-dev.20261104120113`. The first canary step should be a catch-up
to what the fleet already runs (`versions.yaml`), soaked under 4.3, before any new candidate lands. Otherwise the
first canary release carries two weeks of chart changes at once. The same applies to images that Brightwire already
runs ahead of it.

## 5. Where rollout order is defined (and what changed)

| Place | Change |
|---|---|
| your-org-fleet `roster.yaml` | `canary: tenant-c`, first in `order`, `soakMinutes: 240`; `tenant-a` in `retired` (earlier fleet changes) |
| your-org-fleet `policies/delegation.yaml` | `pack-pin` / `seat-activation` targets `[]` (earlier fleet change) |
| your-org-fleet `policies/merge-classes.yaml` | demo-canary class-a rule removed; canary is class b (earlier fleet change) |
| your-org-fleet `README.md` canary section, bootstrap tenant descriptions | Tenant C (earlier fleet change) |
| axle `docs/operations/fleet-operations-guide.md` section 9 | points here (this PR) |
| axle `docs/skills/hub-admin/rollout-pins` | reads the roster canary and these rules  |
| axle Control API `lessons.js` | canary from the roster (earlier axle change) |
| agent-packs `fleet-health` / hub-fleet-health cron | membership check; the canary is not special-cased in the sweep (an earlier packs change) |
| Argo CD | no change: no sync waves per spoke. Order lives in which file is pinned |
| `tools/migrate/provision-spoke.sh` | still defaults `--reference` to the roster canary. From now on, pass `--reference` explicitly and apply the guide section 7 resets (ADR-016 decision 5) |

## 6. Canary-only artifacts that become redundant (proposed retirement; nothing deleted here)

| Artifact | Proposal | Who |
|---|---|---|
| ADR-012 decision 1 (`fleet-canary`), generic-canary plan units 2 to 12 | Superseded by ADR-016; plan marked so (this PR) | this PR |
| Planka board "Generic canary spoke" (board ID from the installation's private configuration; stop if missing): CN02 to CN12 | Move to Done with the comment "superseded by ADR-016 (Tenant C is the canary)"; CN13 = the GKE Tenant A retirement  | hub admin assistant, after Casey's merge of an earlier fleet change |
| `your-org/fleet-repo-canary-content` (CN02, seeded) | Archive (read-only) | Casey (org admin) |
| draft `tenant-fleet-canary` pack (draft since 2026-10-23) | Close as superseded | Casey or hub admin |
| `fleet-canary` in the tenant-leak regex | Keep. It is harmless and still blocks the slug in shared packs | none |
| an earlier fleet change (Website U10 staged on tenant-a) | Close; U10 canaries on tenant-c (the tenant-c part of the earlier fleet change) | Casey or hub admin |
| `hub/values.yaml` specialist-roster comment "fleet-canary step" | Reword when the next hub PR touches it | next hub PR |
| The GKE `tenant-a` spoke | Removed by an earlier fleet change and its runbook; Terraform keeps its CMEK and backups  | Casey |
| Legacy `canary` leftovers (KMS key name, retention-locked audit bucket) | Keep. They cannot be deleted early and cost nothing | none |
| `~/axle-work/delete-canary-llm-keys.sh` (Mac Studio scratch) | Leave. It refers to the legacy `canary` keys | none |

## 7. Tenant C customer: Casey must tell them

Being the canary changes what Tenant C users experience, so **Casey tells the Tenant C customer before
the first canary pin lands**. Nobody on the hub contacts the customer. Points to cover:

- Their workspace gets platform updates first, on Monday to Thursday mornings, and is watched the same day.
- An update may restart their agent once (a minute or two) and could carry a defect the other spokes never see.
  Rollback is fast, but they may notice.
- Who they tell when something looks wrong, and that a report during a soak stops the rollout.
- Whether they agree. If they do not, the canary goes back to a choice between `brightwire` (internal) and funding
  `fleet-canary`. Either is a one-line roster PR.

Suggested note (Casey edits and sends): "From <date>, Tenant C will receive Axle platform updates a few hours to
a day before our other customers, usually on weekday mornings, and we watch each one closely that day. You may
occasionally see your assistant restart briefly. If anything looks off, tell <contact> and we will roll it back the
same day."

## 8. What Casey approves

1. Tenant C as canary, and that the customer is told (section 7): merge an earlier fleet change (core).
2. `soakMinutes: 240`, the Monday-to-Thursday 08:00 to 11:00 CT window and the promotion criteria (section 4).
   Change them in that fleet PR before merging if different.
3. No agent-alone approvals on the canary (`targets: []`). Re-delegating later is `- canary` in a core PR.
4. The catch-up step before the first canary release (4.6).
5. Retirements in section 6 (archive `fleet-canary-content`, close the draft `tenant-fleet-canary` pack PR).
6. ADR-016 (this PR: `docs/adr/**` is class b).

## 9. Plain summary for Casey

Tenant C is now the canary. Every update goes to Tenant C first on a weekday morning, gets watched for at
least four hours (gateway and chart changes until the next morning), and only then goes to Brightwire and the rest. If
something breaks, we re-pin the previous version the same hour. Agents can no longer approve canary pins by
themselves, because Tenant C is a real customer. You need to tell Tenant C before the first update lands.
Tenant A is off the GKE canary role and is being retired from GKE, with its backups kept. The `fleet-canary` tenant
we planned in October was never built, so its leftovers can be archived. Tenant C is two weeks behind on the
spoke chart, so the first canary step is a catch-up.
