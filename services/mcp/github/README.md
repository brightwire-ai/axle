# `mcp-github` (`@axle/mcp-github`)

Axle MCP server package for governed GitHub repository reads, issue/PR coordination,
pull-request reviews, and lifecycle operations. Runs hub-side in the `platform` namespace
behind `governed-gateway`, which authenticates callers, enforces tier/persona policy and
`repo-in-spoke-allowlist` guards, and forwards signed `X-Axle-Tenant` / `X-Axle-Persona`
headers.

## Architecture

- **No fleet GitHub App key in this pod.** All Axle-managed repository calls are delegated
  to the hub Control API (`CONTROL_API_URL`) using a scoped internal bearer token
  (`CONTROL_API_TOKEN` / `CONTROL_API_TOKEN_FILE`) with `X-Axle-Tenant`,
  `X-Axle-Persona`, and `X-Axle-Request-Id` forwarded on every request.
- **Spoke vs. hub routing (Control API backend):**
  - Spoke tenants (`slug !== "hub"`) route to `/api/tenants/:slug/hub-repo/*` and
    `/api/tenants/:slug/hub-issue`, preserving per-spoke repository isolation, `from:<spoke>`
    attribution, daily write caps, and secret redaction.
  - Hub (`slug === "hub"`) routes to `/api/repos/:repo/*` (with `encodeURIComponent(repo)`)
    for repository operations and `/api/tenants/hub/hub-issue` for filed-issue status.
  - `github_pull_merge` is hard-refused locally (`403`) for non-hub spokes on Axle-managed
    repositories as defense in depth.
- **Optional customer-owned GitHub org routing (`MCP_GITHUB_CUSTOMER_ORGS_ENABLED=true`):**
  - Reads per-tenant `int--github--<slug>--*` credentials (`GITHUB_TOKEN` OR
    `APP_ID`/`INSTALLATION_ID`/`PRIVATE_KEY`, plus mandatory `ORGS` and/or `REPOS`) and
    optional hub-held `tenantPolicy` (`MCP_TENANT_POLICY_DIR/<slug>.json`) at request time
    for the verified `X-Axle-Tenant` slug only.
  - Fails closed (`409`) if a customer-owned repository or org overlaps any Axle-managed
    repository authorized for the caller, or (`502`) if Control API is unreachable during
    overlap verification.
  - Routes directly to `https://api.github.com` (`redirect: 'error'`, 256 KiB file/diff cap,
    search scope qualifier stripping, and secret scrubbing). `github_pull_merge` on
    customer-owned repositories stays refused (`403`) unless both
    `MCP_GITHUB_DESTRUCTIVE_ENABLED=true` and `tenantPolicy.<slug>.allowPullMerge=true`.
    A customer-owned merge also requires the expected 40-hex head SHA and refuses
    unless the live pull request head matches, the pull request is not a draft,
    and GitHub reports `mergeable_state` as `clean`.
- **Fail-closed kill switches:**
  - `MCP_GITHUB_WRITES_ENABLED` (default `false`): must be `"true"` to allow `write` or
    `destructive` tools.
  - `MCP_GITHUB_DESTRUCTIVE_ENABLED` (default `false`): must be `"true"` (along with
    `MCP_GITHUB_WRITES_ENABLED="true"`) to allow `destructive` tools.
  - `MCP_GITHUB_CUSTOMER_ORGS_ENABLED` (default `false`): must be `"true"` to enable
    per-tenant customer-owned GitHub org routing.

## Endpoints

- `GET /healthz` — liveness/readiness probe (no tenant header required)
- `POST /mcp` — stateless Streamable HTTP MCP transport (`X-Axle-Tenant` required;
  Ed25519 signature verified when `AXLE_TENANT_PUBLIC_KEY` or `AXLE_TENANT_PUBLIC_KEY_FILE`
  is configured)
- `GET /mcp`, `DELETE /mcp` — `405 Method Not Allowed` (stateless server)

## Environment Variables

| Variable | Default | Description |
|---|---|---|
| `PORT` | `8080` | HTTP listen port |
| `CONTROL_API_URL` | `http://control-api.platform.svc.cluster.local:8080` | Hub Control API base URL |
| `CONTROL_API_TOKEN` | _(unset)_ | Internal `mcp-github` bearer token |
| `CONTROL_API_TOKEN_FILE` | _(unset)_ | Path to file containing the bearer token (takes precedence over `CONTROL_API_TOKEN`) |
| `CONTROL_API_TIMEOUT_MS` | `30000` | Upstream HTTP timeout in milliseconds |
| `MCP_GITHUB_WRITES_ENABLED` | `false` | Must be `"true"` to enable write and destructive tools |
| `MCP_GITHUB_DESTRUCTIVE_ENABLED` | `false` | Must be `"true"` (with writes enabled) to enable destructive tools |
| `MCP_GITHUB_CUSTOMER_ORGS_ENABLED` | `false` | Must be `"true"` to enable direct customer-owned GitHub org routing |
| `MCP_TENANT_CREDS_DIR` | _(unset)_ | Mounted directory containing `<slug>__<KEY>` customer-org credential files (falls back to `GITHUB__<SLUG>__<KEY>` env vars) |
| `MCP_TENANT_POLICY_DIR` | _(unset)_ | Mounted directory containing `<slug>.json` narrowing policy files |
| `AXLE_TENANT_PUBLIC_KEY` | _(unset)_ | Gateway Ed25519 public key PEM for `X-Axle-Tenant-Signature` / `X-Axle-Human-Signature` |
| `AXLE_TENANT_PUBLIC_KEY_FILE` | _(unset)_ | Path to gateway Ed25519 public key PEM |

## Tools (`tools.yaml`)

- **Read (13):** `github_status`, `github_list_repos`, `github_get_tree`, `github_get_file`,
  `github_search_code`, `github_list_issues`, `github_get_issue`, `github_list_comments`,
  `github_get_comment`, `github_list_pulls`, `github_get_pull`, `github_get_pull_diff`,
  `github_issue_status`.
- **Write (6):** `github_file_issue`, `github_create_comment`, `github_update_comment`,
  `github_manage_labels`, `github_pull_draft_ready`, `github_pull_review`.
- **Destructive (4):** `github_delete_comment`, `github_pull_merge`, `github_close_issue`,
  `github_close_pull`.

All 20 repository-scoped tools require `repo` (`example-org/example-repo`) and declare
`effects: { repository: [repo] }` in `tools.yaml`.

## Local Development

```bash
cd services/mcp/github
npm ci
npm run build
npm test
```
