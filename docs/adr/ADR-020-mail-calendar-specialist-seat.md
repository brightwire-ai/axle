# ADR-020: Dedicated Mail and Calendar specialist seat (proposed reversal of ADR-009 Decision 8 / SS-D5 and narrowing of SS-R9)

- **Status:** Proposed, kept as a bounded trial (owner decision 2026-12-25, #2758). Not accepted. Final decision waits for the paired measurement and the planted-mail check. First proposed 2026-12-10; acceptance requires a Core Owner decision, because it would reverse recorded decision `SS-D5` / `ADR-009` Decision 8 and narrow `SS-R9`. Both stand as written meanwhile.
  - **Amended 2026-12-14 (#2180):** decision 4. On an `exclusive-write` claim, `sidecar.stripExclusiveTools` keeps a pack persona's granted shared reads (PRD D1/F3).
  - **Amended 2026-12-25 (#2758):** the schema-token argument is withdrawn; the trial scope (decision 6) and the rollback (decision 7) are added. `SS-R9` and the proposed narrowing in decision 2 are not changed. This amendment records the trial scope; the registry does not enforce it yet.
  - **Not in force (stale pack text):** Shipped pack text under `packs/spoke-base/` (the `runtime-specialists` skill, its `outlook` and `gmail` templates, and the pack changelog) cites `ADR-020` and an `ADR-020 / SS-R9` trust boundary as if this ADR were in force. That text is stale. It does not put this ADR or the draft exception of decision 2 in force, and it does not enable the mail seat on any spoke. This ADR applies only inside the recorded trial scope of decision 6; everywhere else `ADR-009` Decision 8 and `SS-R9` stand as written. The pack text is corrected in a separate follow-up change.
- **Changes:**
  1. Reverses [`ADR-009`](ADR-009-gateway-agent-shape.md) Decision 8 and [`gateway-templates-prd.md`](../prd/gateway-templates-prd.md) `SS-D5` (*"A system such as mail, CRM, files or books is a tool surface on the seats that own the work, not a seat. One low-privilege reader seat takes mail from outside the tenant"*) specifically for **interactive Mail & Calendar seats**.
  2. Narrows [`gateway-templates-prd.md`](../prd/gateway-templates-prd.md) `SS-R9` (*"The raw body of an outside message never enters the transcript of a seat with a write tool"*) to permit **unsent draft-only** tools on the interactive Mail & Calendar seat, while keeping the raw-body ban intact for every seat that can send mail, move money, write CRM/Books/Drive/SharePoint, or publish.
- **Companions:** [`specialist-cohort-architecture-prd.md`](../prd/specialist-cohort-architecture-prd.md) (Cohort Engine PRD v0.2), [`gmail-delete-draft-prd.md`](../prd/gmail-delete-draft-prd.md), [`specialist-scaling-plan.md`](../plan/specialist-scaling-plan.md) (`SS30`, `SS50`–`SS56`, `SS60`–`SS62`), [`ADR-014`](ADR-014-google-workspace-spoke-baseline.md), [`ADR-017`](ADR-017-tenant-a-is-the-feature-testbed.md).

---

## Context

On 2026-12-04, `ADR-009` Decision 8 (`SS-D5`) rejected *"one seat per integration, such as a mail agent or a CRM agent"* on two grounds: (1) an extra hop and a second context for every read, and (2) *"the seat that owns the work knows what to look for."* It admitted only one mail seat: a read-only `mail-reader` (`SS60`–`SS62`) to isolate untrusted external mail before passing an extract to write-capable seats (`SS-R9`).

In practice, interactive enterprise email + scheduling work exposes three tensions with keeping mail tools directly on `main` and functional seats (`sales`, `accounting`, `website`):

1. **Email is cross-functional, high-craft, and untrusted-input-heavy:** Every user and workflow touches email and calendar availability (thread search, signature hygiene, RFC 5322 reply threading, draft revision). Putting `mcp-gmail` (10 tools) or `mcp-outlook` (19 tools) plus mail doctrine onto `main` and functional seats duplicates tool schemas and conflicting prompt rules across seats that hold unrelated high-impact write tools (`gdrive/*` 40 tools, `planka/*`, `akaunting/*`, `crm/*`, `site`).
2. **Draft-only mail cannot trigger external side effects without human click-send:** Under `mcp-gmail` (`services/mcp/gmail/tools.yaml`) and a draft-restricted `mcp-outlook` profile, creating or updating an unsent draft cannot transmit externally. Requiring a two-seat hop (`mail-reader` → `main` → separate drafter) for every interactive *"summarize Alice's email and draft a reply"* request creates more hops than one unified, draft-only Mail & Calendar seat.
3. **Google Drive / SharePoint must NOT be bundled with Mail:** `mcp-gdrive` exposes **40 tools** (26 write/share tools) on a separate membership-only GSA (`ADR-014`). Combining Gmail + Drive into a single "Google Workspace specialist" would recreate an overloaded 50+ tool generalist and expose 26 Drive write/share tools to raw external email bodies. By contrast, Mail + Calendar share the same per-person mailbox identity (`sub: mailbox` on DWD / per-user Graph mailbox), high workflow co-occurrence (*"check Thursday availability and draft a reply"*), and a lean 10–14 tool surface.

---

## Answering ADR-009 Decision 8's objection (Scenario 1 trade-off analysis)

`ADR-009` Decision 8 rejected a mail seat because of *"an extra hop and a second context for every read."* Consider **Scenario 1**: *"Find Alice's email about the Q3 contract, check if I'm free Thursday afternoon, see what stage her deal is in, and draft a reply proposing two times."*

| Dimension | Option A: Under `SS-D5` (`main` / `sales` holds mail tools directly) | Option B: Proposed `ADR-020` (1-hop parallel fan-out: `main → mail` + `main → sales`) |
|---|---|---|
| **Hops & latency on a mail-touching turn** | 1 hop (`main → sales` if `sales` holds mail, or `main` handles mail directly + 1 hop to `sales`). Saves ~1 synthesis turn (~2–5 s wall-clock). | 2 **parallel** 1-hop sends from `main` (`main → mail`, `main → sales`; never 2-hop `sales → mail`). Adds ~1 synthesis turn (~2–5 s) on mail-touching turns. |
| **Token cost on mail-touching turns** | Loads mail + CRM + `main` schemas together; raw email bodies enter `main` or `sales` transcript and stay in history until compaction. | Adds ~1.5K–2.5K tokens for handoff packet + summary return; raw email bodies stay isolated inside `mail`'s request session and never bloat `main` or `sales` history. |
| **Token cost on NON-mail turns** (withdrawn 2026-12-25; see the note below the table) | Every turn on `main` (and every seat given mail tools) pays ~5K–10K uncached prompt tokens for 10–19 mail/calendar tool schemas + mail doctrine (`context-management-prd.md`: ~500 tokens/tool schema). | **0 mail/calendar schema tokens** on `main` and `sales` on all non-mail turns. Net token-positive whenever fewer than ~60% of `main` turns require mail. |
| **Prompt-injection containment (`SS-R9`)** | Putting mail read tools on `sales` (which writes CRM) or `main` (which holds Drive/Planka/delegation) directly violates `SS-R9` whenever raw outside email enters a write-capable seat. | Raw outside email stays strictly inside the draft-only `mail` seat (zero send, zero cancel, zero Drive/SharePoint/CRM/Books writes). |
| **Per-person `actorPassthrough` (1-hop limit)** | Works on `main` and 1-hop `sales`. | Works via 1-hop parallel fan-out (`main → mail` and `main → sales`). Does **not** depend on 2-hop passthrough (`plugins/litellm-end-user/dist/passthrough.js:320-322`). |

**Withdrawn 2026-12-25 (#2758):** the "Token cost on NON-mail turns" row above, and the schema-count half of condition 2 in decision 1 below. On the pinned runtime, deferred MCP tool schemas add no input tokens, so schema count is not a reason for a seat. The trust argument (the `SS-R9` containment row) stands.

**Pre-acceptance empirical check (required before the final decision):** Before enabling by default beyond canary, run 10 paired Scenario 1 prompts on the testbed comparing `Option A` vs. `Option B` and record measured median wall-clock latency and total input+output tokens in `docs/status/`. Under the owner decision of 2026-12-25 (#2758) this paired measurement is no longer optional: the final decision waits for it and for the planted-mail check.

---

## Decision (proposed)

### 1. Tight seat-promotion criterion (replaces blanket ban in ADR-009 D8 / SS-D5)
An integration remains a tool surface on functional seats **by default** (`SS-D5` stays the baseline for single-seat systems). A dedicated integration-owning specialist seat is admitted **only when BOTH conditions hold**:
1. **Trust-boundary containment:** The integration ingests untrusted external input (e.g., external email or calendar invites) OR carries domain-specific write/draft craft that must stay isolated from unrelated high-impact write tools (Drive/SharePoint sharing, CRM/ledger writes, payments, publishing); **AND**
2. **Multi-seat reuse:** Multiple users and functional workflows require it such that granting its schemas and domain rules to `main` and functional seats would duplicate ≥ 10 tool schemas and conflicting doctrine across transcripts. *Withdrawn 2026-12-25 (#2758): the count of duplicated tool schemas. On the pinned runtime, deferred MCP tool schemas add no input tokens, so schema count is not a reason for a seat. The rest of this condition, and condition 1, stand as proposed.*

Interactive **Mail & Calendar** satisfies both criteria. Passive document stores (`gdrive` 40 tools, `sharepoint`) are **not** bundled into the Mail & Calendar seat.

### 2. Targeted narrowing of `SS-R9` (interactive draft-only exception)
Amend `SS-R9` from *"The raw body of an outside message never enters the transcript of a seat with a write tool"* to:
- **External-effect ban preserved:** The raw body of an outside message never enters the transcript of a seat that can **send email, cancel external invites, move money, write CRM/Books/Drive/SharePoint, or publish externally**.
- **Unsent draft-only exception:** An interactive Mail & Calendar specialist MAY hold **unsent draft-only** tools (`gmail_create_draft`, `gmail_update_draft`, opt-in `gmail_delete_draft`; `outlook_create_draft`, `outlook_update_draft`) alongside read-only mail and calendar tools, because unsent drafts cannot transmit externally without human review and explicit click-send in the mail client.
- **Autonomous inbound mail unchanged:** Autonomous inbound `email-turn` webhooks (`spoke-email-channel.md`, `specialist-scaling-plan.md` `SS60`–`SS62`) continue to route through a strictly read-only `mail-reader` seat with zero write tools.

`SS-R9` remains as written until rows 9 and 10 of section 10.2 of [the topology note](../design/specialist-cohort-topology-and-eval.md) are decided (owner decision 2026-12-25, #2758). The narrowing above is proposed, not in force. The trial seat's unsent drafts are covered only inside the trial scope of decision 6.

### 3. Granular primitives, provider-specific templates, and explicit Outlook deny list
- **Primitives in `DATA_DOMAINS` (Cohort Engine PRD `F1`):** Register `gmail` (Gmail read/draft tools), `gcal` (Calendar read tools), and `outlook` (Outlook Mail & Calendar tools) as distinct logical domains so spokes can separate Calendar later with zero core refactoring.
- **Google Workspace template (`gmail`, or cloud-neutral `mail`):** Grants `dataAccess: ["workspace", "gmail", "gcal"]` (10 tools: 6 Gmail read, 2 Calendar read, 2 Gmail draft write; optional admin-approved `gmail_delete_draft` per `docs/prd/gmail-delete-draft-prd.md`). Zero `gdrive` tools; zero send tools (`tenant-mail-prd.md` D-E unchanged).
- **Microsoft 365 template (`outlook`, or cloud-neutral `mail`):** Because `services/mcp/outlook/tools.yaml` includes `outlook_send_mail` (write), `outlook_create_event` (write), `outlook_update_event` (write), `outlook_cancel_event` (destructive), and `outlook_save_attachment_to_sharepoint` (write), the M365 Mail & Calendar template MUST explicitly **deny** all five of those tools by default:
  - **Allowed (14 tools — read + draft-only parity with Gmail):** `outlook_whoami`, `outlook_resolve_user`, `outlook_list_calendars`, `outlook_calendar_view`, `outlook_get_event`, `outlook_get_schedule`, `outlook_list_mailboxes`, `outlook_list_messages`, `outlook_get_message`, `outlook_search_messages`, `outlook_list_attachments`, `outlook_get_attachment`, `outlook_create_draft`, `outlook_update_draft`.
  - **Explicitly denied in template & projector:** `outlook_send_mail`, `outlook_cancel_event`, `outlook_save_attachment_to_sharepoint`, `outlook_create_event`, `outlook_update_event`. (Any future opt-in for calendar writes or send requires a separate admin approval gate and explicit `SS-R9` review.)

### 4. Finer-grained exclusivity & `mailCrmIngest` coexistence
To avoid contradicting Cohort Engine `F3`/`F5` (`charts/axle-spoke/templates/configmaps.yaml:608-611` grants `mailCrmIngest` **both** mail read tools and CRM read/write tools):
- **`gmail` and `outlook` mail domains use `exclusivity: "exclusive-write"` (shared read, exclusive draft/write)** at the platform layer, while `sidecar.stripExclusiveTools` strips interactive mail and calendar tools from `main` and from non-owner interactive seats. Amended 2026-12-14 (#2180): on an `exclusive-write` claim, a pack persona keeps the shared reads its pack grants (PRD D1/F3). The grant is `<server>__*`, `<server>/*`, or one of that server's read tools, including an allow entry a previous reconcile removed. The strip denies that persona the owner client and the write, delete, and denied tools, and leaves the granted read allow in place. A pack persona with no such grant, and every `exclusive-all` claim, stays fully stripped. An owner-scoped client (`<server>-<owner>__*`) and a bare `*` allow are not a read grant.
- **`mailCrmIngest` ownership:** In Phase 1, `mailCrmIngest` remains on its declared cron agent (`mailCrmIngest.agent`, e.g., `main` or `sales` when `sales` owns `crm` writes) using its read-only mail tool allowlist without violating `exclusive-write`. As a follow-on cleanup (preserving full `SS-R9` separation on autonomous ingest), `mailCrmIngest` can split into a two-step extract (read-only mail reader writes sanitized thread extract → `sales` applies CRM updates).

### 5. Routing, identity, and rollout gates
- **1-hop interactive routing:** All user-driven mail work routes `user → main → mail` (1 hop), preserving P10 `a3` `actorPassthrough`. Multi-domain requests fan out from `main` in parallel (`main → mail` + `main → sales`) rather than chaining `sales → mail`.
- **Multi-user spoke readiness gate:** Spokes serving multiple people with personal mailboxes MUST NOT enable interactive Mail & Calendar specialists until `specialist-scaling-plan.md` Phase 3 (`SS30`–`SS35` per-request sessions), Phase 4 (`SS40`–`SS43` `dmScope: per-channel-peer` + isolation gate), and Phase 5 (`SS50`–`SS56` cross-cloud actor identity + per-person `actorAcl` in `mcp-outlook` and `mcp-gmail`, 7-day report mode first) are active on that spoke. Single-owner, shared-team-inbox, and testbed spokes may validate immediately once the Cohort Engine lands. While the trial of decision 6 runs, that last sentence is limited to the spokes decision 6 names.
- **Cross-cloud verification (`ADR-017`):**
  1. Primary M365 feature testbed validates the Outlook Mail & Calendar seat (with the explicit 5-tool deny list) atop the Cohort Engine.
  2. Google Workspace canary spoke validates the Gmail Mail & Calendar seat (and `gmail-attachment.ts` `x-axle-turn` forwarding).

### 6. Trial scope (owner decision 2026-12-25, #2758)
- **Scope:** The trial covers the testbed plus the canary spoke that already ran the seat (#2178), subject to that spoke's hub admin confirming that it is single-owner or shared-inbox.
- **No further spoke:** No additional spoke enables the mail seat until the registry enforces this scope. That enforcement is not built; until it lands this limit is a recorded rule, kept by each hub admin.
- **Unsent drafts:** The unsent draft-only exception of decision 2 applies on the trial seat strictly inside this recorded trial, and nowhere else.
- **End of the trial:** The owner decides after the paired measurement (the pre-acceptance check above) and the planted-mail check. Until then this ADR is not accepted.

### 7. Rollback if the seat is rejected
If the owner rejects the seat, this is unwound:
1. Retire the `outlook` and `gmail` runtime seats in the registry.
2. Remove or disable the two templates under `packs/spoke-base/skills/runtime-specialists/templates/outlook/` and `packs/spoke-base/skills/runtime-specialists/templates/gmail/`.
3. Restore mail tools to the owning seat as a draft-only profile, only if the owner chooses that end state. Creating or updating a draft is a write tool under `SS-R9`. So while `SS-R9` remains as written, that profile is allowed only on a seat that does not receive raw outside mail: raw outside mail stays with the read-only reader seat (`ADR-009` Decision 8), and the owning seat drafts from the extract. The one other route is an `SS-R9` amendment that permits it, approved separately by the owner. This rollback does not carry the trial's draft exception of decision 6 over to the owning seat.
4. Keep the Outlook deny list of decision 3 wherever mail drafts remain.

---

## Consequences

- **Positive:** Removes 10–14 mail/calendar tool schemas, mail doctrine, and raw external email bodies from `main` and functional seats (`sales`, `accounting`, `website`) while preserving a single-hop interactive experience for read + calendar lookup + draft reply. Gives identical containment across Gmail and Outlook. (The schema removal is not a token saving; that argument was withdrawn on 2026-12-25. The containment benefit stands.)
- **Redirect for entitled non-owners:** When both `sidecar.stripExclusiveTools` and `policy.specialistRedirects` are enabled, an entitled non-owner pack persona or runtime seat keeps claimed draft-write tools on its tool list so `policy-engine` `before_tool_call` blocks the call with a redirect naming the owning seat. When `policy.specialistRedirects` is off (default), those write tools stay denied (fail-closed). Delete tools, the Outlook deny list, the owner client, personas without a read grant, and `main` always stay stripped. `governed-gateway` specialist enforcement remains the HTTP 403 backstop if executed.
- **Negative / trade-offs:** Adds 1 seat against `maxPersonas` (default 8, `lite` 4) on spokes that opt in, and adds ~1 synthesis turn (~2–5 s) on mail-touching requests. Requires explicit Core Owner approval for the `SS-D5` reversal and `SS-R9` narrowing.

## Open question for Core Owner

- **Canonical seat ID:** Should the default template use a cloud-neutral seat ID (`mail`) across both Google Workspace and M365 spokes, or provider-specific IDs (`gmail` / `outlook`)?
