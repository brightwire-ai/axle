# Email channel, Gmail profile: implementation plan (outline)

| Field | Value |
|---|---|
| Status | outline v0.1, 2026-10-22. Second plan of [spoke-email-channel.md](../prd/spoke-email-channel.md) v0.2; detailed after the Outlook plan's canary (EM11) |
| Author | Hub-admin assistant (premium seat) |
| PRD | [spoke-email-channel.md](../prd/spoke-email-channel.md) v0.2 (G7: same design, different directory adapter); [tenant-mail-prd.md](../prd/tenant-mail-prd.md) F4 (Google provider) |
| Depends on | [email-channel-outlook-plan.md](email-channel-outlook-plan.md) EM01 (source interface, payload v2), EM03a/b (turn and actor), EM04 (record store and reply API), EM05 (governed server), EM07 (skill) |
| First tenant | Brightwire (`agent@brightwire.ai`, the legacy delegation subject) |
| Cost estimate | dev: 6 units, about 24 engineering hours (most of the channel is shared) · run: one Pub/Sub topic and subscription in the platform project |

## 1. Summary

Brightwire's legacy "forward to agent@brightwire.ai" behaviour returns on the platform channel. The Gmail source adapter in `mail-inbound` watches the agent user's inbox through Pub/Sub, syncs with `history.list`, proves the sender is a Workspace member, splits instruction from forwarded content with the same code as the Outlook profile, records the message and starts the same `email-turn`. The reply goes through the hub mail service's Google provider as a threaded `messages.send` from the agent user. The Mailgun relay route for Brightwire is retired when this lands (PRD F19).

## 2. What differs from Outlook

| Topic | Outlook profile | Gmail profile |
|---|---|---|
| Agent identity | Shared mailbox, no license | A dedicated Workspace user `agent@<domain>` (Google Groups expose no readable mailbox to the API); the legacy `agent@brightwire.ai` user exists and was the delegation subject; sign-in blocked by policy, 2-step enforced on the admin side |
| Credential | Entra app, federated credential, Exchange RBAC to one mailbox | Keyless domain-wide delegation: the mail service's Workload Identity signs a JWT as the delegation service account with `sub` fixed to the agent user (the chain `mcp-gmail` already uses); scopes `gmail.readonly`, `gmail.modify` (labels), `gmail.send`; the Workspace admin lists exactly those scopes for the client id. Mailbox scope is inherent: `sub` is fixed in code, never a tool argument |
| Trigger | Graph change notification plus delta sweep | `users.watch` on `INBOX` to a Pub/Sub topic in the platform project (publisher `gmail-api-push@system.gserviceaccount.com`), renewed daily (7-day expiry), plus `history.list?startHistoryId=` every 10 minutes; a 404 on a stale history id triggers a full `messages.list` resync over the last hour |
| Intra-org proof | `AuthAs: Internal`, `compauth=pass`, directory user | `Authentication-Results` from `mx.google.com` with `dkim=pass` for an org domain and `spf=pass`, the From domain in `orgDomains`, and the sender found in the Directory API (`users.get`, `suspended: false`, not an external contact); the Workspace routing rule rejects external mail to the agent user |
| Loop headers | `X-Auto-Response-Suppress`, Exchange rule loop header | RFC 3834 `Auto-Submitted` is settable in raw MIME, so the reply carries `Auto-Submitted: auto-replied` and `Precedence: auto_reply`; inbound guards identical |
| Reply | `createReplyAll` → `PATCH` → `send` | `messages.send` with raw MIME: `threadId`, `In-Reply-To`, `References`, `Subject` matching the thread, `multipart/alternative` (plain text without Markdown markers, sanitized HTML), the `X-Axle-*` stamps; recipients computed from the stored envelope exactly as in EM04 |
| Marks | Category `Axle/received` | Label `Axle/received` (`gmail.modify`), `UNREAD` untouched |
| Attachments | Graph `$value` | `messages.attachments.get`, same allowlist and extraction path |
| Actor | Entra object id | The Workspace user id; the identity plugin's Brightwire surface is Mattermost, so the actor for Google spokes maps to the person's platform identity through the existing person map used by `mcp-gdrive` (open question Q2) |

## 3. Questions to answer before detailing

| # | Question | Where the answer comes from |
|---|---|---|
| Q1 | Is the legacy `client-example-gmail@example-project-a` delegation client reusable, or does the new chain use the axle project's `mcp-gmail` delegation account with three more scopes? | Google Workspace parity plan GW03; the admin console DWD list (Casey) |
| Q2 | What is the actor for a Google spoke? Brightwire's governed tools scope by Mattermost identity today; the email turn must carry an identity the gdrive and CRM servers enforce | `agent-packs` identity plugin, `mcp-gdrive` person map |
| Q3 | Does Pub/Sub from a Workspace mailbox need the topic in the customer's project for an enterprise Google deployment, or can the platform project own it? | Google push docs: the topic must be in a project the publisher can reach; for the managed service the platform project is fine |
| Q4 | Workspace routing rule to reject external mail to the agent user: available on Brightwire's edition? | Admin console (Casey) |

## 4. Units (outline)

| Unit | Deliverable | Hours | Depends on |
|---|---|---|---|
| GM00 | Workspace admin steps: scopes on the delegation client, routing rule, Pub/Sub grant (Casey) | 1 | none |
| GM01 | Gmail source adapter: watch manager, Pub/Sub push endpoint `POST /gmail/<slug>` (OIDC-authenticated push), history sync, fetch, intra-org proof, labels | 8 | EM01, EM04 |
| GM02 | Mail service Google provider: raw MIME reply with thread headers and `Auto-Submitted`; attachments later | 5 | EM04 |
| GM03 | Charts and fleet: `mail.inbound.sources.gmail`, Brightwire row `profile: google`, Pub/Sub topic and subscription (Terraform `needs-apply`), relay route retired, `mcp.servers.mail` tenants | 4 | GM01, GM02 |
| GM04 | Probe additions (watch age, history cursor age, DWD scope list check) and runbook section | 3 | GM01 |
| GM05 | Acceptance run on Brightwire with Casey's forwards (same matrix as EM11) | 3 | GM03 |

## 5. Changelog

- 2026-10-22 v0.1: outline written with the Outlook plan; detailed after EM11.
