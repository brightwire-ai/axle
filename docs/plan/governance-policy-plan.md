# Governance policy: implementation plan

| Field | Value |
|---|---|
| Status | v0.1 draft, for the critic pass and Casey's acceptance together with PRD v0.3. P0 may start on acceptance; P1 cards do not start before P0 closes |
| Author | The hub-admin assistant, 2026-10-06, from Casey's direction to plan and hand execution to the hub agents |
| Reviewer(s) | Gabriela (`reviewer`) critic pass on the PRD and this plan, a different model family from the author; Casey accepts |
| PRD | [Governance policy v0.3](../prd/governance-policy-prd.md) (decisions D1-D10) |
| Date | 2026-10-06 |
| Cost estimate | Agent work USD 455, cap USD 680 (section 7). Casey time 3-5 h over the whole plan, mostly core-path merges. Run cost USD 0/month new (ConfigMap, audit rows, one digest section) |
| Tracking | Planka board "Governance policy" on the Axle platform project; EPIC plus cards GP00-GP61 below. Owner `main` (Carlos); coder owner `engineering` (Elena); reviewer `reviewer` (Gabriela); human `casey` |

## 1. Summary

Ship the governance policy as the PRD specifies, in the PRD's five phases, without changing any live decision before the shadow phase proves the policy agrees with today's checks. The order is: research what the PRD assumed (P0), then schema, template, floor fixtures, CI and the merge-colour rename with no server change (P1), then the Control API loads the policy and records `policy.decision` beside the old check (P2), then enforcement on the rows the Control API is already on the path of (P3), then Pulse and the fleet clean-up (P4), then the gateway intersection and the generated wiki page (P5). The hand actions the PRD marks `advisory` get their own backlog cards and are not in this plan's allowance.

Everything a hub agent builds goes out as a runner PR. Core paths (`policies/**`, `schemas/**` when CI reads them, `services/control-api/src/scopes.js`, `.github/**`, fleet `policies/**`) are red and Casey merges them; the plan groups those so Casey merges six pull requests, not twenty.

## 2. Current state (verified 2026-10-06, main `d67998f`)

| Area | Today | Source |
|---|---|---|
| Who-may-do-what | Spread over ADR-006 (4), two hub-admin skills, `scopes.js`, `oidc.js`, `operator-contract.json`, fleet `policies/merge-classes.yaml`, fleet `policies/delegation.yaml`, fleet `controlApi.sitePublish.<slug>.publishers` | PRD section 1 |
| Merge classes | `core`, `b`, `a` globs per repo in the fleet file; `mergeclasses.js` ranks them; `requests.js` loads the file from the fleet repo on GitHub at request time with `cacheMs: 0`; automerge for tenant routine paths in `automerge.js` | `services/control-api/src/{mergeclasses,requests,automerge}.js` |
| Human principal | `oidc.js` verifies issuer, audience, groups; `HUMAN_ROLES` is `hub-admin` only; #682 (open) adds `spoke-admins` and `spoke-users` | `services/control-api/src/{oidc,scopes}.js`; an earlier change |
| Confirmation | One-use record bound to subject, action, payload hash; store is an in-memory `Map`; the accept route is a bearer call | `services/control-api/src/confirmations.js`; decisions PRD F4, N1 |
| Capabilities | `operator_capabilities` is the static contract plus Planka and Mattermost environment flags | `services/mcp-axle/src/edge.js`; `operator-contract.json` v0.3 |
| Request kinds | Closed list in `REQUEST_KINDS`; no `dns-record` kind | `services/control-api/src/requests.js` |
| Publish gate | Open on the filing persona's attestation (ADR-006 (4) interim); Pulse approval on the publisher list | ADR-006; Pulse Website review PRD |
| DNS, Terraform, secrets | gcloud or Terraform on the hub admin's identity; GitHub Actions `terraform-apply` environment; no Control API on the path | hub-admin skills |

## 3. P0 preliminary research

Read-only, hub agent, one day. The findings are a status note in `docs/status/` and comments on the EPIC card. P1 starts when every row is answered.

| Card | Question | Why it matters | Expected answer | Owner |
|---|---|---|---|---|
| GP01 | How does `merge-classes.yaml` reach the Control API, and what does a cache miss cost? Is a ConfigMap mount the right delivery for `governance.yaml` or should it follow the GitHub read? | PRD section 5 chose ConfigMap and claimed it matched merge classes; it does not (GitHub read, `cacheMs: 0`). The plan needs one path for both files | Recommendation with the sync lag and the failure mode of each; GP15 follows it | `engineering` |
| GP02 | Inventory every "who may" sentence today and map each to a PRD action id. Which have no action (gaps) and which actions have no sentence (new) | G1 is only met if nothing is left out; the skill and ADR edits in P3 come from this list | Table in the status note | `reviewer` |
| GP03 | In the hub realm bootstrap, which Keycloak client does each path use: Axle MCP, Pulse, the confirmation page, Teams? Does `oidc.js` put the audience on the principal? | PRD section 7 derives the assistant kind from the audience. If Pulse and MCP share a client, the rule needs a different property | Client list with audiences; a one-line change to `oidc.js` if the audience is not exposed | `engineering` |
| GP04 | Current state and card ids of decisions PRD F4 (assistant cannot create or accept a confirmation) and N1 (durable confirmation store) | P3 for `humanConfirmation` rules is gated on them (PRD section 11); the gate must point at real cards | Card ids on the IT operator EPIC, or new cards if none | `main` |
| GP05 | Classify the merged PRs of the last 14 days on all four hub repos by the D10 colour mapping; list every path today in class `b` on axle and fleet with a proposed colour each | GP11 needs the colour per B path; the soak note MC51 is this list | Table in the status note; counts per colour; the B-path list | `reviewer` |
| GP06 | Does `automerge.js` or `reviews.js` need the policy at review time, at approve time, or at merge time? Where is the single place the colour is computed? | GP31 must not compute the colour twice | One function name and call site | `engineering` |

## 4. Design notes that the PRD leaves to the plan

- **Evaluator.** One module, `services/control-api/src/governance.js`, with no dependency on the HTTP layer: `loadPolicy(files)`, `effectivePolicy(template, fleet, spoke)`, `decide(policy, principal, action, resource, context)`, `checkFloor(effective)`. The CI job and the Control API import the same module. The fleet repo's CI runs it through a small CLI (`node services/control-api/bin/governance-check.mjs <files...>`), fetched from the platform repo at the pinned chart version so the fleet never carries a copy.
- **Vocabulary transition.** `mergeclasses.js` accepts both `core/b/a` and `red/yellow/green` with `core: true` for one release so the fleet rename (GP11) and the Control API change (GP12) can merge in either order. The old names are removed in GP31.
- **Shadow decision.** In P2 the decision is computed and audited but the return value of the existing check wins. A disagreement is `policy.decision` with `shadow: true` and `liveEffect` set; the digest counts them (GP22). Nothing else changes.
- **Capabilities payload.** `actions: [{ id, binding, effect: allow|withheld|denied, enforcement, policyVersion, reason }]`. The static `operations` list stays. Each action lists the operation ids it covers in `operator-contract.json` (`actions` map), so the edge can refuse a tool before the handler runs in P3.
- **DNS request kind.** `dns-record` joins `REQUEST_KINDS` with payload `{ zone, name, type, value, ttl, reason }`; hub agents file it with `requests:create`; nobody approves it through the Control API in v1 (the hub-admin assistant acts on it and closes it with a comment carrying the diff). Pulse lists it like any request.
- **Delivery.** Decided by GP01. The default if GP01 finds no blocker: the fleet chart renders `policies/governance.yaml` and `spokes/*/governance.yaml` into one ConfigMap mounted by the Control API, loader watches the mount, audit carries the fleet sha from a `.sha` key in the same ConfigMap.

## 5. Work breakdown

Owner types: **coder** = an unattended coding runner briefed by Elena, output is a PR, tests first; **persona** = a hub persona through its tools; **human** = Casey. Every card carries a `card-state.v1` block and `GOAL / ACCEPTANCE / OWNS / INPUTS / CONSTRAINTS / BUDGET / TIER / REPORT`. Red merges are marked; everything else is yellow and merges on Gabriela's approve plus CI.

### P0 Research (one day)

GP01-GP06 above. Acceptance: the status note `docs/status/2026-10-xx-governance-policy-p0.md` answers every row; the EPIC comment links it.

### P1 Schema, template, fixtures, CI, colour rename (no server change)

| Card | Repo | What | Acceptance | Merge |
|---|---|---|---|---|
| GP10 | axle | `policies/governance.yaml` (the PRD appendix A template, completed for every catalog row), `schemas/governance-policy.v1.json`, `policies/README.md` entry | Schema validates the template; layering check passes; every action has `enforcement`, `skill`, `rationale` | red, Casey |
| GP11 | fleet, axle | `policies/merge-classes.yaml` renamed to colours with `core: true` on today's core globs and a colour per B path from GP05; `mergeclasses.js` reads both vocabularies; `tools/pr-sweep.sh` prints colours | Classification of the GP05 sample is unchanged except the B paths GP05 promoted; tests cover both vocabularies | fleet red, Casey; axle yellow |
| GP12 | axle | `services/control-api/src/governance.js` evaluator: load, layer (replace on configurable, intersect otherwise, `allOf` approvals), floor invariants, effective policy, last-known-good; unit tests with every section 9 fixture, legal and illegal | All fixtures behave as the PRD says; a two-statement grant of a red merge to a hub agent is rejected | yellow |
| GP13 | axle, fleet | CI: axle job `governance policy (schema + floor)`; `bin/governance-check.mjs`; fleet job runs it against the fleet and spoke files at the pinned platform version; CODEOWNERS drift check (`core` globs have a human owner) | Both jobs green on the template and the GP14 file; the drift check fails on a fixture that drops a CODEOWNER line | axle red (`.github/**`), Casey |
| GP14 | fleet | `policies/governance.yaml` layer `fleet`: `groups`, the yellow-on statement (D3), `dns.record.moving` approvedPlan path, publish interim `endsBy` (D8) and the Teams end date (D6) | Fleet CI green; the effective policy for this fleet equals today's behaviour on every control-api row (GP02 table) | red, Casey |
| GP15 | axle, fleet | Delivery per GP01: chart template rendering the fleet and spoke files into the Control API ConfigMap with the sha; hub values entry; or the GitHub read if GP01 chose it | The Control API pod sees the file; a fleet merge is visible on the mount within one Argo sync | axle yellow (chart), fleet red |

### P2 Shadow (Control API loads, audits, does not decide)

| Card | Repo | What | Acceptance | Merge |
|---|---|---|---|---|
| GP20 | axle | Control API loads the effective policy at start and on mount change; `policy.decision` audit event on every control-api row (`site.publish`, `site.rollback`, `site.publish.request`, `dns-record` request, green and yellow automerge), `shadow: true`, `liveEffect`; no behaviour change | Audit shows one `policy.decision` per live decision on those rows; integration test asserts the live result is unchanged | yellow |
| GP21 | axle | `operator_capabilities` gains `actions` per caller and binding; `operator-contract.json` gains the `actions` to operation-ids map; the edge passes it through; contract test | A hub-admin token lists `dns.record.low` advisory and omits `secrets.version.mint`; a hub-agent token lists `dns.record.request` and omits `dns.record.low` | yellow (`services/mcp-axle/**`), contract file yellow |
| GP22 | axle | Daily digest "Policy" section: shadow disagreements by action, attested releases (`interim-gate`), channel-binding approvals; the seven-day gate counter | Digest renders the section; a seeded disagreement shows up the next day | yellow |
| GP23 | axle, agent-packs | `dns-record` request kind; Pulse lists it; hub pack skill `dns-request` replaces "post a card" with "file the request and link it on the card"; dns-changes skill reads the request | A hub persona files one; the assistant sees it in `requests_list`; the card links it | yellow |

Gate to leave P2: zero shadow disagreements over seven consecutive days in the digest, or each one a documented bug in the old check, fixed.

### P3 Enforce on the control-api rows

| Card | Repo | What | Acceptance | Merge |
|---|---|---|---|---|
| GP30 | axle | The policy decides on the control-api rows; the old checks become assertions that log on disagreement for one release, then go; `operator_capabilities` refusal before the handler on the edge | The section 12 injection fixture returns deny with `reason`; publish by a spoke-user token is refused by the policy, not by the old list | red (`scopes.js` touched), Casey |
| GP31 | axle | `automerge.js` and `reviews.js` compute the colour once through the policy's `mergeColours` reference; red never automerged; `core` paths record the reviewer verdict as `comment`; old class names removed | A green tenant PR merges on the spoke reviewer; a yellow PR merges on Gabriela; a red PR with Gabriela's approve waits for a human; a core PR shows her verdict as comment | yellow |
| GP32 | axle | DNS skill drops its authority section and gains "stop if the policy denies"; Terraform skill the same; ADR-006 (4) rows link action ids; Fleet Operations Guide section 2 points at the policy; hub-admin README already does | PRD section 12 "skills stay procedural" search finds nothing | ADR red, Casey; skills and guide yellow |
| GP33 | axle | Gate card: `humanConfirmation` rules enforce only when GP04's F4 and N1 cards are done. This card is a dependency marker, not work | Closed when both cards close | — |

### P4 Visibility and fleet clean-up

| Card | Repo | What | Acceptance | Merge |
|---|---|---|---|---|
| GP40 | axle | Hub Pulse "Who can do what" read-only page from `operator_capabilities` style data per role, with `enforcement` shown and `rationale` quoted; no `principals` block copied | Page renders for a hub admin; the wiki check in PRD section 12 passes against it | yellow |
| GP41 | axle | Pulse publish approve control enabled from the policy decision for this caller and spoke; interim end handling (`endsBy`, `verifiedChannel`) | A spoke admin sees the control; a spoke user does not; after `endsBy` an attested release is refused with `interim-gate` | yellow |
| GP42 | fleet | Remove `publishers` lists where the Keycloak path is live (needs #682 merged); set `verifiedChannel` where Teams or Pulse verification exists; confirm `endsBy` | Fleet CI green; the digest shows zero channel-binding approvals on spokes with a verified channel | red, Casey |

### P5 Gateway and wiki

| Card | Repo | What | Acceptance | Merge |
|---|---|---|---|---|
| GP50 | axle, agent-packs | Governed gateway tool policy is the intersection of the policy grant for that persona and binding and the pack's `tools.allow`; packs cannot add a denied tool | A pack that lists a denied tool gets it withheld, audited | yellow (gateway service), pack yellow |
| GP51 | axle-docs, axle | Wiki page generated from `rationale` and `skill` per action by the wiki-upkeep cron; CI check that the page carries no `principals` block | Page exists and passes the check; a rationale edit shows up the next day | yellow |

### Backlog: advisory rows become typed operations (not in this plan's allowance)

| Card | What | Moves |
|---|---|---|
| GP60 | `dns.record.change` Control API operation backed by a per-zone Cloud DNS service account; class computed server-side from the zone; go-live classifier; the hub-admin assistant calls it instead of gcloud | `dns.record.low`, `dns.record.moving`, `customer.go-live` to `control-api` |
| GP61 | `terraform.apply` dispatch operation that runs the `terraform.yml` workflow and records `policy.decision` with the plan match; depends on the build-pipeline plan | `terraform.apply` to `control-api` |

## 6. Dependencies and order

```
P0 (GP01-GP06) -> GP10 -> GP12 -> GP13
                  GP05 -> GP11 ------┐
                  GP01 -> GP15       ├-> GP14 -> P2 (GP20, GP21, GP22, GP23)
                                     ┘        -> seven clean days -> P3 (GP30, GP31, GP32; GP33 gates humanConfirmation)
                                               -> P4 (GP40, GP41; GP42 needs #682) -> P5 (GP50, GP51)
```

External: an earlier change (spoke groups) must merge before GP30 refuses on `site.publish` and before GP42. Decisions PRD F4 and N1 (GP04 finds the cards) gate every `humanConfirmation` row in P3.

## 7. Cost estimate

| Card | Estimate USD | Cap USD | Hours |
|---|---|---|---|
| GP01-GP06 (P0) | 30 | 45 | 6 |
| GP10 | 20 | 30 | 3 |
| GP11 | 30 | 45 | 4 |
| GP12 | 60 | 90 | 8 |
| GP13 | 30 | 45 | 4 |
| GP14 | 10 | 15 | 1 |
| GP15 | 25 | 40 | 3 |
| GP20 | 40 | 60 | 6 |
| GP21 | 30 | 45 | 4 |
| GP22 | 15 | 25 | 2 |
| GP23 | 25 | 40 | 3 |
| GP30 | 40 | 60 | 6 |
| GP31 | 30 | 45 | 4 |
| GP32 | 15 | 25 | 2 |
| GP40 | 30 | 45 | 4 |
| GP41 | 20 | 30 | 3 |
| GP42 | 5 | 10 | 1 |
| GP50 | 30 | 45 | 4 |
| GP51 | 20 | 30 | 3 |
| Total | 455 | 680 | 71 |

Run cost: no new line. The ConfigMap, the audit rows and the digest section ride existing resources. GP60 and GP61 are estimated when they are planned.

## 8. Risks

| Risk | Mitigation |
|---|---|
| The ConfigMap path and the GitHub read diverge for the two policy files | GP01 picks one path for both; GP15 moves merge classes to it in the same change if that is the answer |
| The colour rename changes a live merge decision | GP11 is classification-only; the GP05 sample must classify the same except the promoted B paths, which Casey sees in the red fleet PR |
| Shadow never reaches seven clean days | Each disagreement is a card: either the policy is wrong (fix the template, red) or the old check is wrong (fix it, with the PRD's "documented bug" note) |
| `humanConfirmation` enforced while the accept route is still a bearer call | GP33 is a hard gate; GP30 ships with those rules in shadow until it closes |
| Six red merges stall on Casey | They are grouped (GP10, GP11 fleet, GP13, GP14, GP30, GP42) and each PR body is one screen with the exact `gh pr merge` line |

## 9. Hand-off

Owner `main` (Carlos) runs the board: briefs Elena's coders per card, routes GP02 and GP05 to Gabriela, moves cards, posts the P0 status note, and reports to Casey on the EPIC card and in the hand-off thread. The hub-admin assistant stays available for architecture questions on the EPIC card and for the advisory-row work that needs the hub admin's identity (GP60 design). Casey's involvement is the red merges and the acceptance of the PRD after the critic pass.

## 10. Changelog

- 2026-10-06 — v0.1. Five phases from PRD v0.3, P0 research rows, cards GP00-GP61, cost, hand-off.
