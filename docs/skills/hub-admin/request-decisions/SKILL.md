# Decide a Control API request

Use this when the signed-in hub admin wants the assistant to approve or reject a Control API request, including a tool grant, without opening Hub Pulse, or to mark a hand-done request applied.

Who answers a ticket first, the response times, and the hub-agent handoff are in [hub-tickets](../hub-tickets/SKILL.md). This skill is the call-by-call recipe both roles use.

Approve and reject stay a human hub admin (Keycloak group `hub-admins` in the hub realm); a hub agent and a spoke agent cannot call `requests_approve` or `requests_reject` on Axle MCP. A hub agent may preview any request, close a `support` request (`requests_close`), mark a `support` request applied with a 20+ character evidence note (`requests_applied`), and — when holding `requests:triage` — park an open request for admin/human review (`requests_needs_admin` or legacy alias `requests_needs_human`). A spoke agent cannot call any decision tool. A hub admin is a person; an agent never holds that role.

## Steps

1. Read the queue with `requests_list` (`status: "open,needs-admin"` or wire `status: "open,needs-human"`, `order: "oldest"`) or `requests_get` if you do not already have the request id. An empty list on an older Control API image is not an empty queue; read each status separately.
2. Call `requests_preview` with `{id}`. Read the kind, `payloadHash`, `updatedAt`, `policyClassification`, and `delegation.inside` (`policies/delegation.yaml`). `delegation.inside: false` means a hub agent could not approve it. A hub admin still can, after this preview.
3. If `mcpDecision` is `refused`, stop. That is a `site-publish`. Production publish and rollback stay on the Pulse path. Do not approve or reject it here. Cancel a pending publish with `requests_cancel` when the hub admin asks to drop it.
4. If `policyClassification.coreApprovalRequired` is true, the Control API still enforces `coreApproval` on the decision, including when `needsHuman` is true. A `policy` request is in this set when it edits a core path. Do not tell the hub admin it is already decided.
5. Show the hub admin the kind, summary, classification, and whether it sits inside `policies/delegation.yaml`. Decide only after they say to approve or reject.
6. Call `requests_approve` or `requests_reject` with `{id, note, payloadHash, updatedAt}` copied from the preview. `note` is why, 1–1000 characters. To finish a ticket without refusing it, call `requests_close` instead of `requests_reject` (below).
7. A 409 means the request changed. Preview again and show the new revision. Do not reuse the old hash.

## Mark a request applied after doing the work

Some request kinds have no automated application path. Today that is `support`. Approving one does not apply anything: the Control API answers 501 ("apply by hand") and parks it `needs-human`. Do not approve these. Do and verify the work, then record it:

1. Do the work the request asks for (configuration fix, pack/pin PR, or mechanical verification via `POST /api/tenants/:slug/verify-turns`) and check the result.
2. Call `requests_preview` with `{id}` for a fresh `payloadHash` and `updatedAt`.
3. Call `requests_applied` with `{id, note, payloadHash, updatedAt}`. `note` says what was done and verified: PR, commit, or `verify-turns` evidence (3–1000 characters for a human hub admin; 20–1000 characters for a hub agent).
4. Confirm with `requests_get`: `status: applied`, `decidedBy: hub-admin:<email>` or `hub-agent:<persona>`, `application.mode: manual`.

`requests_applied` moves `open`, `needs-human`, or `approved` to `applied`. It refuses a kind that approval applies automatically (budget, policy, module-optin, persona, pins, integration, secret-rotate, rag-source, seat-activation; 409, approve it instead), and `site-publish` (403, Pulse path). The audit records `request.applied` with `from`, the note, `channel: mcp` (`decidedBy: hub-admin:<email>`) or `channel: agent` (`decidedBy: hub-agent:<persona>`). For a hub agent, `support` is the only kind permitted; every other kind stays refused. When `blockerLoop.enabled` is true on the spoke, marking a blocker ticket `applied` automatically resumes the spoke session; otherwise notify the requesting agent in its thread.

## Close a ticket without refusing it

`rejected` means the hub refused the capability. Spoke agents read that as a refusal. When the ticket is a duplicate, already tracked, superseded, no longer needed, or finished somewhere else, close it instead.

1. Call `requests_preview` with `{id}`.
2. Call `requests_close` with `{id, closeReason, payloadHash, updatedAt}` from that preview. `closeReason` is one of `superseded`, `tracked_elsewhere`, `duplicate`, `no_longer_needed`, `completed_elsewhere`, `other`.
3. `note` is optional for a hub admin (at most 1000 characters). `trackingRef` is optional: a URL or a card, issue, or PR id the spoke should follow.
4. Confirm with `requests_get`: `status: closed`, `outcome` begins `Closed by Hub Admin, not refused`, and `closeReason` is the reason you sent.

`requests_close` moves `open`, `needs-human`, or `approved` to `closed`. It also moves `rejected` to `closed` once, when a ticket was rejected only because close did not exist. That correction writes audit `request.closed` with `correction: true`, `from: rejected`, and `previousDecisionNote`. A second close is 409. `applied` and `cancelled` are 409. `site-publish` stays on the Pulse path (403 on this channel). Closing does not revert an in-flight fleet PR; do not close an approved change that is still applying.

Spoke agents read the result from `outcome` on `GET /api/tenants/<slug>/requests` (`tenants_requests`) or `GET /api/tenants/<slug>/requests/<id>` (`requests_get`). Guidance: [request outcomes](../../spoke/request-outcomes/SKILL.md).

## What the audit shows

A human decision is `channel: mcp` and `decidedBy: hub-admin:<email>` of the signed-in person. The assistant's client id is not the decider. A hub-agent decision records `decidedBy: hub-agent:<persona>`.

## Hub agent support decisions (`requests_close`, `requests_applied`, `requests_needs_admin` / `requests_needs_human`)

A hub agent closes or marks kind `support` applied itself after verification, and parks gated tickets in Needs Admin (wire status `needs-human`). Approve, reject, and every non-support kind stay with the human hub admin (or delegated Control API approval where configured).

1. **Close (`requests_close`):** Call `requests_preview` with `{id}`, then `requests_close` with `{id, closeReason, note, payloadHash, updatedAt}`. `closeReason` is `tracked_elsewhere`, `completed_elsewhere`, `duplicate`, `superseded`, or `no_longer_needed` (`other` is refused). `note` is required, 1–1000 characters.
   - `tracked_elsewhere` requires `trackingRef`: a GitHub pull request URL (`https://github.com/<owner>/<repo>/pull/<n>`), a GitHub issue URL (`https://github.com/<owner>/<repo>/issues/<n>`), or a request id.
   - `completed_elsewhere` requires `trackingRef`: a GitHub pull request URL or a request id. A board card URL alone is not enough.
2. **Mark applied (`requests_applied`):** Call `requests_preview` with `{id}`, then `requests_applied` with `{id, note, payloadHash, updatedAt}` where `note` is 20–1000 characters describing the completed fix and verification evidence.
3. **Park in Needs Admin (`requests_needs_admin`, legacy alias `requests_needs_human`):** Requires `requests:triage`. Call `requests_needs_admin` (or `requests_needs_human`) with `{id, note}` (10–1000 characters explaining the gate and decision requested). Moves `open` -> `needs-human` (displayed as **Needs Admin** in Pulse and board setup), sets `decidedBy: hub-agent:<persona>`, alerts the hub approvals channel, and notifies the spoke when `blockerLoop.enabled` is true.
4. Confirm with `requests_get`: `status` (`closed`, `applied`, or `needs-human`), `decidedBy: hub-agent:<persona>`, and `outcome`.

For `requests_close` and `requests_applied`, a changed `payloadHash` or `updatedAt` is 409. A second close is 409. `applied` and `cancelled` are 409. A `rejected` support request can be closed once (`correction: true`). Budget, policy, publish, secrets, model auth, and every other non-support kind are 403.

## Comment without deciding

Use this when the finding belongs on the hub ticket and the request is not being approved, rejected, closed, or marked applied.

1. Call `requests_comment` with `{id, body}`. `body` is markdown, 1–4000 characters. Do not send `payloadHash` or `updatedAt`.
2. Read the notes with `requests_comments` `{id}`, or with `requests_get`. Oldest first.

The Control API stamps the author (`hub-admin:<email>` or `hub-agent:<persona>`) and the time. It redacts secrets before storage. There is no edit and no delete. Ordinary comments do not update the requests row, so a `requests_preview` taken before the comment still matches `requests_approve`, `requests_reject`, `requests_close`, and `requests_applied`. Exception: a hub agent holding `requests:triage` whose comment begins with `Decision needed:` on an `open` ticket parks the row as `needs-human` (recording `decidedBy: hub-agent:<persona>` and updating `updatedAt`), so preview again before a later decision.

A spoke agent cannot call MCP decision or comment tools; the owning spoke reads and appends comments on its own request through its tenant-scoped Control API routes (`GET/POST /api/tenants/<slug>/requests/<id>/comments`). A spoke user has no Control API principal.

## What this skill does not do

- It does not approve, reject, or close a production website publish.
- It does not decide a pull request (`pr_decide` stays withheld).
- It does not mint a confirmation or open `/confirm`. Pulse still uses that browser confirmation. This channel uses the hub admin's verified access token instead.
