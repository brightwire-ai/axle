# Read a request outcome

Use this when a spoke agent has filed a Control API request (including kind `support`) and needs to know what the hub did with it.

Poll the request. Do not infer a refusal from the word `rejected` alone, and do not treat `closed` as `rejected`.

## Where to read

| Call | Who |
|---|---|
| `GET /api/tenants/<slug>/requests` (Axle MCP `tenants_requests`) | The spoke's own tenant token (including via the sidecar proxy), or a hub reader with `requests:read` |
| `GET /api/tenants/<slug>/requests/<id>` | The owning spoke's tenant token (via the sidecar Control API proxy) or a hub reader; returns the request row plus `comments` oldest first |
| `GET /api/tenants/<slug>/requests/<id>/comments` / `POST /api/tenants/<slug>/requests/<id>/comments` | The owning spoke's tenant token (via the sidecar Control API proxy) or a hub reader; read hub notes or reply with new evidence (which wakes hub triage) |
| `GET /api/requests/<id>` (Axle MCP `requests_get`) | Direct Control API / hub MCP caller for one request the token is allowed to read |

All request responses include `outcome` on every row. Read `outcome` first. Then read `status`, `closeReason`, `trackingRef`, `decisionNote`, and `comments`.

`GET /api/tenants/<slug>/requests/<id>` and `GET /api/requests/<id>` include `comments`, oldest first. List responses omit comment bodies and carry `commentCount`, `lastCommentAt`, and `lastCommentBy`. A spoke agent can read comments on its own spoke's requests and append follow-up comments; another spoke cannot, and a spoke user has no Control API principal. Comment text is markdown with secrets redacted.

When `blockerLoop.enabled` is true for the spoke, Control API automatically resumes the blocked spoke session on hub comments, `needs-human` transitions, and terminal transitions (`applied`, `closed`, `rejected`), delivering the resolved reply into the idle origin thread.

`requests_close` and `requests_applied` are not in this skill. A hub admin or hub agent decides `support` tickets; a spoke agent cannot call decision endpoints. The outcome sentence is the same whoever closed or applied it.

## What each outcome means

| `status` | `outcome` | What the spoke does |
|---|---|---|
| `open` | Open. The hub has not decided this request. | Wait. Do not re-file. Check `comments` for any hub question and reply via `POST /api/tenants/<slug>/requests/<id>/comments`. |
| `needs-human` | Waiting on a human. Not a refusal. | Wait. Do not re-file. Tell the user the request is waiting on hub-admin review and share `decisionNote`. |
| `approved` | Approved. The change is accepted and is not applied yet. | Wait for `applied`. Do not re-file. |
| `applied` | Applied. The requested work is done. | Re-run the verify check and continue the work that was blocked. |
| `rejected` | Refused by Hub Admin. | The capability was refused. Do not re-file the same request. |
| `cancelled` | Cancelled. The request was withdrawn before it finished. Not a refusal. | Do not re-file unless the work is still needed as a new request. |
| `closed` | Closed by Hub Admin, not refused. Reason: `<closeReason>`. Do not re-file; see trackingRef. | Do not re-file. Follow `trackingRef` when it is set (PR URL, GitHub issue URL, or survivor request id). |

`closeReason` is one of `superseded`, `tracked_elsewhere`, `duplicate`, `no_longer_needed`, `completed_elsewhere`, `other`. It is null unless `status` is `closed`.

`trackingRef` is a PR URL, GitHub issue URL, card URL, or survivor request id when the hub recorded one, and null otherwise. The outcome sentence says `see trackingRef` so the agent reads that field on the same object. When it is null, there is no external link, and the request is still not a refusal.

`decisionNote` is an optional explanation. It is not a second status.

## Closed is not refused

A hub admin or hub agent closes a ticket when it is a duplicate, already tracked on a GitHub issue, card, or pull request, superseded, no longer needed, or completed somewhere else. Spoke agents that only looked at `status` used to see `rejected` for those and treated the capability as refused.

If `outcome` starts with `Closed by Hub Admin, not refused`, stop. Do not open another request for the same ask. Use `trackingRef` as the place the work lives.

If `outcome` is `Refused by Hub Admin`, the hub declined the request. That is the only refusal.
