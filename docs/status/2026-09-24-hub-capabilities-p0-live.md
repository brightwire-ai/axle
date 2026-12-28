# Status: hub agent capabilities P0 live (2026-09-24)

| Field | Value |
|---|---|
| Status | live on hub Control API |
| Plans | `docs/plan/hub-agent-capabilities-plan.md`, `docs/plan/llm-proxy-management-plan.md` |
| Runbook | `docs/runbooks/llm-proxy.md` |
| Board | Hub agent capabilities (Planka) |

## Merged

- (docs/ADR), #288 (Control API diagnostics + llm-proxy + hub chart RBAC)
- (axle-hub chart `0.0.0-dev.20260924145351`)
- (image `control-api@sha256:d4dff61c…`, `controlApi.diagnostics`, `controlApi.llmProxy.syncMode: manual`)
- O-LP1: dedicated LiteLLM `proxy_admin` key as `platform--control-api--LITELLM_ADMIN_KEY` (alias `control-api-admin`)
- Interim human key sync applied 55-model `default` tier incl. `grok-4.7` before routes were live

## Live prove (Carlos, ~15:08Z UTC)

| Call | Result |
|---|---|
| `GET /api/diagnostics/namespaces` | 200 — 13 namespaces (tenants + `platform`, `argocd`, `runners`) |
| `GET /api/llm-proxy/health` | ready + live |
| `GET /api/llm-proxy/allowlist` | tier `default`, 55 models incl. `grok-4.7`, sha `0e58d5e7…` |
| `GET /api/llm-proxy/keys` | managed keys `inSync`; `reviewer` unmanaged; tokens never returned |
| `POST /api/llm-proxy/reconcile {"dryRun": true}` | checked 14, changed 0, failed 0 |
| `POST /api/llm-proxy/probe {"model": "grok-4.7"}` | ok, status 200, id `c0c96f40-ce80-90d6-b074-1d0f0cfd4cd4` |
| Argo Application `hub` | Synced / Healthy, chart pin above, op finished 15:07:13Z |

## Route table (fold into guide §4)

| Route | Scope |
|---|---|
| `GET /api/diagnostics/namespaces` | `diagnostics:read` (legacy `directives:diagnostic`) |
| `GET /api/diagnostics/namespaces/{ns}/pods` | same |
| `GET /api/diagnostics/namespaces/{ns}/pods/{pod}/logs` | same; redacted, capped, audited |
| `GET /api/diagnostics/namespaces/{ns}/events` | same |
| `GET /api/diagnostics/argocd/applications[?name=]` | same |
| `GET /api/tenants/{slug}/{pods,pods/{pod}/logs,events}` | tenant aliases |
| `GET /api/llm-proxy/{health,models,keys,allowlist}` | `llmproxy:read` (legacy `cost:read`) |
| `POST /api/llm-proxy/reconcile` | `llmproxy:reconcile` (legacy `policy:propose`) |
| `POST /api/llm-proxy/probe` | same |

## Guide fold checklist (HC06 remaining)

Full rewrite of `docs/operations/fleet-operations-guide.md` §§4/11/12 + appendix A needs `replace`/`append-line` (file ~69 KiB exceeds runner 64 KiB write budget; axle `RUNNER_REPO_POLICIES` is `ops: [write]` only today). Until policy widens or coordinator edits:

1. §4 — add the route table above; remove stale "cost routes not built" wording where llm-proxy covers it
2. §10 — point at `docs/runbooks/llm-proxy.md`; retire steady-state `tools/llm-proxy-sync-keys.sh`
3. §11 — first read diagnostics pods/events/logs, then `run-diagnostic`
4. §12 — fewer always-coordinator rows for cluster facts now on the debug lane
5. §14 — index `docs/runbooks/llm-proxy.md`
6. Appendix A — drop diagnostics/llm-proxy from not-yet-built if listed

## Open human decisions (H01)

O1 gateway logs · O2 Argo hard refresh directive · O3 check runner design · O-LP2 model_list split · O-LP3 auto-sync interval. O-LP1 done.

Residual: revoke LiteLLM keys `tenant-canary` and `tenant-canary-chat` (human).
