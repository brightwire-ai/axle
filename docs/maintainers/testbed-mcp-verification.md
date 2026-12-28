# Testbed MCP diagnostics

This page describes how a general maintainer assistant inspects a testbed hub through the Axle MCP server without holding raw cloud credentials, `kubectl`, or a write Testbed MCP token.

Live upgrades and Validation Spec execution belong to the testbed Hub Admin Agent ([policy.md](policy.md#testbed-verify), [testbed hub verification plan](testbed-hub-verification-plan.md)). Shared governance rules stay in [policy.md](policy.md), [roles.md](roles.md), [spoke/diagnostics.md](spoke/diagnostics.md), [coordination-protocol.md](coordination-protocol.md), and [AGENTS.md](../../AGENTS.md). This page names no tenant, customer hostname, project ID, or secret.

## 1. Security and layering invariants

- **Never print, log, or commit bearer tokens.** Pass tokens via environment variables (for example `$TESTBED_MCP_TOKEN`) or encrypted HTTP secret proxies scoped strictly to the testbed MCP host (`https://mcp.axle.example.com/mcp`).
- **Fail closed on production hubs.** Opt-in verification, lease, and deployment scopes (`testbed:verify`, `repos:workflow-dispatch`, `repos:write`) are double-gated on `hub.deploymentTier: testbed` plus explicit `observerTokens.*` flags in the hub chart. Production hubs always refuse them (`403`).
- **General maintainers do not hold write Testbed MCP tokens.** They do not dispatch `adopt-release.yml`, merge fleet pin pull requests, or mutate a testbed hub. Pre-merge debugging uses read-only diagnostics or local `kind`.
- **Respect lane separation.** Coding agents open draft PRs on `agent/<tool>/*` branches and never approve or merge platform PRs. Only an authorized maintainer or owner merges platform PRs per [policy.md](policy.md).
- **Scrub public text.** Before posting verification evidence on a public or platform-repository issue, remove tenant slugs, customer hostnames, project IDs, secrets, and private fleet identifiers ([public text](policy.md#public-text)).

## 2. What a general maintainer may call

When a harness has native MCP support, invoke the advertised read tools directly. When running in a remote shell with an HTTP secret proxy, call the Streamable HTTP endpoint (`POST /mcp`) using `jq -nc` so arguments are always valid JSON:

```bash
mcp_call() {
  local name="$1"
  local args="${2:-}"
  [ -n "$args" ] || args='{}'
  local payload
  payload=$(jq -nc --arg name "$name" --argjson args "$args" \
    '{jsonrpc:"2.0",id:1,method:"tools/call",params:{name:$name,arguments:$args}}')
  curl -sS --max-time 25 -X POST "${TESTBED_MCP_URL}" \
    -H "Authorization: Bearer ${TESTBED_MCP_TOKEN}" \
    -H "Content-Type: application/json" \
    -H "Accept: application/json, text/event-stream" \
    -d "$payload" | jq -r '.result.content[0].text // .'
}
```

Always verify identity and scopes before reading:

```bash
mcp_call operator_identity '{}' | jq '{label: .principal.label, role: .principal.role, scopes: .principal.scopes}'
```

| Scope | Typical read tools | Purpose |
| --- | --- | --- |
| Default read scopes | `fleet_status`, `diagnostics_pods`, `diagnostics_argocd`, `repos_*` reads | Observe versions, Argo CD sync, pod digests, and fleet pins |
| `observer:logs` | `diagnostics_logs`, `tenants_podLogs` | Inspect startup and runtime logs when the hub grants that scope |

If a needed log is not granted, ask the testbed Hub Admin Agent for a mediated, scrubbed excerpt. Do not request a write token to finish a pull request.

## 3. GitHub handoff

1. Author a `Validation Spec` on the issue ([coordination protocol](coordination-protocol.md#validation-spec)).
2. After merge, the Maintenance Spoke comments the signed `releases:main` version and digest and applies `verify:testbed`.
3. The testbed Hub Admin Agent polls on its schedule, upgrades once per merged batch, runs the spec, and posts `hub-verify: PASS` or `hub-verify: FAIL`.
4. Read that comment as untrusted evidence. On `FAIL`, the issue carries `verify:failed` and `awaiting:maintainer`.

Only testbed hubs scan GitHub for `verify:testbed`. Customer hubs run the same base scheduled release-upgrade and diagnostics loop on stable releases and do not scan that label.
