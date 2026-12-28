# Site form receiver: implementation plan

| Field | Value |
|---|---|
| Status | draft v0.2, revised 2026-10-19 after the hub-admin seat review; decisions D1-D11 taken by Casey 2026-10-19 (section 8). Handed to the hub agents 2026-10-19 |
| Author | cloud agent (v0.1, 2026-10-17); hub-admin assistant (v0.2) |
| Reviewer(s) | reviewer persona on `docs/**`; Casey marked the decisions |
| PRD | [tenant-mail-prd.md](../prd/tenant-mail-prd.md) v0.1 (this plan is its first implementation: the hub mail service with the Microsoft provider, and the receiver as its first client) |
| Date | 2026-10-17 (v0.1); 2026-10-19 (v0.2) |
| Cost estimate | dev: service, chart, and fleet PRs; no new vendor · run: one platform Deployment at the `mail-inbound` request size (section 7) |
| Changes in v0.2 | Receiver sends through the new hub mail service instead of its own Graph client (4.2). Microsoft send uses a dedicated Entra app, never the shared Outlook read app (D1). From and To are the firm's shared `contact@` mailbox (D2). Dev builds post to a separate dev form (4.1, D10). Form mail is tagged so `mailCrmIngest` skips it (D11). Real client IP, origin check location, retention wording, and the consent probe as an Axle MCP diagnostic corrected (4.3, 4.4, 4.5, SF13). Mailgun is not on any path of this plan. File moved to `docs/plan/` |

## 1. Summary

Spoke websites are static Astro builds. They have no server, so a contact form can only POST to a URL baked in at build time. This plan adds one hub receiver that every spoke enables from fleet values. The receiver stores the submission in that spoke, then notifies the firm's intake mailbox through the hub mail service, which sends from that same mailbox under the spoke's own Microsoft or Google identity (tenant-mail PRD D-A, D-B). Submission bodies do not pass through FormSubmit, Mailgun, or any other outside vendor. Tenant D is first. Brightwire's FormSubmit page moves later. New website opt-ins grow the forms block from the existing site provisioner.

## 2. Current state (verified)

| Area | Today | Source |
|---|---|---|
| Sites are static | `modules/site` builds Astro to a bucket prefix and nginx serves the tree. No application process is on the public path. Dev is `site-dev.<slug>.<domain>` behind oauth2-proxy by default. Prod is `www.<slug>.<domain>` plus `site.prod.domains`, canonical from `site.canonicalHostname`. | `docs/runbooks/site-module.md` §1; `modules/site/chart/templates/_site.tpl` `site.prodHostname`, `site.canonicalHostname` |
| EC dev site is public | Tenant D sets `sso.enabled: false` on the site module, so the dev host is reachable without sign-in. | `your-org/fleet-repo:spokes/tenant-d/modules.yaml` site entry |
| Builder env | The chart passes `SITE_URL`, `NOINDEX`, `SITE_TITLE`, bucket prefixes, and brand. It does not pass a form endpoint. The kit config sets no `env.schema` and no Vite `envPrefix`. | `modules/site/chart/templates/_site.tpl` `site.buildEnv`; `services/site-builder/kit/astro.config.mjs` |
| Prod CSP | Baseline `connect-src 'self'` and `form-action 'self'`. Extra https origins are allowed only on the widenable directives, which include both. Dev sends no CSP. The documented example origin is `https://formsubmit.co` on `form-action`. | `modules/site/chart/templates/_site.tpl` `site.prodCsp`; `modules/site/chart/values.yaml` `site.prod.csp`; `modules/site/chart/templates/configmaps.yaml` |
| Browser CORS on the site | Prod never sends CORS. Dev sends credentialed CORS for `GET`/`HEAD`/`OPTIONS` on `/.manifest.json` only, for `site.preview.probeOrigins`. | `modules/site/chart/templates/configmaps.yaml` |
| Content cannot ship a server | The content repo may overlay `.astro` under `site/pages/` and `site/components/`. `package.json` and `.js`/`.ts` are refused. | `services/site-builder/README.md` overlay table |
| Brightwire consultation | The site-module plan records FormSubmit to `hello@brightwire.ai` and a Cal.com embed, with no backend. This repo does not contain `your-org-content`. | `docs/plan/site-module-plan.md` §1.2 |
| Tenant D form | Not in this repo (tenant content stays in `<slug>-content`, ADR-005). The required contract, from the request for this plan, is `site/components/home/Contact.astro` in `your-org/content-repo`: JSON `{name, email, phone, message}` to `PUBLIC_CONTACT_ENDPOINT`, control disabled when that value is empty. | this plan's request; layering in `docs/adr/ADR-005-repo-layout-and-gitops.md` |
| Custom hostnames on certificates | `tenant-d.com`, `www.tenant-d.com`, `brightwire.ai`, `www.example.com`, plus Tenant A Energy and Tenant C. The certificate list is not the module's `site.prod.domains`; the fleet PR has to copy the hosts that actually serve the page. | `terraform/gcp/envs/example-cloud/site-domains.auto.tfvars.json` |
| Public hub receiver pattern | `services/mail-inbound` is one platform Deployment. Provider routes POST `https://mail.<domain>/inbound/<slug>`. Per-tenant files come from Secret Manager. Audit logs domain and a hash, never a body. In-memory rate limits by sender and by tenant, not by client IP. One replica. | `services/mail-inbound/README.md`; `services/mail-inbound/src/guards.ts` `RateGuard`; `charts/axle-hub/values.yaml` `mail.inbound`; `charts/axle-hub/templates/mail/inbound.yaml` |
| Outlook app | One Entra app per tenant. Secrets `int--outlook--<slug>--{TENANT_ID,CLIENT_ID,CLIENT_SECRET}` mount only into `mcp-outlook`. `outlook_send_mail` is `POST /users/{from}/sendMail` and needs application permission `Mail.Send`. Drafts need `Mail.ReadWrite` and do not send. `mailDrafts: true` never enables send. | `services/mcp/outlook/README.md`; `services/mcp/outlook/src/graph.ts` `sendMail` |
| EC Outlook policy | `mailRead: true`, `mailWrites: false`, `mailDrafts: true`, recipients and attendees `tenant-d.com` only; `outlook_send_mail` denied by name in the EC gateway policy set, with the reason recorded in the values comment. | `your-org/fleet-repo:hub/values.yaml` `mcp.servers.outlook.tenantPolicy.tenant-d` |
| EC mail to CRM | `mailCrmIngest` runs nightly in `apply` mode on every firm inbox the Graph grant reaches, with an `ignore` list by sender and idempotency by Message-ID digest. | `your-org/fleet-repo:spokes/tenant-d/values.yaml` `mailCrmIngest`; `charts/axle-spoke/values.yaml` `mailCrmIngest` |
| Gmail | Keyless domain-wide delegation. Read scopes are `gmail.readonly` / `gmail.metadata`. Drafts use a separate `gmail.compose` token. The server has no send call and refuses to start if the read scope list contains anything else. | `services/mcp/gmail/README.md`; `docs/plan/google-workspace-parity-plan.md` GW03 |
| Mailbox scope | New Microsoft designs use Exchange Application RBAC for a specific application role. A legacy Application Access Policy is app-wide. The same Outlook app also holds calendar and mail-read permissions. | `docs/prd/workspace-agent-capabilities-prd.md` §8.3 |
| Platform mail | One Mailgun SMTP relay for Keycloak, Threads, Twenty, Books, and Planka. Planka emails notification content, including comment text, through that relay. The tenant-mail PRD moves this to the hub SMTP bridge in a later plan. | `docs/runbooks/platform-mail.md`; `docs/prd/tenant-mail-prd.md` §8 |
| CRM store | `mcp-crm` writes any Twenty object when `MCP_CRM_WRITE_MODE` is `safe` or `full` (default `none`). API key `int--crm--<slug>--API_KEY`. Upstream `http://twenty-api.spoke-{slug}.svc.cluster.local:3000`. Audit logs field names, never values. Data lives in `twenty_{slug}`. | `services/mcp/crm/README.md`; `services/mcp/crm/tools.yaml`; `services/mcp/crm/src/server.ts`; `modules/twenty/data-contract.yaml` |
| Boards | `planka_create_card` is a write. Audit logs field names, never values. SSO users have no email in Planka. | `services/mcp/planka/README.md`; `services/mcp/planka/src/server.ts` |
| What must not hold the body | The docs indexer reads `documents/` of the docs bucket. The site builder publishes `website/` into the served tree. | `modules/docs/module.yaml`; `docs/runbooks/site-module.md` §1 |
| Secrets vs agents | Integration values are write-only through one confirmed human route. Agents do not receive them. Tenant namespaces admit `tenant--<slug>--*` references; `int--*` stays on the platform MCP identity. | `docs/prd/axle-platform-prd.md` (Control API secret paragraph); `docs/runbooks/platform-mail.md` (admission note) |
| New site shape | `siteModuleEntry` in the site provisioner writes the `spokes/<slug>/modules.yaml` site block. The seed files are `docs/templates/site/`. | `services/control-api/src/siteprovision.js`; `docs/templates/site/README.md` |
| Spokes that already have the site module | Snapshot 2026-10-06: brightwire, tenant-d, tenant-a-energy, tenant-c enabled; canary present and disabled; tenant-b, tenant-e, tenant-f had no site module. Re-list from fleet at implementation time. | `docs/templates/content-repo/README.md` |
| Skill the agents read | `agent-packs` `spoke-base/skills/site-authoring/SKILL.md`. This repo cannot change that pack. | `docs/runbooks/site-module.md` "Spoke agent rules" |
| Tenant diagnostics | Hub admins run named tenant diagnostics through Axle MCP (`tenants_diagnostic_run`, `tenants_diagnostic_get`). | `services/mcp-axle` tool catalog; `docs/skills/hub-admin/spoke-diagnostics/SKILL.md` |
| Layering | `docs/**` may name a tenant. Core paths may not. Fleet holds values only. | `.github/workflows/ci.yml` `layering`; `docs/prd/axle-platform-prd.md` §3 |

## 3. P0 preliminary research

### 3.1 Questions the plan depends on

| # | Question | Answer | Status |
|---|---|---|---|
| Q1 | Can the site module accept the POST? | No. Prod is read-only nginx. Dev's oauth2-proxy skip list is `/healthz`, plus the manifest preflight when probe origins are set. A receiver in the spoke cannot mount `int--*` secrets. | answered |
| Q2 | Does JSON `fetch` follow `form-action`? | No. A classic form POST is `form-action`. `fetch` of `application/json` is `connect-src`, and that POST is a CORS preflight. Both directives are widenable. Dev has no CSP. | answered |
| Q3 | Can the agent send the mail? | The Outlook server stays draft-only unless `mailWrites` is set. Gmail has no send tool. Turning those on would put the body in an agent turn and send authority on the read credential. This plan does not flip either switch (tenant-mail PRD D-E). | answered |
| Q4 | Is Mailgun acceptable for the body or for a pointer notice? | No for this plan. The tenant-mail PRD (D-B) sends under the spoke's own identity; a relay is only for spokes with no directory. A pointer-only notice through the relay was considered on 2026-10-18 and withdrawn on 2026-10-19 when the per-spoke isolation rule was set. | answered |
| Q5 | Where is the EC form source? | Not in axle. The receiver matches the contract in section 2. A content change is optional and limited to a honeypot field. | answered |
| Q6 | Is `contact@tenant-d.com` a mailbox Graph can send as? | Unknown from this repo. The D8 admin script checks `RecipientTypeDetails`; `SharedMailbox` is used as is, an alias or distribution group is converted to a shared mailbox first (free, same address). | blocked-human (one Exchange command, in the script) |
| Q7 | Does the edge pass the real client address? | Yes, by the SF1 client-address rule. A socket peer inside the configured trusted edge CIDRs is keyed on the second-to-last `X-Forwarded-For` entry, never the first: a client can prepend spoofed values, and spoof rotation stays one bucket. An untrusted peer is keyed on the socket address; `X-Forwarded-For`, `X-Real-IP`, and `Forwarded` are ignored and the request is not rejected. A trusted peer with a single or malformed `X-Forwarded-For` falls back to the socket peer. Trusted CIDRs come from config; an empty list means no header is trusted. An earlier change is evidence only (closed, unmerged; it flagged the unsafe first-entry rule and landed no receiver). | answered, SF1 |

### 3.2 What was read

v0.1: `docs/runbooks/site-module.md`, `modules/site/chart/values.yaml`, `modules/site/chart/templates/_site.tpl`, `modules/site/chart/templates/configmaps.yaml`, `services/site-builder/README.md`, `services/site-builder/kit/astro.config.mjs`, `services/site-builder/build.js`, `services/mail-inbound/README.md`, `charts/axle-hub/templates/mail/inbound.yaml`, `charts/axle-hub/values.yaml` (`mail.inbound`), `services/mcp/outlook/README.md`, `services/mcp/gmail/README.md`, `services/mcp/crm/README.md`, `services/mcp/crm/src/server.ts`, `services/mcp/planka/src/server.ts`, `modules/twenty/data-contract.yaml`, `modules/docs/module.yaml`, `docs/runbooks/platform-mail.md`, `docs/prd/workspace-agent-capabilities-prd.md` §8.3, `services/control-api/src/siteprovision.js`, `docs/templates/content-repo/README.md`, `docs/templates/site/README.md`, `docs/plan/site-module-plan.md` §1.2, `docs/plan/google-workspace-parity-plan.md`, `terraform/gcp/envs/example-cloud/site-domains.auto.tfvars.json`, `docs/adr/ADR-005-repo-layout-and-gitops.md`, `.github/workflows/ci.yml`.

v0.2 added: `services/mail-inbound/src/guards.ts`; `charts/axle-spoke/values.yaml` (`mailCrmIngest`); `your-org/fleet-repo:hub/values.yaml` (Outlook tenant policy), `spokes/tenant-d/values.yaml` (`mailCrmIngest`), `spokes/tenant-d/modules.yaml` (site module); `docs/prd/tenant-mail-prd.md`.

### 3.3 Findings that change the plan

- The receiver is a hub service. A spoke sidecar and a site-module route cannot see the directory secrets (4.1).
- Prod CSP must gain `connect-src` for the forms origin. `form-action` alone does not cover the EC JSON POST (4.1).
- Send authority must not land on the shared Outlook read app. The hub mail service uses a dedicated Entra app per spoke (4.2, D1).
- EC's dev site is public, so dev submissions need their own form target (4.1, D10).
- EC's nightly ingest would re-ingest the notification. Form mail is tagged and the ingest skips it (4.2, D11).
- The per-IP limit depends on the real client address behind the edge (4.3, SF1).
- The message body goes to Twenty (or a private object). A Planka card stores an id only (4.2, 4.4).
- `site.forms.enabled` on the spoke is enough for the build. The recipient lives on the hub list the mail service reads (4.5).

### 3.4 Exit

`plan_ok`. No production code in this change. Decisions D1-D11 are taken (section 8). Q6 is one command in the D8 admin script; Q7 is SF1's first test.

## 4. Target design

### 4.0 Two services

Two hub Deployments, both in the platform namespace and both charted like `mail-inbound`:

- **`services/mail-service`** (tenant-mail PRD F1-F6): the outbound send API. Providers `microsoft` (this plan) and `google` (SF3). Holds the per-spoke sending credentials. Enforces the per-workload recipient allowlist, sets From, Reply-To, Sent Items, and the `X-Axle-Mail` header, and writes the audit line. The Graph code is lifted from `services/mcp/outlook/src/graph.ts` `sendMail`; the Gmail token chain from `services/mcp/gmail`.
- **`services/site-forms`**: the public receiver. Validates, stores, then calls the mail service. Holds CRM and Planka keys, no mail credential.

The receiver could have called Graph itself. It does not, so the same send path serves invoices, notices, and the governed agent tool later without a second Graph client.

### 4.1 Where it runs, URL, CORS

`site-forms` is one Deployment: ServiceAccount with no token automount, ExternalSecrets, ClusterIP, HTTPRoute on Gateway `axle-edge` / `https`, ingress NetworkPolicy from the edge CIDRs only.

```
POST https://forms.<domain>/v1/<slug>/<formId>
```

`<domain>` is the hub domain, the same way `mail.inbound.hostname` defaults to `mail.<domain>`. The edge certificate already covers one label under that zone (`docs/status/2026-09-20-hub-bootstrap.md`). Slug matches the mail-inbound rule `^[a-z][a-z0-9-]{1,22}$`. `formId` is a short token such as `contact`. Unknown slug, unknown form, or `enabled: false` is 404.

**Dev form target (D10).** Dev builds receive `PUBLIC_CONTACT_ENDPOINT` ending in `/<id>-dev`; prod builds `/<id>`. The hub list carries both forms. The dev form stores to the `forms/` bucket prefix, creates no card, and has no recipient (`mail: skipped`). A test submission from the public EC dev host never reaches the firm's CRM or mailbox.

CORS is on this route, not on site nginx. A JSON POST is a non-simple request, so the route answers `OPTIONS` and `POST`.

- `Access-Control-Allow-Origin` is the request `Origin` only when it is an exact string in that form's allowlist. Otherwise the header is absent and the browser refuses the response.
- `Access-Control-Allow-Methods: POST, OPTIONS`. `Access-Control-Allow-Headers: content-type`. `Vary: Origin`. No `Access-Control-Allow-Credentials`.
- `Access-Control-Max-Age: 600`, matching the manifest preflight.

The allowlist, per spoke: the dev host on the dev form; the canonical prod host, each other `site.prod.domains` entry, and `https://www.<slug>.<domain>` while `defaultHostname` is `serve`, on the prod form. `http://localhost` is not on the list. Curl can set `Origin`; the allowlist stops another website's browser, and 4.3 stops a script.

Prod CSP, when `site.forms.enabled` is true, adds `https://forms.<domain>` to `connect-src` and to `form-action`. Dev needs neither.

Rejected placements:

| Placement | Why it loses |
|---|---|
| Route on `modules/site` nginx | Static tree. Unauthenticated dev paths are `/healthz` and, when configured, the manifest preflight. Prod CSP and the oauth2-proxy gate would have to grow a write path in every spoke. |
| Sidecar in `spoke-<slug>` | `int--*` are platform MCP secrets. A tenant namespace cannot reference them. Copying a client secret into the spoke widens the blast radius. |
| Spoke agent calls `outlook_send_mail` | Draft-only today, and the body would sit in the agent packet. |
| Receiver with its own Graph client | Works, but a second Graph send path. The mail service is the one path (tenant-mail PRD D-A). |

### 4.2 Delivery

Order on every accepted POST: validate, write the durable record, then call the mail service. The HTTP response is 200 `{ok:true,id}` once the record is stored, including when mail fails. A mail error must not make the visitor resubmit. Store failure is 503 and sends nothing. The audit line records `stored` and `mail` separately.

**Microsoft provider (Tenant D).** The mail service calls Graph `POST /users/{from}/sendMail` with a dedicated Entra app whose only application permission is `Mail.Send`, credentials `int--mail--<slug>--{TENANT_ID,CLIENT_ID,CLIENT_SECRET}` on the mail service's SecretStore (workload identity federation replaces the secret where the cluster supports it, PRD N3). Exchange Application RBAC assigns that app `Mail.Send` on the one shared mailbox. The shared Outlook read app is untouched: no `Mail.Send`, no `mailWrites`, `outlook_send_mail` stays refused. A legacy Application Access Policy is never applied to the shared app.

**From, To, Reply-To (D2).** From and To are both the firm's shared intake mailbox, `contact@tenant-d.com`, confirmed as a shared mailbox by the D8 script (Q6). Reply-To is the visitor's address, so a partner replies from Outlook straight to the prospect. Subject is `[Website] <form> inquiry from <name>`. The message is saved to the shared mailbox's Sent Items. Who reads inquiries is Exchange membership on that mailbox, managed by the firm, not a fleet value.

**Recipient allowlist.** The `site-forms` workload may send only to the spoke's own domain (PRD F6). A leaked mail credential cannot mail customers as `contact@`.

**Ingest marker (D11).** Every message carries `X-Axle-Mail: site-forms` and the `[Website]` subject prefix. The `mailCrmIngest` settings gain an ignore rule keyed on the header (chart change, SF14), so the receiver stays the single CRM writer for form intake.

**Google provider (Brightwire, when it leaves FormSubmit).** A separate token, scope `https://www.googleapis.com/auth/gmail.send`, JWT `sub` set to the one fleet mailbox, same keyless delegation chain as `mcp-gmail`. The Workspace admin adds `gmail.send` to that client id's delegation list. `mcp-gmail` does not request the scope and its read-scope check stays as written. No send tool is added to the MCP server.

**Durable copy, always, before mail.**

| Store | What is written | When |
|---|---|---|
| Twenty | A `people` record upserted by email (`name`, email, phone) and a note whose body is the message, linked with the same shape as `crm_create_note`. Direct `twenty-api` call with `int--crm--<slug>--API_KEY`. `MCP_CRM_WRITE_MODE` does not apply, because this is not an agent call. | Spoke has the Twenty module and the API key; prod form. |
| Docs bucket prefix `forms/<formId>/<id>.json` | The same JSON. Prefix is outside `website/` (served) and `documents/` (indexed). | Twenty module or API key absent; always for the dev form. |
| Planka card | Title `Website inquiry`, description is the record id and time. No message, no email address, no phone, no mention. A mention would email the comment through the relay. | Spoke has Planka and `int--planka--<slug>--API_KEY`. Optional, prod form only. Failure to create the card does not fail the request after the primary store succeeded. |

The receiver's network path to `twenty-api.spoke-<slug>:3000` and to Planka matches `mcp-crm` / `mcp-planka` (`platformNetwork.egress.toTenantNamespaces` plus the module ingress rules). The mail service reaches Graph and Gmail on the platform `internet:443` baseline.

### 4.3 Spam and abuse

| Control | Behavior |
|---|---|
| Honeypot | Optional JSON string `company_website`. Non-empty: 200 `{ok:true,id}` with a synthetic id, nothing stored, nothing sent. Absent or empty: normal handling. The EC component does not send this field until SF8. |
| Challenge | Off unless the form sets `challenge: pow`. The page computes a short proof-of-work and the receiver checks it. No Turnstile, hCaptcha, or reCAPTCHA. Those send the visit to another vendor. |
| Client address | A socket peer inside the configured trusted edge CIDRs is keyed on the second-to-last `X-Forwarded-For` entry, never the first (a client-prepended spoof must not rotate the bucket). An untrusted peer, or an empty trusted-CIDR list, is keyed on the socket address: `X-Forwarded-For`, `X-Real-IP`, and `Forwarded` are ignored and the request is not rejected. A single or malformed `X-Forwarded-For` from a trusted peer falls back to the socket peer. An earlier change is evidence only (Q7). |
| Rate | In-memory, one replica, same limitation as mail-inbound (a restart clears counters). Default 5 POSTs per hour per client address per form, 30 per hour per form. Over the limit: 429, no store. |
| Size | `Content-Type: application/json` only, body at most 8 KiB. `name` ≤ 200, `email` ≤ 254, `phone` ≤ 40, `message` ≤ 4000. At most 8 keys. Unknown keys are dropped, not stored. |
| Validation | `name`, `email`, and `message` required and non-blank. `phone` optional. Email is one `@`, no spaces. Phone is digits plus `+-.()` and spaces. Control characters stripped. Stored and mailed as text, not HTML. |
| Files | None in this version. |

### 4.4 Privacy, retention, logging, audit

Intake text can be confidential. It is tenant data in `twenty_{slug}` or under `forms/` in the tenant docs bucket. It is not written to hub logs, a Planka description, a runner brief, a card comment, `documents/`, or `website/`.

One stdout JSON line per request, after the origin check, following mail-inbound:

```json
{"type":"site.form","ts":"...","tenant":"<slug>","form":"contact","decision":"accepted|rejected|unauthorized","reason":"...","originHost":"www.example.com","bytes":1200,"stored":true,"mail":"sent|failed|skipped","id":"<random id>"}
```

No name, email, phone, message, subject, or recipient. `originHost` is the host only. Boot logs the configured slug and form id, not the mailbox. The mail service writes its own line per message (PRD N1).

Config changes are the fleet PR. That git history is the audit of who set the recipient and the allowlist. The receiver does not keep a second audit database.

Retention: Twenty follows `modules/twenty` (`onUninstall: retain-until-date-then-platform-job`). The `forms/` prefix lives in the tenant docs bucket; it is tenant data and is not deleted by the site or docs uninstall jobs, which delete derived `website` / `site` trees. The bucket's own lifecycle rules apply. This plan adds no TTL that erases intake. SF5 confirms the spoke agents' bucket tools cannot read the `forms/` prefix. Platform log expiry applies to the JSON line above. The kill switch stops new posts and leaves stored records.

Anyone who can call `crm_query_records` or `crm_get_record` for that spoke can read the note. That includes the EC main agent, which is the point: it can triage and draft a reply with the draft-only tools it already has (D4).

Credentials stay in Secret Manager and in the two services' mounted files. They are not in the content repo, the build env, a card, or an agent packet. The build env receives only the public URL.

### 4.5 Config and the EC contract

Two fleet surfaces, one PR. The spoke block is the line that turns the page on. The hub block is what the receiver and the mail service read. The site chart cannot see hub values, and the hub chart cannot see `spokes/<slug>/modules.yaml`.

Spoke, `spokes/<slug>/modules.yaml`, under the site module entry:

```yaml
site:
  forms:
    enabled: true          # kill switch for the next build; false or absent => PUBLIC_CONTACT_ENDPOINT empty
    id: contact            # path segment; dev builds use <id>-dev
```

The chart sets `PUBLIC_CONTACT_ENDPOINT` to `https://forms.<domain>/v1/<slug>/<id>` on the prod build and `.../<id>-dev` on the dev build when `enabled` is true, and leaves it unset otherwise. Prod `csp.extraSources` gains the forms origin on `connect-src` and `form-action`. The URL is public by design. It is not a secret.

Hub, `hub/values.yaml`:

```yaml
mail:
  service:
    enabled: true
    tenants:
      - slug: <slug>
        provider: microsoft       # microsoft | google
        mailboxes:
          - contact@<customer-domain>
        workloads:
          site-forms:
            recipientDomains: [<customer-domain>]
forms:
  receiver:
    enabled: true
    hostname: ""                  # default forms.<domain>
    tenants:
      - slug: <slug>
        enabled: true             # immediate kill switch; false => 404, no rebuild required
        forms:
          - id: contact
            mailbox: contact@<customer-domain>   # From and To; must be in mail.service mailboxes for the slug
            origins: [https://www.<customer-domain>]
            challenge: none
            store: twenty
            card: true
          - id: contact-dev
            origins: [https://site-dev.<slug>.<domain>]
            store: bucket
            card: false           # no mailbox => mail: skipped
```

Empty `mailbox` on a prod form, a mailbox not in the mail service list, an unknown `provider`, or a tenant missing from either list fails closed. Origins are explicit so a custom domain is reviewed in the fleet PR. A fleet CI check (not a chart render, which cannot see both files) verifies every `https://` origin matches a host the site chart can serve for that slug: dev host, canonical, `site.prod.domains`, default hostname.

`PUBLIC_CONTACT_ENDPOINT` matches the EC page: the control stays disabled while the value is empty, and the POST body stays `{name, email, phone, message}`. No content change is required to point EC at the receiver. `company_website` is optional and ignored by that page until SF8.

The content repo does not hold the mailbox. `site/**` is on the tenant auto-merge path, so a mailbox in `site.yaml` would be an agent-editable destination.

### 4.6 Rollout

1. **Tenant D.** D8 admin script first: confirm `contact@` is a shared mailbox (convert if not), create the `site-forms` Entra app with `Mail.Send`, admin consent, Exchange Application RBAC scope to that mailbox. Credentials enter Secret Manager by the confirmed human route. Fleet PR sets the spoke block and both hub lists, with the hub tenant `enabled: false`. The consent probe (SF13) runs from Axle MCP: one send as the scoped mailbox to itself, one refused send as a different mailbox. Then a values change sets `enabled: true`. A dev-site submission proves the receiver on the dev form (bucket, no mail); one prod submission after `site-publish` proves the whole path.
2. **Brightwire.** After one real EC submission is stored and mailed. Content change in `your-org-content` `site/pages/consultation.astro` replaces the FormSubmit action with the same endpoint contract, and the fleet CSP entry for `https://formsubmit.co` comes out once the page no longer posts there. Provider `google` for `hello@brightwire.ai` while that mailbox is Workspace (D7).
3. **Template default.** `siteModuleEntry` writes `site.forms.enabled: false` and `site.forms.id: contact`. The hub lists gain no entry by themselves. A new spoke is one values edit plus the D8 script away from on.
4. **Backfill.** Re-read `spokes/*/modules.yaml` for `name: site` and `enabled: true`. Each other spoke stays `enabled: false` until it has a mailbox, origins, a provider, and the admin step. Canary stays off while its module is disabled.

## 5. Work breakdown

Each row is one Hub Planka card. The card body is the definition of done. It carries no secret, no client secret, and no mailbox password.

| # | Unit | Repo | Depends on | Definition of done |
|---|---|---|---|---|
| SF1 | Receiver core | axle `services/site-forms` | this plan | `npm test` covers: bad slug 404; disabled tenant 404; unknown form 404; origin missing or not on the list has no CORS header and 403; listed origin gets CORS on `OPTIONS` and `POST`; non-JSON 415; oversize 413; invalid email 400; honeypot non-empty 200 and the store and mail spies are not called; rate limit 429 (6th POST per hour per client per form, 31st per form, and a 429 never calls store) keyed on the client address in §4.3 (trusted-edge peer uses the second-to-last `X-Forwarded-For` entry, never the first; untrusted peer uses the socket address and ignores client headers; single or malformed `X-Forwarded-For` from a trusted peer falls back to the socket; empty trusted-CIDR list trusts no header); dev form `-dev` resolves to its own config (`mail: skipped`); audit line has no `message`, `email`, or `name`. Store and mail are interfaces. An earlier change is evidence only. |
| SF2 | Mail service, Microsoft provider | axle `services/mail-service` | this plan; tenant-mail PRD | Send API: tenant, workload, mailbox, to, replyTo, subject, text. Graph `sendMail` lifted from `services/mcp/outlook/src/graph.ts`. Tests with a Graph stub: URL is `/users/{from}/sendMail` and `from` is a listed mailbox; an unlisted mailbox is refused before any call; recipient outside `recipientDomains` is refused; `X-Axle-Mail` header and `[Website]` subject prefix present; `saveToSentItems` true; audit line has no address or subject. Credentials read from `int--mail--<slug>--*`, never `int--outlook--*`. |
| SF2b | Receiver store then notify | axle `services/site-forms` | SF1, SF2 | Stub Twenty and stub mail service. Twenty upsert by email happens before the send call; mail non-2xx still returns 200 with `mail:failed` after a successful store; store error returns 503 and zero mail calls; dev form stores to bucket and reports `mail:skipped`. |
| SF3 | Mail service, Google provider | axle `services/mail-service` | SF2 | Stub token chain. Scope requested is `gmail.send` only. `sub` is the listed mailbox. A test reads `services/mcp/gmail` sources and still finds no `users.messages.send` / `users.drafts.send` call. |
| SF4 | Hub chart | axle `charts/axle-hub` | SF1, SF2 | Render test: two Deployments; HTTPRoute host `forms.<domain>`, path prefix `/v1`, edge ingress policy; no ServiceAccount token on either; `site-forms` ExternalSecret keys are `int--crm--<slug>--API_KEY` and `int--planka--<slug>--API_KEY` only; `mail-service` keys are `int--mail--<slug>--*` only; a prod form with an empty mailbox, or a mailbox not in the mail service list, fails the render. Image digest pins left for the fleet PR after Cloud Build. |
| SF5 | Site chart injection | axle `modules/site` | SF1 | Chart test: `site.forms.enabled` true puts `PUBLIC_CONTACT_ENDPOINT=.../<slug>/contact` on the prod build env and `.../contact-dev` on the dev build env, and prod CSP contains the forms origin on `connect-src` and `form-action`. Enabled false omits the variable and does not widen CSP. Builder test: a fixture page that reads `import.meta.env.PUBLIC_CONTACT_ENDPOINT` emits the URL when set and no endpoint when unset. Confirm the spoke agents' bucket tools cannot read `forms/`. |
| SF6 | Opt-in default and runbook | axle `siteprovision.js`, `docs/runbooks/site-module.md`, `docs/runbooks/tenant-mail.md` (new) | SF5 | Golden test of `siteModuleEntry` includes `site.forms.enabled: false` and `id: contact`. Runbooks state the D8 admin script (shared-mailbox check, app, consent, RBAC), the two kill switches, the probe, and the log lines. |
| SF7 | Tenant D values | `your-org-fleet` | SF4, SF5, SF6, image pins, D8 script done | Spoke `site.forms.enabled: true`. Hub lists match 4.6. Hub tenant `enabled` stays false until SF13's probe passes, then a follow-up values change sets it true. No secret in the diff. |
| SF8 | Honeypot on the EC component | `tenant-d-content` | SF7 | Hidden `company_website` only. POST body otherwise unchanged. Page still disables itself when `PUBLIC_CONTACT_ENDPOINT` is empty. |
| SF9 | Site skill | `agent-packs` `spoke-base/skills/site-authoring` | SF6 | Skill text: the endpoint is the build env; do not commit a third-party form URL or a mailbox; do not put a submission in a card description. Fixture eval updated. This repo does not contain the pack. |
| SF10 | Brightwire off FormSubmit | `your-org-content` and `your-org-fleet` | SF3, SF7 accepted on EC | Consultation page posts the same JSON contract. Fleet CSP drops `https://formsubmit.co` only on the release that contains that page. Provider `google` per D7. |
| SF11 | Planka pointer | axle `services/site-forms` | SF2b, SF4 | Card description equals the record id and timestamp. Test store double shows the message string is absent from the Planka body. Card failure does not change the 200. Prod form only. |
| SF12 | Backfill | `your-org-fleet` | SF7 | One commit per remaining site spoke from a fresh `modules.yaml` listing, each `enabled: false` until that spoke's admin probe. |
| SF13 | Consent probe as a tenant diagnostic | axle `services/control-api`, `services/mcp-axle` | SF2, SF4 | `tenants_diagnostic_run` gains `mail-send-probe`: sends one message from the listed mailbox to itself and attempts one send as an unlisted mailbox, reports `sent` / `refused` and the Graph status codes, never a body. Hub admins run it through Axle MCP; no kubectl. |
| SF14 | Ingest skips form mail | axle `charts/axle-spoke` | SF2 | `mailCrmIngest.ignoreHeaders` (or equivalent) with the default `X-Axle-Mail: site-forms`; `test_pack_crons.sh` asserts the settings file carries it; the ingest skill honours it. |
| SF15 | Fleet CI origin check | `your-org-fleet` CI | SF4, SF5 | A check that every `forms.receiver` origin matches a host the site module can serve for that slug. Fails the fleet PR, not a chart render. |

SF2, SF4, and SF5 can be reviewed in parallel after SF1. SF2b needs SF1 and SF2. SF7 waits until SF2b, SF4, SF5 are pinned and the D8 script has run.

## 6. Verification and acceptance

Receiver and mail service: `cd services/site-forms && npm test`, `cd services/mail-service && npm test` (same `node --test` style as `services/mail-inbound`).

Charts: the existing `charts/axle-hub/tests/` and `modules/site/chart/tests/` render scripts, plus the assertions in SF4 and SF5; `charts/axle-spoke/tests/test_pack_crons.sh` for SF14.

Site builder: `cd services/site-builder && node --test test/build.test.js`, including the new env fixture.

Provisioner: `cd services/control-api && node --test test/fleet.test.js` for the golden `siteModuleEntry` diff.

Tenant D, after SF7 and the SF13 probe:

1. `POST` with `Origin: https://example.invalid` returns 403 and no `Access-Control-Allow-Origin`.
2. `OPTIONS` and `POST` with the dev origin on the dev form return the CORS headers in 4.1; the same origin on the prod form is refused.
3. A dev-form submission creates one `forms/` object, no Twenty record, no card, `mail:skipped`.
4. A prod-form submission creates the Twenty person and note in that spoke only, and the mail service reports `sent` with Graph 202 for the listed mailbox. A forced mail failure still leaves the Twenty record and says `mail:failed`.
5. The audit lines and both pod logs do not contain the fixture message, name, or email.
6. Hub `enabled: false` makes the next POST 404 without a site rebuild. Spoke `site.forms.enabled: false` empties `PUBLIC_CONTACT_ENDPOINT` on the following dev build.
7. The next `mailCrmIngest` run reports the notification as skipped by header; no duplicate person in Twenty.

Do not read the recipient mailbox to confirm. The Graph status and the Twenty record are the evidence, the same rule as `docs/runbooks/platform-mail.md`.

## 7. Cost estimate

| Kind | Estimate | Basis | Cap |
|---|---|---|---|
| Development | the PRs in section 5 | no new vendor, no Terraform for the wildcard host | 1.5 × |
| Run | two extra platform pods | `mail.inbound` requests are 50m CPU and 128Mi memory (`charts/axle-hub/values.yaml`) | same size each |
| Removed later | FormSubmit on the Brightwire page | third-party form post goes away at SF10 | |

Graph and Gmail calls use the tenant's existing directory. Twenty and Planka are already installed on the spokes that store there.

## 8. Risks, rollback, and decisions

| Risk | Likelihood / impact | Mitigation or rollback |
|---|---|---|
| `Mail.Send` consent broader than the one mailbox until RBAC replicates | medium / high | Hub tenant stays `enabled: false` until SF13 sends as the scoped mailbox and a second mailbox is refused. Rollback is `enabled: false`. |
| Application Access Policy applied to the shared read app by mistake | low / high | The runbook forbids RestrictAccess on the shared app. The `site-forms` app is the only app the script touches. |
| Leaked mail credential | low / medium | Recipient domain allowlist: the credential can only mail the firm. Sent Items shows every message. |
| In-memory rate limit resets on restart | high / low | Same as mail-inbound. A Redis counter is out of scope. |
| Forged `Origin` from a script | high / medium | Rate limit, size limit, honeypot. CORS is only the browser boundary. |
| Body readable by CRM personas and the main agent | high / accepted | D4: the normal CRM surface; a private object only if the firm asks. |
| Baked URL keeps posting after the spoke kill switch | medium / low | Hub `enabled: false` is immediate. The spoke flag takes effect on the next build. |
| Single mail-service pod holds every spoke's send credential | medium / medium | Same posture as `mcp-outlook` today. Where the spoke runs isolated, the mail service runs per hub (tenant-mail PRD G4); per-spoke isolation of all `int--*` execution is a platform decision outside this plan. |

Decisions, taken by Casey 2026-10-19:

| # | Decision | Taken |
|---|---|---|
| D1 | Microsoft mail mechanism | Hub mail service with a dedicated `site-forms` Entra app per spoke, application `Mail.Send`, Exchange Application RBAC to one mailbox. The shared Outlook read app never gains send. `mailWrites` stays off. |
| D2 | Tenant D sending identity | Shared mailbox `contact@tenant-d.com` as From and To, confirmed as a shared mailbox by the D8 script. Reply-To the visitor. Sent Items copy on. Readers are Exchange membership, managed by the firm. Not a partner's account, not a no-reply name, not an agent identity. |
| D3 | Durable store | Twenty person upserted by email plus note, before mail. Bucket prefix `forms/` when Twenty is absent and always for the dev form. Planka card is a pointer (SF11), prod form only. |
| D4 | Who inside the spoke can read the intake | Normal Twenty objects. The main agent reading it is wanted: triage and drafts with existing tools. A private object only if the firm asks. |
| D5 | Challenge at launch | Honeypot plus rate limits on the real client address. `challenge: pow` stays off. |
| D6 | New-spoke default | `siteModuleEntry` writes the block with `enabled: false`. On is a mailbox plus the D8 script, not a new component. |
| D7 | Brightwire | After EC's first stored and mailed submission, separate fleet PR. Provider `google` for `hello@brightwire.ai` while it is a Workspace mailbox. |
| D8 | Admin step | One script per provider: shared-mailbox check, dedicated app, consent, RBAC scope (Microsoft); DWD scope add (Google). No Power Automate, no Logic App, no per-customer Azure resource for this plan. The probe runs from Axle MCP (SF13). |
| D9 | Notification path | Under the spoke's own identity through the hub mail service (tenant-mail PRD D-A, D-B). No relay, no pointer-only notice. The receiver still returns 200 after the store, so a mail outage never loses a submission. |
| D10 | Dev form target | Dev builds post to `<id>-dev`: bucket store, no card, no mailbox. Needed because EC's dev site is public. |
| D11 | Overlap with `mailCrmIngest` | Form mail carries `X-Axle-Mail: site-forms` and the `[Website]` prefix; the ingest ignore rule skips it (SF14). The receiver is the single CRM writer for form intake. |

## 9. Sources

- `docs/prd/tenant-mail-prd.md` — hub mail service, provider per spoke, decisions D-A to D-E
- `docs/adr/ADR-005-repo-layout-and-gitops.md` — layering law
- `docs/prd/axle-platform-prd.md` — layering CI, secret values write-only
- `docs/prd/workspace-agent-capabilities-prd.md` §8.3 — Exchange Application RBAC vs Application Access Policy; `Mail.Send`
- `docs/runbooks/site-module.md` — hosts, static build, CSP, content contract, site-authoring skill
- `docs/runbooks/platform-mail.md` — relay, Planka notification mail, do not read the mailbox
- `docs/plan/site-module-plan.md` §1.2 — Brightwire FormSubmit
- `docs/plan/google-workspace-parity-plan.md` — brightwire gmail secrets at that writing
- `docs/templates/content-repo/README.md` — site spokes as of 2026-10-06
- `docs/templates/site/README.md` — seed has no form
- `docs/status/2026-09-20-hub-bootstrap.md` — wildcard edge certificate
- `modules/site/chart/values.yaml`, `modules/site/chart/templates/_site.tpl`, `modules/site/chart/templates/configmaps.yaml` — env, CSP, CORS
- `services/site-builder/README.md`, `services/site-builder/kit/astro.config.mjs`, `services/site-builder/build.js` — overlay rules and build env
- `services/mail-inbound/README.md`, `services/mail-inbound/src/guards.ts`, `charts/axle-hub/values.yaml`, `charts/axle-hub/templates/mail/inbound.yaml` — hub receiver pattern
- `services/mcp/outlook/README.md`, `services/mcp/outlook/src/graph.ts` — one app, `Mail.Send`, draft-only policy
- `services/mcp/gmail/README.md` — draft-only, scopes
- `services/mcp/crm/README.md`, `services/mcp/crm/tools.yaml`, `services/mcp/crm/src/server.ts`, `modules/twenty/data-contract.yaml` — CRM write and storage
- `services/mcp/planka/README.md`, `services/mcp/planka/src/server.ts` — card write, audit
- `charts/axle-spoke/values.yaml` — `mailCrmIngest`
- `your-org/fleet-repo:hub/values.yaml`, `spokes/tenant-d/values.yaml`, `spokes/tenant-d/modules.yaml` — EC Outlook policy, ingest, public dev site
- `modules/docs/module.yaml` — `documents/` indexer
- `services/control-api/src/siteprovision.js` — `siteModuleEntry`
- `terraform/gcp/envs/example-cloud/site-domains.auto.tfvars.json` — custom domain certificates
- `.github/workflows/ci.yml` — `docs/**` exempt from the slug check

## Implementation status

- 2026-10-17 — v0.1 drafted. No receiver, chart, or fleet values changed.
- 2026-10-19 — v0.2: revised after the hub-admin seat review; tenant-mail PRD v0.1 written; D1-D11 taken by Casey; handed to the hub agents. No code changed.
