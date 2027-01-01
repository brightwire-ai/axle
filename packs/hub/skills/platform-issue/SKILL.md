---
name: platform-issue
description: >-
  File, find or update a GitHub issue on the Axle platform repo from a hub
  seat, with control_api_request (no dedicated issue tool, no gh, no token).
  Use when a hub ticket needs a maintainer change (a reproducible product bug,
  a missing capability, a security or policy gap, a feature that needs code),
  or when someone asks you to open an Axle issue. Covers when not to file, the
  duplicate search, the exact request body, the audit line the Control API
  checks, labels, limits, the follow-up comment and every refusal.
metadata:
  owner: hub-admin
  version: 1.1.0
  verification: fixtures/platform-issue.eval.yaml
  origin: "Casey 2026-12-09: a customer hub agent said it could not file an Axle issue; the route was on, the tool and the audit line were unknown. NEW, same text in hub and hub-customer"
---

# Platform issue

You can open, read, search, and update issues on the Axle platform repo. **`control_api_request` is the hub agent route** for every platform-issue operation, using your own Control API token (`repos:read` for reads, `repos:write` for filing and comments). Hub-admin MCP tool names (`repos_issue`, `repos_issues`, `repos_issue_create`, `repos_issue_comment`) belong to human hub-admin and assistant MCP sessions, not hub gateway agent seats — never diagnose a missing admin MCP tool when `control_api_request` and `repo_read`/`repo_search` are available. Do not say you cannot file until you have made the call below and read its error. Filing GitHub issues and posting issue comments are pre-approved and actively encouraged as you see fit without asking permission (keep content secret-free and stay within deployment scope and daily caps).

There is no `repo_issue_create` or `repos_issue` tool in this pack, and you never use `gh`, a personal token or a browser for the platform repo. The Control API calls the platform repo for you. On the platform hub it uses that hub's GitHub App and applies generic `from:hub` (and `affects:hub` when `affects` is `hub`). On a customer hub it forwards the call to the platform hub, applies the neutral public label `src:hub` with a private `issue_caller_links` mapping for this deployment (falling back to legacy `from:<this deployment>` only if link storage is unavailable or a link write fails), and opens a hub support request that links the issue.

## 1. File only for a maintainer change

This is step 4 of the platform escalation ladder (platform doc
`docs/guides/agent-escalation.md`). File when the hub ticket needs a change a
maintainer has to make in the platform repo or the pack repo:

- a reproducible product bug
- a missing capability
- a security or policy gap
- a feature recommendation that needs a code change

Do not file for a configuration or permission mistake, a one-off flake, a
question about customer data, or anything a pin, a setting or a pack bump can
fix. Those stay on the hub ticket. A person asking you to file is enough
reason to file; still search first (step 2).

## 2. Check local evidence, then search or read by number

Before asking a user for a transcript or diagnosing a missing admin MCP tool,
check local support evidence and repository source:

- Local support requests (customer-edge filings record `payload.hubIssue` with
  `number`, `url`, `caller`, and `filedAt`):
  ```
  control_api_request {method: "GET", path: "/api/requests?status=open,needs-human&order=oldest&limit=50"}
  control_api_request {method: "GET", path: "/api/requests/<id>"}
  ```
- Platform or fleet source: `repo_read` / `repo_search`, or
  `control_api_request {method: "GET", path: "/api/repos/axle/file?path=<path>"}`.

Read a known platform issue and its comments by number with `control_api_request`
(bare repo name `axle`, never `owner/axle`):

```
control_api_request {method: "GET", path: "/api/repos/axle/issues/<number>"}
control_api_request {method: "GET", path: "/api/repos/axle/issues/<number>/comments"}
```

Search before you file (read open issues and titles):

```
control_api_request {method: "GET", path: "/api/repos/axle/issues?state=open&per_page=100"}
```

Read the titles. Add `&page=2` while a full page comes back. When an open
issue already covers the fault, do not file a duplicate: add the new evidence
there (step 6) or on the hub ticket, and report that issue's number.

## 3. The request

```
control_api_request {
  method: "POST",
  path: "/api/repos/axle/issues",
  body: {
    title: "<one line, at most 240 characters>",
    body: "<the issue text, section 4>",
    labels: ["bug"],
    audit: "Hub agent (<your agent id>) for <person>"
  }
}
```

- `repo` in the path is the bare name `axle`. Never `owner/axle`.
- `labels` is optional and only from: `bug`, `docs`, `enhancement`,
  `question`. Never send `from:*` or `affects:*` in `labels` (nor `src:hub`):
  the platform applies attribution itself (`from:hub` for `hub`; `src:hub`
  plus a private `issue_caller_links` link for non-hub callers, with legacy
  `from:`/`affects:` fallback only if link storage is unavailable or fails)
  and refuses caller-supplied attribution labels.
- `affects` (optional, top level of the body, not a label) is another
  deployment id when the fault is waiting on that deployment (`affects:hub`
  for `hub`; `src:hub` plus a private `issue_caller_links` link for non-hub
  deployments).

### The audit line

`audit` is checked against an exact pattern. The whole value is:

```
Hub agent (<your agent id>) for <person>
```

- `<your agent id>` is your seat id (`main`, `engineering`, `reviewer`, or
  your hub seat's id).
- `<person>` is the human you act for: the person who asked, else the hub
  admin from USER.md.
- The line **ends at the person's name**. Nothing after it: no colon, no
  reason, no second sentence, no newline, no `)` inside the name or the
  person. Each part is at most 80 characters.
- Correct: `Hub agent (main) for Jordan Lee`
- Refused: `Hub agent (main) for Jordan Lee: filing the export bug`

Put the reason in the issue body, never in `audit`.

## 4. The issue body

The body is public. The platform redacts secret-shaped text on both hubs, but
you write it clean:

```
Symptom: <what failed, one or two sentences>
Repro: <smallest steps that show it again>
Expected / actual: <one line each>
Attempts: <what was tried, with the exact redacted error>
Versions: <chart, image or pack version when known>
Impact: <who is blocked and what they cannot do>
Hub ticket: <request id or card link, when one exists>
```

Never a secret, token, credential, hostname, tenant slug, person's e-mail or
customer data. Describe the failure, not the tenant.

## 5. After a 201

The response carries `number`, `url` and `labels`. In the same turn:

- Reply with the issue number and URL.
- Put both on the hub ticket.
- When this hub has an Axle Issues board, create its card (`from:<hub>`, the
  issue URL in the description).
- On a customer hub, the platform also opened a hub support request linking the
  issue. Do not open a second one.

## 6. Adding evidence later

```
control_api_request {
  method: "POST",
  path: "/api/repos/axle/issues/<number>/coordination",
  body: {body: "<at most 2000 characters>", audit: "Hub agent (<your agent id>) for <person>"}
}
```

Allowed only on an issue attributed to this deployment, and only when the
platform hub allows this deployment as a comment caller. Attribution requires
`src:hub` plus a private `issue_caller_links` link (`from` or `affects`),
generic `from:hub` or `affects:hub` for `hub`, or legacy
`from:<this deployment>` / `affects:<this deployment>` labels on an unmigrated
issue (`src:hub` alone does not grant access, and link-store failures fail
closed for non-hub attribution). Five comments a day per deployment. You cannot
close, reopen, relabel, assign or edit an issue: a person closes it. When the
comment is refused, put the evidence on the hub ticket instead.

## 7. Errors

| Answer | Meaning | Do |
|---|---|---|
| 403 `hub agent write requires the audit line Hub agent (<name>) for <person>` | `audit` missing or not the exact pattern | Fix `audit` per section 3 and retry once |
| 403 no `repos:write` | Your token predates the scope | Escalate (`hub-escalation`): the token needs a re-mint; do not retry |
| 403 `a closed platform issue is readable only when this caller filed it or is affected by it` | The closed issue is not attributed to this deployment via `src:hub` plus a private `issue_caller_links` link (or `from:hub` / `affects:hub` for `hub`, or legacy `from:<this deployment>` / `affects:<this deployment>` on an unmigrated issue); `src:hub` alone does not grant access (for example, the link or label is missing, altered, or link storage failed closed) | Check local `payload.hubIssue` evidence on `/api/requests` and report the HTTP status and exact error; do not blame a missing admin MCP tool |
| 403 repo outside the issue allowlist | Wrong repo name | Use `axle` |
| 400 bad title, body or labels | Empty or too long, or a label off the list | Fix and retry once |
| 429 or cap message | 10 filings (or 5 comments) per caller per UTC day | Stop; file tomorrow or put it on the hub ticket |
| 502 naming a missing permission | The platform hub's GitHub App lacks it | Escalate to the human hub admin; a GitHub org owner accepts it |
| Other 4xx or 5xx | Platform fault | Report the status and exact error; one retry at most |

Report a failure with the HTTP status and the exact error text. Never fall back
to `gh`, a personal token or a browser.
