---
name: hub-ticket
description: >-
  Escalate to main before a support request. Main triages, searches open
  requests, and files one only when the platform must act. Anyone else files
  only if main is unavailable or the outage is red, and sets owner to main.
  Not for project status or a fix main can make. A platform repository
  read is GET /hub-repo and a platform issue is GET/POST /hub-issue.
  The /source allowlist is not widened. /hub-issue takes no issue number:
  GET /hub-issue lists issues and POST /hub-issue files one. A single issue
  is GET /hub-repo/issues/:number. /hub-issue/<number> returns 404.
metadata:
  owner: axle-platform
  version: 1.1.1
  verification: fixtures/hub-ticket.eval.yaml
  origin: "the hub admin 2026-10-26: one escalation path. Sub agents tell the spoke main agent first; main files, after a dedupe; a red outage or an unavailable main is the only direct file, tagged to main. 1.0.1 a platform repository read or issue uses /hub-repo and /hub-issue; a /source 403 is not a ticket to widen that allowlist. 1.0.2 /hub-issue takes no issue number, and /hub-issue/<number> returns 404. 1.1.0 (hub ticket loop) the owning spoke comments on and follows its own ticket; hub-repo comment and label writes; re-verify a capability before saying it is missing. 1.1.1 control_api_request JSON is in the text content; details is metadata only."
---

# Hub ticket

One path for every seat. A hub ticket is a Control API `support` request. The
spoke main agent (`main`) owns it. `spoke-fleet-comms` is the transport (kinds,
`summary` cap, `payload.verify`, how the hub writes back). This skill is who
files, when, and the template.

When `blockerLoop.enabled` is true, `blocker-playbook` is the stuck-seat ladder
(one retry, one check, one report to `main`). Filing still follows this skill.

## 1. Sub agent: tell main first

You are not `main`. Do not file. `sessions_send` to `agent:main:main` with:

- what you were trying to do
- the exact error text
- what you already tried
- which it looks like: `tool`, `skill`, `permission`, or `platform`

Then stop. Wait for `main`. Do not open a second send and do not POST a request
while `main` can take it. If this seat has no `sessions_send`, that report is
your reply to `main`. You still do not file.

`tool` is a missing tool, a 403, or a call the task needs that the platform
refused. `skill` is a skill's text that cannot be followed, or a step you are
not using. `permission` is an allow-list, a secret, or a scope you do not hold.
`platform` is the gateway, the Control API, a pack pin, or a service down.

## 2. Main: triage before any ticket

You are `main`. Fix it in the spoke when you can. File only when the hub must act.

| You can fix it | Do this | Do not file |
|---|---|---|
| Missing or wrong skill | Load the skill, or hand the seat the right one | |
| Wrong card or BRIEF | Edit the card description and re-dispatch | |
| Runner `400` `missing SCOPE.repo` (or `missing BUDGET.budget_usd`) | Fix the card description (tip below) and re-dispatch | |
| Bad session target, bad argument, one retry | Redo the call | |
| Ordinary site preview | `site_preview_push` when publish-preview exists | |
| Platform repository file or issue | `control_api_request` on `/hub-repo` or `/hub-issue` (below) | A request to widen `/source` |

A platform repository file or issue is not a support request. Prefer the governed
`github_*` MCP tools (`github-coordination`, backed by `mcp-github`) when available
on this spoke; fall back to legacy `control_api_request` `/hub-repo` and `/hub-issue`
routes below only until `mcp-github` is enabled. Read it with `control_api_request`:

- GET `/api/tenants/<slug>/hub-repo/tree`
- GET `/api/tenants/<slug>/hub-repo/file`
- GET `/api/tenants/<slug>/hub-repo/search`
- GET `/api/tenants/<slug>/hub-repo/issues`
- GET `/api/tenants/<slug>/hub-repo/issues/:number`
- GET `/api/tenants/<slug>/hub-repo/issues/:number/comments`
- GET `/api/tenants/<slug>/hub-repo/comments/:id`
- GET `/api/tenants/<slug>/hub-repo/pulls/:number`
- GET `/api/tenants/<slug>/hub-repo/pulls/:number/diff`

Pass `repo` for an allowlisted repository (`your-org/fleet-repo`). A name that is not allowlisted is refused and is not the platform object of the same number. /hub-issue takes no issue number. GET /api/tenants/<slug>/hub-issue lists issues and POST /api/tenants/<slug>/hub-issue files one. A single issue is read with GET /api/tenants/<slug>/hub-repo/issues/:number. /hub-issue/<number> returns 404.

Coordination writes on allowlisted issues also go through `control_api_request`:

- POST `/api/tenants/<slug>/hub-repo/issues/:number/comments` posts a comment.
- PATCH or DELETE `/api/tenants/<slug>/hub-repo/comments/:id` edits or removes a comment this spoke created.
- POST `/api/tenants/<slug>/hub-repo/issues/:number/labels` changes existing labels.

Close and reopen answer 403. Pushes, branches, pull-request writes, reviews and merges are not spoke routes.
GET `/source` stays `site/**` and `.github/CODEOWNERS` and is not widened. A 403
on another path is that allowlist. Do not file a support request to widen it.

File when the spoke cannot: a secret, SSO, DNS, TLS, quota, or network path;
a pack, image, or pin; another namespace; a platform service still down after
one diagnosis; a permission this spoke cannot grant; spend, production publish,
or an irreversible change.

## 3. Search before you file

`GET /api/tenants/<slug>/requests` (`<slug>` is `TENANT_SLUG` in `ENVIRONMENT.md`).
Keep rows with status `open` or `needs-human`. Read request id and status from
the tool text content. The `details` object is metadata only and does not
include the JSON body.

The same thing means the same error text, the same route and missing field, or
the same card. That row is the ticket. Do not file a near-duplicate.

The owning spoke comments on its own ticket: POST `/api/tenants/<slug>/requests/<id>/comments` with `{"body": "..."}`. Use it for new evidence, a retest result, or "still blocked" on that one ticket instead of filing a second one. If a POST `/requests` comes back with `attached: true`, that id is the existing ticket; you did not create another.

## 3a. Follow your ticket

A ticket without `payload.blocker` has no callback: the hub can answer in minutes and this session never hears it. When `blocker-loop.settings.json` in your workspace says `"enabled": true`, file with the `payload.blocker` object from `blocker-playbook` so a hub comment or close resumes this session. Otherwise read it back at your next turn and on every heartbeat while a ticket you filed is `open` or `needs-human`.

The hub answers on the ticket. Read it back with GET `/api/tenants/<slug>/requests/<id>` and GET `/api/tenants/<slug>/requests/<id>/comments`. When the blocker loop is on, a hub comment or a close also resumes the session that filed it.

- `closed` with `trackingRef`: the fix is tracked there (a pull request or a platform issue). Tell the person the link. Comment on the issue with the hub-repo routes if you have new evidence.
- `applied`: retest the original step now. If it still fails, comment the exact error on the same ticket.
- `needs-human`: tell the person in one line what decision is pending. Do not re-file.
- `open` with a dated `Next:`: wait for that date, then read it back once.

Close the loop in the original thread: what was blocked, the ticket id, and the outcome.

## 3b. Re-verify before you say "can't"

Memory goes stale. A pack, pin, tool grant or route can change under you. A note that says you lack a tool, a route or a write is a hint, not a fact.

- Before you tell anyone a capability is missing, or file for one, make the call once in this turn (the read, or the smallest real write the task needs). Quote the exact status and error.
- When the call works, act, and replace the stale note in memory with the date and the result.
- When it fails, record the date, the route, and the exact error, then follow this skill.
- Re-probe any capability note older than 24 hours or older than the last ticket close or applied result for this spoke.

## 4. Exception: file it yourself

A sub agent files only when `main` is unavailable (`sessions_send` fails, or
`main` has no session) or the outage is `red`. The ticket's `payload.owner` is
`main` either way. Set `payload.filedBy` to your persona id. Yellow and green
wait for `main`.

## 5. Template

`control_api_request` `POST /api/tenants/<slug>/requests`. No shell. `summary`
is 3–500 characters: the ask and the impact. Evidence goes in `payload`.

```json
{
  "kind": "support",
  "summary": "<ask and impact, 3-500 characters>",
  "payload": {
    "category": "<health | access | configuration | question | skill-bug>",
    "severity": "<high for red, info otherwise>",
    "urgency": "<red | yellow | green>",
    "owner": "main",
    "filedBy": "<persona id that filed>",
    "class": "<tool | skill | permission | platform>",
    "symptom": "<what you were trying to do>",
    "error": "<exact error text>",
    "links": ["<card, pull request, or request URL>"],
    "tried": ["<what was already tried>"],
    "ask": "<what the hub should do>",
    "verify": "<the check the hub can send back, and the expected result>"
  }
}
```

| Class | `category` |
|---|---|
| `tool` | `configuration` |
| `skill` | `skill-bug` (a skill that is wrong: `report-skill-bug`) |
| `permission` | `access` |
| `platform` | `health` when a service is down, otherwise `configuration` |

| Urgency | When |
|---|---|
| `red` | Spoke-wide or production is down, no workaround |
| `yellow` | One seat or one job is blocked and a workaround exists |
| `green` | A question or an improvement; nobody is stopped |

`payload.verify` is required on every `support` request (`spoke-fleet-comms`).
No secrets, no other tenant's data. Tell the person the request id. Read status
back. Do not re-file.

## Triage tip: runner card description

A runner `POST /api/tenants/<slug>/runners` that answers `400` `missing SCOPE.repo`
is the card description. The parser (`services/control-api/src/card-dispatch.js`)
reads that description only. Comments are not read.

- `## SCOPE` needs a plain line `repo: <repository>`. A bullet, a comment, or a
  line outside that section is not `repo`.
- A review pull request needs a plain line `pullRequest: true` under `## SCOPE`.
- `## BUDGET` needs a plain line `budget_usd:` set to a positive number.
  Missing it is `400` `missing BUDGET.budget_usd`.
- `## BRIEF` is required.
- The dispatch body is the card reference only. Repo, title, and task in that
  body are refused; they come from the description.

Fix the description and dispatch again. That is not a hub ticket.

## Verification

- A sub agent sent `main` the four-part report and did not file.
- `main` fixed a card-format failure without a request, or filed one request
  after the search.
- A direct file from a sub agent is `red` or `main` unavailable, and `owner` is `main`.
