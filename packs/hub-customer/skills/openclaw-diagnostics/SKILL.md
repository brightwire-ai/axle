---
name: openclaw-diagnostics
description: >-
  Gateway health checklist for an OpenClaw gateway in Axle, read through sidecar telemetry,
  the diagnostic directive result and read-only logs: startup, plugins loaded (policy engine
  present), skills loaded, channels connected, model provider reachable, sessions and locks,
  cron errors. Use when a spoke "feels wrong" but the pod is Ready, or as the checklist a
  diagnostic directive fills in. Do NOT use to change configuration or restart anything.
metadata:
  owner: main
  version: 1.0.1
  verification: fixtures/openclaw-diagnostics.eval.yaml
  origin: "seed shared tier; triage REWRITE (in-pod diagnostic script replaced by sidecar probes and read-only logs); hub-customer 0.1.0: three role seats (main, engineering, reviewer), no persona names"
---

# OpenClaw gateway diagnostics (Axle)

A full spoke or hub check is `hub-diagnostic` (discover, then one scope). This skill is the gateway checklist when the pod is already Ready and behavior is wrong.

## Sources

- **Diagnostic directive** result: the sidecar's structured probe of the gateway (health
  endpoints, plugin list, skill count, channel status, last errors).
- **Read-only logs**: `GET /api/tenants/{slug}/pods` to find the pod, then
  `GET /api/tenants/{slug}/pods/{pod}/logs?container=gateway&tailLines=50&previous=true`
  through `control_api_request`. Logs are capped, redacted and audited; do not persist their bodies.
- **Telemetry**: heartbeat, operator-layer hashes, session counts.

## Checklist

| Check | Healthy | Unhealthy means |
|---|---|---|
| Startup line `http server listening (N plugins: ...)` | includes `policy-engine`, the pack plugins, `memory-core` | A missing plugin is a pack or image mismatch: PR |
| `[policy-engine] before_tool_call hook attached` | present | Policy engine not loaded: **security stop**, escalate |
| Skills loaded | count equals the pack's skills (plus enabled groups, plus tenant skills) | Fewer: a skill failed to parse (frontmatter), see log; more: unexpected tenant skill |
| Channels | each configured account `connected` | Token or binding problem: tenant `channel` request or credential (human) |
| Model provider | LiteLLM reachable, no `401/403` | Virtual key rotation (sidecar) or allowlist: cost view, `policy` request |
| Sessions | no `SessionWriteLockTimeoutError` bursts | `session-concurrency-guardrails`; idle-gated restart directive |
| Cron | no `consecutiveErrors >= 3` | Tenant cron misconfigured: notice to the tenant admin (`cron-job-authoring`) |
| Reload | `config reloaded` after an overlay patch, no rollback | Sidecar rolled back a bad request: read the request record |
| Denied tools | `exec`/`process` denied in the tool policy line | If `exec` appears allowed on a profile that forbids it: **stop**, escalate |

## Procedure

1. Read telemetry, pod and event summaries; read the gateway log only if needed.
2. Issue one `run-diagnostic` directive for the sidecar's own view; wait for the result (do not spam).
3. Walk the checklist; note every unhealthy row by diagnostic or audit record id (no tenant content).
4. Decide: directive (restart), PR (config, pack, image), tenant request (channel, policy),
   human (credentials, IAM), or security stop (policy engine missing, hash drift, exec enabled).
5. Record the walk on the incident or request; summarise to `main` only if not green.

## Anti-patterns

- Declaring healthy from `/healthz` alone.
- Reading the whole log into chat; excerpt the lines that matter.
- Restarting to "see if it helps" before the checklist.
