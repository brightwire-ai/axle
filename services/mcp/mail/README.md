# mcp-mail (MCP server package)

Outbound email for spoke personas through the platform Mailgun account: answer
an inbound message (threaded, loop-stamped) from the tenant's standard address
`agents@<slug>.<MAIL_DOMAIN_SUFFIX>` or a verified per-tenant alias, and, when
the operator enables it, start a new message. Package contract: `tools.yaml`.

- Identity: the gateway sets `X-Axle-Tenant` (+ Ed25519 signature when the
  public key is mounted). `credsFor(slug)` derives the sending domain and from
  address from that RESOLVED slug only; no tool argument can name a domain or a
  from address. Cross-tenant sending is structurally impossible.
- Platform credential: the Mailgun key is platform-wide, not per tenant:
  `MAILGUN_API_KEY` or `MAILGUN_API_KEY_FILE` (mounted by the chart). Boot fails
  closed without it: the error is logged, `/healthz` reports
  `mailgunConfigured:false` and every send tool answers isError
  "mail is not configured on the platform". The key is held in a closure and
  scrubbed from every error (`redactSecrets`, literal match).
- Per-tenant entries (OPTIONAL): `int--mail--<slug>--FROM_ADDRESS` (a verified
  alias, e.g. on a customer domain; the sending domain becomes the alias domain)
  and `int--mail--<slug>--FROM_NAME` (display name), mounted at
  `/etc/mcp/tenants/<slug>__<KEY>` and read at request time. Absence is not an
  error: the defaults apply. A malformed alias fails closed naming the entry.
- Per-tenant recipient domains (`tenant-policy.ts`): the hub chart renders
  `mcp.servers.mail.tenantPolicy.<slug>` into ConfigMap `mcp-mail-tenant-policy`,
  mounted at `MCP_TENANT_POLICY_DIR` (`<slug>.json`), read per request. Key:
  `allowedRecipientDomains` (array of bare domains; exact or subdomain match,
  same as the env list). A missing file, a file that omits the key, an
  explicitly empty array, or no `MCP_TENANT_POLICY_DIR` falls back to
  `MAIL_ALLOWED_RECIPIENT_DOMAINS`. Empty env still means any domain; an empty
  tenant list does not lift a non-empty env list. A non-empty tenant list may
  only narrow the env list: the effective allowlist is the subdomain-aware
  intersection, so a tenant entry outside the env list is dropped. An empty
  intersection denies every recipient domain. Built-in deny rules (the
  tenant's own address, agent addresses, machine senders) still apply first.
  A malformed file, unknown key, or non-bare domain fails closed: `mail_send`
  and `mail_send_reply` refuse without calling Mailgun, and `mail_status`
  reports the error. Other MCP servers have no `deniedRecipientDomains` key;
  deny patterns stay on `MAIL_DENIED_RECIPIENT_PATTERNS`.
- Egress: `api.mailgun.net` / `api.eu.mailgun.net` (platform `internet:443`
  baseline). Request: `POST {MAILGUN_API_BASE}/v3/{domain}/messages`, HTTP Basic
  `api:<key>`, form fields `from`, `to` (repeatable), `cc`, `subject`, `text`,
  `html?`, `h:In-Reply-To`, `h:References`, `h:X-Axle-Agent-Email: 1`,
  `h:X-Axle-Agent-Tenant: <slug>`, `h:Auto-Submitted`, `o:tag: axle-mail`.

## Tools (tiers in `tools.yaml`)

| Tool | Tier | Notes |
|---|---|---|
| `mail_status` | read | slug, from address/name in effect, sending domain, `domainOverride`, `sendEnabled`, `newMessageEnabled`, remaining quota, `mailgunConfigured`, and the effective `allowedRecipientDomains` for the calling tenant; never the key. No upstream call (canary smoke tool). |
| `mail_send_reply` | write | one `to` (the original sender), `subject` (`Re: ` prefixed unless present), `text`, `inReplyTo` (required), `references?`, `cc?`, `html?`. `Auto-Submitted: auto-replied`. References = inbound references + inReplyTo. |
| `mail_send` | write | new message: `to[]`, `subject`, `text`, `cc?`, `html?`. Gated by `MAIL_NEW_MESSAGE_ENABLED` (fail closed). `Auto-Submitted: auto-generated`. |

Every send runs gate -> validate -> quota -> Mailgun; a refused request never
burns quota or touches the network.

## Environment

| Variable | Default | Purpose |
|---|---|---|
| `MAILGUN_API_KEY` / `MAILGUN_API_KEY_FILE` | (required, one of) | Platform Mailgun key. |
| `MAILGUN_API_BASE` | `https://api.mailgun.net` | Region base (`https://api.eu.mailgun.net`). |
| `MAIL_DOMAIN_SUFFIX` | (required) | e.g. `axle.example.test`; tenant domain is `<slug>.<suffix>`. |
| `MAIL_LOCALPART` | `agents` | Local part of the standard address. |
| `MAIL_FROM_NAME_DEFAULT` | `Agents` | Display name without a `FROM_NAME` entry. |
| `MAIL_SENDING_DOMAIN_OVERRIDE` | (empty) | Soak mode: every tenant sends through this one verified domain as `<localpart>+<slug>@<override>` unless it has a `FROM_ADDRESS` alias. |
| `MAIL_SEND_ENABLED` | `true` | Kill switch for every send. |
| `MAIL_NEW_MESSAGE_ENABLED` | `false` | Gates `mail_send`; replies are allowed whenever sends are. |
| `MAIL_MAX_SENDS_PER_DAY` | `100` | Per-tenant daily quota (process-local `DailyQuotaTracker`). |
| `MAIL_MAX_RECIPIENTS` | `5` | to + cc after de-duplication. |
| `MAIL_MAX_BODY_CHARS` | `20000` | Cap on `text` and on `html`. |
| `MAIL_MAX_SUBJECT_CHARS` | `255` | Cap on the final subject. |
| `MAIL_ALLOWED_RECIPIENT_DOMAINS` | (empty = any) | CSV; exact or subdomain match. Used when the tenant file is missing, omits `allowedRecipientDomains`, or sets an empty array. A non-empty tenant list intersects this list and cannot widen it. |
| `MCP_TENANT_POLICY_DIR` | _(unset)_ | Directory of `<slug>.json` tenant policy files (`allowedRecipientDomains`). |
| `MAIL_DENIED_RECIPIENT_PATTERNS` | built-in | CSV of address globs; default `<localpart>@*.<suffix>` (agent-to-agent loops; plus `<localpart>+*@<override>` in soak mode), `noreply@*`, `no-reply@*`, `mailer-daemon@*`, `postmaster@*`, `bounce*@*`. The tenant's own from address is always denied. |
| `MCP_TENANT_CREDS_DIR` | (unset) | Directory of `<slug>__FROM_ADDRESS` / `<slug>__FROM_NAME`; env fallback `MAIL__<SLUG>__<KEY>`. |
| `AXLE_TENANT_PUBLIC_KEY_FILE` / `AXLE_TENANT_PUBLIC_KEY` | (unset) | Gateway signature verification. |
| `PORT` | `8080` | |

## Audit

One JSON line per send:
`{"type":"mcp.mutation","tenant","tool","recipients":n,"domain","inReplyTo":bool,"mailgunId"}`;
never addresses, subjects, bodies or the key.

New package (no legacy hub server): the persona reply path for the spoke email
channel.

```bash
npm ci && npm run build && npm test
```
