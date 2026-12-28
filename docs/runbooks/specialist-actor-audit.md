# Specialist actor audit (WEB-U3 / D12(e))

The connected path is governed gateway → `POST /api/specialist-audit` → existing `AuditStream` → immutable per-tenant audit object and `audit_events` PostgreSQL mirror → tenant Pulse `/specialists` and the existing Control API digest. No new table, service or scheduler. All configuration defaults off. This work does not enable `actorPassthrough` or authorize a fleet rollout (U10).

## Provisioning and opt-in

Provision a new, independent, cryptographically random opaque bearer credential with at least 256 bits of entropy (at least 32 encoded characters, using base64/base64url characters, no dots). It must never be a tenant, hub, hub-agent, runner, generic audit sink, or specialist-roster token. Do not put its value in Git, Helm values, logs, a URL, or a browser. Store it using the fleet's existing secret-management process and sync it to a Kubernetes Secret in the platform namespace with key `token`. Both deployments may reference that same dedicated Secret; no new broad role or scope is assigned. Provisioning and deployment remain separate operator actions; this change provisions nothing.

A future approved fleet change can reference the Secret as follows (names only):

```yaml
controlApi:
  gatewayAudit:
    enabled: true
    tokenSecret: example-gateway-audit

governedGateway:
  specialistAudit:
    enabled: true
    url: http://control-api:8080/api/specialist-audit
    tokenSecret: example-gateway-audit
```

The chart mounts `token` read-only at `/etc/axle/gateway-audit/token` for Control API (`GATEWAY_AUDIT_TOKEN_FILE`) and `/etc/governed-gateway/specialist-audit/token` for the gateway (`SPECIALIST_AUDIT_TOKEN_FILE`). The URL must use the dedicated endpoint, with no userinfo, query, fragment or redirects. Use the private in-cluster Service over the existing same-namespace network policy; outside that trusted transport, use HTTPS. There is no fallback to the hub/roster/generic sink token. The gateway refuses specialist credential reuse when its file path or contents match the configured generic/roster token file or `HUB_TOKEN`. The chart refuses missing secret references and known hub/roster Secret reuse. The server also rejects known platform-token prefixes and a token equal to `HUB_TOKEN`. Secret contents must still be independently provisioned: different Secret names alone do not ensure different values.

Outside Helm, Control API accepts the dedicated `GATEWAY_AUDIT_TOKEN_FILE` (preferred, takes precedence) or `GATEWAY_AUDIT_TOKEN`; neither is configured by default. A configured missing/empty/invalid file fails Control API startup. Gateway HTTP collection requires both `SPECIALIST_AUDIT_SINK_URL` and a valid `SPECIALIST_AUDIT_TOKEN_FILE`; invalid/missing configuration logs a sanitized `axle.audit-gap` and leaves stdout logging/source authorization operating. Credentials are read at startup. Coordinate rotation and restart both deployments; do not reuse another principal's token. To disable collection, disable `governedGateway.specialistAudit.enabled` (or clear `SPECIALIST_AUDIT_SINK_URL` outside Helm) and turn off `controlApi.gatewayAudit.enabled` in the same approved change.

The existing generic `HttpAuditSink` / `AUDIT_SINK_URL` / optional `AUDIT_SINK_TOKEN_FILE` contract is unchanged: arbitrary configured URL and raw existing AuditRecord transport with optional bearer. Helm `governedGateway.auditSinkUrl` continues to require only a URL. It is independent of specialist collection, may coexist with it, and does not supply trusted ingest authentication. Keep its bearer separate. Generic sink consumers receive the existing raw audit shape; the metadata-only privacy/validation contract below applies to the separate U3 path.

## Trust, privacy and tenant isolation

Only the optional `gateway-audit` principal can ingest. It is an all-tenant service identity because the gateway has already verified the caller's tenant. Control API additionally checks that tenant against its registry. Every other protected route/method, including hooks, generic audit/list/mutations and unknown API paths, rejects this credential. Ordinary hub, hub-agent, human, runner and tenant callers cannot ingest.

Ingest validates at most 4096 bytes of identifiers/decision metadata, then projects only tenant, request UUID, persona, specialist, actor UUID, actor state, source-read attempt count, status and decision; passed actors also carry via, turn and source-message identifiers. Dropped actors carry an enumerated reason. No document contents, tool names/arguments, access tokens, workspace details or source timestamps are sent/persisted on this path. The source timestamp is ignored; the server timestamps receipt. A dropped actor's original UUID identifies whose actor was dropped, not an actor forwarded to a connector. Unavailable turn/message/via values remain absent rather than reconstructed.

`AuditStream.append` fixes actor to `service:governed-gateway-audit` and event to `specialist-passthrough.audit`. Generic audit POST can annotate arbitrary event/data but cannot select this trusted actor. The tenant view and digest query require both the fixed event and exact actor; view projection revalidates metadata and payload/stream tenant equality. The authenticated tenant query returns only metadata, latest 100 records. The Pulse server uses its configured tenant token and slug; no browser-provided tenant or trusted filter is accepted. Pulse admins see the actor panel on the spoke Specialists page; anonymous/viewer/operator sessions cannot fetch its admin API. Existing Control API audit readers retain their scoped access.

## Meaning of the counts

Gateway `sourceReadAttempts` counts `tools/call` entries whose configured policy tier is `read`, including read entries in batches. Handshakes, protocol discovery and mutation tiers count zero. Calls rejected before tool classification may have zero attempts. Fleet personas are stdout-only on this transport; runtime specialists with passed, dropped, or absent actors produce metadata. Recognising a no-actor specialist for audit does not alter connector/source authorization.

The digest reports per tenant/specialist:

- `sourceReadAttempts`: received policy-classified read attempts, including gateway-denied attempts.
- `actorReads`: those attempts in a passed-actor record with an `allow` decision (including upstream failures). These are attempts with forwarded identity, not proof a document was accessed or a connector RPC succeeded.
- `droppedActorReads`: attempts whose actor was dropped (switch off, spawned worker, missing/mismatched/expired binding, or excessive TTL).
- `noActorReads`: attempts from a specialist session without an actor.
- `deniedReads`: failed/refused attempts with a non-allow gateway decision or HTTP status >=400 (including an upstream 403 after gateway allow); this may overlap the dropped/no-actor counts.

The digest scans only trusted records for `[since, until)` with stable keyset paging, independently of the standard digest's 500-event cap. Existing standard summaries and default 24-hour window remain compatible. For the last seven days, call the existing tool with explicit UTC bounds seven days apart (maximum window remains 14 days):

```text
control_api_request GET /api/digest?since=2026-10-27T12%3A00%3A00Z&until=2026-11-03T12%3A00%3A00Z
```

Use the actual current bounds when running it. Read `specialistActorReads` or the rendered specialist line in `text`. No new scheduler or automatic chat post is introduced. `POST /api/digest/post` retains its existing explicit ad-hoc semantics and authorization.

## Delivery gaps and verification

Gateway delivery is fire-and-forget with a two-second timeout, no queue, retry, acknowledgement processing, idempotency or durable-delivery guarantee. A non-2xx/network/redirect failure increments an in-memory counter and emits sanitized `axle.audit-gap` on the first failure and every hundred failures. Process termination can lose in-flight records; manual replays can double-count. Stdout remains enabled. Sink failure never changes source-read authorization. Empty Pulse/digest results cannot establish no reads occurred. Pulse shows distinct loading, error and empty states.

After successful receipt the existing AuditStream semantics apply: an immutable object write is attempted with create-only precondition, plus the SQL mirror. Object-store failures are logged and leave `object_uri` null; ingest responds with `objectStored: false`. SQL failure returns 500 and may leave an object without a mirror row. Inspect existing audit/log storage-gap signals when verifying coverage. The metadata view intentionally omits storage locations. This path does not repair historical stdout logs or backfill gaps.

Focused verification: Control API `node --test test/specialist_audit.test.js`; gateway `npm run build` then `node --test dist/test/audit.test.js`; Pulse tests `components/specialists/__tests__/actor-audit.test.tsx` and `app/api/admin/specialist-audit/__tests__/route.test.ts`, plus typecheck; chart `bash charts/axle-hub/tests/test_specialist_audit.sh`. The Control API fixture uses the real AuditStream with a create-only object-store test double and SQL mirror, then derives tenant reads and weekly digest counts from the ingested records. Server-listening suites require a host where localhost binding is permitted.

The tenant view and digest report `ingestConfigured` / `specialistAuditIngestConfigured` separately from received records. Disabled ingest means current collection coverage is unavailable. A configured ingest credential does not prove the gateway sink is configured or delivering; Before U10 enablement, prove collection with real gateway records through the pinned pipeline. During the approved U10 canary, verify allowed, refused and cron reads with actor metadata. Historical received records remain visible if ingest is later disabled.
