# Hub agent capabilities P0 closeout (2026-09-27)

The hub agents can diagnose fleet state through the scoped Control API, propose fixes through runner PRs, and manage LiteLLM models and managed-key allowlists without a shell or a cluster credential. The gateway still has no direct cluster write access. This note closes the P0 rollout; the typed-operation backlog below remains separate P1 work.

## Delivered

- Earlier Axle changes added governance, read-only diagnostics, LiteLLM health/catalog/keys/probe/reconcile routes, audit, and chart RBAC; subsequent fleet changes pinned the chart and Control API image.
- Subsequent Axle docs updated the guide and PRD route/scope definitions, and an agent-packs update moved six hub skills onto the new routes while retaining their incident, security, cost, and quality procedures. Signed pack build `a2786a85` from main `7002acb` produced digest `afaced51…`, pinned to the hub gateway.
- Fleet configuration added automatic reconciliation of `policies/model-allowlist.yaml` to managed `tenant-*` and `hub-agents` keys every 300 seconds, placed catalog entries in `llm/models.yaml` with a guarded delegated path for additive entries using existing providers, and aligned the allowlist header with the live owner. An Axle change removed the manual master-key/port-forward sync script and updated the Model Ops runbook.
- Six operating persona tokens (`main`, `sonya-support`, `mateo-reliability`, `diego-deployment`, `miguel-model-ops`, `engineering`) were reminted with diagnostics and LiteLLM read scopes; `main` and `miguel-model-ops` also have reconcile scope. External Secrets synced, the gateway rolled out Ready, the new tokens answered both read routes, and the previous six token rows were revoked. The independent reviewer token was not changed.

## Live checks

| Check | Result |
|---|---|
| Argo `hub`, `hub-agents` and `llm-proxy` | Synced / Healthy after the pack pin on 2026-09-27 |
| Control API | `LLM_PROXY_SYNC_MODE=auto`, `LLM_PROXY_SYNC_SECONDS=300`; startup log confirms managed aliases `tenant-*` and `hub-agents`, excluding `reviewer` |
| LiteLLM | health ready/live; post-rollout dry-run checked 14 managed keys, changed 0, failed 0 |
| Model connectivity | Grok 4.7 probe succeeded in the P0 live acceptance recorded in `2026-09-24-hub-capabilities-p0-live.md` |
| Gateway | Pack signature and composition init containers passed; Ready after the pack pin and token rotation; new persona tokens returned 200 from diagnostics and LiteLLM health routes |

## Next typed operations (P1)

HC08 read-only named-check runner design and HC10 audited Argo refresh directive have Casey's affirmative decisions on H01; HC09 still needs the migration/cutover command inventory and prioritization. LP08 budget reconciliation and LP09 key minting at tenant provision are separate work. Canary virtual-key retirement needs confirmation that the canary is decommissioned before revocation.

Sources: `docs/plan/hub-agent-capabilities-plan.md`, `docs/plan/llm-proxy-management-plan.md`, the changes above, and H01 on the Hub agent capabilities board.
