# Gateway templates P1 complete (GT08)

| Field | Value |
|---|---|
| Date | 2026-09-29 |
| Plan | `docs/plan/gateway-templates-plan.md` (phase P1) |
| PRD / ADR | `docs/prd/gateway-templates-prd.md` F3–F8 · ADR-009 (Proposed; accepted at P2) |
| Board | Gateway templates (EPIC 1871529165845431426, HR01 1871529172766033031) |
| Hub apply | none. P1 changes no running gateway |

## Merged

| Card | What | PR | Commit |
|---|---|---|---|
| GT01 | Pack schema: `personas[].skills`, `sharedSkills`, `delegation.spawnTargets` | agent-packs #67 | ab14f55 |
| GT02 | `validate-pack.py` bootstrap budgets: main 8000, others 16000, no file over 20000; CI fixture that must fail | agent-packs #115 | 31876d6 |
| GT03 | spoke-base `delegation-tiers` skill; hub-delegation-router cites it | agent-packs #68 | 01af106 |
| GT04 | compose-config refreshes `skills`/`tools`/`subagents` of pack entries from the pack seed every boot (`pack.refreshPersonaPolicy`, off by default) | earlier change | 8ba32b9 |
| GT05 | Overlay contract: `tools`, `subagents` seed-only; patches refused, merges keep them | earlier change | 8ba32b9 |
| GT06 | Sub-agent profile limits (F5) + values schema | earlier change | 652d61c, 1b06a2e |
| GT07 | `archive-personas` directive + `directives:archive` scope (hub token only) | earlier change | 1925b0b, 2d2bcf0 |

Closed without merging (superseded): agent-packs #72, #73, #74;.

## Deviations from the plan

- **GT02 total.** The plan said "pack total under `bootstrapTotalMaxChars`". In OpenClaw that setting caps one
  agent's injected set (default 150000), not a pack sum, so the check is per persona. Packs over budget today
  carry `bootstrapBudget.exempt` naming the card that removes it: hub (GT09), tenant-a, brightwire, tenant-b,
  tenant-d, tenant-e, tenant-f (GT13), tenant-c (CI04).
- **GT04 source.** Policy comes from the pack's `defaults/agents.local.json5`, not `pack.yaml personas[].tools`.
  The seed is in OpenClaw syntax (`server__tool`, `fs.workspaceOnly`, `subagents`, children's tools carried on
  main); `pack.yaml` tools is the doctrine summary. Rendering the summary would have stripped EC's live policy.
  The refresh also adds pack entries missing from the overlay, which is what lets a seat activation (GT16–GT18)
  reach a running gateway.
- **GT06 leaf model.** An earlier change removed the chart's `litellm/leaf` default (llm-proxy does not serve it).
  Casey's O3 (2026-09-29): the leaf model is the cheapest non-reasoning catalog entry per gateway, set in fleet
  values (hub: Gemini 2.5 Flash) at GT10.

## Findings

- brightwire `main` AGENTS.md is 23 368 characters, over OpenClaw's 20 000 per-file cap: it is truncated in
  production today.
- The hub `main` bootstrap is 21 258 characters (budget 8000); `reviewer` is 19 864 (budget 16000).

## Next (P2, hub rebuild)

HR01 O1–O4 decided 2026-09-29 (recommendations accepted). Still Casey's: the go-ahead for `archive-personas` on
the hub and the five bot deactivations (GT11). GT09 (hub pack 0.3.0 within budget, `bootstrapBudget.exempt`
removed) and GT10 (fleet values with `pack.refreshPersonaPolicy: true`, leaf model, one Mattermost account) can
start now.
