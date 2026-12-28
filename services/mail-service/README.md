# Governed Outlook reply provider

This implements the Microsoft provider and PostgreSQL storage portion of EM04
from [the Outlook channel plan](../../docs/plan/email-channel-outlook-plan.md).
The intake listener is an internal HTTPS service with no default tenant. The governed reply and review providers remain library-only until their turn authorization is available.

Run the transactional migration job using `node src/migrate.mjs`. Supply a node-postgres-compatible
pool to `postgresOutlookRecords` and `postgresReplyLedger`. Give the receiver
its own `read` and `accept` methods, the authenticated reviewer its `approve`
method, and the governed main-persona route the `readInbound` resolver and
`createMailReply` handler. These are distinct service boundaries. The caller
must derive the persona, tenant, conversation, actor and inbound ID from an
authenticated email turn. A reviewer can approve only its turn's exact reply
and audience. Model arguments to the send tool are only `inboundId` and `text`.

The receiver binding has `slug`, Entra `tenantId`, directory-object
`mailboxId`, and optional hourly limits. The send binding is resolved from the
hub's trusted configuration and includes `enabled`, spoke slug `tenant`,
directory `tenantId`, the same `mailboxId`, primary SMTP `mailbox`, exact
accepted `domains`, `maxRecipients` and optional `maxDailyReplies`. Resolve
the Graph access token from the mailbox-scoped workload identity. Assign a
separate credential to each spoke. Keep `mail_send` and the relay configuration
independent of this channel.

The provider requests an immutable-ID reply-all draft on the original message,
replaces all recipient fields, and verifies the recipients, thread and custom
headers before submission. A durable fenced claim precedes the single send
attempt. After Graph returns 202, status is accepted for delivery. A definite
Graph rejection (4xx other than 408 or 429) deletes that draft and drops the
sending claim so the stray draft is not left behind. A timeout, 408, 429, 5xx
or lost acknowledgment stays in `sending` for reconciliation. For an
ambiguous submission, query `reconcileOutlookReply` with the trusted envelope.
It accepts only positive confirmation in Sent Items. Guard an operator's
manual review when Sent Items evidence is missing. Automatic resend is unsafe.

The intake process logs `outlook.reply.stuck-sending` with the tenant and
inbound id when a `sending` claim is older than 45 minutes. The phase stays
`sending` so Sent Items proof can still accept it. The log has no message
body, address or draft id.

`reviewer.approve` stores the reviewer persona, the attested actor, and the
UTC time on the review record. A later approval of different text keeps the
previous digest, actor and time in `editedFrom`. Pass `{audit}` to
`postgresOutlookRecords` to receive the same facts as a callback. The callback
payload has no reply text or recipient address.

Run `npm ci && npm test` under this directory. Synthetic tests exercise the
Graph call sequence and PostgreSQL behavior using PGlite. To qualify a release,
use a mailbox canary to verify Exchange retains the custom draft headers and
immutable ID, delivers the sanitized HTML in-thread, preserves a readable
quoted history and sends only to internal recipients. The renderer also
produces a plain-text equivalent; the draft API sends HTML and actual MIME
alternatives still require delivered-message inspection under EM10.

The runnable intake server accepts GET and PUT on
`/internal/outlook/<slug>/inbound/<64-hex-id>`. GET returns 404 for an absent
record. PUT takes a normalized receiver envelope and returns the durable row
(200 on replay). Configure DATABASE_URL_FILE with a mounted PostgreSQL
connection string using the installation's verified TLS settings, TLS_CERT_FILE
and TLS_KEY_FILE for the server, and OUTLOOK_BINDINGS_FILE for the JSON array of
bindings (`slug`, `tenantId`, `mailboxId`, `receiverServiceAccount`).
Mount a Kubernetes API credential and cluster CA on the standard service
account mount for the intake pod. Grant its service account only create on
authentication.k8s.io/tokenreviews for this authentication step. The worker
sends its rotating pod-bound projected token with audience `axle-mail-service`.
Intake checks its audience, exact per-binding service account and bound pod UID.
Run as a nonroot container with `npm start`. Restrict ingress to the receiver
using the platform NetworkPolicy.

The remaining integration includes authenticated reviewer and main session
attestations binding the persona, forwarder, inbound ID and conversation to
the exact email turn. A tenant-level token with a roster persona header does
not establish these facts. The HTTP listener has no review or send route.
Deployment also requires the per-spoke federated Graph provider, monitored
PostgreSQL with retention and recovery, chart wiring and the scope probe. Keep the
channel disabled until role boundaries and the real Outlook round trip pass.
