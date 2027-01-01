# mail-inbound (spoke email channel receiver)

Hub-side receiver for the standard spoke email channel. A Mailgun receiving
route for `agents@<slug>.<MAIL_DOMAIN_SUFFIX>` forwards each message as a
"parsed message" HTTP POST (multipart/form-data or urlencoded) to
`POST /inbound/<slug>`. This service:

1. caps the request body, then verifies the Mailgun webhook signature
   (HMAC-SHA256 over `timestamp + token`, constant-time compare, skew window,
   1h replay cache of tokens) before attachment parts are accepted;
2. checks the tenant is enabled (token file mounted) and the `recipient` is
   exactly `<localpart>@<slug>.<suffix>`;
3. applies loop/spam/allowlist/rate guards (our own `X-Axle-Agent-Email` loop
   stamp, `Auto-Submitted`, bulk `Precedence`, list headers, `X-Mailgun-Sflag`,
   self-addressed or agent-to-agent senders, `noreply`/`mailer-daemon`/
   `postmaster`/`bounce*` senders, empty from, global and per-tenant sender
   allowlists, per-sender and per-tenant hourly caps);
4. optionally uploads attachments to the tenant docs bucket (Workload Identity
   token from the GCE metadata server; denylisted extensions and oversize files
   are recorded as metadata only; upload failures never fail the message);
5. normalizes the message to JSON and POSTs it to that tenant's OpenClaw
   gateway hooks endpoint with `Authorization: Bearer <tenant hooks token>`
   and `X-Axle-Tenant: <slug>`.

Single replica; stateless except for the in-memory replay cache and rate
counters. File parts that arrive before `timestamp`, `token`, and `signature`
are held in a bounded memory buffer. The webhook signature is checked as soon
as those fields are parsed, and an invalid signature returns 401 regardless of
part order. Attachment parts are written under `/tmp` only after that check
succeeds and only within the request size caps, then removed before the
response. The container root filesystem stays read-only.

## Mailgun response contract

| Status | Meaning | Mailgun behaviour |
| --- | --- | --- |
| 200 `{ok:true,id}` | accepted and forwarded to the gateway | stops |
| 401 `{error:"signature"}` | missing/invalid/stale/replayed signature | retries (harmless; never reaches the gateway) |
| 404 | malformed slug | retries |
| 406 `{error:"tenant not enabled"}` / `{rejected:true,reason}` | rejected permanently (guard, recipient mismatch, tenant not enabled) | does **not** retry |
| 413 `{error:"too large"}` | request body, file, or field exceeds the configured cap | retries |
| 415 | not a form content type | retries |
| 502 `{error:"gateway"}` | gateway non-2xx or unreachable | retries for up to 8 hours |

Guard reasons: `loop-stamp`, `auto-submitted`, `precedence`, `list-mail`,
`spam-flag`, `self-addressed`, `agent-to-agent`, `system-sender`, `empty-from`,
`sender-not-allowed`, `rate-sender`, `rate-tenant`, `recipient-mismatch`.

## Endpoints

- `GET /healthz` -> `{ok:true}` (liveness only).
- `POST /inbound/:slug` -> see above. Slug must match `^[a-z][a-z0-9-]{1,22}$`.

## Per-tenant configuration (read at request time)

Files under `MAIL_INBOUND_TENANTS_DIR` (default `/etc/mail-inbound/tenants`),
typically a Secret synced by an ExternalSecret and mounted read-only:

- `<slug>__GATEWAY_HOOKS_TOKEN` - bearer token for the tenant gateway hooks
  endpoint. Its presence (non-empty) enables the tenant. Adding or removing a
  file takes effect on the next request; no restart.
- `<slug>__ALLOWED_SENDERS` - optional CSV of addresses or `@domain`. When
  present and non-empty, only those senders are forwarded for that tenant. If a
  global list is also configured the sender must satisfy both.

## Environment

| Variable | Default | Notes |
| --- | --- | --- |
| `PORT` | `8080` | |
| `MAIL_DOMAIN_SUFFIX` | (required) | tenant receiving domain is `<slug>.<suffix>`, e.g. `axle.example.test` |
| `MAIL_INBOUND_LOCALPART` | `agents` | local part of the agent address |
| `MAILGUN_SIGNING_KEY_FILE` | | path to the Mailgun HTTP webhook signing key (preferred) |
| `MAILGUN_SIGNING_KEY` | | the key as an env var; one of the two is required or boot fails |
| `MAIL_INBOUND_TENANTS_DIR` | `/etc/mail-inbound/tenants` | see above |
| `GATEWAY_HOOK_URL_TEMPLATE` | `http://gateway.spoke-{slug}.svc.cluster.local:3737/hooks/email` | `{slug}` substituted |
| `MAIL_INBOUND_ALLOWED_SENDERS` | (empty) | global CSV of addresses or `@domain`; empty = no global restriction |
| `MAIL_INBOUND_MAX_PER_SENDER_HOUR` | `20` | in-memory sliding window; `0` disables |
| `MAIL_INBOUND_MAX_PER_TENANT_HOUR` | `200` | in-memory sliding window; `0` disables |
| `MAIL_INBOUND_MAX_TEXT_CHARS` | `20000` | `text` is capped; `textTruncated` set when cut |
| `MAIL_INBOUND_MAX_BODY_BYTES` | `26214400` | overall request body cap; `Content-Length` and streamed bytes above this return 413 |
| `MAIL_INBOUND_MAX_FILE_BYTES` | `12582912` | per-file cap while parsing; larger parts return 413 |
| `MAIL_INBOUND_MAX_FILES` | `10` | maximum file parts in one request |
| `MAIL_INBOUND_MAX_FIELDS` | `200` | maximum text fields in one request |
| `MAIL_INBOUND_MAX_FIELD_BYTES` | `1048576` | maximum size of one text field |
| `MAIL_INBOUND_TIMESTAMP_SKEW_SECONDS` | `300` | signature timestamp window |
| `MAIL_INBOUND_ATTACHMENT_BUCKET_TEMPLATE` | (empty) | e.g. `example-project-{slug}-docs`; empty = metadata only, no upload |
| `MAIL_INBOUND_ATTACHMENT_PREFIX` | `inbound-mail/` | object name is `<prefix><sha256(messageId\|recipient)>/<sanitized filename>` |
| `MAIL_INBOUND_MAX_ATTACHMENT_BYTES` | `10485760` | larger files are recorded with `skipped:"too-large"` |
| `GCE_METADATA_URL` | `http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token` | Workload Identity access token (`Metadata-Flavor: Google`) |
| `MAIL_INBOUND_GATEWAY_TIMEOUT_MS` | `15000` | gateway POST timeout |

Replay cache: `token` values are remembered for 1 hour (LRU, max 10000).

Attachment denylist (never uploaded, metadata only with
`skipped:"denylisted-extension"`): `exe js html htm svg zip bat cmd sh ps1 jar`.

## Payload posted to the gateway

```json
{ "id": "<first 24 hex of sha256(messageId + '|' + recipient)>", "channel": "email", "tenant": "alpha",
  "receivedAt": "<ISO now>", "recipient": "agents@alpha.example.test",
  "from": {"address": "a@b.test", "name": "A B"}, "sender": "a@b.test",
  "to": ["agents@alpha.example.test"], "cc": [], "subject": "...", "date": "<Date header>",
  "messageId": "<Message-Id>", "inReplyTo": "<In-Reply-To or null>", "references": ["<...>"],
  "text": "<stripped-text || body-plain, capped>", "textTruncated": false,
  "attachments": [{"filename": "r.pdf", "contentType": "application/pdf", "size": 9, "uri": "gs://bucket/object"}],
  "storageUrl": "<message-url or null>" }
```

Attachment entries may carry `uploadError: true` (upload attempted and failed)
or `skipped: "denylisted-extension" | "too-large"` instead of `uri`.

Headers are looked up case-insensitively from the `message-headers` JSON array
first, then from the individual header form fields Mailgun also sends.

## Audit

One JSON line per request (after the signature step) on stdout:

```json
{"type":"mail.inbound","ts":"...","tenant":"alpha","decision":"accepted|rejected|unauthorized|error",
 "reason":"...","fromDomain":"example.test","messageIdHash":"<24 hex>","attachments":0,"gatewayStatus":200}
```

Full addresses, subjects, bodies, tokens and keys are never logged. Boot prints
`{"type":"mail-inbound.start", ...}` with a config summary that omits the key.

## Egress

The tenant gateways (`gateway.spoke-<slug>.svc.cluster.local:3737`), the GCE
metadata server and `storage.googleapis.com:443` when uploads are enabled.

## Build

```bash
npm ci && npm run build && npm test
```

Container build (Cloud Build, signed digest): `cloudbuild.yaml`, same pipeline
as `services/mcp/outlook`.

## Outlook notification receiver

Use the Graph profile as a separate deployment running Node 22.13+ with a
persistent local-filesystem volume that supports SQLite WAL and fsync. The
receiver uses `node dist/graph-server.js`. Mount a private binding file named
`<slug>.json` in `GRAPH_INBOUND_BINDINGS_DIR`, containing `tenantId`,
`mailboxId` (the Entra directory and mailbox object GUIDs), `clientState`
(a random secret of 32–128 characters), and `subscriptionId: null` for managed
subscriptions. Point `GRAPH_INBOUND_DATABASE` to an absolute writable database
path on the volume. Use a distinct database and workload identity per spoke.
Only enable the ingress after connecting its qualified worker.

Run `node dist/graph-maintain.js` every ten minutes with the same database and
binding, `GRAPH_INBOUND_SLUG`, `GRAPH_INBOUND_NOTIFICATION_URL` set to
`https://<public-receiver>/graph/<slug>`, and the spoke's Exchange-scoped
federated identity in `AZURE_TENANT_ID`, `AZURE_CLIENT_ID`, and
`AZURE_FEDERATED_TOKEN_FILE`. Configure the HTTPS ingress for both that path
and its `/lifecycle` child. The job creates a 23-hour Inbox subscription, renews
it under 12 hours, and independently pages the message delta feed. The first
sweep excludes mail received before the binding's locally recorded activation
time. Delta cursor and work are committed together. Each run advances at most
20 pages and resumes from the checkpoint on the next run. Keep the database
across restarts and identity changes only within the same spoke.

The callback durably queues immutable message IDs before acknowledging the
batch. On replay, the same spoke, tenant, mailbox and message yield the same
inbound ID. Workers use `GraphInboxQueue.processNext(handler, leaseMs, scope)`
and must carry that ID through a downstream idempotent turn. A lease can
expire while a worker is running. Completed receipts retain the message hash
and scope; terminal rejects add a reason code. The queue contains no message
bodies. Delta cursors and undelivered IDs are operational data. Protect the
volume and monitor capacity and failed maintenance jobs. For a pause, stop
maintenance and the worker and remove public ingress; the subscription then
expires. Preserve the database for replay recovery.
