# Runbook: platform mail (outbound relay, inbound channel)

## What sends mail, through what

One SMTP relay for the whole hub: **the Mailgun relay the legacy platform already
used** (`smtp.mailgun.org`, submission port 587, STARTTLS, authenticated as the
`fleet-hub@brightwire.ai` SMTP user, default from `noreply@brightwire.ai`). No
component talks to a mail provider directly; every sender reads the same five
values and nothing else on the internet is opened for it.

| Sender | What it sends | Where it is wired |
|---|---|---|
| Keycloak (hub realm and every `client-<slug>` realm) | "Forgot password" reset links, `execute-actions-email` (invitations: set password, configure OTP), required-action mails | `charts/axle-hub` `mail.*`: the realm bootstrap Job sets `smtpServer`, `resetPasswordAllowed: true`, `verifyEmail: false` on every realm from the `SMTP_*` environment |
| Threads (`modules/mattermost`) | notification digests, e-mail invitations to teams, verification | `mail.*` in the module values: `MM_EMAILSETTINGS_SMTP*`, `SendEmailNotifications: true`, `EnableEmailInvitations: true`, `ConnectionSecurity: STARTTLS` |
| CRM (`modules/twenty`) | workspace invitations, password reset, e-mail verification (sent by the worker) | `mail.*`: `EMAIL_DRIVER=SMTP`, `EMAIL_SMTP_*`, `EMAIL_FROM_ADDRESS/NAME` |
| Books (bring-your-own Akaunting) | invoices, reminders, user invitations, password reset | `mail.*` on the bring-your-own module: `MAIL_MAILER=smtp`, `MAIL_*`, `MAIL_ENCRYPTION=tls`. This repository does not ship the Akaunting module |
| Boards (`modules/planka`) | mention notifications: Planka 2.1 e-mails every notification it creates to the user's address (mention in a comment, new comment, card moved, added to a card) with the card link; SSO users carry their address from OIDC, local bot users have none and receive nothing | `mail.*` in the module values: `SMTP_HOST/PORT/USER/PASSWORD/FROM` by `secretKeyRef` from `Secret/module-planka-mail`, `SMTP_SECURE=false` (STARTTLS), `SMTP_NAME` = module hostname; the hub's own instance reads `platform--mail--*` from the platform store directly (`mail.platformPrefix`) |
| Chat (`modules/open-webui`), Pulse, Docs, RAG | nothing: Open WebUI has no outbound mail (SSO only, no sign-up); Pulse ships `nodemailer` as a transitive dependency but no mail path is wired | — |
| Hub chat (`hub` namespace, upstream Mattermost chart) | not wired yet (follow-up: the same `MM_EMAILSETTINGS_*` through `bootstrap/values/hub-chat.yaml` and an ExternalSecret from `platform--mail--*`) | — |

Off is the default everywhere: with `mail.enabled: false` Mattermost renders
`SendEmailNotifications: false`, Twenty the `LOGGER` driver, Akaunting `MAIL_MAILER=log`,
Planka no `SMTP_*` at all (notification rows are still created, nothing is sent),
and Keycloak keeps `smtpServer` untouched.

## Secrets (Secret Manager, fleet project)

| Name | Content | Secret |
|---|---|---|
| `platform--mail--SMTP_HOST` | relay hostname | no |
| `platform--mail--SMTP_PORT` | `587` | no |
| `platform--mail--SMTP_USERNAME` | relay SMTP login | yes |
| `platform--mail--SMTP_PASSWORD` | relay SMTP password | yes |
| `platform--mail--SMTP_FROM` | platform default from address | no |

Flow: `ClusterSecretStore/axle-platform` → `Secret/platform-mail` (platform namespace,
read by the realm bootstrap Job) and, per `keycloak.realmBootstrap.tenantRealms[]`
slug, `Secret/tenant--<slug>--mail`, which `Role/tenant-client-secrets-<slug>` lets
`spoke-<slug>/external-secrets` read. The module charts pull that copy through their
existing hub hand-off `SecretStore/module-<name>-hub` into `Secret/module-<name>-mail`
(keys `SMTP_HOST`, `SMTP_PORT`, `SMTP_USERNAME`, `SMTP_PASSWORD`, `SMTP_FROM`) and
reference it with `secretKeyRef` only. The tenant SecretStore identity cannot read
`platform--*` itself and the admission policy only admits `tenant--<slug>--*` references
in a tenant namespace, which is why the hand-off copy carries the tenant prefix.

Create or rotate a value **piped, never echoed**:

```bash
export CLOUDSDK_CONFIG=~/.config/gcloud-axle
printf '%s' 'smtp.mailgun.org' | gcloud secrets versions add platform--mail--SMTP_HOST --data-file=-
# credential from the provider console or the legacy project, straight into the new version:
CLOUDSDK_CONFIG=~/.config/gcloud gcloud secrets versions access latest --secret=platform--hub--SMTP_PASSWORD --project <legacy project> \
  | gcloud secrets versions add platform--mail--SMTP_PASSWORD --data-file=-
```

## Rotation

1. Mint the new SMTP credential in Mailgun (Sending → Domain settings → SMTP
   credentials) for the same login, or a new login and update `SMTP_USERNAME` too.
2. `gcloud secrets versions add` (above) for `SMTP_PASSWORD` (and `SMTP_USERNAME`).
3. ESO refreshes every Secret within `refreshInterval` (1h); to move faster annotate
   `ExternalSecret/platform-mail` and each `tenant--<slug>--mail` with
   `force-sync=$(date +%s)`. Mattermost, Twenty, Akaunting and Planka read the Secret as
   environment, so `kubectl rollout restart` the module Deployments (or wait for the
   next sync); Keycloak stores the password in the realm, so re-run the realm
   bootstrap (`argocd app sync hub` or delete `Job/keycloak-realm-bootstrap` and
   sync) — the Job re-applies `smtpServer` on every run.
4. Disable the old credential in Mailgun; confirm one send per component (below).

## From addresses

- Platform default: `platform--mail--SMTP_FROM` (`noreply@brightwire.ai`). The display
  name is `mail.fromDisplayName` (hub) and `mail.fromName` (modules; default the tenant
  display name).
- Per-tenant override `tenant--<slug>--SMTP_FROM`: create it in Secret Manager, then
  set `mail.fromKey: SMTP_FROM` on the tenant's module entries
  (`spokes/<slug>/modules.yaml`); the module's mail ExternalSecret takes `SMTP_FROM`
  from the tenant SecretStore instead of the hub copy. For the tenant's Keycloak
  realm set `smtpFrom: <address>` on its `tenantRealms[]` entry (fleet
  `hub/values.yaml`). The address must be on a domain the relay is allowed to send
  for (Mailgun: a verified sending domain with SPF/DKIM; `brightwire.ai` is), or the
  relay rejects or the receiver junks it. A customer domain needs its own Mailgun
  domain and DNS records first.

## Network

Nothing in the fleet routes SMTP through the egress proxy (an HTTP proxy cannot
carry it), and the platform baseline allows the internet on 443 only. Each sender
gets a pod-scoped egress rule to the relay address(es) on the relay port and nothing
broader: `NetworkPolicy/axle-egress-keycloak-mail` (platform namespace,
`mail.relay.cidrs/port` in `hub/values.yaml`) and the `mail.relay` rule inside
`module-<name>-egress` (tenant namespaces, `mail.relay` in the module entry).
`smtp.mailgun.org` answers with **one of four** Google-fronted anycast addresses per
lookup (DNS round-robin, TTL 300): `34.149.236.64`, `34.160.13.42`, `34.160.63.108`,
`34.160.157.95` (2026-09-21). All four must be in every list; with a subset, sends
time out whenever the resolver hands out a missing one (Keycloak: `Couldn't connect to
host, port: smtp.mailgun.org, 587`; Mattermost: `dial tcp <ip>:587: i/o timeout`). If
sends start timing out again, resolve repeatedly (`dig +short smtp.mailgun.org @8.8.8.8`
and from a pod) and add the new address in one fleet PR (hub values + every module
entry); never narrow. A GKE FQDN NetworkPolicy would remove this list; it needs the
cluster feature and is a Terraform change.

## Verifying a send

- Keycloak: `PUT /admin/realms/client-<slug>/users/<id>/execute-actions-email`
  with body `["UPDATE_PASSWORD"]` returns 204 only after the relay accepted the
  message (a failure is 500 `Failed to send execute actions email` and an
  `org.keycloak.email` error in `keycloak-0` logs). Run it from a pod cloned from
  the realm bootstrap Job template (admin credential from `Secret/keycloak-admin`
  as environment, never on the command line).
- Mattermost: `kubectl -n spoke-<slug> exec deploy/mattermost -- mmctl --local user invite <address> <team>`;
  a relay refusal logs `Failed to send invite email` at error level.
- Twenty: GraphQL `mutation { emailPasswordResetLink(email: "<user>", workspaceId: "<id>") { success } }`
  against `twenty:3000` from inside the namespace; the worker log carries the
  `EmailSenderJob` result.
- Akaunting: only when a bring-your-own Akaunting module is running, `php artisan tinker --execute 'Mail::raw("test", fn($m) => $m->to("<address>")->subject("axle mail test"));'`
  in that module's `akaunting` container. This repository does not ship the module.
- Planka: as the local admin (`x-api-key`), post a comment that mentions an SSO user on a
  probe card: `POST /api/cards/<id>/comments` with `{"text": "@[<name>](<userId>) probe"}`
  (Planka's mention markup, `userId` from `GET /api/users`). The server creates a
  `MENTION_IN_COMMENT` notification (`GET /api/notifications` as that user) and logs
  `Email sent: <messageId>` at info level, or `Error sending email: ...` (relay refusal,
  or a `connect ETIMEDOUT <ip>:587` when an address is missing from `mail.relay.cidrs`),
  in `kubectl -n spoke-<slug> logs deploy/planka`. Mentioning a local user without an
  e-mail address sends nothing and logs nothing.

Do not read the recipient's mailbox to confirm; the SMTP result and the sender's log
are the evidence, and Mailgun's own event log (Sending → Logs) shows delivery.

## Left open

- Hub chat (`hub` namespace) still has `SendEmailNotifications: false`.
- SPF/DKIM: the from domain is `brightwire.ai`, the relay's verified domain, so no
  new DNS is needed. Tenant from-addresses on other domains need their own Mailgun
  sending domain plus SPF/DKIM before `tenant--<slug>--SMTP_FROM` is set.

## Inbound: the standard spoke email channel

Design: `docs/prd/spoke-email-channel.md`. Every spoke gets `agents@<slug>.<zone>`; mail to it
reaches the spoke's main persona as an agent turn and the answer comes back by mail from the same
address. Components: Mailgun receiving domain + route per tenant, the hub receiver
`services/mail-inbound` (chart `axle-hub` `mail.inbound`), the spoke gateway's core `hooks`
endpoint (chart `axle-spoke` `gateway.hooks`), the spoke-base skill `email-triage`, and the
governed MCP server `services/mcp/mail` (chart `mcp.servers.mail`, platform key through
`platformSecrets`).

### Secrets

| Name | Content |
|---|---|
| `platform--mail--MAILGUN_API_KEY` | account API key (copied from the legacy `platform--<slug>--MAILGUN_API_KEY`); used by `mcp-mail` and by the operator seat for domains/routes |
| `platform--mail--MAILGUN_WEBHOOK_SIGNING_KEY` | the account's HTTP webhook signing key (`GET /v5/accounts/http_signing_key`); used by `mail-inbound` |
| `tenant--<slug>--GATEWAY_HOOKS_TOKEN` | random; the spoke's `hooks.token` and the receiver's per-tenant file (one ExternalSecret each side) |
| `tenant--<slug>--MAIL_ALLOWED_SENDERS` | optional CSV of addresses / `@domains` that may write to the tenant address; absent = anyone not caught by the guards |
| `int--mail--<slug>--FROM_ADDRESS`, `int--mail--<slug>--FROM_NAME` | optional verified alias the tenant replies from (its own Mailgun domain) |

Mint the token piped, never echoed: `python3 -c 'import secrets;print(secrets.token_urlsafe(48),end="")' | gcloud secrets create tenant--<slug>--GATEWAY_HOOKS_TOKEN --data-file=- --replication-policy=automatic`.

### Per tenant, once

1. **DNS (Terraform, needs-apply)**: `tenant_mail_receiving = true` publishes `MX` and SPF `TXT` for
   every `<slug>.<zone>` (`modules/edge/mail.tf`); after step 2, add the DKIM record Mailgun issued to
   `tenant_mail_dkim["<slug>"] = { selector, value }` and apply again.
2. **Provider (operator seat, Mailgun API with the platform key, values never printed)**:
   `POST /v4/domains {name: <slug>.<zone>, spam_action: tag, web_scheme: https, dkim_key_size: 2048}`;
   read `sending_dns_records` (DKIM TXT for step 1) and `receiving_dns_records`;
   `POST /v3/routes {priority: 10, expression: match_recipient("agents@<slug>.<zone>"),
   action: [forward("https://mail.<zone>/inbound/<slug>"), store(), stop()]}`. The route is
   inert until the MX resolves. (2026-09-22: the agents' seat was denied this call as a DNS/domain
   change; it is a Casey one-liner in `casey-actions.md` until the policy allows it.)
3. **Fleet**: spoke `gateway.hooks.enabled: true`; hub `mail.inbound.tenants += <slug>`,
   `governedGateway.tenants.<slug>.servers += mail`, `mcp.servers.mail.tenants += <slug>`.
4. **Verify**: send from a test address to `agents@<slug>.<zone>`; the receiver logs
   `mail.inbound decision=accepted`, the gateway log shows the `hook:email:<id>` session, Mailgun
   Sending → Logs shows the reply `accepted`, and the reply arrives in the same thread. Before DNS,
   the same path is exercised with a signed synthetic POST (`services/mail-inbound/README.md`).

### Guards and audit

The receiver answers Mailgun `406` (no retry) for anything it rejects: bad recipient/tenant, our
own `X-Axle-Agent-Email` stamp, `Auto-Submitted` other than `no`, `Precedence: bulk|list|junk|auto_reply`,
`List-Id`/`List-Unsubscribe`, Mailgun spam flag, sender = recipient / another agents address /
no-reply patterns, allowlist miss, per-sender (20/h) and per-tenant (200/h) caps; `401` for a bad
signature or a replayed token; `502` when the tenant gateway did not take the message (Mailgun
retries for 8 hours). One JSON line per decision (`type: mail.inbound`, tenant, decision, reason,
sender domain, message-id hash); `mcp-mail` logs `type: mcp.mutation` per send with recipient
counts only. Replies deny agent addresses and no-reply patterns and cap recipients at 5, body at
20k characters, 100 sends per tenant per day. Outbound recipient domains come
from `MAIL_ALLOWED_RECIPIENT_DOMAINS` (empty = any). Optional
`mcp.servers.mail.tenantPolicy.<slug>.allowedRecipientDomains` may only narrow
that env list: a missing key or an empty array falls back to env, a non-empty
list is intersected with env, and a malformed file fails closed with no send.
See `services/mcp/mail/README.md`.

### Network

Receiver ingress: the shared edge on its port only (`mail.inbound.network.edgeCidrs`). Receiver
egress: the tenant gateways on 3737 through the axle-platform `platformNetwork.egress.toTenantNamespaces`
rule for pod label `app.kubernetes.io/name: mail-inbound` (the spoke side admits it with
`gateway-ingress-from-hooks`), plus the platform baseline for the metadata server and Google APIs
(attachments). `mcp-mail` needs `api.mailgun.net:443` (platform `internet:443` baseline).
