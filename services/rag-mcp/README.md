# rag-mcp

The tenant RAG MCP server: `rag_search`, `rag_fetch_document`, `rag_list_documents` over the spoke's rag-api.

- **stdio** (no arguments): the legacy transport; the gateway spawns it. No caller identity, so restricted rows
  (SharePoint files) stay hidden. `services/gateway-image/tools/rag-mcp.py` is the copy baked into the gateway image for
  spokes still on stdio; retire it once every spoke runs this container.
- **HTTP** (`--http 127.0.0.1:8096`): a container in the gateway pod (`gateway.memory.rag.transport: http`). The
  litellm-end-user plugin stamps `X-Axle-Actor` on loopback `/mcp/` requests, so each call knows the person; rag-mcp asks
  `SCOPE_URL` (`sharepoint_access_scope` through the sidecar's JWT proxy) for that person's sites, caches them for
  `SCOPE_TTL_S` (300), and passes `access` to rag-api. No person, no `SCOPE_URL` or a failed lookup: restricted rows hidden.

## Isolated authenticated test caller (opt-in, default off)

To run signed-in item-permission acceptance (`rag_search`, `rag_list_documents`, `rag_fetch_document`) against an
isolated synthetic `rag-api` backend without changing the existing `/mcp/rag` route, configure the opt-in test caller
alongside HTTP transport:

- **Loopback route & selector**: `POST /mcp/<RAG_TEST_CALLER>` (default selector `rag-test`; in the chart must use the
  reserved `rag-` prefix and must not collide with any existing `mcp.servers` entry) paired with
  `X-Axle-Rag-Caller: <RAG_TEST_CALLER>`. The chart renders a sibling MCP client at `mcp.servers.<name>` pointing at
  `http://127.0.0.1:<httpPort>/mcp/<name>` with header `X-Axle-Rag-Caller: <name>`. Sending `X-Axle-Rag-Caller` to
  `/mcp/rag`, or omitting/mismatching `X-Axle-Rag-Caller` on `/mcp/<name>` (must match exactly), fails closed with HTTP
  `403`.
- **Environment variables** (`services/rag-mcp/rag_mcp.py`):
  - `RAG_TEST_CALLER`: selector and dedicated isolated Service name (e.g. `rag-test`; empty disables the route).
  - `RAG_TEST_URL`: isolated backend base URL (e.g. `http://rag-test.spoke-example.svc:8100`). Its host must bind
    strictly to the dedicated Service named by `RAG_TEST_CALLER`: with `RAG_TEST_NAMESPACE` set, one of
    `<name>.<test-ns>`, `<name>.<test-ns>.svc`, or `<name>.<test-ns>.svc.cluster.local` (plus bare `<name>` only when
    `POD_NAMESPACE` is set and equals `RAG_TEST_NAMESPACE`), case-insensitive with optional trailing dot. IP literals
    (IPv4 and bracketed IPv6), loopback names (`localhost`, `localhost.*`, `*.localhost`), DNS aliases, non-ASCII /
    percent-encoded hosts, and `rag-api` / `rag-api.*` in any namespace are rejected. Normalized host/port must also
    differ from `RAG_URL` after normalizing scheme default ports, case, trailing dot, and Service DNS suffix.
  - `RAG_TEST_NAMESPACE`: optional namespace of the isolated Service (wired automatically by the Helm chart from
    `testCaller.namespace` or the spoke namespace). When set, `RAG_TEST_URL` must match that exact `<test-ns>`, and bare
    `<name>` is rejected for cross-namespace targets or when `POD_NAMESPACE` is unset. When unset in standalone mode,
    `rag-mcp` accepts only unambiguous Kubernetes Service DNS forms — bare `<name>`, `<name>.<ns>.svc`, or
    `<name>.<ns>.svc.cluster.local` — rejecting ambiguous two-label hostnames such as `<name>.com` (set
    `RAG_TEST_NAMESPACE` to allow `<name>.<ns>`). In standalone mode, collision checks against `RAG_URL` are
    conservative: equivalent Service DNS spellings (`<svc>`, `<svc>.<ns>`, `<svc>.<ns>.svc`,
    `<svc>.<ns>.svc.cluster.local`) with the same Service name and normalized port are denied as colliding even when
    namespaces cannot be compared.
  - `POD_NAMESPACE`: optional pod namespace (wired automatically by the Helm chart from `metadata.namespace` when
    `testCaller` is enabled). Used with `RAG_TEST_NAMESPACE` to restrict bare `<name>` URLs to same-namespace targets.
  - `RAG_TEST_PORT`: optional expected egress port (wired automatically by the Helm chart from `testCaller.port`). When
    set, the normalized `RAG_TEST_URL` port (explicit, or scheme default `80`/`443`) must equal `RAG_TEST_PORT`. When
    unset in standalone mode, runtime port equality against a NetworkPolicy cannot be verified.
  - `RAG_TEST_TOKEN`: independent bearer token for the isolated backend (must differ from `RAG_TOKEN`).
  - `RAG_TEST_TOKEN_ENV`: fallback env var name for `RAG_TEST_TOKEN` (default `RAG_TEST_API_TOKEN`; must not be
    `RAG_TOKEN` or `RAG_TOKEN_ENV`).
  - `RAG_TEST_ACTORS`: comma-separated strict allowlist of verified Entra object IDs (UUIDs, e.g.
    `11111111-1111-4111-8111-111111111111`). Wildcards, emails, and malformed entries disable the caller fail-closed.
- **Helm chart knobs** (`charts/axle-spoke` under `gateway.memory.rag.testCaller`):
  - `enabled` (`false`), `name` (`rag-test`), `url` (`""`), `port` (`8100`), `namespace` (`""`, defaults to the spoke
    namespace), `podLabels` (`{axle.dev/component: rag-api-test}`), `tokenKey` (`RAG_TEST_API_TOKEN`), `allowedActors`
    (`[]`).
  - In Helm, bare `<name>` is allowed only in the same-namespace case (`testCaller.namespace` unset or equal to the
    spoke namespace), and the normalized `testCaller.url` port (explicit, or `80`/`443` default) must equal
    `testCaller.port`. Query strings and fragments are rejected.
- **Egress & credential contract**:
  - `rag-mcp` continues binding loopback only (`127.0.0.1:<httpPort>`).
  - `testCaller.tokenKey` is synced independently into `gateway-tokens` and must differ from `gateway.memory.rag.tokenKey`.
    `RAG_TEST_TOKEN` is mounted with `optional: true` so a missing key does not prevent gateway pod startup (the test
    route fails closed while `/mcp/rag` stays healthy). When using ExternalSecrets, the remote secret key must exist in
    the secret backend before enabling `testCaller`.
  - Enabling `testCaller` adds a dedicated `gateway-egress` `NetworkPolicy` rule that always selects the reserved
    isolated label `axle.dev/component: rag-api-test` merged with any additional operator labels in
    `testCaller.podLabels` (plus `namespaceSelector` when `testCaller.namespace` is set) on TCP `testCaller.port`.
    `testCaller.podLabels` must be non-empty, must include the exact case-sensitive label
    `axle.dev/component: rag-api-test`, must not set `axle.dev/component: rag-api`, and must not match
    `gateway.memory.rag.podLabels`.
  - Isolation from production RAG rests on the independent bearer token and dedicated `NetworkPolicy`; chart and runtime
    URL collision checks are misconfiguration guardrails.
- **Fail-closed guarantees**:
  - Default-off: when disabled, `/mcp/rag` behavior, env vars, secrets, and egress are unchanged.
  - Tool arguments cannot supply or override `actor`, `access`, `access_all`, `access_site`, `purpose`,
    `index_purpose`, `caller`, `rag_caller`, or `target`.
  - Requires a verified direct-channel `X-Axle-Actor` UUID present in `RAG_TEST_ACTORS` and a well-formed `X-Axle-Turn`
    header starting with `v1;` containing exactly one lowercase `via=channel` segment plus non-empty `turn=` and `msg=`
    segments (absent, empty, incomplete, duplicate-`via`, delegated, subagent-origin, and malformed turn headers, as well
    as missing or non-allowlisted actors, are denied with no backend calls).
  - Site-scope lookup uses `SCOPE_URL` (`sharepoint_access_scope`), so the verified actor's real site scope is applied to
    the synthetic items.
  - Every method on `/mcp/<RAG_TEST_CALLER>` (`initialize`, `tools/list`, `ping`, `tools/call`, notifications, and
    unknown methods) enforces the same configuration, credential, URL, direct-channel turn, and actor allowlist checks
    before responding. Denied `tools/call` requests return an MCP tool error (`isError: true`); denied protocol
    requests, unknown methods, and notifications fail closed with HTTP `403` and a JSON-RPC error (`code: -32003`,
    `data.reason`) rather than `200`/`202`.
  - Missing, unresolved, colliding, or invalid test-caller URL, token, selector, or allowlist fails closed on the test
    route without affecting the production `/mcp/rag` route.

Tests: `python -m unittest discover -s tests` (stdlib only).
