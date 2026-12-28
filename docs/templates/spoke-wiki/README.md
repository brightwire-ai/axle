# Spoke wiki — style guide and page map

This directory is the template for a tenant's **spoke wiki**: the current state of one company
(one Axle spoke), written for the people and agents who work there. It is copied once into the
tenant's content repository (`brightwire-ai/<slug>-content`, directory `wiki/`) by provisioning
(`tools/migrate/provision-spoke.sh` / `docs/runbooks/spoke-wiki.md`) and kept current from then on
by the spoke's own personas (skill `wiki-upkeep` in `agent-packs/spoke-base`). The hub never edits
a spoke wiki and never reads one.

The wiki is not a changelog and not a transcript. It answers "where do we stand?" for the whole
spoke: strategy, customers, marketing, product, operations, people, tools. It is the map; the
detail lives in the tools it points to (CRM records, board cards, Threads channels, documents).

## Rules (the style guide)

1. **State, not history.** Every page describes the present. A page is rewritten in full when it
   changes, never appended. What changed and when goes to `what-changed.md` (dated, one line per
   change, newest first, trimmed to the last 90 days).
2. **Functional and organized.** Short sections with stable headings; bullet lists over prose;
   one topic per page; link to the tool that holds the detail (CRM company, board, channel,
   document) instead of copying it.
3. **No transcripts, no quotes of conversations.** Summarize the decision or fact; name the
   source (`Source: Threads #sales, 2026-09-20`; `Source: CRM opportunity <name>`;
   `Source: Santiago memory 2026-09-20`). Never paste chat, e-mail or meeting text.
4. **No secrets, no credentials, no PII beyond business contacts already in the CRM.** Names,
   roles and company e-mail addresses of business contacts that exist in the CRM are fine;
   personal phone numbers, home addresses, health or financial details of people are not.
   Tokens, passwords, API keys, bucket names, internal identifiers of secrets: never.
5. **Business facts only.** Infrastructure detail (clusters, hosts, shell procedures) belongs to
   the platform documentation, not here. "Tools we use" describes what each tool is for and
   how the spoke uses it, functionally.
6. **Cite sources per page.** Every page ends with a `Sources` section listing where its facts
   come from (persona memory files, channel names, board names, CRM object names, documents).
   A fact without a source is a claim; mark it `(unverified)` or leave it out.
7. **Mark uncertainty.** Use `(needs confirmation)` for facts one person stated once; remove the
   marker when a second source or a human confirms. Do not invent numbers, dates or owners.
8. **Private lanes stay private.** A persona whose memory is marked private (coaching,
   personal advisory) is never a source. Customer-confidential material stays in the customer's
   channel/CRM; the wiki records that the engagement exists, its stage and owner, not its content.
9. **One PR per day, whole pages.** The scribe rewrites the affected pages completely and opens
   one pull request (`wiki/**` only). The reviewer persona approves or requests changes; an
   approved wiki PR is merged and published automatically. Humans may edit any page by PR.
10. **Docusaurus front matter.** Every page starts with `---`, `title:` and `sidebar_position:`
    (the Docs site renders `wiki/` as one sidebar section; the RAG indexer strips front matter).

## Page map

| File | Section | Holds |
|---|---|---|
| `index.md` | Overview & priorities | What the company is, this quarter's priorities, the one-screen status |
| `go-to-market.md` | Go-to-market & sales | Positioning, ICP, offers/SKUs, sales motion and stages, collateral status, pricing posture |
| `customers.md` | Customers & pipeline | Live customers (stage, owner, scope), open pipeline by stage, recent wins/losses, handoff state |
| `marketing.md` | Marketing & brand | Brand identity (locked elements), messaging spine, channels, campaigns in flight, asset pipeline |
| `product.md` | Product & delivery | What we deliver, delivery cadence, active engagements' delivery state, product naming, roadmap themes |
| `projects.md` | Projects & workflow | Work on the boards (spoke project workflow): waiting on a human, active projects against plan, stalled or over budget, runners in flight, completed with cycle time and cost variance, workflow boards, the Friday process line; sourced from the Pulse `projects` dataset and the retro cards |
| `operations.md` | Operations & finance | Entity facts, banking/books posture (no balances), reporting cadence, vendors, policies that govern spend |
| `people.md` | People & decisions | Humans and personas with roles and ownership, decision log (dated, one line each), standing policies |
| `tools.md` | Tools we use | The spoke's modules (Pulse, Threads, Boards, CRM, Chat, Docs, Books) and integrations: what each is for, who owns it, conventions |
| `what-changed.md` | What changed | Dated entries, newest first, one line per change with the page it touched; trimmed to 90 days |

Add a page only when a topic outgrows its section (for example `customers/<name>.md` for a
customer with many workstreams); register it in `index.md` under "Pages".

## How it is published

`wiki/**` in the content repo is synced by the repo's `publish` workflow to the tenant docs bucket
under `documents/wiki/`. The tenant's Docs module renders it (private site, SSO) and the RAG
indexer embeds it, so personas answer "what is our go-to-market strategy?" from the wiki with a
citation. Nothing leaves the tenant: private repository, per-tenant bucket, per-tenant index.
