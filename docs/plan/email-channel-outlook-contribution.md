# Outlook channel contribution and qualification

This draft implements Graph intake, durable handoff, Control API admission, review binding and native reply preparation from the [Outlook plan](email-channel-outlook-plan.md). It leaves the existing relay profile intact. Production activation requires the sidecar and governed gateway work below.

## Receiving and admitting a message

The Graph webhook and subscription maintenance entry points are documented in the [receiver README](../../services/mail-inbound/README.md). Use a persistent volume for queue/checkpoint data. The worker entry point is `node dist/outlook-worker.js`. One invocation consumes up to 100 events for one bound spoke. Schedule it with access to that queue. A crash after accepting the record replays the original envelope and the deterministic turn ID.

Set `GRAPH_OUTLOOK_WORKER_CONFIG` to the absolute path of a mounted JSON file. Configure `slug`, Entra `tenantId`, directory-object `mailboxId`, SMTP `mailbox`, `orgDomains`, and absolute queue `database` path. Set the mailbox and directory workload identities using `mailClientId`, `directoryClientId`, `mailFederatedFile`, and `directoryFederatedFile`. The mailbox identity requires access to the one shared mailbox. The directory reader must be able to verify an enabled member and its canonical address. A different sender and From address, a Bcc-only agent, absent internal origin evidence, and an automatic reply are ineligible. Verify Exchange's trusted headers on the live tenant before activation.

Set `recordsOrigin` and `controlOrigin` to the trusted HTTPS service origins. Mount a rotating Kubernetes service-account token with audience `axle-mail-service` at `recordsBearerFile`. Supply a separately rotated hub service-account access token accepted by the Control API at `controlBearerFile`. Provision certificate trust through the deployment. Bind the intake server to that worker and mailbox as described in the [mail service README](../../services/mail-service/README.md).

The Control API registers the email-turn endpoint only when `EMAIL_TURN_BINDINGS` is valid and `EMAIL_TURN_CONSUMER=sidecar`. Each spoke entry has a mailbox object ID, issuer and client. Leave both unset until the sidecar executes `email-turn`. Invalid bindings or an unrecognized consumer value are logged and intake stays unregistered, so the process does not crash-loop. With no consumer bound, the producer does not enqueue a directive. When both are set, admission persists one directive and audit record per message. Session identity includes the forwarder as well as the conversation so a different participant cannot inherit the original sender's authority.

## Agent and deployment work required

The existing sidecar does not execute an email-turn directive. Before activating, implement authenticated sender stamping and a durable binding from delegated sessions to the root turn. Enforce the sender's permitted tools on every call including the first specialist call. The current OpenClaw 2026.9.5 post-launch subagent notification alone cannot provide that guarantee. Prove a specialist cannot invoke a tool the sender lacks. On missing lineage fail closed. Keep the main and reviewer authority separate, including on retry and restart.

The reply provider takes its original message and computed audience from the protected record. A positive reviewer disposition binds the exact reply and audience. The governed call accepts only the inbound ID and answer text. Expose approval and send only through routes that can attest the relevant session, persona and sender. The current runnable HTTPS service exposes only the receiver record endpoints. Deployments also need charts, per-spoke identities, rotated tokens, monitoring, retention and an independent disable switch.

## Verification

In a contributor checkout run the following commands.

```sh
(cd services/mail-inbound && npm ci && npm run build && npm test)
(cd services/control-api && npm ci && node --test test/email-turn*.test.js)
(cd services/mail-service && npm ci && npm test && node --test integration/outlook-channel.test.mjs)
```

Set `EMAIL_TURN_TEST_SOCKET` to an isolated local PostgreSQL socket for the Control API concurrency test. The cross-service test uses synthetic Exchange responses and fixture agent decisions. It sends two messages, preserves thread continuity, rejects an unreviewed reply, removes external recipients, and verifies that retrying a reviewed reply cannot send it twice.

Release qualification requires a real two-turn conversation in a dedicated Exchange mailbox. Inspect delivered HTML and plain-text MIME, reply history and loop headers, native thread grouping and Sent Items. Exercise missed change notifications, ambiguous send recovery and an unauthorized specialist tool call before enabling a second spoke.
