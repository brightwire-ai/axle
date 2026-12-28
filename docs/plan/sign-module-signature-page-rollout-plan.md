# Sign-module signature page rollout: implementation plan

| Field | Value |
|---|---|
| Status | draft (P0 research) |
| Author | main (Carlos) |
| Reviewer(s) | reviewer; the human who marks the PR ready |
| PRD | none: follow-on to a merged skill change |
| Date | 2026-11-06 |
| Cost estimate | dev: 5 USD and 1 human hour · run: 0 USD/month |

## 1. Summary

The measured signature page is already in sign-module on main. Agents see it only after the composed pack is pinned. Only the spoke with Sign enabled needs that pin. Its tenant task-order skill must point at sign-module and stop copying coordinates. Other spokes are not pinned. The tool still adds SIGNATURE only. The Name-field full-name behaviour is a Sign account setting, not this pin.

## 2. Current state (verified)

| Area | Today | Source |
|---|---|---|
| Skill | sign-module 1.2.0 has the measured page and says the tool adds SIGNATURE only | `your-org/packs-repo:spoke-base/skills/sign-module/SKILL.md` |
| Pack | spoke-base 0.4.86 records that change | `your-org/packs-repo:spoke-base/pack.yaml` |
| Merge | #363 merged 2026-11-06 and did not pin | `your-org/packs-repo#363` |
| Live pin | Sign spoke comment records spoke-base 0.4.70 | `your-org/fleet-repo:spokes/example/values.yaml` |
| Who runs Sign | Module enabled on that spoke only | `your-org/fleet-repo:spokes/example/modules.yaml` |
| google-docs | No signature-page template | agent-packs search |
| Other PR | #354 still open; do not merge | `your-org/packs-repo#354` |
| Ticket | 3eb319c3 still open; task-order skill is not in the pack | request 3eb319c3 |

## 3. P0 preliminary research

### 3.1 Questions the plan depends on

| # | Question | Answer | Status |
|---|---|---|---|
| Q1 | Is the skill already on main? | Yes, sign-module 1.2.0 in spoke-base 0.4.86 | answered |
| Q2 | Which spokes need the pin? | Only the spoke with Sign enabled | answered |
| Q3 | Is that spoke already on 0.4.86? | No. Live comment says 0.4.70 | answered |
| Q4 | Does the profile name roll out with the pack? | No. It is the Sign account Full Name | answered |
| Q5 | Where is the task-order skill? | Tenant skill on the spoke, not in the pack | answered |

### 3.2 What was read

The sources in section 2 and section 9. Each established the row it is cited on.

### 3.3 Findings that change the plan

Do not edit sign-module again. Do not pin spokes that do not run Sign. Leave name, title, and date placement in the Sign app.

### 3.4 Exit

plan_ok. The skill change landed. Remaining work is adoption.

## 4. Target design

1. Publish the signed tenant pack for the Sign spoke, composed on spoke-base 0.4.86 or newer.
2. Pin that image on the Sign spoke only.
3. Change the tenant task-order skill so it reads sign-module and does not copy percentages. Do not edit google-docs.
4. Leave #354 unmerged.
5. Do not extend the field tool.
6. Close request 3eb319c3 after the spoke read-backs.

## 5. Work breakdown

| # | Unit | Owner | Depends on | Definition of done | Spoke check | Estimate |
|---|---|---|---|---|---|---|
| 1 | Publish the signed pack on spoke-base 0.4.86 or newer | deployment | none | Release record names the image and base version. No pin yet | none: image is not loaded until unit 2 | 0.5 h |
| 2 | Pin that image on the Sign spoke only | deployment | 1 | Values file cites 0.4.86 or the newer base. No other spoke changes | Sign spoke: sales seat reads sign-module and reports the page rules and SIGNATURE only | 0.5 h |
| 3 | Point the tenant task-order skill at sign-module | spoke main | 2 | Skill has no copied percentages and names sign-module | Sign spoke: sales seat reads that skill and reports the pointer, not the numbers | 0.5 h |
| 4 | Close 3eb319c3 after both read-backs | support | 2 and 3 | Request closed or applied. #354 stays unmerged | none: hub request state | 0.25 h |

## 6. Verification and acceptance

Loaded sign-module is 1.2.0. google-docs has no template. Task-order skill points at sign-module. No other spoke pin changed. Request 3eb319c3 is not left open after the read-backs.

## 7. Cost estimate

| Kind | Estimate | Basis | Cap |
|---|---|---|---|
| Development | 5 USD and 1 human hour | Skill edit already merged under 1 USD (runner faa28543). Follow-on is one publish, one pin, one tenant-skill edit | 1.5 x |
| Run cost | 0 USD/month | No new service | 0 |

## 8. Risks, rollback and open questions

| Risk | Mitigation or rollback |
|---|---|
| Pin includes unrelated changes since 0.4.70 | Read the changelog. Restore the previous image pin |
| Task-order skill edited in the pack by mistake | Unit 3 stays a tenant-skill edit |
| #354 merges | Leave it unmerged |

Open questions for a human: none.

## 9. Sources

- `your-org/packs-repo:spoke-base/skills/sign-module/SKILL.md`
- `your-org/packs-repo:spoke-base/pack.yaml`
- `your-org/packs-repo#363`
- `your-org/packs-repo#354`
- `your-org/fleet-repo:spokes/example/values.yaml`
- `your-org/fleet-repo:spokes/example/modules.yaml`
- Control API request 3eb319c3-e421-40e3-9729-e69b1b6e392c

## Implementation status

- 2026-11-06 — plan drafted (P0 research phase)
