# Google Workspace parity plan: Drive server deployment, Docs and Sheets tools, Gmail read, the skills

| Field | Value |
|---|---|
| Status | implemented read-only baseline; future Gmail/Calendar write scope is superseded by [Axle Workspace capabilities PRD](../prd/workspace-agent-capabilities-prd.md) and its forthcoming implementation plans |
| Date | 2026-09-26 |
| Author | operator seat (this Mac) for Casey |
| Executor | one Claude Code session on Casey's Mac, not the hub agents (the hub gateway is being rebuilt; `charts/axle-hub` templates and the hub pack are off limits, fleet `hub/values.yaml` values are not) |
| Brief | Casey 2026-09-26: get the Google Drive MCP server registered ("it was working in the legacy platform") and "make sure the Google Docs, Google Sheets, and Gmail skills are all migrated over properly"; a workstream separate from the RAG platform plan |
| Parent | `docs/plan/skill-triage-2026-09-20.md` (rows `google-docs`, `google-sheets`, `google-slides`, `google-drive-client`, `gmail-client`, `gmail-ingest`, `google-workspace`; question Q2); `docs/plan/spoke-project-workflow-plan.md` card C24 (the Drive server, acceptance (3) never recorded); `docs/runbooks/spoke-documents.md` §2 (Drive checklist); platform PRD §15 (credentials hub-side, DWD scoped to the minimum); `docs/prd/rag-platform-prd.md` (Drive and Gmail **indexing** are that plan's P1 and later; this plan is the agent tool surface) |
| Patterns reused | MCP server package contract and porting checklist (`docs/runbooks/mcp-server-porting.md` §3-4); per-server SecretStore + per-tenant optional ExternalSecrets (`charts/axle-hub/templates/mcp/servers.yaml`); keyless DWD auth chain of `mcp-gmail` (`services/mcp/gmail/README.md`); `documents.provider` rendering and persona MCP clients (`charts/axle-spoke/tests/test_documents.sh`); pack groups (`agent-packs/spoke-base/pack.yaml` `groups:`); canary = `tenant-a` (ADR-007) |
| Sources read | `services/mcp/gdrive` (`tools.yaml`, `src/{drive,policy,tenants,server}.ts`, tests), `services/mcp/gmail/README.md`, `src/tenants.ts`, `charts/axle-hub/files/mcp/{gdrive,gmail}/tools.yaml`, `charts/axle-hub/tests/test_mcp.sh` (gdrive block, line 105), `terraform/gcp/modules/identities/main.tf` (`mcp_servers` → GSA + `int--<name>--*` condition; no per-tenant delegation accounts), `terraform.example.tfvars` line 42, fleet `hub/values.yaml` (`mcp.servers.gmail` `enabled: false` with the reason, no `gdrive` entry, `governedGateway.tenants.brightwire.servers`), Artifact Registry (`mcp-gdrive@sha256:02cd0fe6…` built 2026-09-22; `mcp-gmail@sha256:2f20d135…`), Secret Manager names (`int--gmail--brightwire--*` only; no `int--gdrive--*`), `agent-packs` (`spoke-base/groups/office`, `departments/sales/skills/gmail-crm-ingest`, tenant packs), legacy `openclaw-seed` `skills/shared/{google-docs,google-sheets,google-slides,google-drive-client}` and `skills/spoke/{gmail-client,gmail-ingest}` |
| Cost estimate | dev GW00-GW10: **estimate 720 USD, cap 1 080 USD** (section 7); run: none beyond the two hub server pods already budgeted |

## 0. Summary and execution rules

**What "working on legacy" was.** Skills ran scripts inside the gateway pod with a service-account key
(`gdrive.sh`, `write_doc.py`, `gsheet.py`) or the pod's own Workload Identity impersonating a per-spoke Gmail
service account (`gmail.py`, `gcal.py`). Axle forbids both in a spoke (PRD §15, ADR-002 no exec on spokes):
credentials live in hub-side MCP servers behind the governed gateway, and skills become usage doctrine over MCP
tools. Two of the four servers this needs exist: `mcp-gdrive` (Drive list/search/get, Docs create/append/comment,
folder allowlist, keyless or key mode) and `mcp-gmail` (six read tools, keyless DWD, mailbox allowlist). Neither is
deployed: the Terraform `mcp_servers` list has neither name, so their GSAs do not exist, which is exactly why
`mcp.servers.gmail` is `enabled: false` in the fleet (a missing GSA held the whole hub sync). Nothing exists for
Sheets or Slides, and no Google skill is in any pack.

**What this plan delivers, in order.**

1. Identity and registration: Terraform for the two server GSAs plus per-tenant delegation accounts; `mcp-gdrive`
   registered and verified on the canary; `mcp-gmail` enabled and verified on brightwire.
2. Tool surface: a markdown content model for Docs (the useful part of the 3 469-line legacy skill, moved
   server-side), Sheets tools in the same server, Calendar read later.
3. Skills: a `google-workspace` group in `spoke-base` (Docs, Sheets, Drive as MCP doctrine), `gmail-client` in the
   sales pack over the read tools; `documents.provider: gdrive` on the two Brightwire-owned spokes.

**Implementation decisions this plan makes** (GW-D1..GW-D8; Casey may overturn them on the card):

| # | Decision | Recommendation and why |
|---|---|---|
| GW-D1 | Sheets (and later Slides) tools live inside `mcp-gdrive`, not a new `mcp-google-workspace` server | Same identity, same folder allowlist, same `int--gdrive--*` credentials, same tenant list; a second server would duplicate all four. The manifest name stays `gdrive`; tool names are `gdrive_sheet_*`. |
| GW-D2 | Identity mode for the first tenants: **keyless, folder shared with the delegation account**, no domain-wide delegation change | Needs no Workspace admin console step; documents are authored by the service account (acceptable for tenant-a and brightwire). `DWD_SUBJECT` stays available per tenant for a customer that wants a named author. The legacy key file is not reused. |
| GW-D3 | Per-tenant delegation accounts come from Terraform: `delegation_accounts = { gdrive = [slugs], gmail = [slugs] }` creating `<server>-<slug>@<project>` with `roles/iam.serviceAccountTokenCreator` for `mcp-<server>@` | The runbook already promises this ("Terraform identities module; needs-apply PR") and the Gmail README assumes it; today no resource creates them. One needs-apply PR covers both servers. |
| GW-D4 | Gmail stays **read-only** (`gmail.readonly`); `draft`, `send`, `modify` are not ported | The server refuses other scopes by design; outbound mail is the identity guard's problem (backlog P10, `outbound-identity-guard` plugin). Revisit with the e-mail channel PRD. |
| GW-D5 | Docs content model: `gdrive_create_doc` and `gdrive_append_doc` accept **markdown** (headings, paragraphs, bullets and numbered lists, bold, italic, links, tables, horizontal rules) rendered server-side into Docs API `batchUpdate` requests; images, headers, footers, logos and Mermaid stay out of the first cut | This is the part of `write_doc.py` agents used every day (the index math the legacy skill existed to hide); the branded extras were used by one persona and can follow. |
| GW-D6 | Skills ship as a new `spoke-base` group `google-workspace` (`requires: {exec: false}`, all profiles), enabled per spoke through the tenant pack, not in the `office` group | The office group needs sandboxed exec (python writers); the Google skills are MCP doctrine and must work on `lite`. |
| GW-D7 | Calendar read tools (`gcal_list`, `gcal_get`) go into `mcp-gmail` in the last phase, scope `calendar.readonly`; writes are not ported | The legacy `gmail-client` shipped `gcal.py`; read is cheap and useful for meeting prep; the server's scope guard extends to two read scopes. |
| GW-D8 | `gmail-ingest` (mail → RAG and CRM) is **not** in this plan | It is a hub-side ingest worker (PRD §15, backlog P10) and belongs to the RAG platform plan's connector pattern once its P1 exists. The sales pack's `gmail-crm-ingest` skill over the read tools is verified here instead. |

**Rules for the executing session** (the same as `docs/plan/rag-platform-plan.md` §0, repeated so this document
stands alone):

1. One worktree per card (`~/axle-wt-<card>` from `origin/main`; the fleet and pack repos likewise); never switch
   branches in the shared checkouts; never leave local `main` ahead of `origin/main`.
2. Push with `GIT_CONFIG_COUNT=2 GIT_CONFIG_KEY_0=url.https://github.com/.insteadOf GIT_CONFIG_VALUE_0=git@github.com:
   GIT_CONFIG_KEY_1=credential.helper GIT_CONFIG_VALUE_1='!gh auth git-credential'`; author
   your own GitHub identity.
3. CI runs no Node service tests. Run `npm ci && npm run build && npm test` in `services/mcp/gdrive` and
   `services/mcp/gmail` before every push and paste the result in the PR body. Chart tests:
   `bash charts/axle-hub/tests/run.sh`, `bash charts/axle-spoke/tests/run.sh` (GNU coreutils, sed and grep on
   `PATH`; bash 5). Pack validation: `agent-packs/tools/validate-pack.py`, `tools/build-pack.sh` to regenerate
   `files[]` hashes.
4. Images: `gcloud builds submit --project example-project-b --service-account=projects/example-project-b/serviceAccounts/cloud-build@example-project-b.iam.gserviceaccount.com --config services/mcp/<name>/cloudbuild.yaml --substitutions=_TAG=dev-<short>,_REVISION=<sha>,_KMS_KEY=gcpkms://projects/example-project-b/locations/us-central1/keyRings/axle/cryptoKeys/cosign/cryptoKeyVersions/1 .`
   from a detached worktree at `origin/main` after the code PR merged; the digest goes into fleet `hub/values.yaml`
   by PR (`docs/runbooks/mcp-server-porting.md` §3 steps 6-9).
5. Fleet changes for this plan are **values only** (`hub/values.yaml` `mcp.servers.*`,
   `governedGateway.tenants.*.servers`, `spokes/<slug>/values.yaml`). No `charts/axle-hub` template change is
   needed; if one turns out to be, stop and put it on the card, because the hub chart is being republished by the
   gateway rebuild.
6. Canary first: `tenant-a` for every tool and skill; brightwire second; customer tenants only after Casey
   names them on the card.
7. Casey-only steps (Terraform apply, Secret Manager writes, Drive folder creation and sharing, Workspace admin,
   fleet PR merges outside the merge classes) are listed by name in section 5 and go on the EPIC card as a
   checklist with commands; never in repo docs or PR descriptions.
8. Agent-pack edits are limited to `spoke-base` (new group, three skills, version bump), `departments/sales`
   (one skill), and the two tenant packs' `tools.allow` lines and recompose. The hub pack is untouched.

## 1. Baseline (verified 2026-09-26)

| Piece | State | Evidence |
|---|---|---|
| `mcp-gdrive` code | Complete for C24: 8 tools (`gdrive_status`, `list_folder`, `get_doc`, `search` read; `create_doc`, `append_doc`, `create_folder`, `comment` write; no destructive tier), allowlist walk on every id, keyless (`DWD_GSA_EMAIL`) or key (`SERVICE_ACCOUNT_JSON`) mode, `DWD_SUBJECT` optional, `GDRIVE_WRITES_ENABLED` kill switch, tests with a fake Google (`src/test/fake-google.ts`) | `services/mcp/gdrive`, `charts/axle-hub/files/mcp/gdrive/tools.yaml`, `charts/axle-hub/tests/test_mcp.sh:105` |
| `mcp-gdrive` image | Built and signed 2026-09-22 (`sha256:02cd0fe6ea2fcadbd2be3182135f19a43a4226bd950c47ffb09bacf2673435f5`) | Artifact Registry |
| `mcp-gdrive` deployment | None: not in Terraform `mcp_servers`, not in fleet `mcp.servers`, no `int--gdrive--*` secret, no spoke has `documents.provider`; C24 acceptance (3) never recorded | fleet `hub/values.yaml`, Secret Manager, `spokes/*/values.yaml` |
| `mcp-gmail` code + image | Read-only, keyless DWD, mailbox allowlist; image `sha256:2f20d135…` | `services/mcp/gmail/README.md` |
| `mcp-gmail` deployment | Registered for brightwire, tenant-f, tenant-e but `enabled: false` (GSA missing; a Degraded SecretStore held the hub sync on 2026-09-23); secrets exist for brightwire only (`DWD_GSA_EMAIL`, `MAILBOXES`); brightwire's gateway tenant list already allows `gmail` | fleet `hub/values.yaml` |
| Per-tenant delegation accounts | Not modelled: `identities/main.tf` creates `mcp-<name>@` and the `int--<name>--*` condition per server; nothing creates `gmail-<slug>@` or `docs-<slug>@`, and no `serviceAccountTokenCreator` grant exists for them | `terraform/gcp/modules/identities/main.tf:40,158,400` |
| Sheets, Slides | No tools, no server, no skill | triage rows 143-144 |
| Skills in packs | `spoke-base/groups/office` = excel, word, powerpoint (python, exec); no `google-*` skill anywhere; sales pack has `gmail-crm-ingest` (doctrine over the gmail read tools plus `crm_*`), no `gmail-client` | `agent-packs` |
| Legacy skills to port | `openclaw-seed` `skills/shared/google-docs` (SKILL.md, `scripts/write_doc.py`, brand style configs), `google-sheets` (`gsheet.py`: create, write, read, add-sheet), `google-drive-client` (`gdrive.sh`), `google-slides` (create, write, lint, verify scripts), `skills/spoke/gmail-client` (`gmail.py`: whoami, search, message, thread, labels, draft, send, modify; `gcal.py`: list, get, create, update, delete) | GitHub `your-org/openclaw-seed` |

## 2. Target design

### 2.1 Identity (Terraform, needs-apply)

`terraform/gcp/modules/identities`: add `gdrive` and `gmail` to `mcp_servers` (example tfvars and Casey's real
tfvars), which creates `mcp-gdrive@` and `mcp-gmail@`, their Workload Identity bindings
(`platform/mcp-gdrive`, `platform/mcp-gmail`) and the `int--gdrive--*` / `int--gmail--*` secret conditions. New
variable `delegation_accounts = map(list(string))` (server → tenant slugs) creating
`google_service_account` `<server>-<slug>` (display "Axle delegation: <server> for <slug>") and
`google_service_account_iam_member` `roles/iam.serviceAccountTokenCreator` for `mcp-<server>@` on each. Outputs:
the delegation account e-mails per (server, slug), which are the `DWD_GSA_EMAIL` values Casey writes to Secret
Manager. First values: `gdrive = [tenant-a, brightwire]`, `gmail = [brightwire]`.

### 2.2 Registration (fleet values only)

`hub/values.yaml`: `mcp.servers.gdrive` (`enabled: true`, the digest above, `gsaEmail:
mcp-gdrive@example-project-b.iam.gserviceaccount.com`, `tenants: [tenant-a, brightwire]`, `env:
{GDRIVE_WRITES_ENABLED: "true"}`), `governedGateway.tenants.{tenant-a,brightwire}.servers += gdrive`;
`mcp.servers.gmail.enabled: true` once the GSA exists (same PR as the apply confirmation, or the sync stalls again).
`spokes/{tenant-a,brightwire}/values.yaml`: `documents.provider: gdrive`, `documents.location: <folder URL>`
(Casey supplies), `gateway.mcpPersonaClients` with the roster personas that may write documents.
`tools/migrate/convert-overlay.py` `PORTED += gdrive, gmail`.

### 2.3 `mcp-gdrive` tool additions

| Tool | Tier | Behaviour |
|---|---|---|
| `gdrive_create_doc` (changed) | write | `text` may be markdown; `format: markdown\|plain` (default `markdown`); server renders to `batchUpdate` requests: `insertText` in one pass then `updateParagraphStyle` (HEADING_1..3, NORMAL_TEXT), `createParagraphBullets` (bullet and numbered presets), `updateTextStyle` (bold, italic, link), `insertTable` for pipe tables, horizontal rule as a paragraph border. Returns `{id, webViewLink, revisionId, blocks: n, warnings[]}` |
| `gdrive_append_doc` (changed) | write | Same renderer, appended at the end index |
| `gdrive_sheet_create` | write | Spreadsheet in an allowlisted folder; optional `sheets: [{title, header[]}]` |
| `gdrive_sheet_read` | read | `spreadsheetId`, `range` (A1), `valueRenderOption`; capped by `GDRIVE_MAX_CELLS` |
| `gdrive_sheet_write` | write | `range` + `values[][]`, `valueInputOption: USER_ENTERED`; refuses ranges over `GDRIVE_MAX_CELLS` |
| `gdrive_sheet_append` | write | Append rows to a sheet |
| `gdrive_sheet_add` | write | Add a sheet (tab) to a spreadsheet |
| `gdrive_get_file` (new) | read | Metadata only, any allowlisted file (name, mime, modified, link, parents); no bytes (the RAG connectors handle bytes) |

Every new tool walks the allowlist (`assertWithinAllowlist`) on the spreadsheet id like `gdrive_get_doc` does; the
Sheets API base is `GSHEETS_API_BASE` for the fake in tests; scope `https://www.googleapis.com/auth/spreadsheets`
is added to `GDRIVE_SCOPES` (the Drive scope already covers Docs). `tools.yaml` and the hub manifest copy list
every tool with a tier; `GDRIVE_WRITES_ENABLED: "false"` stops the sheet writes too.

### 2.4 `mcp-gmail` additions (last phase)

`gcal_list_events` (`mailbox`, `timeMin`, `timeMax`, `q`, `maxResults`) and `gcal_get_event` (`mailbox`,
`eventId`), scope `https://www.googleapis.com/auth/calendar.readonly` added to the scope guard's allowed set;
mailbox allowlist applies unchanged; `GCAL_API_BASE` for tests. No calendar writes.

### 2.5 Skills

`spoke-base/groups/google-workspace/skills/`:

| Skill | Content |
|---|---|
| `google-drive` | MCP doctrine over `gdrive_status`, `list_folder`, `search`, `get_file`, `get_doc`, `create_folder`: the folder allowlist is the boundary, the tenant's `DOCUMENTS_LOCATION`, when to search vs list, "hand humans a link, never a path" (kept from the legacy skill), what is not possible (delete, share, move) |
| `google-docs` | The legacy content rules (structure, headings, bullets, tables, review notes as comments) rewritten for `gdrive_create_doc` / `append_doc` markdown and `gdrive_comment`; brand: read `BRAND.md` from the workspace and express it as headings and wording, not styling (styling extras are not in the first cut); verify the reader can open the link |
| `google-sheets` | The legacy "when to use a Sheet vs Pulse vs Books" table (kept verbatim, it is good), the `sheet_*` tools, A1 ranges, header rows, formulas as strings, never make a Sheet the ledger |

Each skill has `fixtures/<name>.eval.yaml` (the pack's verification field) with prompt cases that name the tool
sequence expected. `pack.yaml` gains the group (`id: google-workspace`, `profiles: [lite, standard, regulated]`,
`requires: {exec: false}`), and the spoke chart's `pack.groups` allows it where `documents.provider: gdrive`.

`departments/sales/skills/gmail-client/SKILL.md`: doctrine over the six `gmail_*` read tools (mailbox allowlist,
search syntax, thread before message, quoting rules, nothing is sent), cross-reference to `gmail-crm-ingest`; a
calendar section arrives with GW09. Tenant packs (`tenants/tenant-a`, `tenants/example`) add
`gdrive-<persona>/*` (or the read tools only) to the writing personas' `tools.allow` and `gmail/*` to the sales
persona on brightwire; recompose and sign.

### 2.6 Verification path

Runbook `docs/runbooks/mcp-server-porting.md` §4 from the `tenant-a` gateway pod: `tools/list`, `gdrive_status`
(mode, e-mail, folder ids, nothing else), `gdrive_create_doc` with a markdown body, `gdrive_get_doc` on the id,
`gdrive_sheet_create` + `sheet_write` + `sheet_read` round trip, gateway audit lines `decision: allow` for the write
tools; Casey opens the documents in Drive. On brightwire: `gmail_status`, `gmail_list_mailboxes`, `gmail_search`
against an allowlisted mailbox; a mailbox off the list refused before any Google call.

## 3. TDD implementation plan

Estimates in the house convention (USD, hours; budget or premium; risk R0 none, R1 recoverable, R2 tenant visible).

### 3.1 Phase 1: identity, registration, verification (GW00-GW04)

| # | Unit (tests first) | OWNS | Definition of done | Est. |
|---|---|---|---|---|
| GW00 | **EPIC + decisions + Casey checklist** on the board "Google Workspace parity" | Planka | GW-D1..GW-D8 on the card; section 5 as a checklist with commands; plan linked | 10 USD, 1 h; budget; R0 |
| GW01 | **Terraform needs-apply**: `mcp_servers += gdrive, gmail`; `delegation_accounts` variable, resources and outputs; example tfvars; `terraform plan` output attached | `terraform/gcp/modules/identities/{main,variables,outputs}.tf`, `terraform/gcp/envs/example-cloud/{main,variables}.tf`, `terraform.example.tfvars`, `docs/runbooks/spoke-documents.md` §2 step 2 (points at the variable) | (1) `terraform validate` and a plan from Casey's env show exactly: 2 server GSAs, 2 WI bindings, 2 secret conditions, 3 delegation GSAs, 3 token-creator grants; nothing else changes (2) Plan pasted in the PR; Casey applies (3) `gcloud iam service-accounts get-iam-policy mcp-gdrive@…` shows the WI binding (runbook §3 step 2) | 60 USD, 6 h; premium; R1 |
| GW02 | **Register `mcp-gdrive`**: fleet values (server, two tenants, env), gateway tenant lists, `convert-overlay.py` PORTED, hub chart test already covers the render; canary `gdrive_status` after Casey's secrets land | fleet `hub/values.yaml`, `tools/migrate/convert-overlay.py` (+ its test), `docs/status/<date>-google-workspace.md` (started) | (1) Fleet CI green; hub Application Synced/Healthy with the server pod up and the two tenants' credential ExternalSecrets Ready (`SecretDeleted` until the secrets exist, then synced) (2) From the tenant-a gateway pod `gdrive_status` answers mode `keyless-dwd`, the delegation e-mail and the folder id; audit line `decision: allow` (3) `gdrive_list_folder` on the shared folder returns its contents | 50 USD, 5 h; premium; R1 |
| GW03 | **Enable `mcp-gmail`** after GW01: `enabled: true`, brightwire verification; secrets for tenant-f and tenant-e only if Casey names them | fleet `hub/values.yaml`, status note | (1) Hub sync stays healthy with the server enabled (the 2026-09-23 stall does not recur: SecretStore Ready) (2) From the brightwire gateway pod: `gmail_status`, `gmail_list_mailboxes`, `gmail_search` on an allowlisted mailbox return results; a mailbox off the list is refused before any Google call (3) `gmail-crm-ingest` dry run on brightwire produces a report (existing skill, first real run) | 40 USD, 4 h; premium; R1 |
| GW04 | **C24 acceptance**: `documents.provider: gdrive` + persona clients on tenant-a and brightwire; tenant pack `tools.allow` lines; a persona creates a doc through the gateway and reads it back; Casey sees it in Drive | fleet `spokes/{tenant-a,brightwire}/values.yaml`, `agent-packs/tenants/{tenant-a,brightwire}` (allow lines, recompose), status note | (1) `ENVIRONMENT.md` in the persona workspace shows the Documents line (chart test `test_documents.sh` already covers the render) (2) `prd-draft` or a direct instruction makes a persona call `gdrive_create_doc`; the link is on a card; Casey opens it (3) The gateway audit shows the write with the persona identity | 40 USD, 4 h; premium; R2 |

**Phase 1 exit**: both servers deployed and verified; the Drive checklist in the runbook has "verified on" dates.

### 3.2 Phase 2: tool surface (GW05-GW06)

| # | Unit (tests first) | OWNS | Definition of done | Est. |
|---|---|---|---|---|
| GW05 | **Docs markdown renderer** in `mcp-gdrive`: a pure `markdown → batchUpdate requests` module ported from `write_doc.py` (headings, paragraphs, bullets, numbers, bold, italic, links, tables, rules), used by `create_doc` and `append_doc`; `format` argument; warnings for unsupported constructs (images, HTML) | `services/mcp/gdrive/src/docs-markdown.ts` (new), `src/drive.ts` (`createDoc`, `appendDoc`), `src/server.ts` (schema), `src/test/docs-markdown.test.ts` (golden request arrays), `src/test/tools.test.ts`, `tools.yaml` + hub manifest copy, README | (1) Golden tests first: each construct produces the exact request list, including the index arithmetic for nested lists and tables; an empty or plain-text body degrades to one `insertText` (2) A document created from the legacy skill's example markdown opens in Docs with the same structure (screenshot on the PR) (3) `GDRIVE_MAX_WRITE_CHARS` still enforced on the rendered text | 160 USD, 18 h; premium; R1 |
| GW06 | **Sheets tools** (`sheet_create`, `sheet_read`, `sheet_write`, `sheet_append`, `sheet_add`) and `gdrive_get_file`; scope and env; manifest tiers; kill switch covers sheet writes | `services/mcp/gdrive/src/sheets.ts` (new), `src/server.ts`, `src/policy.ts` (`GDRIVE_MAX_CELLS`, `GSHEETS_API_BASE`), `src/test/sheets.test.ts` + fake-google routes, `tools.yaml`, hub manifest copy, `charts/axle-hub/tests/test_mcp.sh` (tool count), README | (1) Tests first against the fake: allowlist refusal on a spreadsheet outside the folder, cell cap, A1 validation, `USER_ENTERED` formulas pass through, writes refused when `GDRIVE_WRITES_ENABLED=false` (2) Round trip on the canary (create, write, read, append, add sheet) recorded in the status note (3) Hub chart test renders the enlarged manifest with every tool tiered | 120 USD, 14 h; premium; R1 |

New image digest after GW05 and GW06 (one build), fleet pin PR, canary soak.

### 3.3 Phase 3: skills (GW07-GW08)

| # | Unit (tests first) | OWNS | Definition of done | Est. |
|---|---|---|---|---|
| GW07 | **`google-workspace` group** in `spoke-base` with `google-drive`, `google-docs`, `google-sheets` (MCP doctrine, content rules kept from legacy, eval fixtures); pack bump; chart `pack.groups` allowance where `documents.provider: gdrive`; tenant packs recomposed | `agent-packs/spoke-base/pack.yaml`, `spoke-base/groups/google-workspace/skills/*`, `charts/axle-spoke/templates/configmaps.yaml` (group gate, if the existing `pack.groups` mechanism needs a value) + test, `agent-packs/tenants/{tenant-a,brightwire}` | (1) `validate-pack.py` and `build-pack.sh` green; eval fixtures list the expected tool sequence per prompt (2) On tenant-a a persona asked for "a one-page memo in our Drive folder" produces a formatted Doc and posts the link; asked for "a table of the last three invoices in a Sheet" produces a spreadsheet (3) No skill names a tenant, host or credential (`layering` CI) | 110 USD, 12 h; premium; R1 |
| GW08 | **`gmail-client` skill** in the sales pack over the read tools; `gmail-crm-ingest` cross-reference; brightwire sales persona allow line | `agent-packs/departments/sales/skills/gmail-client/*`, `departments/sales/pack.yaml` (version), `tenants/example` | (1) Eval fixture: "what did <account> send us this week" → `gmail_search` then `gmail_get_thread`, never `gmail_get_message` on an id it did not list (2) Verified on brightwire with the sales persona; report in the status note | 40 USD, 4 h; premium; R1 |

### 3.4 Phase 4: optional extensions (GW09, decision on the card)

| # | Unit (tests first) | OWNS | Definition of done | Est. |
|---|---|---|---|---|
| GW09 | **Calendar read** in `mcp-gmail` (`gcal_list_events`, `gcal_get_event`, scope guard) + skill section; **Slides** as `gdrive_slides_create` from a JSON deck model ported from `write_slides.py` + `google-slides` skill, only if Casey says yes | `services/mcp/gmail/src/{calendar,server}.ts` + tests, `services/mcp/gdrive/src/slides.ts` + tests, manifests, skills | (1) Tests first against the fakes (2) Calendar: a persona answers "what is on Casey's calendar tomorrow" from an allowlisted mailbox (3) Slides: the legacy `brand-demo.json` example renders to a deck that passes the ported `qa_slides_lint` rules | 150 USD, 16 h; premium; R1 |

### 3.5 Closeout (required)

| # | Unit | OWNS | Definition of done | Est. |
|---|---|---|---|---|
| GW10 | **Runbook, triage, wiki, status note, retro**: `docs/runbooks/spoke-documents.md` §2 rewritten around the Terraform variable and "verified on" dates; a §2a "Gmail" section; triage rows updated (REWRITE → done); product wiki page via `wiki-upkeep`; `docs/status/<date>-google-workspace.md` complete | `docs/runbooks/spoke-documents.md`, `docs/plan/skill-triage-2026-09-20.md`, `docs/status/*` | Runbook steps each carry a date; status note links every PR, digest and fleet pin; retro names what the next Google tenant needs (one line per Casey step) | 30 USD, 4 h; budget; R0 |

## 4. Phase summary (execution lock)

| Phase | Cards | Gate |
|---|---|---|
| 1 | GW00-GW04 | Both servers verified from the canary and brightwire; C24 acceptance recorded |
| 2 | GW05-GW06 | Markdown Docs and Sheets round trips on the canary; new digest pinned fleet-wide |
| 3 | GW07-GW08 | Skills produce real documents on tenant-a; brightwire sales persona reads mail |
| 4 | GW09 | Only on Casey's yes |
| Closeout | GW10 | Runbook, wiki, status note merged |

Order: GW01 first (everything else waits on the apply). GW02 and GW03 in parallel after the apply. GW05 and GW06
can start during phase 1 (pure code and tests) but pin after GW02. GW07 needs GW05 and GW06 on the canary.

## 5. Casey-only steps (names only; commands go on the EPIC card)

1. Accept or amend GW-D1..GW-D8 on the card; name the tenants for `gdrive` and `gmail` beyond tenant-a and
   brightwire.
2. Apply the GW01 Terraform (server GSAs, delegation accounts, grants).
3. Drive folders: create (or pick) one folder per tenant, share it as Editor with the tenant's delegation account
   e-mail from the Terraform output; copy the folder ids and URLs.
4. Secret Manager: `int--gdrive--<slug>--DWD_GSA_EMAIL` and `FOLDER_ALLOWLIST` per tenant (`DWD_SUBJECT` only if a
   named author is wanted, which then also needs the Workspace admin DWD grant for that account's client id);
   `int--gmail--<slug>--{DWD_GSA_EMAIL,MAILBOXES}` for any tenant beyond brightwire; brightwire's existing
   `DWD_GSA_EMAIL` must be replaced with the Terraform-created account if it still names the legacy one.
5. Workspace admin (Gmail only): domain-wide delegation for the `gmail-<slug>@` account's client id with scope
   `gmail.readonly` (and `calendar.readonly` for GW09) in each tenant's Google Workspace.
6. Merge the fleet PRs that touch `mcp.servers` and the spoke values (outside the seat's merge classes).
7. Open the documents the canary run creates and confirm they are what a customer should see.

## 6. Risks

| Risk | Mitigation |
|---|---|
| Enabling a server whose GSA or SecretStore is not ready stalls the whole hub sync (seen 2026-09-23) | GW02/GW03 fleet PRs merge only after Casey confirms the apply; the `enabled: true` flip is its own commit |
| The hub gateway rebuild changes `charts/axle-hub` MCP templates under this plan | Values-only changes here; if a template change becomes necessary, stop and card it |
| Markdown renderer index arithmetic (the legacy skill's hardest part) | Golden request tests per construct before any live call; screenshot acceptance |
| A shared folder gives the delegation account Editor on everything under it | The allowlist bounds reads and writes to that subtree; no destructive tools exist; `GDRIVE_WRITES_ENABLED` is the kill switch |
| Gmail DWD grant done for the wrong client id | `gmail_status` names the account; the README's 401/403 hint text points at the grant |

## 7. Cost

| Phase | Cards | Dev USD | Hours |
|---|---|---|---|
| 1 | GW00-GW04 | 200 | 20 |
| 2 | GW05-GW06 | 280 | 32 |
| 3 | GW07-GW08 | 150 | 16 |
| 4 (optional) | GW09 | 150 | 16 |
| Closeout | GW10 | 30 | 4 |
| **Total without phase 4** | | **660** (cap 990) | 72 |
| **Total with phase 4** | | 810 (cap 1 215) | 88 |

The header's 720 / 1 080 is the recommended approval: phases 1-3 plus closeout with a small contingency for the
first-tenant surprises the legacy notes record (DWD scope mismatches, shared-drive corpora).

## 8. Sources

Internal files are in the header table. Legacy sources to port: `your-org/openclaw-seed`
`skills/shared/google-docs/{SKILL.md,scripts/write_doc.py,references/style-config.json}`,
`skills/shared/google-sheets/{SKILL.md,scripts/gsheet.py}`, `skills/shared/google-drive-client/SKILL.md`,
`skills/shared/google-slides/{scripts/write_slides.py,scripts/qa_slides_lint.py,examples/brand-demo.json}`,
`skills/spoke/gmail-client/{SKILL.md,scripts/gmail.py,scripts/gcal.py}`.
