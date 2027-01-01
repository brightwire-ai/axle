# governed-gateway

The only path from a spoke to any MCP server (PRD 15, 17; plan 5.1 item 7).
Runs in `platform` as `Deployment/governed-gateway` (chart `axle-hub`,
`governedGateway.*`). Node 22, TypeScript, **no runtime dependencies**.

```
spoke gateway pod ──Bearer <tenant MCP token>──► governed-gateway:8080/mcp/<server>
                                                    │ 1. token sha256 -> tenant slug (tokens.json)
                                                    │ 2. tenant may use <server>? tool tier? policy set?
                                                    │    argument guards (recipients, principals, sharing scope)?
                                                    │ 3. per-tenant rate limit
                                                    │ 4. strip Authorization and every X-Axle-* header
                                                    │    set X-Axle-Tenant, X-Axle-Request-Id,
                                                    │    X-Axle-Tenant-Signature (Ed25519)
                                                    ▼
                                         http://mcp-<server>.platform.svc:8080/mcp   (streamed; SSE ok)
                                                    │
                                                    ▼ audit JSON line (stdout; optional POST to the Control API)
```

## Request contract

| Path | Behaviour |
|---|---|
| `GET /healthz` | liveness |
| `GET /readyz` | 200 when policy.json and tokens.json are loaded; `guardErrors` counts the policy sets and servers whose guard configuration this image could not read (they fail closed, see "Argument guards") |
| `POST /mcp/<server>[/...]` | MCP streamable-http. Body is parsed once for JSON-RPC `method` / `params.name`, and for `tools/call` the `params.arguments` the argument guards read in memory; arguments are never logged and the body is forwarded unchanged. `outlook_save_attachment_to_sharepoint` is orchestrated server-side by transferring bytes between `mcp-outlook` (`/internal/attachments/*`) and `mcp-sharepoint` (`/internal/uploads/*`) after authorizing both servers, without exposing bytes/upload URLs in responses or audit logs. The Outlook stream route buffers the attachment for a credential check and a size cap before the gateway forwards a successful body |
| `GET`/`DELETE /mcp/<server>[/...]` | protocol plumbing (SSE stream, session end), allowed when the tenant may reach the server |

Responses on refusal are JSON-RPC errors carrying `error.data.type`:

| HTTP | `type` | When |
|---|---|---|
| 401 | — | no/unknown bearer token or rejected tenant JWT (`WWW-Authenticate: Bearer`; `error.data.reason` = `no-token`, `unknown-token`, `jwt-expired`, `jwt-signature`, `jwt-audience`, ...) |
| 403 | `approval_required` | tier `destructive`, `financial`, `identity` (or a set that says `require-approval`); body carries tenant, server, tool, tier, requestId. v1 has no approval store: this is always the answer until the Control API records approvals |
| 403 | `policy_denied` | server not enabled for tenant, tool denied/not allow-listed, untiered tool, tier `exec`/`deny` |
| 403 | `guard_denied` | an `enforce` argument guard refused the call (code -32012). `error.message` is a plain sentence the agent can relay (allowed domains, refused domains and counts, never an address); `error.data` carries tenant, server, tool, guard, guardType, fields, domains, requestId |
| 404 | — | path outside `/mcp/<server>` |
| 429 | — | tenant over `rateLimitPerMinute` for work (token bucket, process-local), or over 10x that for MCP handshakes (`initialize`, `notifications/*`, `ping`, `*/list`, GET/DELETE), which have their own bucket so opening many persona clients at once cannot spend the tool-call budget |
| 413 / 400 | — | body over 1 MiB / not JSON |
| 502 | — | upstream unreachable |

The tenant slug is **never** read from the request: a caller-supplied
`X-Axle-Tenant` (or any `X-Axle-*`) header is dropped and the audit line
records `tenantHeaderIgnored: true`.

## Inputs (mounted read-only)

| File | Source | Content |
|---|---|---|
| `/etc/governed-gateway/policy/policy.json` | ConfigMap `governed-gateway-policy` rendered by `axle-hub` | `servers` (from `services/mcp/<server>/tools.yaml`: upstream + tool→tier), `policySets` (fleet `policies/tool-policies/*.yaml`), `tenants` (fleet `hub/values.yaml`) |
| `/etc/governed-gateway/tokens/tokens.json` | Secret `governed-gateway-tenant-tokens` (ESO ← `platform--governed-gateway--TENANT_TOKENS`) | `{ "<slug>": { "sha256": "<hex>" \| ["<hex>", ...] } }` |
| `/etc/governed-gateway/signing/signing-key.pem` | Secret `governed-gateway-signing-key` (ESO ← `platform--governed-gateway--signing-key`) | Ed25519 private key, optional |
| `/etc/governed-gateway/tenant-jwt/public.pem` (`TENANT_JWT_PUBLIC_KEY_FILE`) | Secret `governed-gateway-tenant-jwt-public-key` (ESO ← `platform--control-api--TENANT_JWT_PUBLIC_KEY`) | Ed25519 public key(s) of the Control API tenant-JWT signer; several PEMs allowed for rotation; re-read on mtime change |

Both JSON files are re-read when their mtime changes (Kubernetes atomic
updates), checked at most every 10 s.

## Tier decisions (PRD 14.1)

`read` allow · `write` allow (audited) · `destructive`/`financial`/`identity`
require-approval · `exec` deny · unknown tier → `defaultDecision` (deny). A
policy set may override per tier and add `tools.allow` / `tools.deny`
(`<server>/*` wildcards). A tool absent from the server manifest is refused:
*a tool without a risk tier cannot be exposed*.

## Argument guards (decision D7, hub-guardrails Design A)

The tier decides whether a tool may run at all; a guard decides whether *these arguments* may go
out: "email only to our own domains", "no guests added to a team", "no anonymous sharing links".
Three inputs, all optional; with none of them the gateway behaves exactly as before.

1. **Tool effects**, in the MCP package manifest (`services/mcp/<server>/tools.yaml`, rendered into
   `servers.<server>.effects`): which arguments carry what the tool reaches.

   ```yaml
   - name: outlook_send_mail
     tier: write
     effects:
       recipients: [to, cc, bcc]   # addresses
       from: from                  # the sending mailbox
   ```

   Kinds: `recipients`, `principals` (people added to a team, channel or site), `from`,
   `sharingScope`. A tool that reaches people must declare them, or no guard can see it. A kind
   this gateway does not know is ignored (the chart refuses it at render time).
2. **Guards**, in the fleet policy set (`policies/tool-policies/<set>.yaml`):

   ```yaml
   guards:
     mode: shadow                  # shadow | enforce (a rule may override with its own mode)
     rules:
       - id: internal-recipients
         type: recipients-in-tenant-domains
         message: "Firm policy: email and invitations stay inside the firm."   # optional lead sentence
       - id: internal-principals
         type: principals-in-tenant-domains
       - id: no-anonymous-links
         type: sharing-scope-not-anonymous
   ```

   | Type | Reads | Refuses |
   |---|---|---|
   | `recipients-in-tenant-domains` | `recipients` | any address whose domain is not in `orgDomains` (or a live exception); arguments only, never the attendees already on an event (see "What guards cannot see") |
   | `principals-in-tenant-domains` | `principals` | the same, for people added to a resource; an object id cannot be checked and is refused (use the UPN) |
   | `sender-in-tenant-domains` | `from` | a sending mailbox outside `orgDomains` |
   | `sharing-scope-not-anonymous` | `sharingScope` | `anonymous` in any case or spacing, or a non-string scope; absent means the server default |
3. **Tenant domains and exceptions**, in fleet `hub/values.yaml`
   `governedGateway.tenants.<slug>`:

   ```yaml
   orgDomains: [example.com]       # exact: a subdomain counts only when listed
   guardExceptions:                # time-limited; ignored once `until` has passed
     - guard: internal-recipients
       allowDomains: [client.example]
       until: "2026-10-03T00:00:00Z"
       reason: closing documents for matter 12
       ticket: HUB-123
   ```

   Exceptions are 7 days by default; the chart refuses an `until` more than 30 days after the
   render, and the schema requires a reason and a ticket. A tenant whose set has a domain guard
   but no `orgDomains` allows no address: the gateway refuses and says why (the chart renders
   it, so one tenant's gap never fails the whole hub sync).

**Reading addresses (fail closed).** Arrays, comma/semicolon/line lists, `Name <a@b>`, a JSON
array inside a string and `{address|email|emailAddress}` objects are unwrapped; every value must
then be one plain address with exactly one `@` and a valid DNS domain. Anything else (a display
name that itself holds an `@`, RFC comments, quoted or non-ASCII local parts, IP literals,
whitespace inside, numbers) is *malformed* and refused. Parsing is linear in the input length.
A domain is letters, digits, dots and hyphens only (no `/ ? # % :`), and a non-ASCII domain must
already be in canonical form (fullwidth letters, `。`, soft hyphens, zero-width spaces and
decomposed accents are malformed), so the gateway never approves a string the URL host parser
would have rewritten into one of the tenant's domains. Domains compare exactly,
case-insensitively, as IDNA ASCII without a trailing dot, so `sub.example.com`,
`example.com.evil.test` and look-alike Unicode domains are outside. Guest UPNs
(`x_other.com#EXT#@tenant.onmicrosoft.com`) are outside whatever their domain. Principals must
also have an Entra UPN prefix before the `@` (letters, digits and `' . _ - ! # ^ ~`), because
servers put them into Graph paths and binds; recipients keep plus addressing. Arguments that are
not an object are malformed once a guard applies.

**Modes.** `shadow` forwards the call and logs `decision: "allow:guard-shadow"` with the facts of
what would have been refused; `enforce` answers 403 `guard_denied` and the upstream is never
called. A rule whose mode is neither is enforced. Every applicable rule is evaluated over every
call, so the audit facts are complete; in a batch the first refused call's id is reported and the
refusal message describes that call.

**Configuration this gateway cannot read** fails closed where it sits, never for the whole
document (fleet pins the chart and the gateway image separately, so a chart can render a guard
type or mode an older image does not know). A policy set whose `guards` cannot be read refuses
its own tenants every tool that declares effects (403 `guard_denied`, guard
`guard-configuration`); a server whose `effects` cannot be read refuses every call on it for
tenants whose set has guards. Tenants on other sets, and every other change in the same sync,
load normally. A malformed `orgDomains` or exception is read as no domains or no exception,
which only narrows. Each problem is logged (`axle.gateway`, level error) on every reload and
counted in `/readyz` `guardErrors`. Only top-level shape errors (a server without an upstream or
tools map) still refuse the document.

**What guards cannot see.** A guard judges the arguments of the call, never the existing audience
of the object the call changes. `outlook_update_event` declares only `attendees`: a PATCH without
them passes (count 0), yet Graph sends the update, new body included, to every attendee already on
the event. `outlook_cancel_event` notifies every attendee. mcp-outlook now checks those existing
attendees before the PATCH or DELETE when the tenant's calendar invite policy is internal-only
(`allowExternalAttendees` is not true). Uploading into a SharePoint folder that is already shared,
or a future send-draft tool (the recipients are on the draft, not in the arguments), are the same
gap a guard still cannot close. Do not lift a name-based deny of `outlook_update_event` or
`outlook_cancel_event` on the strength of a guard alone. `outlook_cancel_event` stays tier
`destructive`, so the gateway still answers `approval_required` after a name deny is lifted.

**Rollout.** Gateway image first, then the chart, then the fleet guards: a gateway that predates
guards ignores them; one that knows guards but not a newer type fails closed for that set's
tenants as above. Start each tenant in `shadow`, read the `would-deny` lines, then flip to
`enforce` (and only then lift a name-based `tools.deny` such as `outlook_send_mail`; do not
lift `outlook_update_event` or `outlook_cancel_event` on the strength of a guard alone, see above). The MCP
servers keep their own write switches (for example `OUTLOOK_MAIL_WRITES_ENABLED`) as global kill
switches: a write needs both the server flag and the tenant's policy.

## Tenant authentication: dual mode (hash map + Control API JWT)

Two credentials identify a tenant; the audit line records which (`authMode`):

1. **Legacy hashed token** (`authMode: "hash"`): the per-spoke MCP token
   (`tenant--<slug>--MCP_TOKEN`, synced into the spoke as `gateway-tokens/MCP_TOKEN`).
   The gateway holds only **sha256 hashes** (`platform--governed-gateway--TENANT_TOKENS`,
   constant-time comparison per entry). Compromise of the gateway's Secret yields no usable token.
2. **Tenant JWT** (`authMode: "jwt"`): minted by the Control API
   (`POST /api/tenants/<slug>/mcp-token`, EdDSA/Ed25519, `iss axle-control-api`,
   `aud axle-governed-gateway`, `sub tenant:<slug>`, `slug`, 1h). The sidecar mints one for its
   own slug every ~50 min, writes it to the pod's `tokens/mcp-token.jwt` and injects it on the
   pod-local MCP proxy (see `services/sidecar`). Verified here with the public key only
   (`platform--control-api--TENANT_JWT_PUBLIC_KEY` via ESO); a JWT for slug `a` can never
   act as slug `b` because the tenant is the verified `slug` claim, and a bearer shaped like a
   JWT is never hashed (nor is a hashed token parsed), so the two paths cannot be confused.
   Expired or foreign-key tokens answer 401 with `error.data.reason`.

Retiring the hash map: once every spoke runs the JWT-minting sidecar, remove the tenant's entry
from `TENANT_TOKENS`; the gateway then accepts JWTs only for that tenant. Approvals: the Control
API records approvals and the gateway consults them (`X-Axle-Approval: <id>` bound to
tenant+server+tool+params hash) instead of answering 403 `approval_required` (follow-up).

## Audit

One JSON line per call on stdout (Cloud Logging), e.g.

```json
{"type":"axle.audit","ts":"...","requestId":"...","tenant":"canary","server":"planka","tool":"planka_list_projects","method":"tools/call","tier":"read","decision":"allow","status":200,"latencyMs":12,"tenantHeaderIgnored":false}
```

`decision` is `allow`, `allow:guard-shadow`, `allow:upstream-error`, `deny:unauthenticated`,
`deny:approval-required`, `deny:policy`, `deny:guard`, `deny:rate-limited`, `deny:no-route`,
… No arguments, bodies or tokens. When a guard applied, `guards` lists one fact per (guard, tool),
summed over the request's calls: `guard`, `type`, `mode`, `decision` (the worst of `pass`,
`would-deny`, `deny`), `tool`, `calls` (when a batch had more than one), `count`, `outside`,
`malformed`, and when relevant `fields` (argument names), `domains` (distinct refused domains, at
most 10), `guests`, `exceptions` (tickets that admitted a domain) and `scope`. Never a local part,
a full address, a subject or a body. The line stays bounded for any batch (Cloud Logging drops
entries over 256 KB): at most 20 facts, refusals first, with `guardsTruncated` counting the rest,
and `method` / `tool` list at most 50 entries followed by `+N more`. `governed-gateway@` has no bucket rights, so
the per-tenant audit bucket is fed by the Control API: set `AUDIT_SINK_URL`
(chart `governedGateway.auditSinkUrl`) to its audit endpoint and the same record
is POSTed fire-and-forget; until then stdout only.

## Tenant configuration (spoke side)

A spoke's OpenClaw `mcp.local.json5` overlay points each server at the gateway
with the tenant MCP token; this becomes Control API self-service later:

```json5
{
  mcpServers: {
    planka: {
      type: "streamable-http",
      url: "http://governed-gateway.platform.svc.cluster.local:8080/mcp/planka",
      headers: { Authorization: "Bearer ${MCP_TOKEN}" },
    },
    outlook: {
      type: "streamable-http",
      url: "http://governed-gateway.platform.svc.cluster.local:8080/mcp/outlook",
      headers: { Authorization: "Bearer ${MCP_TOKEN}" },
    },
  },
}
```

`MCP_TOKEN` is already in the gateway container's environment (spoke chart,
Secret `gateway-tokens`). The spoke NetworkPolicy allows egress only to
governed-gateway pods on 8080; `mcp-<server>.platform.svc` is unreachable from
a spoke (test v in the status doc).

## Build and test

```bash
npm ci && npm run build && npm test          # 62 unit tests, no network
gcloud builds submit --config services/governed-gateway/cloudbuild.yaml ...   # see file header
```

## Per-persona identity (plan C13)

A tenant may list `personas` in its policy entry (fleet `governedGateway.tenants.<slug>.personas`,
the pack roster). A request carrying `X-Axle-Persona: <id>` is refused with 403 `persona_denied`
(audit `deny:persona`, upstream not called) unless the id is on that list; a tenant without the
list refuses every persona. An allowed persona is forwarded as `X-Axle-Persona` and the tenant
signature becomes `v2.<unix-ms>.<sig>` over `"<tenant>\n<persona>\n<request-id>\n<unix-ms>"`;
requests without a persona keep `v1`. MCP servers accept `v1` only without a persona header, so a
persona never travels unsigned. The audit record carries `persona`.

## Runtime specialist identity passthrough (PRD website-module P10, D12)

`X-Axle-Actor` (a Teams user's Entra object id) is the person main's SharePoint access runs as.
A runtime specialist (an id from the specialist roster that is not in the tenant's `personas`)
gets that person only on a turn that person drives, decided here (`src/passthrough.ts`):

- `governedGateway.tenants.<slug>.actorPassthrough` (default `false`) is the tenant kill switch.
  Off, every specialist call drops the actor (the connector then applies its no-actor rule,
  `openSites` only) and the audit record carries `actorDropped: {specialist, reason: passthrough-off}`.
- On, the actor is kept only with a valid `X-Axle-Turn` from the spoke gateway plugin
  (`v1;via=<channel|delegated>;persona=<session persona>;turn=<run id>;msg=<source message id>;exp=<unix-ms>`,
  forwarded by the sidecar only when well-formed): the binding's persona must be the specialist
  (and the client persona, when sent), the expiry in the future and at most 30 minutes away.
  A call carrying `X-Axle-Origin-Persona` (a spawned worker) never keeps it. Anything else drops
  it with the reason (`no-turn-binding`, `persona-mismatch`, `expired`, `ttl-too-long`,
  `spawned-worker`).
- A kept actor is signed `a3.<unix-ms>.<sig>` over
  `"<tenant>\n<actor>\n<request-id>\n<unix-ms>\n<specialist>\n<via>\n<turn>\n<source message>"` and
  forwarded with `X-Axle-Actor-Specialist`, `X-Axle-Actor-Via`, `X-Axle-Turn-Id` and
  `X-Axle-Source-Message`; the audit record carries `passthrough: {specialist, via, turn, sourceMessage}`.
- Fleet personas (including `main`) and persona-less calls whose binding names a fleet persona are
  unchanged (`a1`). Detection needs `specialistRoster` enabled: without it no id is a specialist.

## Workspace diagnostic authority

Tenants may opt into the strict Workspace gate for Gmail, Drive, Outlook and SharePoint. The only
implemented capability is `connection.inspect`: content/action adapters remain unavailable even if
legacy tool tiers allow them. Workspace authority requires a signed context with its own audience;
legacy tokens and caller-selected persona headers cannot supply it. Non-Workspace tenants keep their
existing policy behavior. Invalid whole-policy reloads now fail closed rather than retaining stale
permissions. See the [enrollment runbook](../../docs/runbooks/workspace-enrollment.md) for schema,
bootstrap-token minting, rollout order, diagnostic restrictions and revocation measurement.

### Specialist metadata audit transport

`SPECIALIST_AUDIT_SINK_URL` opts into metadata-only specialist ingest at `/api/specialist-audit` and requires the independent `SPECIALIST_AUDIT_TOKEN_FILE`. The existing generic `HttpAuditSink`, `AUDIT_SINK_URL`, optional `AUDIT_SINK_TOKEN_FILE`, and chart `auditSinkUrl` retain their raw-record/arbitrary-URL behavior and stay separate from specialist collection. Stdout stays enabled. Transport is best effort and never changes authorization; sanitized `axle.audit-gap` messages indicate failures. See [provisioning, privacy, counters and gaps](../../docs/runbooks/specialist-actor-audit.md). No actor-passthrough switch is enabled by this wiring.

### Persona-scoped tier overrides

A policy set can specify `personaOverrides: { accounting: { tiers: { destructive: { decision: allow, audit: true, servers: [akaunting] } } } }` (YAML). Only a matching resolved persona, tier, and listed server replaces the tier decision. Tenant/server enablement, tool classification, explicit denies and exclusive allow lists run first; argument guards and workspace restrictions still apply. Calls without a persona or matching override retain existing behavior. Override-allowed calls carry `override: "persona-tier"`, the resolved persona and requestId in audit, never tool arguments.

Overrides require valid persona IDs, known tiers and decisions, a boolean audit flag when present, and a nonempty list of servers known to the policy document. Unknown keys or malformed overrides reject the document: a cold load has no policy. The generic loader retains its last good document on reload by default; the production gateway uses its existing `failClosed` mode, which instead makes policy unavailable after a malformed reload. Helm also rejects references to disabled MCP servers.

RS31 remains unresolved: the persona header proves what the gateway resolved from the tenant token roster, not an independently authenticated caller. Policy tests prove supplied-persona behavior only.
