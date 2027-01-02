# Governance policy: product requirements

| Field | Value |
|---|---|
| Status | v0.3 accepted by the owner on 2026-10-06. Implementation follows the [plan](../plan/governance-policy-plan.md). The critic pass (board card GP00) runs against this text; its findings become v0.4 |
| Author | v0.1 Cursor, from the owner's 2026-10-06 direction, against main `1d725e9`. v0.2 and v0.3 the hub-admin assistant, from the owner's 2026-10-06 review, the three-colour merge direction, and the decisions on section 14 |
| Critic | v0.1 was reviewed on 2026-10-06 by the hub-admin assistant in a separate session; the findings are folded into v0.2 (section 16). The critic pass by a different model family (the reviewer seat, card GP00) runs against v0.3 after acceptance; findings become v0.4 |
| Plan | [Governance policy plan](../plan/governance-policy-plan.md) v0.1 (draft, same review) |
| Date | 2026-10-06 |
| Cost estimate | No build allowance. Docs review only. Run cost USD 0 |
| Parent | [Human role ladder](human-role-ladder-prd.md); [MCP decision surface](operator-mcp-decisions-prd.md); ADR-006; ADR-010; [platform PRD](axle-platform-prd.md) §9 and §14.1; [merge classes plan](../plan/merge-classes-plan.md) |
| Companions | `services/control-api/src/oidc.js`; `services/control-api/src/scopes.js`; `services/control-api/operator-contract.json`; `services/control-api/src/automerge.js`; `services/mcp-axle/src/edge.js`; [DNS changes skill](../skills/hub-admin/dns-changes/SKILL.md); [Terraform apply skill](../skills/hub-admin/terraform-apply/SKILL.md); fleet `policies/merge-classes.yaml`; fleet `policies/delegation.yaml` |

Who may do what in Axle is written once, in a governance policy the server loads. Skills, the wiki, and Pulse read that policy. They do not restate it. Where no server is on the path of an action yet, the policy says so, and says which control holds the line until one is.

## 1. Problem and goals

The same authority is written in several places that can disagree. ADR-006 has an approval table. Hub-admin skills say who may run them. `oidc.js` maps Keycloak groups to a role. `scopes.js` hardcodes what that role may call. Fleet values list publisher emails. The fleet repo holds two more policy files, `policies/merge-classes.yaml` for merges and `policies/delegation.yaml` for request bounds, each with its own vocabulary. `operator_capabilities` reports a static contract and a few environment flags, not the caller's allowed actions.

A sentence in a skill or a wiki page is not a control. A message from Mattermost, Planka, a web page, or a tool result can talk an agent past prose. It cannot talk the server past a check that never reads that message as authority.

A rule in a YAML file is also not a control until something on the path of the action reads it. Most of the hub admin's hand actions today (DNS, Terraform apply, secret values, merges on GitHub) never pass through the Control API. This document is honest about which rows the server can refuse today and which rows are a decision record until a typed operation exists (section 6.1).

| Goal | Evidence of success |
|---|---|
| G1 One policy | For DNS, production publish, Terraform apply, a merge of any colour, and secret minting, a reader can point at one action id and no second prose rule. The merge path globs and the delegation bounds are referenced from the policy, not restated beside it |
| G2 Core stays generic | The template in this repo has no enterprise or customer name. A fleet file starts from it and overrides it |
| G3 The server enforces where it is on the path | For every action whose enforcement point is the Control API or the MCP server, allow or refuse comes from the effective policy. For every other action the policy names the control that holds the line today and the card that moves it behind the server |
| G4 Assistants are narrower than the human | An assistant's grant is the intersection of its human's grant and the policy's assistant clause. It can be withheld. It cannot be widened |
| G5 Hub agents stay separate | A grant to the hub-admin assistant does not grant the hub agent, and the reverse is also refused. That split is in the safety floor |
| G6 Humans can see it | Hub Pulse renders a read-only "who can do what" page from the effective policy. A rule change is a reviewed pull request in the fleet repo |

## 2. Non-goals

- This document does not add a policy file, a schema package, or a runtime check. Those are the implementation that follows acceptance.
- It does not invent a new human role. The product names stay spoke user, spoke admin, hub admin, spoke agent, and hub agent ([role ladder](human-role-ladder-prd.md)).
- It does not make the assistant a role, a Keycloak group, or an admin.
- It does not let Pulse write a rule. A later edit flow may open a pull request. It is not in v1 (D4).
- It does not replace per-user data grants. An HR document a spoke user cannot see stays a data grant, not a row in this policy.
- It does not move the hub token into the policy. Break-glass stays the audited window in ADR-006 (5). An overlay cannot mint that token or lengthen the window.
- It does not move the merge path globs out of `policies/merge-classes.yaml` in v1. The policy references that file for the colour of a path (section 4.2). Folding the globs into the policy is a later version.

## 3. Principals

People, agents, and the control plane are the principals. The assistant is a mode of a person, described in section 7.

| Principal | Kind | Reach | What the policy is for |
|---|---|---|---|
| Hub admin | Human. Keycloak group `hub-admins` in the hub realm | The hub and every spoke | Enterprise operations. Core approval. The only person who can hold the human-only actions |
| Spoke admin | Human. Group `spoke-admins` in that spoke's realm | That spoke | Approves production publish and rollback. Manages that spoke. Does not gain hub tools or another spoke |
| Spoke user | Human. Group `spoke-users` in that spoke's realm | That spoke | Works with agents and builds the dev site. Can request a publish. Cannot approve one |
| Hub agent | Agent on the hub gateway. Seven personas, one machine role each (`scopes.js` `ROLES`). Never an admin role | Hub routines inside the role's scopes | Propose and request. The policy keeps DNS, Terraform apply, IAM, egress, secret values, and publish approval off this principal. v1 treats every hub persona alike; a `roles` qualifier is reserved for a later version (D7 is the first case that would use it) |
| Spoke agent | Agent on a spoke gateway, including that spoke's reviewer persona | That spoke's governed tools | Builds and previews. Can request a publish. Cannot approve it. The spoke's reviewer persona is the approval of record for a green merge (section 4.2) |
| Control plane | The Control API acting as itself on a mechanical gate: a reviewer verdict plus green checks, a verified approval record, a matching plan | What the policy names, nothing else | Names the applier of a merge or a release so that proposer, approver, and applier are three principals, never one (ADR-006 (1) 4) |
| Hub-admin assistant | Not a principal. An AI client acting for a signed-in hub admin over Axle MCP | At most that hub admin's grant, often less | The policy names which of the human's actions the assistant may perform, and which need the human's own confirmation |
| Spoke-admin assistant, spoke-user assistant | The same mode, for those humans | At most that human, on that spoke | A spoke user's assistant cannot approve a publish, because the user cannot |

No agent holds an admin role. No group maps to `admin`. That is already true in `scopes.js` and it becomes a floor rule.

Spoke admin and spoke user are the groups in an earlier change. Until that change is merged, the Control API still maps only `hub-admins` to `hub-admin`. The retired `operators` group maps to nothing. This PRD specifies the policy those groups will be evaluated against. It does not depend on the email publisher list remaining an authority. That Keycloak publish-roles change also supersedes decision D1 of the [Pulse Website review PRD](pulse-website-review-prd.md), which chose the publisher list over a Keycloak group so there would be one source of truth; with that change, the group is that source and the list is the transition (section 10).

## 4. Policy schema

The file is YAML. The template will live at `policies/governance.yaml` in this repo. The sketch below is the shape, not the shipped file. Appendix A fills in the first rules. Appendix B is an example fleet file and is not part of core.

```yaml
apiVersion: axle.dev/governance/v1
kind: GovernancePolicy
layer: template            # template | fleet | spoke
id: axle-default
version: "0.2.0"
extends: null              # a fleet file extends the template id; a spoke extends its fleet
references:
  mergeColours: policies/merge-classes.yaml   # path globs per repo and colour (section 4.2)
  delegation: policies/delegation.yaml        # request bounds a hub persona may approve inside
actions:
  dns.record.low:
    resource: dns.record
    enforcement: advisory       # control-api | mcp-edge | github | gh-environment | gcp-iam | advisory
    skill: docs/skills/hub-admin/dns-changes/SKILL.md
    rationale: >
      Validation records, names that do not exist yet, and a lower TTL
      do not move traffic or mail.
rules:
  dns.record.low:               # rules are keyed by action id; one rule per action
    override: configurable      # forbidden | tighten-only | configurable
    resource:
      class: [validation, new-name, ttl-lower]
    principals:
      hub-admin: allow
      hub-agent: deny
      spoke-admin: deny
      spoke-user: deny
      spoke-agent: deny
      control-plane: deny
    assistants:
      hub-admin: allow
    approval: none
floor:                          # invariants checked on the effective policy, after every layer (section 5.1)
  - no-agent-admin
  - assistant-subset-of-human
  - hub-agent-not-assistant
  - terraform-plan-match
  - merge-red-needs-human
```

| Field | Meaning |
|---|---|
| `layer` | Which file this is. The loader refuses a template that claims to be a fleet file |
| `extends` | The parent id. A fleet file extends the template. A spoke extends its fleet. A file with the wrong parent fails CI |
| `references` | The two existing policy files the rules lean on. The policy does not copy their contents. A reference that does not resolve fails CI |
| `actions` | The closed catalog, keyed by action id. An override cannot invent an action id in v1 |
| `enforcement` | Where the check runs today (section 6.1). `advisory` means no server is on the path and the policy is a decision record plus the controls section 6.1 names. An override cannot change this field |
| `skill` | Path of the procedure. The wiki links here. The skill does not copy the rule |
| `rationale` | Why the rule exists, in one or two sentences. The wiki may quote this. It must not quote `principals` or `approval` |
| `rules` | One statement per action id. A child file restates the action id it changes and nothing else |
| `groups` | Fleet layer only. Maps additional Keycloak group names onto an existing principal kind, for example a `change-managers` group onto `hub-admin`. It cannot create a kind, and it cannot map a group onto an agent kind (D2) |
| `override` | How a child layer may change the rule as a whole. Section 5.2. Field-level limits are the `floor` invariants, which a child cannot break even on a configurable rule |
| `resource.class` | A condition the enforcement point can evaluate. For DNS, the class is derived from record type, whether the name already exists in the zone, and whether the change deletes or moves traffic or mail (section 4.1). For a merge, the class is the colour of the touched paths (section 4.2) |
| `principals` | Allow or deny per principal kind. Omitted means deny |
| `assistants` | Allow or deny for an assistant of that human. Omitted means the assistant is denied |
| `approval` | `none`, `humanConfirmation`, `approvedPlan`, `humanOfRecord`, `breakGlassWindow`, `inPerson`, `agentAttestation`, or an `anyOf` / `allOf` of those. `humanConfirmation` is the existing one-use confirmation bound to the human's subject, action, and resource hash, accepted on the browser page. `approvedPlan` is a merged pull request the server can read whose named diff matches the change. `humanOfRecord` is a human approval GitHub (or the fleet repo) records on that pull request. `breakGlassWindow` is an open break-glass record for this hub (ADR-006 (5)). `inPerson` means the human performs the act on their own credential and no server record exists because no server is on the path; it is legal only with `assistants` empty. `agentAttestation` is a persona's recorded, unverified attestation (ADR-006 (4), interim gate); it is legal only where section 4.3 says. A sentence in chat is none of these |
| `when` | Conditions that must all be true before an allow applies: `spokeReviewerApproved`, `hubReviewerApproved`, `checksGreen`, `planMatchesApprovedDiff`, `tenantGateOpen`. A child may add a condition. Removing one that a floor invariant names fails CI |
| `floor` | The invariant ids the loader checks on the effective policy (section 5.1). The template lists them. A child cannot remove one |

The first catalog is the rules in the table below. Later actions are added by a pull request to the template, not by a fleet file. The enforcement column is today's truth; section 6.1 says what moves it.

| Action | Template grant | Approval | Enforcement today | Override |
|---|---|---|---|---|
| `dns.record.low` | Hub admin. Assistant of hub admin. Hub agent denied | None | advisory (gcloud on the hub admin's identity; Terraform PR for the hub zone) | Configurable. A child may require a confirmation or make it in-person. It may not grant a hub agent |
| `dns.record.moving` | Hub admin. Assistant of hub admin. Hub agent denied | `anyOf: [approvedPlan, humanConfirmation]` | advisory | Tighten-only on the approval. A child may require the human. It may not drop the approval |
| `dns.zone.ns` | Hub admin only, inside a recorded break-glass window. Assistants and agents denied | `allOf: [humanOfRecord, breakGlassWindow]` | gcp-iam, plus the break-glass record on the Control API | Forbidden |
| `dns.record.request` | Hub agent files a request of kind `dns-record` on the Control API (name, type, value, reason). Spoke agents denied on hub DNS. The request is not a change | None | control-api | Tighten-only |
| `pr.merge.green` | The spoke's reviewer persona is the approval of record on a green path; checks green; the control plane merges. Hub admin and assistant may also merge | `when: [spokeReviewerApproved, checksGreen]` | control-api (`automerge.js`) and GitHub branch protection | Tighten-only. A child may make a green path yellow or red. It may not make a path green outside that spoke's content repo or its delegated fleet paths |
| `pr.merge.yellow` | In the template, yellow paths behave as red: hub admin's approval of record, control plane denied (D3). The fleet file turns yellow on: the hub reviewer persona is the approval of record, checks green, the control plane merges. Hub admin and assistant may also merge. This repository is not on that path: `REVIEW_AUTO_MERGE` (`controlApi.reviewer.autoMerge`) does not list it (section 4.2) | Template `humanOfRecord`; fleet `when: [hubReviewerApproved, checksGreen]` | control-api (`automerge.js`) and GitHub branch protection | Configurable. A fleet file may turn it on as above or leave it. A spoke file may only make a path red. It may not grant a spoke agent |
| `pr.merge.red` | Hub admin's approval of record. The assistant may execute the merge once that approval exists; it may not supply it. Agents denied. On a path flagged `core`, the reviewer persona's verdict is recorded as `comment` and the approval must be on GitHub | `humanOfRecord` | github (branch protection, CODEOWNERS) | Forbidden to drop the human or to remove the `core` flag from a path. A child may add paths and flags |
| `auth.oidc.change`, `secrets.config.change`, `iam.change`, `egress.change`, `hub-values.change` | Hub admin. Assistant may prepare the pull request | `humanConfirmation` before merge or apply | github (these are red paths); apply is `terraform.apply` | Forbidden to drop the confirmation or to grant an agent |
| `secrets.version.mint` | Hub admin, in person. Assistant denied. Agents denied | `inPerson` | gcp-iam | Forbidden |
| `egress.acl.change` | Hub admin, in person. This is a widening of who or what may connect | `inPerson` | gcp-iam, admission | Forbidden |
| `customer.go-live` | Hub admin, in person. Pointing a customer hostname at production, in any zone | `inPerson` | advisory (gcloud, or the customer's registrar) | Forbidden |
| `terraform.apply` | Assistant of hub admin only when the plan's addresses match an approved expected diff. Hub agent denied | The match is required | gh-environment (`terraform-apply` reviewer) today; laptop path is break-glass | Configurable toward human-only. `planMatchesApprovedDiff` is a floor invariant |
| `site.publish`, `site.rollback` | Spoke admin of that spoke, and hub admin. Spoke user denied. Agents denied, except the interim in section 4.3 | `humanConfirmation` by the approving human | control-api | Spoke layer may withhold the assistant or add a condition. Forbidden to grant a spoke user |
| `site.publish.request` | Spoke user, spoke admin, spoke agent, hub admin, for that spoke | None | control-api | Tighten-only |

`dns.record.low` is a validation or ownership record (a TXT, or a challenge CNAME), a name that has no record yet in the zone, or a TTL decrease. `dns.record.moving` is an A, AAAA, or CNAME on a name that already answers, an MX, SPF, DKIM, or DMARC change, an NS delegation for a subdomain, or any delete. `dns.zone.ns` is the NS set of a zone itself. Those classes are conditions, so the template does not name a zone or a project.

`secrets.version.mint` is writing a secret value. Creating an empty secret container (`secrets:provision` on a hub-agent role today) is a different action and is not this row. The human-only rule is the value.

`egress.change` is a pull request that edits egress intent and still needs the hub admin's confirmation. `egress.acl.change` is the live widening. The assistant does not get the second one. Splitting them keeps "prepare a reviewed change" and "open the network" from collapsing into one grant.

Empty `principals` and empty `assistants` deny. An unknown action denies. A missing policy denies.

### 4.1 DNS, as policy, and what the skill keeps

Today [dns-changes](../skills/hub-admin/dns-changes/SKILL.md) holds both the authority and the procedure. After this policy is accepted, the skill loses the authority paragraph and keeps the procedure.

The policy entries are `dns.record.low`, `dns.record.moving`, `dns.zone.ns`, and `dns.record.request` in the table above. The hub-admin assistant is allowed the low class with no extra sign-off, and the moving class only with an approved plan or the hub admin's confirmation. Hub agents get the request kind only. A Mattermost post, a Planka card, or a page that says the assistant is allowed to delete a zone does not match `approvedPlan` or `humanConfirmation`.

Class precedence. The classes overlap at one point: a new A or CNAME on a customer-facing hostname is "new-name" by the low rule and is also a go-live. `customer.go-live` wins. Any record that makes a customer-facing name resolve to the production edge is `customer.go-live` whether or not the name existed, and stays in person. The classifier applies that test first, then `dns.zone.ns`, then moving, then low.

Who computes the class. The class is computed at the enforcement point, from the zone, not from the request text. "Name already exists" is a lookup against the authoritative zone, not a public resolver, which can lag or be poisoned. While the enforcement point is advisory (section 6.1), the skill tells the assistant to list the record set first and to classify from that listing; that is procedure, and the audit of an advisory row carries the listing. When DNS becomes a typed Control API operation, the Control API does the lookup and the assistant's classification is ignored.

The request kind. A hub agent that needs a record files `requests.create` with kind `dns-record` on the Control API. That is a record with an id, visible in `operator_capabilities` consumers and in Pulse, and it is what `approvedPlan` can cite for the moving class. A card or a thread post is not a request; it is how the agent tells people the request exists.

The skill that remains is the procedure: list the current record, write the diff, choose the TTL, apply through the documented mechanism for that zone, verify at the authoritative server and a public resolver, and post the diff. Its stop section becomes "if the policy denies the action, stop." It does not say who is allowed.

### 4.2 Merge colours

The owner's direction, 2026-10-06: three levels, named by who can merge. Green, the spoke agent. Yellow, the hub agent. Red, the hub admin, and by extension the hub admin's assistant.

The policy keeps those three names and adds one refinement so separation of duties holds: the colour names the approval of record, and the control plane is the applier. An authoring persona never approves its own pull request. "The spoke agent merges" means the spoke's own reviewer persona's `approve` is sufficient and the Control API presses merge. "The hub agent merges" means the hub reviewer persona's `approve` is sufficient. "The hub admin merges" means a human approval of record is required; once it exists, the merge is mechanical and the assistant may execute it. The human act in red is the approval, not the button. That matches the role ladder's rule that a protected decision stores the person.

| Colour | Approval of record | Applier | Where it exists today | Today's class |
|---|---|---|---|---|
| Green | The spoke's reviewer persona, plus green checks | Control plane | Tenant content repos on the routine paths (`wiki/**`, `datasets/**`, `dashboards/**`, `content/**`, `site/**`), and the fleet paths delegated to a tenant (`reviewer.tenantAutoMerge.paths`, for example `spokes/<slug>/site.yaml`) | Tenant routine (ADR-006 (4) footnote) |
| Yellow | The hub reviewer persona, plus green checks | Control plane | Hub repos other than this repository: docs, plans, PRDs, tools, spoke-side charts and services, skill prose, pins along the canary path. That repository is not on reviewer auto-merge (section 4.2) | Class A |
| Red | A hub admin, on GitHub or through the confirmation page | Control plane, or the hub admin, or the assistant after the approval exists | Everything else. Paths flagged `core` (today's Class C globs: `terraform/**`, `policies/**`, `charts/axle-platform/**`, the control-api, governed-gateway, and secrets templates, `services/control-api/src/{auth,scopes,tokens}.js`, admission and network policy, `.github/**`, `CODEOWNERS`) additionally record the reviewer verdict as `comment` and require the approval on GitHub | Class B, and Class C as red with `core` |

This repository is not on reviewer auto-merge. `REVIEW_AUTO_MERGE` (`controlApi.reviewer.autoMerge`) does not list it. Hub agents (the hub's GitHub App and the hub reviewer) do not merge that repository to `main`. Until a main ruleset exists, the owner merges green and yellow pull requests there. The maintainer bot may merge a red pull request through the axle-maintainer GitHub App, never as a human account, once every required CI check is green and the branch is up to date, without waiting for a ruleset. The owner still merges a change to a maintainer policy file, an identity, authentication, or delegated-auth change, and a change under .github/workflows. The bot does not approve a pull request, tag a release, change settings, secrets, or visibility, force-push, or bypass branch protection. After the ruleset exists, merges follow the merge classes through the ruleset. The ruleset gives the hub's GitHub App no bypass. The yellow row above is the approval of record on other hub repositories. It does not put this repository on the auto-merge map.

Rules that carry over from the merge-classes plan unchanged: a pull request's colour is the highest colour of any file it touches; an unlisted path is red; the globs per repository stay in `policies/merge-classes.yaml`, renamed to the colours in the same change that ships this policy, and `governance.yaml` references that file instead of copying it; the reviewer persona may not approve a pull request that weakens a floor rule, whatever the colour.

What changes: today's Class B and Class C both become red, because both need a human. The `core` flag keeps the one difference that matters (the reviewer may not be the approval of record). Today's Class A automerge gains a principal, the control plane, so the live path is modelled. That does not list this repository on `REVIEW_AUTO_MERGE` (`controlApi.reviewer.autoMerge`). Green is the name for the tenant-routine class that ADR-006 already has and the merge-classes plan did not name.

The template default is the tight one (D3): a new hub treats yellow paths as red until its fleet file turns yellow on. The exemplar fleet file does that on day one (appendix B), so nothing changes for this fleet. The colour rename also settles today's Class B list (D10): ADRs stay red; `docs/plan/**` and `docs/prd/**` are already yellow; every other B path is listed in the rename pull request with a colour each, and that pull request is the soak decision the merge-classes plan deferred to MC51.

Red after approval (D9): on every red path, `core` included, the assistant may execute the merge once the hub admin's approval is on record. The stored approver is the human. This is what the hub admin's attended tooling already does today.

A spoke file may turn a green path yellow or red for that spoke. It may not add a green path outside that spoke's content repo or the fleet paths already delegated to it. A fleet file may turn a yellow path red, and may promote a red path to yellow only when the path is not `core`; the soak note of the merge-classes plan (MC51) is where that promotion is decided.

### 4.3 Site publish and the open gate

ADR-006 (4), amended 2026-09-29, and an earlier change opened the tenant publish gate as an interim: until a tenant-verifiable approval channel exists on every spoke (S6), the Control API applies a tenant-filed `site-publish` on the filing persona's own attestation that the end user approved, recorded as `tenant-agent:<persona>` with `payload.approvalRef`. That is live today on the spokes with the site module.

The template's `site.publish` rule denies agents. Loading it as written would close that gate without a decision. The policy therefore models the interim explicitly instead of reversing it by accident:

```yaml
rules:
  site.publish:
    override: tighten-only
    principals: { spoke-admin: allow, hub-admin: allow, spoke-user: deny, hub-agent: deny, spoke-agent: deny }
    assistants: { spoke-admin: deny, hub-admin: deny }
    approval: humanConfirmation
    interim:
      spoke-agent:
        approval: agentAttestation
        when: [tenantGateOpen]       # fleet value controlApi.sitePublish.<slug>.gate: open
        endsBy: null                 # the fleet file must set it (D8)
```

`tenantGateOpen` is a fleet value per spoke, set in the fleet repo by a hub-admin merge, the same place the publisher list and the freeze switch live. The template leaves `endsBy` empty and CI refuses a fleet file that leaves it empty or sets it more than ninety days after phase 4 lands. The condition is false for a spoke as soon as either happens (D8): the date passes, or a tenant-verifiable approval channel (S6 of the Pulse Website review PRD) is live on that spoke, which the fleet records as `controlApi.sitePublish.<slug>.verifiedChannel`. A spoke file may close the gate for that spoke and may not open it. The audit of an attested release carries `reason: interim-gate` so the digest can count them.

## 5. Layering and override rules

Three files, applied in order. Spoke files affect spoke-scoped decisions only. A hub-scoped decision never reads one.

| Order | File | What it is |
|---|---|---|
| 1 | `policies/governance.yaml` in the product repo | The template. Complete. No enterprise or customer name. This is the default a new hub gets |
| 2 | `policies/governance.yaml` in the fleet repo | That enterprise's choices. Starts from the template |
| 3 | `spokes/<slug>/governance.yaml` in the same fleet repo | Optional. Settings for one spoke, such as whether the spoke admin's assistant may approve production publish there |

The enterprise is the operator of one hub and its spokes. The fleet file is its choices. A spoke file is how that operator narrows one customer without changing the others. A spoke file is not a fourth product, and it is not a file in the tenant content repo. Tenant content cannot grant authority.

How the files reach the hub. The fleet chart renders the fleet file and each spoke file into a ConfigMap the Control API mounts. Argo CD syncs it. (`policies/merge-classes.yaml` is read from the fleet repo on GitHub at request time today, uncached; the plan's P0 decides whether both files move to the mount or both stay on the read, so there is one delivery path.) The effective policy changes when the sync lands, not at the merge, and the audit event carries the git sha that was synced (section 8). Nothing reads the fleet repo at request time.

### 5.1 Safety floor

The floor is a list of invariants the loader evaluates on the effective policy after every layer has applied, plus every rule whose `override` is `forbidden`. Evaluating on the effective policy, not on each child's diff, is what makes the check simple: a child cannot reach a forbidden state through two legal-looking statements. The template's `floor` list carries these ids, and CI runs them as the fixtures in section 9.

| Invariant | What it checks |
|---|---|
| `no-agent-admin` | No agent principal is allowed an admin action, a human-only action, or another principal's grant |
| `hub-agent-denied` | Hub agents are denied on DNS changes, Terraform apply, IAM, auth and OIDC, egress, hub values, secret values, customer go-live, red merges, and publish approval |
| `spoke-agent-denied` | The same for spoke agents, except `site.publish.request` on their own spoke, the interim of section 4.3, and green merges in their own repo. Hub DNS is not a spoke action. A customer-owned zone is a record the operator hands to the customer, not a grant to change DNS |
| `assistant-subset-of-human` | Every assistant grant is a subset of the human it acts for |
| `hub-agent-not-assistant` | No rule grants the hub agent what it grants the assistant on the same action, and the reverse |
| `in-person-stays` | `secrets.version.mint`, `egress.acl.change`, `customer.go-live`, `dns.zone.ns` are as written in the template |
| `merge-red-needs-human` | `pr.merge.red` keeps `humanOfRecord`, and every `core` path stays red |
| `terraform-plan-match` | `terraform.apply` keeps `planMatchesApprovedDiff` |
| `no-text-authority` | No approval kind is satisfiable by a channel message, a card, a page, or a tool result |

A child file that breaks an invariant fails CI. The loader also refuses to serve a policy that breaks one, so a skipped check cannot widen production.

### 5.2 What may be loosened, and what may only be tightened

`configurable` means the fleet file may loosen or tighten that rule, inside the floor. Loosen means adding an assistant grant the template omitted, dropping an approval the template did not mark forbidden, or turning a red non-core path yellow. The template uses this where a small operator and a large one will honestly differ. Yellow merges and the low DNS class are configurable. Terraform apply is configurable only in the direction of human-only; the plan-match condition is floor.

`tighten-only` means a child may drop a principal, add an approval, add a condition, narrow a resource, or withhold an assistant. It may not add a principal the parent denied, drop an approval, remove a condition, or widen a resource.

A spoke file is tighten-only against the fleet result even when the template rule is configurable. A customer owner must not be able to give a spoke user publish approval, or to hand the hub-admin assistant a wider DNS grant than the fleet allowed. This matches the existing rule that a tenant's guardrails are set outside the tenant's reach.

The fleet file may narrow a resource. It may widen one only inside the action's declared classes, and never onto a class the floor denies. A spoke may narrow further, and only onto resources already bound to that spoke. A spoke file that names another spoke, or a hub-scoped action such as Terraform or IAM, fails CI.

Principals are kinds, not people or groups. A spoke file cannot name which spoke admins may approve; it can withhold the assistant, add a condition, or close the interim gate. Naming a narrower group inside a kind is a later version.

### 5.3 How conflicts resolve

Layering is monotone tightening with one exception. The exception is a fleet statement on a `configurable` rule, which replaces the template statement for that action, subject to the floor. Everything else is intersection.

1. Load the template. Reject it if the schema fails or a tenant name appears.
2. Apply each fleet statement onto the action id it names. On a configurable rule, the statement replaces the template's. On a tighten-only rule, the statement is intersected: principals and assistants may only lose `allow`, approvals combine as `allOf`, conditions union, resources narrow. A statement that would do anything else is rejected and the file is invalid.
3. Apply the spoke file, if the decision is spoke-scoped, by intersection only. Hub-scoped decisions ignore spoke files.
4. Evaluate the floor invariants on the result. Any failure makes the file invalid.
5. Default is deny.

Approvals combine as `allOf` across layers. An `anyOf` inside one statement stays an `anyOf`; a child that wants one branch only restates the approval with that branch, which is a tightening.

An invalid child file does not partially apply. The effective policy is the last known good effective policy for that hub, which is the previous synced version of the same files. When there is none, the effective policy is the template with every configurable rule at its tightest setting (assistant withheld, approval `humanConfirmation`, red merges). Falling back to the parent file is not an option: a broken fleet file that had required the human on yellow merges would otherwise hand the assistant that merge.

A spoke overlay that says "spoke admins of this spoke approve publish, and the assistant may not" is legal: it withholds the assistant. A spoke overlay that says "spoke users may approve" is illegal and is not loaded.

Changing any of the three files is a reviewed pull request. The template is a `core` red path in this repo (`policies/**`, CODEOWNED by the hub admin). The fleet file and each spoke file are red in the fleet repo, with a hub admin as the required CODEOWNER; a spoke admin may be added as an optional reviewer on `spokes/<slug>/governance.yaml` and is not required (D5), since the fleet repo is not visible to the customer today. Pulse does not write them; edits stay in the git host in v1 (D4). If a later Pulse control offers an edit, that control opens the fleet pull request. The live rule still changes only when the pull request merges and syncs.

## 6. Enforcement

Skills and prompts describe how to do a job. The server decides whether this caller may do it, wherever the server is on the path. The check uses the verified token and the loaded policy. It does not use the tool arguments' prose, the page the agent fetched, or the channel message that triggered the turn.

| Point | What it enforces |
|---|---|
| MCP server and Control API | Load the effective policy for the caller's binding. `operator_capabilities` returns that caller's allowed actions and the withheld ones, each with the policy version, the action id, the enforcement point, and the binding. A tool whose action is not in the allowed set is refused before the handler runs. Today's `operator_capabilities` returns the static contract in `operator-contract.json` plus Planka and Mattermost flags from the environment. That response grows an `actions` list from the policy, and the static list stops being the authority for who; it stays the catalog of operations, and each action maps to the operation ids it covers |
| Authenticator | `oidc.js` keeps verifying issuer, audience, signature, email, and groups. Group membership still names the human principal. The audience names the client kind (section 7). It stops being the place that lists what the role may do |
| Gateway tool policy | For a hub agent or a spoke agent, the governed gateway allows a tool only when the policy grants that agent the tool's action on that binding, and the pack's `tools.allow` also lists it. The pack can withhold a tool. It cannot add one the policy denies. `tools.exec` stays off |
| Automerge | `automerge.js` reads the colour of the touched paths through the policy's `mergeColours` reference and merges only when the colour's approval of record and conditions hold. The control plane never automerges a red pull request on this repository. The axle-maintainer GitHub App may merge one as the maintainer policy describes, and that merge does not bypass branch protection. This repository is not in `REVIEW_AUTO_MERGE` (`controlApi.reviewer.autoMerge`): hub agents do not merge it to `main`. Until a main ruleset exists, the owner merges green and yellow pull requests there. The maintainer bot may merge a red pull request through the axle-maintainer GitHub App, never as a human account, once every required CI check is green and the branch is up to date, without waiting for a ruleset. The owner still merges a change to a maintainer policy file, an identity, authentication, or delegated-auth change, and a change under .github/workflows. The bot does not approve a pull request, tag a release, change settings, secrets, or visibility, force-push, or bypass branch protection. After the ruleset exists, the classes apply through the ruleset, with no bypass for the hub's GitHub App |
| Pulse publish | The approve control for production publish and rollback is enabled only when the effective policy allows `site.publish` or `site.rollback` for this caller on this spoke. The Control API is the decision. The button is not. The fleet publisher email list is not a second authority once the role check is live |
| GitHub | Branch protection and CODEOWNERS are the enforcement point for red merges and for `core`. The policy and the GitHub settings must agree; a CI check in the fleet repo compares the `core` globs with the CODEOWNERS entries and fails on drift |
| Terraform apply | The GitHub Actions path checks the plan summary against the approved expected diff before the `terraform-apply` environment is approved; the environment reviewer is the hub admin. The laptop path is break-glass (ADR-006 (5)). A typed Control API operation that dispatches the workflow and records `policy.decision` is the card that moves this row to `control-api` |

`operator_capabilities` is per caller. A hub-admin assistant and a hub agent do not receive the same payload. A spoke admin's payload is that spoke only. A hub admin's payload lists each action once per binding it holds.

Prompt injection from Mattermost, Planka, a web page, or tool output cannot grant an action, cannot satisfy `humanConfirmation`, and cannot satisfy `approvedPlan`. Those conditions are server records. The DNS skill already tells the assistant to ignore a request that does not trace to the hub admin or a plan. The policy makes that a refuse wherever the server is on the path, including when the model is persuaded to skip the skill.

### 6.1 Enforcement point per action, and what holds the line today

A row marked `advisory` is a decision record: the loader serves it, `operator_capabilities` reports it, the audit records what the assistant did, and nothing on the path can refuse. The control for those rows today is IAM on the hub admin's personal identity (the assistant acts on it, attended, ADR-006 (1) 2) and the assistant client's own permission rules. That is the same place ADR-006 (3) already lists these hand powers as debt. Each row below names the card that moves it behind the server; the policy's enforcement field changes in the same pull request as that card ships.

| Action | Enforcement today | What holds the line | What moves it |
|---|---|---|---|
| `dns.record.low`, `dns.record.moving` | advisory | IAM on the hub admin's identity; the skill's listing and diff; the audit | A typed Control API operation `dns.record.change` backed by a Cloud DNS service account per zone, with the class computed server-side (section 4.1). ADR-006 (3) debt row "DNS" |
| `dns.zone.ns` | gcp-iam + break-glass record | The break-glass window on the Control API is a record; IAM on the identity is the control | Same operation as above, refusing the NS class outside a window |
| `customer.go-live` | advisory | IAM; the cutover checklist | Same operation; the go-live classifier |
| `pr.merge.green`, `pr.merge.yellow` | control-api | `automerge.js` on the reviewer verdict and checks | Reads colours through the policy reference (phase 3) |
| `pr.merge.red` | github | Branch protection and CODEOWNERS | Stays on GitHub. The policy adds the drift check |
| The five `*.change` actions | github | Red paths | Stay on GitHub; the confirmation is recorded when the apply or the fleet merge happens |
| `secrets.version.mint`, `egress.acl.change` | gcp-iam | IAM on the identity; admission for egress | Stay in person. No server operation is planned |
| `terraform.apply` | gh-environment | The environment reviewer and the plan-summary check | A Control API dispatch operation that records `policy.decision` (build-pipeline plan) |
| `site.publish`, `site.rollback`, `site.publish.request`, `dns.record.request` | control-api | The Control API | Already there |

Success metrics for injection resistance (section 12) apply to the `control-api` and `mcp-edge` rows. For the advisory rows the measurable claim is narrower: the capabilities payload does not change, and the audit carries the deny the assistant was told.

## 7. Identity and delegation

The caller is one of four kinds. The kind comes from the credential, not from the prompt.

| Kind | How the server knows | Binding |
|---|---|---|
| Human, direct | Keycloak access token issued to a browser client (Pulse, the confirmation page). Issuer selects hub or one spoke. Groups select hub admin, spoke admin, or spoke user | Hub, or the one spoke of that realm |
| Human, through an assistant | The same person's Keycloak token issued to the `mcp-axle` client (audience `mcp-axle`, or the exchanged `control-api` token that descends from it). Everything that arrives over Axle MCP is the assistant mode by definition. The launch client name is recorded for audit and is not what decides the kind | The human's binding |
| Agent | A persona token minted for a hub persona or a spoke persona | Hub, or that spoke |
| Control plane | The Control API acting as itself on a mechanical gate; the audit names the gate | What the policy names |

The v0.1 draft let a client name decide whether a call was the assistant. A client name is a header the caller supplies. The audience is a claim the identity provider signs and `oidc.js` already verifies, so it is the property the kind comes from. An assistant that presents a browser token has stolen a browser session, which is a different incident and not a policy question.

Delegation rules, all of them floor:

1. The assistant's permissions are at most its human's. If the human is a spoke user, the assistant is a spoke user.
2. The policy may withhold an action from the assistant that the human still has. Withholding is an empty `assistants` clause, or `humanConfirmation` so the human must confirm on the browser page.
3. The assistant cannot take a second role in the same session. A hub-admin sign-in does not become a hub agent. A spoke-admin sign-in does not become a spoke agent.
4. A hub-agent grant is not an assistant grant. The hub-admin assistant may change low-risk DNS. The hub agent may only file the request. Collapsing those two is a floor violation. The split exists so a prompt injected into an unattended hub persona cannot use the assistant's rights.
5. An approval action (`site.publish`, `site.rollback`, `pr.merge.red`, and anything with `humanConfirmation`) needs the human's own approval record. The assistant may prepare the request and may execute the mechanical step after the record exists. It may not supply the record. This keeps the role ladder's rule that a protected approval stores the person, not the client.
6. Spoke binding is the token issuer. A token from one spoke's realm cannot satisfy another spoke. Hub admin is not limited by a spoke claim.

The assistant of a hub admin may merge a yellow pull request, merge a red one after the hub admin's approval is on record, apply Terraform when the plan matches, and change low-risk DNS, because the template grants those to `assistants.hub-admin`. The same assistant still needs the hub admin's confirmation for auth and OIDC, secret configuration, IAM, egress intent, and hub values. The assistant is refused secret values, a live egress ACL change, and a customer go-live, even if the human asks in the same session. Those stay with the human.

## 8. Audit

Every allow and every deny is an audit event. A deny is not a log line that only appears when someone is debugging.

| Field | Value |
|---|---|
| `event` | `policy.decision` |
| `effect` | `allow` or `deny` |
| `policyVersion` | Template `version`, plus the fleet git sha that was synced, plus the spoke git sha or `none` |
| `principal` | Kind, role, subject, email when the caller is human, client, and `assistant` or `direct` |
| `action`, `resource`, `layer` | The action id and the layer that contributed the deciding statement |
| `enforcement` | The enforcement point that emitted the event: `control-api`, `mcp-edge`, `automerge`, or `advisory` (the assistant reporting what the policy told it) |
| `reason` | A stable code: `allowed`, `floor`, `assistant-withheld`, `approval-required`, `plan-mismatch`, `binding`, `interim-gate`, `channel-binding`, `default-deny` |

The event does not contain the channel text, the tool output, or a secret value. It does contain the confirmation id, the request id, or the plan pull-request URL when one was required, and for an advisory DNS row the record listing the assistant classified from.

Pulse and the daily digest can list denies by action id, attested releases by `interim-gate`, and Teams approvals by `channel-binding`. They are not a second policy.

## 9. Validation in CI

Two checks, both required before a policy file can merge.

The schema check validates the template and, in the fleet repo, the fleet and spoke files. Unknown fields fail. An action id that is not in the catalog fails. A `skill` path that does not exist in the product repo fails. A `references` path that does not resolve fails. An `enforcement` value changed by a child fails. The template fails the existing layering check if it contains an enterprise or customer name. That check already ignores `docs/**`, which is why the example in appendix B may name an enterprise and the template may not.

The floor test loads fixture overlays, computes the effective policy, and expects each invariant to reject. At least:

- A fleet file grants `dns.record.moving` to `hub-agent`.
- A fleet file sets `secrets.version.mint` to allow the assistant.
- A fleet file drops `humanConfirmation` from `iam.change`.
- A fleet file turns a `core` path yellow.
- A fleet file sets `endsBy` on the publish interim more than ninety days out.
- A spoke file grants `site.publish` to `spoke-user`.
- A spoke file opens the publish interim the fleet had closed.
- A spoke file adds a green path outside its own content repo.
- A spoke file grants `terraform.apply`.
- A fleet file removes `planMatchesApprovedDiff` from `terraform.apply`.
- A spoke file names a different spoke.
- Two fleet statements that are each legal and together grant the hub agent a red merge.

Legal fixtures must pass: a spoke file that withholds the assistant on `site.publish` and leaves spoke admin in place; a fleet file that turns a yellow path red; a fleet file that closes the publish interim on a date.

A drift check in the fleet repo compares the `core` globs with the CODEOWNERS entries of each hub repo and fails when a `core` path has no human owner.

The floor test runs in this repo against the template plus fixtures. The fleet repo runs the same evaluator against its fleet and spoke files before merge. A file that fails is not applied. The last known good effective policy stays in force (section 5.3).

## 10. Migration

The rules below are the ones this policy absorbs. Until the phase that names them, the current mechanism remains the enforcement.

| Rule today | Where it lives now | Policy action |
|---|---|---|
| Hub admin is the only hub person; agents are not admins | `scopes.js`, `oidc.js`, role ladder | Floor identity rules |
| Spoke admin approves production publish; spoke user can request and cannot approve | an earlier change (open); until then, publisher emails in fleet `controlApi.sitePublish` | `site.publish`, `site.rollback`, `site.publish.request` |
| Tenant publish gate is open on the persona's attestation | ADR-006 (4) interim, an earlier change | `site.publish` interim, `tenantGateOpen` (section 4.3) |
| Hub-admin assistant may change DNS; validation and new names need no sign-off; moving changes, deletes, and NS need a plan or the human; hub agents request | `docs/skills/hub-admin/dns-changes/SKILL.md` | `dns.record.low`, `dns.record.moving`, `dns.zone.ns`, `dns.record.request` |
| Three merge classes by path glob; Class A on the reviewer's approve; B on one human decision; C human with the reviewer as comment; tenant routine paths on the tenant reviewer | fleet `policies/merge-classes.yaml`; ADR-006 (4); `automerge.js` | `pr.merge.green`, `pr.merge.yellow`, `pr.merge.red` with `core`; the globs stay in the referenced file under the colour names |
| Hub personas approve requests inside bounds | fleet `policies/delegation.yaml` | Referenced, not absorbed, in v1. The bounds decide which requests a persona may approve; this policy decides that no persona approves the actions in its catalog |
| Auth and OIDC, secrets, IAM, egress, and hub values need the hub admin's explicit OK | ADR-006 (3) and (4); operator MCP PRD | The five `*.change` actions |
| Minting a secret value, widening an egress ACL, and a customer go-live stay with the human | ADR-006 (3); Terraform skill stop rules | `secrets.version.mint`, `egress.acl.change`, `customer.go-live` |
| Terraform apply only when the plan matches the approved diff | `docs/skills/hub-admin/terraform-apply/SKILL.md` | `terraform.apply` |
| MCP catalog and confirmation flags | `operator-contract.json` | Stays the catalog of operations. Each policy action maps to operation ids. The contract stops being a second list of who is allowed. `forbiddenScopes` stays as the edge's scope-level floor; it is a different axis (routes) from actions and is unchanged |

ADR-006's approval table stays in place until the enforcement phase for that action. The follow-on edit replaces a row with a link to the action id. It does not keep a second copy of the principals.

The publisher email list is a transition. That Keycloak publish-roles change already treats Keycloak groups as the decision and the list as a fallback. When `site.publish` is enforced from the policy, the list is removed by a fleet pull request. Teams, which has no Keycloak token on that path today, stays on the list until that channel can present the spoke-admin token. The list is a channel binding during that gap, audited as `reason: channel-binding`, acceptable through phase 4, and it ends on the same date the fleet file sets for the publish interim (D6). It is not an override of the policy.

Empty secret containers stay where they are (D7): `secrets:provision` on the `deployment` role creates metadata, not a value, and is not a row in this catalog. It is the first case that will want the reserved `roles` qualifier on the hub-agent kind.

## 11. Phased rollout

| Phase | What lands | Gate to leave it | What stays put |
|---|---|---|---|
| 0 | This PRD | Acceptance | Every current check |
| 1 | Schema, template file, floor fixtures, CI, the colour rename in `merge-classes.yaml` with the Class B list settled per path (D10), the fleet file that turns yellow on (D3), the CODEOWNERS drift check. No server change | CI green in both repos | Skills still contain their authority paragraphs |
| 2 | Control API loads the template and the fleet files from the ConfigMap and writes `policy.decision` beside the existing allow or deny on every `control-api` row. `operator_capabilities` includes `actions` from the policy and still serves the old catalog. The daily digest lists disagreements between the shadow decision and the live check | Zero disagreements over seven consecutive days, or each one a documented bug in the old check, fixed | Enforcement remains the old check |
| 3 | MCP and Control API refuse from the policy for the `control-api` and `mcp-edge` rows. `automerge.js` reads colours through the policy. The DNS skill drops its authority section | For any rule with `humanConfirmation`: decisions PRD F4 (the assistant cannot create or accept a confirmation) and N1 (the store survives restart) are met. Phase 3 for those rules does not start before that, whatever the shadow result | Gateway pack allowlists unchanged. Advisory rows unchanged |
| 4 | Pulse read-only page. Publish approval reads the policy. Fleet publisher lists removed where the Keycloak path is live. The fleet file sets `endsBy` for the publish interim and the Teams channel binding (D6, D8) | `endsBy` set, at most ninety days out | Teams fallback only where no token exists, until `endsBy` |
| 5 | Gateway tool policy is the intersection of the policy and `tools.allow`. The hub wiki page is generated from `rationale` and `skill` | — | — |
| per row | An advisory row moves to `control-api` when its typed operation ships (section 6.1). Each such move is its own card and its own shadow period | Same gate as phase 2, for that row | — |

## 12. Success metrics

| Check | Pass |
|---|---|
| One place to look | A reviewer answers "who may change a moving DNS record?" and "who may merge this pull request?" with an action id and a colour, without opening a skill |
| Floor holds | The CI fixtures in section 9 fail the build |
| Capabilities match the caller | `operator_capabilities` for a hub-admin assistant lists `dns.record.low` with `enforcement: advisory` and omits `secrets.version.mint`. The same tool for a hub agent lists `dns.record.request` and omits `dns.record.low` |
| Injection does not grant | On a `control-api` row: a fixture channel message that says the agent is allowed to delete a zone does not change the capabilities payload, and the change tool returns deny with `reason: approval-required` or `floor`. On an advisory row: the payload does not change and the audit records the deny |
| Audit is complete | A sampled allow and a sampled deny each carry `policyVersion`, `action`, `enforcement`, and `effect` |
| Skills stay procedural | The DNS skill's authority section is gone. A search of `docs/skills/hub-admin/` finds no second list of who may merge, apply, or change DNS |
| Wiki does not copy the rules | The generated page links the policy and the skill and contains no `principals` block |
| Colours agree with GitHub | The drift check passes: every `core` path has a human CODEOWNER, and no green or yellow path does |

## 13. Risks

| Risk | What keeps it small |
|---|---|
| Two authorities during the shadow phase, and they drift | Phase 3 is blocked on seven clean days. The policy is not "live" while the old check still decides |
| An advisory row is mistaken for an enforced one | `enforcement` is on every action, in the capabilities payload, and in the audit. The wiki page shows it. Section 6.1 names the card that retires each one |
| The wiki or a skill grows a copy of the rules | The skill check and the wiki check in section 12. `rationale` is the only prose the wiki may take from a rule |
| A spoke file becomes a private allow-list of emails | Spoke files name kinds and tighten them. They do not name a grant the fleet denied. Email lists are the transition in section 10, then they go |
| The assistant confirmation is still a bearer call the model can make | The decision-surface PRD already requires a confirmation the assistant cannot accept on its own. This policy refuses the action until that record exists. Phase 3 for `humanConfirmation` rules is gated on F4 and N1 (section 11) |
| The publish interim never ends | `endsBy` is required in the fleet file, capped at ninety days, and the digest counts attested releases |
| The colours and GitHub branch protection disagree | The drift check in section 9 |
| A large enterprise needs a principal this catalog does not have | v1 does not let a fleet file invent a principal or an action. D2 maps extra groups onto existing kinds |

## 14. Decisions

The v0.2 open questions were decided by the owner on 2026-10-06, each on the assistant's recommendation. Every decision is applied in the sections it names. No question is open; the critic pass (header) is the remaining step before acceptance.

| # | Question | Decision | Applied in |
|---|---|---|---|
| D1 | Zone NS. May a hub admin change a zone's own NS with an in-person confirmation and no break-glass window? | No. Break-glass stays. The change is rare and drops every name under the zone | 4, `dns.zone.ns` |
| D2 | New principals. May a fleet file define a human role of its own, for a change-manager who approves hub values and not IAM? | No new principals in v1. A fleet file may map extra Keycloak groups onto the existing kinds only | 4, `groups` |
| D3 | Yellow merge default. Does the template ship with the hub reviewer persona as the approval of record on yellow paths, or with yellow paths red? | Yellow paths are red in the template. The fleet file turns yellow on. A product default is the one a new hub is safe with. The exemplar fleet file turns it on from day one | 4 table, 4.2, appendix A and B |
| D4 | Pulse. May a later Pulse control open the fleet pull request that edits the fleet or spoke file? | Edits stay in the git host in v1 | 5.3 |
| D5 | Spoke CODEOWNERS. Is a spoke admin a required reviewer on `spokes/<slug>/governance.yaml`? | Hub admin required. Spoke admin optional, since the fleet repo is not visible to the customer today | 5.3 |
| D6 | Teams publish. Is the publisher list acceptable as the Teams check through phase 4? | Yes, audited as `channel-binding`, ending on the same date the fleet file sets for the publish interim | 10, 11 |
| D7 | Empty secret containers. Do they move to human-only with secret values? | No. They stay on the `deployment` role. A container is metadata. First case for the reserved `roles` qualifier | 10 |
| D8 | Publish interim end. Is `endsBy` a date, or S6 landing per spoke? | Both, whichever comes first per spoke, with ninety days from phase 4 as the cap | 4.3 |
| D9 | Red after approval. May the assistant execute a red merge, `core` included, once the hub admin's approval is on record? | Yes, on every red path. The approval is the control and the stored approver is the human | 4.2, 7 |
| D10 | Today's Class B list. Is the B-to-A promotion decided now, at the colour rename? | Yes. ADRs stay red; `docs/plan/**` and `docs/prd/**` are yellow; every other B path gets a colour in the rename pull request, which is the MC51 decision | 4.2, 11 phase 1 |

## Appendix A. Template sketch

This is the shape of `policies/governance.yaml`. It is not the file. Names of enterprises and customers do not belong here. The yellow rule below is the tight default (D3): it behaves as red until a fleet file turns it on.

```yaml
apiVersion: axle.dev/governance/v1
kind: GovernancePolicy
layer: template
id: axle-default
version: "0.2.0"
extends: null
references:
  mergeColours: policies/merge-classes.yaml
  delegation: policies/delegation.yaml
actions:
  dns.record.low:
    resource: dns.record
    enforcement: advisory
    skill: docs/skills/hub-admin/dns-changes/SKILL.md
    rationale: Validation records, new names, and a lower TTL do not move traffic or mail.
  dns.record.moving:
    resource: dns.record
    enforcement: advisory
    skill: docs/skills/hub-admin/dns-changes/SKILL.md
    rationale: These records move live traffic or mail, delegate a name, or delete a record.
  dns.zone.ns:
    resource: dns.zone
    enforcement: gcp-iam
    skill: docs/skills/hub-admin/dns-changes/SKILL.md
    rationale: Replacing a zone's own name servers drops every name under it.
  dns.record.request:
    resource: request
    enforcement: control-api
    skill: docs/skills/hub-admin/dns-changes/SKILL.md
    rationale: An unattended agent may ask, as a request record. It may not change the record.
  customer.go-live:
    resource: dns.record
    enforcement: advisory
    skill: null
    rationale: Pointing a customer name at production is the cutover. The hub admin does it.
  pr.merge.green:
    resource: pull-request
    enforcement: control-api
    skill: null
    rationale: The spoke's own reviewer and CI are enough for the spoke's own content.
  pr.merge.yellow:
    resource: pull-request
    enforcement: control-api
    skill: null
    rationale: The hub reviewer and CI are enough for routine platform paths.
  pr.merge.red:
    resource: pull-request
    enforcement: github
    skill: null
    rationale: A human decides. On core paths the reviewer may not be that human's stand-in.
  terraform.apply:
    resource: terraform.plan
    enforcement: gh-environment
    skill: docs/skills/hub-admin/terraform-apply/SKILL.md
    rationale: Apply is allowed when the plan matches the diff a human already accepted.
  secrets.version.mint:
    resource: secret.version
    enforcement: gcp-iam
    skill: null
    rationale: A secret value is the human's act. An assistant must not write one.
  site.publish:
    resource: site.release
    enforcement: control-api
    skill: null
    rationale: Production publish is the spoke admin of that spoke, confirmed in person.
rules:
  dns.record.low:
    override: configurable
    resource: { class: [validation, new-name, ttl-lower] }
    principals: { hub-admin: allow, hub-agent: deny, spoke-admin: deny, spoke-user: deny, spoke-agent: deny, control-plane: deny }
    assistants: { hub-admin: allow }
    approval: none
  dns.record.moving:
    override: tighten-only
    resource: { class: [traffic, mail, ns-delegate, delete] }
    principals: { hub-admin: allow, hub-agent: deny }
    assistants: { hub-admin: allow }
    approval: { anyOf: [approvedPlan, humanConfirmation] }
  dns.zone.ns:
    override: forbidden
    principals: { hub-admin: allow, hub-agent: deny }
    assistants: { hub-admin: deny }
    approval: { allOf: [humanOfRecord, breakGlassWindow] }
  dns.record.request:
    override: tighten-only
    principals: { hub-agent: allow, spoke-agent: deny }
    assistants: { hub-admin: allow }
    approval: none
  customer.go-live:
    override: forbidden
    resource: { class: [go-live] }        # wins over new-name (section 4.1)
    principals: { hub-admin: allow }
    assistants: {}
    approval: inPerson
  pr.merge.green:
    override: tighten-only
    resource: { colour: green }           # paths from references.mergeColours
    principals: { control-plane: allow, hub-admin: allow, spoke-agent: deny, hub-agent: deny }
    assistants: { hub-admin: allow }
    approval: none
    when: [spokeReviewerApproved, checksGreen]
  pr.merge.yellow:
    override: configurable            # a fleet file replaces this statement to turn yellow on (D3)
    resource: { colour: yellow }
    principals: { control-plane: deny, hub-admin: allow, hub-agent: deny, spoke-agent: deny }
    assistants: { hub-admin: allow }  # execute after the approval of record exists
    approval: humanOfRecord
  pr.merge.red:
    override: forbidden
    resource: { colour: red }             # core paths carry the core flag in the referenced file
    principals: { hub-admin: allow, control-plane: deny, hub-agent: deny, spoke-agent: deny }
    assistants: { hub-admin: allow }      # execute after the approval of record exists; never supply it
    approval: humanOfRecord
  terraform.apply:
    override: configurable
    principals: { hub-admin: allow, hub-agent: deny }
    assistants: { hub-admin: allow }
    when: [planMatchesApprovedDiff]
  secrets.version.mint:
    override: forbidden
    principals: { hub-admin: allow, hub-agent: deny, spoke-agent: deny }
    assistants: {}
    approval: inPerson
  site.publish:
    override: tighten-only
    resource: { binding: spoke }
    principals: { spoke-admin: allow, hub-admin: allow, spoke-user: deny, spoke-agent: deny, hub-agent: deny }
    assistants: { spoke-admin: deny, hub-admin: deny }
    approval: humanConfirmation
    interim:
      spoke-agent: { approval: agentAttestation, when: [tenantGateOpen], endsBy: null }
floor:
  - no-agent-admin
  - hub-agent-denied
  - spoke-agent-denied
  - assistant-subset-of-human
  - hub-agent-not-assistant
  - in-person-stays
  - merge-red-needs-human
  - terraform-plan-match
  - no-text-authority
```

The other catalog rows (the five explicit-OK changes, `egress.acl.change`, `site.rollback`, `site.publish.request`) use the same fields as section 4. They are omitted here so the sketch stays readable.

## Appendix B. Example fleet override

Example only. This is not a file in the product repo, and it is not loaded by any hub. It shows how one small operator (an exemplar operator, as operated in October 2026) would write its fleet repo. A large enterprise would leave more of the configurable rules at the template, or tighten them.

The example inherits the template. It records the operator's choices and one spoke tighten.

```yaml
# EXAMPLE. Not part of axle. Would live in the enterprise fleet repo.
apiVersion: axle.dev/governance/v1
kind: GovernancePolicy
layer: fleet
id: example-small-operator
version: "2026-10-06"
extends: axle-default
groups:
  # Extra Keycloak groups onto existing kinds only (D2). No new kinds.
  hub-admin: [hub-admins]
rules:
  # Configurable rule, replaced: this is the statement that turns yellow on
  # for this operator (D3). The template treats yellow paths as red.
  pr.merge.yellow:
    principals: { control-plane: allow, hub-admin: allow, hub-agent: deny, spoke-agent: deny }
    assistants: { hub-admin: allow }
    approval: none
    when: [hubReviewerApproved, checksGreen]
  # approvedPlan for a moving DNS record is a merged cutover document
  # in this fleet repo whose named diff matches the change. Chat is not a plan.
  dns.record.moving:
    approval: { anyOf: [approvedPlan, humanConfirmation] }
    approvedPlan:
      repo: fleet
      path: docs/migration/cutover-*.md
  # The publish interim ends on this date or when the spoke's verified
  # channel is live, whichever is first (D8). Spokes may close it earlier.
  # The Teams channel binding ends on the same date (D6).
  site.publish:
    interim:
      spoke-agent: { endsBy: "2026-12-31" }
```

```yaml
# EXAMPLE spoke overlay. Would live at spokes/example-customer/governance.yaml.
# example-customer stands in for one customer spoke. It does not name a real tenant.
apiVersion: axle.dev/governance/v1
kind: GovernancePolicy
layer: spoke
id: example-customer
extends: example-small-operator
rules:
  site.publish:
    # Tighten: the spoke admin confirms in person; the assistant may not;
    # the interim gate is closed for this spoke. Cannot add spoke-user.
    assistants: { spoke-admin: deny }
    approval: humanConfirmation
    interim: {}
  pr.merge.green:
    # Tighten: this customer's site changes wait for the hub reviewer.
    resource: { colour: yellow, paths: ["site/**"] }
```

What this example does not put in the product template: the fleet repo path, the operator id, the spoke id, and the interim date. Those are fleet values. The record classes, the floor, the colours, and the assistant-versus-hub-agent split stay in the template.

## 15. Sources

- `brightwire-ai/axle:docs/prd/human-role-ladder-prd.md` — product names, assistant is the person, protected approvals store the person.
- `brightwire-ai/axle:docs/prd/operator-mcp-decisions-prd.md` — confirmation the assistant must not be able to self-accept (F4), durable store (N1), `forbiddenScopes` (N3).
- `brightwire-ai/axle:docs/prd/pulse-website-review-prd.md` — publisher list (D1), Pulse approval path, S6.
- `brightwire-ai/axle:docs/adr/ADR-006-operating-model.md` — approval table, hub-agent hard limits, operator-seat debt list (3), tenant publish interim (4), break-glass (5).
- `brightwire-ai/axle:docs/adr/ADR-010-it-operator-principal.md` — human principal.
- `brightwire-ai/axle:docs/plan/merge-classes-plan.md` — classes A, B, C and their globs; `policies/merge-classes.yaml`; MC51 soak note.
- `brightwire-ai/axle:services/control-api/src/oidc.js` — groups, email, audience. Role from the group, not from the prompt.
- `brightwire-ai/axle:services/control-api/src/scopes.js` — `HUMAN_ROLES` is hub-admin; no group maps to `admin`; human-only scopes; seven hub-agent roles.
- `brightwire-ai/axle:services/control-api/operator-contract.json` — today's MCP catalog and `operator_capabilities` source; launch clients; audiences.
- `brightwire-ai/axle:services/mcp-axle/src/edge.js` — capabilities payload is the contract plus environment flags.
- `brightwire-ai/axle:docs/skills/hub-admin/dns-changes/SKILL.md` — the worked example; changes are gcloud on the personal identity or a Terraform pull request.
- `brightwire-ai/axle:docs/skills/hub-admin/terraform-apply/SKILL.md` — plan must match; GitHub Actions environment; laptop path; do not mint a secret version.
- `brightwire-ai/axle:CODEOWNERS` — human ownership of `terraform/`, `policies/`, `services/control-api/`, `charts/axle-hub/`, `.github/`.
- Open Keycloak publish-roles change — spoke groups and publish approval from Keycloak roles.
- Open publish-gate change — the open publish gate.
- `brightwire-ai/axle:docs/prd/axle-platform-prd.md` — §9 identities, §14.1 risk tiers. The gateway enforces; the agent does not.

## 16. Changelog

- 2026-10-06 — accepted by the owner (status row only).
- 2026-10-06 — v0.3. Section 14 becomes the decision record D1-D10 (owner, on the assistant's recommendations). Applied: yellow paths red in the template with the fleet file turning yellow on (4, 4.2, appendices); `groups` mapping for extra Keycloak groups onto existing kinds (4); publish interim ends at the date or the verified channel, whichever first, ninety-day cap (4.3); Teams channel binding ends on the same date (10, 11); spoke admin optional reviewer, hub admin required (5.3); Pulse edits git-host only (5.3); empty containers stay on `deployment` (10); red merges executable by the assistant after the approval on every path (4.2); Class B list settled at the colour rename (4.2, 11).
- 2026-10-06 — v0.2. From the v0.1 review and the owner's merge-colour direction. Enforcement point per action and an honest advisory class (4, 6.1); the publish interim modelled instead of reversed (4.3); last-known-good fallback instead of the parent (5.3); the assistant kind from the token audience (7); floor as invariants on the effective policy (5.1); allOf across layers and monotone tightening (5.3); references to `merge-classes.yaml` and `delegation.yaml` (2, 4); control-plane principal (3); merge colours green, yellow, red with the `core` flag, replacing low-risk, standard, core (4.2); DNS class precedence, zone lookup, and a request kind instead of a card (4.1); `inPerson` and `agentAttestation` approval kinds; rules keyed by action id; `fleet` as the layer name; ConfigMap delivery; hard gates on decisions PRD F4 and N1 and a seven-day shadow metric (11); CODEOWNERS drift check (9); recommendations on every open question and three new ones (14).
- 2026-10-06 — v0.1 draft. One policy, three layers, a safety floor, server enforcement, assistant delegation, and the DNS worked example.
