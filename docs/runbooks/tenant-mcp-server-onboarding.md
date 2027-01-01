# Runbook: tenant-built MCP server onboarding

How a spoke registers a customer-built MCP server so a runtime specialist can
receive it through `extraTools`. Hub servers that ship with the platform stay
on [mcp-server-porting](mcp-server-porting.md). This path is default-off:
`tenantMcpServers` is empty until a fleet values file lists a server.

Core files name no tenant. Use placeholders such as `example.com` and `ledger`.

## 1. Manifest

Write a `tools.yaml` (`kind: McpServerManifest`) in the server's own repository.
Registration on the spoke copies the same contract into
`spokes/<slug>/values.yaml` `tenantMcpServers`:

| Field | Rule |
|---|---|
| `name` | Lowercase slug. Becomes the governed-gateway server name. A built-in server name, or a name that starts with a built-in server name plus `-`, is refused. |
| `tools` | Every tool has `tier`: `read`, `write`, or `destructive`. |
| smoke tool | `<name>_status` with `tier: read`. No upstream call. |
| `egress` | Declared list. Each entry has `hosts`. An empty host list is allowed for an in-cluster server. A declared host must already be on the spoke egress allowlist. |
| `image` | Digest pin `@sha256:` plus 64 hex characters. |
| `signatureRef` | Reference that names the same image digest (for example `cosign:<image>`). |
| `identityMode` | `service` (tenant service credential) or `delegated-user` (delegated user token). |
| `url` | Optional remote HTTPS URL. Omit it when the hub runs the signed image in-cluster. |

A manifest that lacks a per-tool risk tier, declared egress, the status smoke
tool, a digest-pinned image, or a signature reference is refused at
registration. The chart render fails, and Control API does not treat the name
as a server the spoke has.

## 2. Identity

- **`service`:** the server reads a tenant service credential at request time
  through the existing `int--<name>--<slug>--<KEY>` path. Registration does not
  create a Secret, an ExternalSecret, or a new credential slot.
- **`delegated-user`:** the server uses the caller's delegated user token from
  the existing credential path. The registration must not carry `userToken`,
  `accessToken`, `refreshToken`, `bearerToken`, or any other credential value.
  Delegated-user-token mode never stores the user token outside that existing
  path.

## 3. Egress

Declared egress is checked against the spoke egress allowlist. Registration
does not widen spoke or platform egress and does not edit NetworkPolicy. If a
host is not already allowed, registration is refused and the hub admin follows
the existing egress procedure.

## 4. Signing

Build and sign the image through the normal image path (digest pin, cosign).
This runbook does not change release workflows. Record the digest and the
signature reference on the registration. An unsigned tag (`latest`, a branch
name) is refused.

## 5. Risk levels

| Tier | Gateway behaviour |
|---|---|
| `read` | Allowed and audited. |
| `write` | Allowed and audited. |
| `destructive` | 403 `approval_required`. |

Delete-class tools are `destructive`. A tool with no tier cannot be registered.

## 6. Registration

1. Add the validated entry to `spokes/<slug>/values.yaml` `tenantMcpServers`.
2. The spoke chart renders `mcp.servers.<name>` as a loopback client of the
   sidecar JWT proxy (`http://127.0.0.1:8090/mcp/<name>`). The spoke does not
   dial a remote URL.
3. On the hub, enable the signed server and list `<name>` on
   `governedGateway.tenants.<slug>.servers` so the governed gateway can route
   it. That hub change is a separate fleet edit. It does not happen
   automatically from the spoke list.
4. If `url` is set, it must pass the existing remote MCP URL validation
   (HTTPS only, no embedded credentials, no private or cluster host, DNS not
   on a private address). Registration does not bypass that check.
5. Spoke `main` may then propose `extraTools: ["<name>/*"]` for a runtime
   specialist. The grant waits for the spoke admin (or a hub admin when the
   spoke has no `spoke-admins` group). After approval, that seat's effective
   tools include the grant. `main` does not gain them.

An unregistered name is refused as `extraTools`. The default empty list
registers nothing.

## 7. Intake

A "new specialist" or "new connector" request is classified by
[specialist-intake](../skills/hub-admin/specialist-intake/SKILL.md):

- tools the spoke already has: spoke `main` creates a runtime specialist;
- a customer-built MCP server: this onboarding path, then a runtime specialist;
- a pack persona on every seat of a department: the persona lifecycle.

Do not draft a fleet pull request that edits agent allow-lists for a seat that
does not exist.
