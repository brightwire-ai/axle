# Fireworks Nexus: integration boundary

| Field | Value |
|---|---|
| Status | draft (P0 research) |
| Author | Carlos (main), from Casey in #models on 2026-11-19 |
| Reviewer(s) | Gabriela (routine docs/**); a human marks the draft ready and merges |
| PRD | none: a boundary, not a build. Related: docs/prd/decision-models-pilot-prd.md |
| Date | 2026-11-19 |
| Cost estimate | dev: about USD 8 and 20 minutes · run: USD 0 / month (section 7) |

## 1. Summary

Nexus is already the catalog alias `auto` on the shared LiteLLM proxy: Fireworks Nexus Auto, open-weight only, re-priced by the Axle hook at the model that served the turn. The vendor page also describes a CLI that rewrites coding harnesses and can forward closed-provider keys. That second shape is refused. Coding lanes stay on pinned GLM-5.3. No catalog change.

## 2. Current state (verified)

| Area | Today | Source |
|---|---|---|
| `auto` | Default allowlist. Upstream `openai/auto`. Listed USD 0.000003 in / USD 0.000015 out per token until re-price | Live GET /api/llm-proxy/models 2026-11-19; your-org/fleet-repo:llm/models.yaml |
| Closed keys | Not sent. The turn bills to the Fireworks key and stays open-weight | your-org/fleet-repo:llm/models.yaml |
| Router | ROUTER_MODE off. ROUTER_AUTO_ALIAS is auto-complexity. REPRICE_ALIASES is auto; missing prices use oss-max | your-org/fleet-repo:bootstrap/values/llm-proxy.yaml |
| Hook | Tags served_model and replaces logged cost. Does not rewrite model while mode is off, so no posture, tool-safety, or budget clamp on a Nexus choice | brightwire-ai/axle:charts/axle-hub/files/llm-proxy-hooks/axle_router.py; brightwire-ai/axle:services/llm-proxy-hooks/README.md |
| Parked router | auto-complexity is not allowlisted. Parked 2026-10-22 | same values file; live models route |
| Coding | default, coder, and coding are Fireworks GLM-5.3, not auto | live models route; values file fallback comment 2026-11-10 |
| Azure | auto there does not call Fireworks | brightwire-ai/axle:docs/runbooks/azure-foundation.md; brightwire-ai/axle:docs/runbooks/azure-hub-install.md |
| Next routing work | Decision-models pilot is draft. DM-D1 to DM-D4 open. Shadow only | brightwire-ai/axle:docs/prd/decision-models-pilot-prd.md |
| CLI | Vendor CLI (formerly FireConnect) rewrites harnesses and can take closed keys. Not in these repos. Docs host returned proxy 403; this is the 2026-11-19 search summary | https://docs.fireworks.ai/nexus ; https://docs.fireworks.ai/nexus/cli |

A stale router_settings comment still calls auto the semantic router. The 2026-10-22 env comment supersedes it.

## 3. P0 preliminary research

### 3.1 Questions the plan depends on

| # | Question | Answer | Status |
|---|---|---|---|
| Q1 | Already integrated? | Yes, as allowlisted auto, re-priced | answered |
| Q2 | CLI on gateways or runners? | No. Runners use a per-run proxy key | answered |
| Q3 | Forward closed-provider keys? | No. Confirm as Q-NX1 | answered |
| Q4 | Does the hook govern Nexus? | No. ROUTER_MODE is off | answered |
| Q5 | Azure? | No | answered |
| Q6 | Move coding lanes onto auto? | Not here. Confirm as Q-NX2 | answered |
| Q7 | Vendor 50%+ claim? | Not measured on this fleet | answered |

### 3.2 What was read

- your-org/fleet-repo:llm/models.yaml (sha af1f17309c04) and bootstrap/values/llm-proxy.yaml (sha 2160e54de813).
- Live GET /api/llm-proxy/models on 2026-11-19.
- brightwire-ai/axle hook source and services/llm-proxy-hooks/README.md.
- brightwire-ai/axle:docs/prd/decision-models-pilot-prd.md, docs/plan/llm-proxy-management-plan.md, the two Azure runbooks, and docs/operations/fleet-operations-guide.md.
- Vendor pages in section 9, via search. No open Nexus pull request on brightwire-ai/axle that day.

### 3.3 Findings that change the plan

Section 4 is a boundary, not a build. Do not point auto back at the complexity router. The decision-models pilot is not started here.

### 3.4 Exit

plan_ok. Q-NX1 and Q-NX2 stay with a human.

## 4. Target design

Keep caller to LiteLLM to alias auto to a Fireworks open-weight model, then the hook re-prices served_model. Do not install the Nexus CLI, do not add a Fireworks login, do not send Anthropic, OpenAI, or Bedrock keys, do not add a Nexus budget, and do not move default, coder, or coding onto auto. Azure is out of scope. A personal IDE is not a platform path. Later routing stays in the decision-models PRD.

Rejected: CLI on the runner; forwarding closed keys; replacing LiteLLM; ROUTER_MODE live against auto, because ROUTER_AUTO_ALIAS is the parked router.

## 5. Work breakdown

| # | Unit | Owner | Depends on | Definition of done | Spoke check | Estimate |
|---|---|---|---|---|---|---|
| 1 | This file | coding runner | none | the path exists and cites section 9 | none: no spoke change | this run |
| 2 | Confirm Q-NX1 and Q-NX2 | Casey | 1 | a comment accepts or overrides both. No catalog diff until a later plan | none: a comment | 10 minutes |

## 6. Verification and acceptance

Reviewer checks section 2 against the cited files. The live models route still shows auto allowlisted and the three coding aliases on GLM-5.3. Diff is one file under docs/plan/.

## 7. Cost estimate

| Kind | Estimate | Basis | Cap |
|---|---|---|---|
| Development | about USD 8 and 20 minutes | one docs file; a same-day guide append spent USD 0.12, so USD 8 is a ceiling guess | USD 12 |
| Run cost | USD 0 / month | no new call path | USD 0 |
| Cost avoided | not claimed | vendor 50%+ is not our measurement | |

## 8. Risks, rollback and open questions

| Risk | Likelihood / impact | Mitigation or rollback |
|---|---|---|
| auto is pointed back at the complexity router | low / high | this plan cites the 2026-10-22 comment; revert the catalog PR |
| CLI used for tenant work | low / medium | not a platform path |
| a new served model has no price | medium / low | already tagged and priced at oss-max |
| this is read as starting the pilot | low / medium | that PRD stays draft |

Q-NX1: do not send closed-provider keys to Fireworks. Recommendation: confirm. Q-NX2: keep default, coder, and coding on GLM-5.3, and leave the decision-models pilot as the only routing experiment. Recommendation: confirm.

## 9. Sources

- your-org/fleet-repo:llm/models.yaml — auto wiring
- your-org/fleet-repo:bootstrap/values/llm-proxy.yaml — mode, re-price, coding fallbacks
- Live GET /api/llm-proxy/models on 2026-11-19
- brightwire-ai/axle:charts/axle-hub/files/llm-proxy-hooks/axle_router.py
- brightwire-ai/axle:services/llm-proxy-hooks/README.md
- brightwire-ai/axle:docs/prd/decision-models-pilot-prd.md
- brightwire-ai/axle:docs/plan/llm-proxy-management-plan.md
- brightwire-ai/axle:docs/runbooks/azure-foundation.md
- brightwire-ai/axle:docs/runbooks/azure-hub-install.md
- brightwire-ai/axle:docs/operations/fleet-operations-guide.md
- brightwire-ai/axle#955
- https://docs.fireworks.ai/nexus
- https://docs.fireworks.ai/nexus/cli
- https://fireworks.ai/product/nexus

## Implementation status

- 2026-11-19 — drafted. No catalog change.
