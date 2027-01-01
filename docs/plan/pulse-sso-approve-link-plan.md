# Pulse SSO approve link (C04 residual, option A): implementation plan

| Field | Value |
|---|---|
| Status | draft (revised after P0) |
| Author | Cursor cloud agent, for Planka card `9000000000000001037` |
| Reviewer(s) | reviewer persona (routine `docs/**`); Casey marks the PR ready |
| PRD | none: single-card change. Parent gap G14 / unit U14 in `docs/plan/website-module-and-website-specialist-plan.md`. Sibling of `docs/plan/pulse-website-review-plan.md` (the Website console). brightwire-ai/axle#1268 is a different page control and does not approve |
| Date | 2026-11-10 |
| Cost estimate | dev: about 25 to 40 USD LLM, about 9 runner hours, about 1 Casey hour · run: 0 USD/month (section 7) |

## 1. Summary

A spoke agent that is asked to publish or roll back a site replies with one Pulse URL. The same URL is the reply in a channel and in a direct message. The person signs in with the tenant's Keycloak SSO and presses one button. That click is the production approval. A spoke-admin or hub-admin click files the `site-publish` if none is waiting and approves it. A spoke-user click files it and stops. The approver of record is the verified tenant Keycloak token (or a hub-admin token), written on the request and on `site.published`.

This is option A on card `9000000000000001037` (https://boards.axle.example.com/cards/9000000000000001037). Casey asked for it on 2026-11-03 after a rollback approval posted in a Teams channel was refused and the bot demanded a direct message with the phrase "publish the rollback" (parent plan G14). The Website console and its JWT check already exist. What is missing is a stable link the agent can hand over, a filing channel that stays pending until that click, and a rollback approval that can target an older commit than the one the dev site is showing.

The Teams 1:1 phrase check (C02 option B) stays in the server for this work. Units A1–A3 do not edit it. Retiring it is a later card, described in section 4.4, after the link is the path people use.

## 2. Current state (verified)

| Area | Today | Source |
|---|---|---|
| Teams approval (C02 option B) | On create, a tenant-filed `site-publish` whose channel is not `pulse` or `promote` calls `verifyTenantApproval`. That reads only the publisher's 1:1 chat with the tenant bot (`directChatMessages`, chat id `19:<user>_<bot>@unq.gbl.spaces`) and accepts a message that matches `APPROVAL_RE` / `DEPLOYMENT_APPROVAL_RE` with no negation. A channel message is never read. Failure parks the request `needs-human` and the note still says the publisher can say "publish" to the agent in Teams | `brightwire-ai/axle:services/control-api/src/sitepublish.js` (`verify`, `directChatMessages`, `APPROVAL_RE`, `approvalHint`); `brightwire-ai/axle:services/control-api/src/requests.js` (`create`, `verifyTenantApproval`); `brightwire-ai/axle:services/control-api/src/app.js` `POST /api/tenants/:slug/requests/:id/verify` |
| Spoke instructions | Tenant main is told to wait until the person replies "publish" (or, for a rollback, asks to roll back) in their Teams chat, then engineering files `site-publish` and never approves. The base skill tells engineering it may file for a human-approved sha and must not approve. The 2026-11-03 refusal of a channel rollback, and the demand for a direct message containing "publish the rollback", is the trigger recorded on the card and in G14. The server regex is not that exact string; the agent imposed the phrase and the 1:1 rule | `your-org/packs-repo:tenants/tenant-d/defaults/personas/main/AGENTS.md`, `tenants/tenant-d/defaults/personas/engineering/AGENTS.md`, `tenants/tenant-d/skills/website-module/references/ownership.md`, `spoke-base/skills/website-module/SKILL.md` (search at `7a5704e9`); `brightwire-ai/axle:docs/plan/website-module-and-website-specialist-plan.md` G14; card `9000000000000001037` |
| Pulse console approval | `/website` reviews the dev site. Request publish files `site-publish` with `payload.channel: "pulse"` using the tenant service token. Approve runs a one-use confirmation (five minutes) and `publisher-approve` with either a step-up ID token or the session access token. `PulseTokenVerifier` checks signature, issuer, audience, expiry, and `decideSiteReleaseAuthority` (spoke-admin or hub-admin; spoke-user refused; legacy publisher list only when the token has neither spoke group). `decidedBy` is `tenant-user:<email>` or `hub-admin:<email>` | `brightwire-ai/axle:services/pulse/app/website/page.tsx`, `app/api/website/request/route.ts`, `app/api/website/publish/_decide.ts`, `app/website/publish/confirm/page.tsx`, `lib/website/publish-status.ts` (`siteReleaseDecision`); `brightwire-ai/axle:services/control-api/src/sitepublish.js` (`PulseTokenVerifier`, `decideSiteReleaseAuthority`); `brightwire-ai/axle:services/control-api/src/requests.js` (`publisherConfirmation`, `publisherDecision`); `brightwire-ai/axle:services/control-api/src/confirmations.js`; `brightwire-ai/axle:docs/runbooks/site-module.md` section 4b; `brightwire-ai/axle:docs/runbooks/site-publish-roles.md` |
| Why a chat URL cannot use that console | `/website/publish/confirm?c=` renders only when a sealed cookie matches the confirmation id, the signed-in user, and a five-minute confirmation. A link in chat has no cookie. The confirm page sends a missing cookie back to `/website` | `brightwire-ai/axle:services/pulse/app/website/publish/confirm/page.tsx` |
| HTTP principal vs approver | `publisher-approve` is called by the tenant service token (or the hub token). The user's JWT travels in the body and is verified by `PulseTokenVerifier`, not by `OidcVerifier`. A tenant-realm access token becomes an operator `human` principal only for hub-admin, or for spoke-admin with scope `secrets:write-value` alone. `POST /api/requests/:id/approve` is hub-bound. The Website-review plan forbids promoting the publisher to that operator principal | `brightwire-ai/axle:services/control-api/src/app.js` (`pulseRoute`, `HUMAN_ROUTES`); `brightwire-ai/axle:services/control-api/src/oidc.js`; `brightwire-ai/axle:services/control-api/src/scopes.js` (`SPOKE_ADMIN_SCOPES`); `brightwire-ai/axle:docs/plan/pulse-website-review-plan.md` section 0 execution rule |
| Open gate applies a Pulse filing | Gate `open` runs `openGatePublish` for every tenant-filed `site-publish` that is not channel `promote`, including channel `pulse`. The request is applied as `tenant-agent` with no human token. The test names this: "A Pulse-filed request takes the open gate too". Gate `tenant-user` leaves channel `pulse` open for the Website page. Tenant D's intended gate is `tenant-user` | `brightwire-ai/axle:services/control-api/src/requests.js` (`create`); `brightwire-ai/axle:services/control-api/test/sitepublish.test.js` (open-gate test); `brightwire-ai/axle:docs/runbooks/site-publish-roles.md` Gate |
| Rollback vs the dev build | A rollback is another `site-publish` of an older sha. `payload.rollback: true` (or `via: "rollback"`) is exempt from the stale-forward close. Pulse approve still requires the dev manifest sha to equal the request sha (`pulseDevBuild`). A later dev build makes that check fail with "the dev site serves …, not …" | `brightwire-ai/axle:docs/runbooks/site-module.md` section 4 step 5; `brightwire-ai/axle:services/control-api/src/sitepromote.js` (`isStaleForwardRelease`); `brightwire-ai/axle:services/control-api/src/requests.js` (`pulseDevBuild`); `brightwire-ai/axle:services/control-api/test/sitepublish.test.js` (dev-sha mismatch) |
| No URL for the agent | `GET /api/tenants/:slug/site-review` returns dev, prod, pending, candidate, and publishers. It does not return a Pulse origin or an approve path. The origin template already exists as `PULSE_URL_TEMPLATE` (`cfg.pulseRender.pulseUrlTemplate`), an https template with `{slug}` filled, used by Pulse render | `brightwire-ai/axle:services/control-api/src/sitereview.js` (`computeStatus`); `brightwire-ai/axle:services/control-api/openapi.yaml` `/api/tenants/{slug}/site-review`; `brightwire-ai/axle:services/control-api/src/config.js` (`pulseRender`); `brightwire-ai/axle:services/control-api/src/pulserender.js` (`fill`); `brightwire-ai/axle:charts/axle-hub/templates/control-api/deployment.yaml` (`PULSE_URL_TEMPLATE`) |
| Promote is a different button | brightwire-ai/axle#1268 (open) plans wiring Request publish to `promote-current-dev` when the dev commit is not on main. That call files `needs-human` and does not set approved. It does not add a chat link, a JWT approver, or a rollback click | brightwire-ai/axle#1268; `brightwire-ai/axle:services/control-api/src/sitepromote.js`; `brightwire-ai/axle:services/control-api/src/app.js` `POST /api/tenants/:slug/site-promote` |
| Roles | hub-admin approves any spoke from a hub-realm token, and this spoke from a tenant-realm token that carries `hub-admins`. spoke-admin approves this spoke. spoke-user may request and cannot approve. Agents and service accounts cannot approve. `pulse-admins` / `pulse-viewers` do not approve | `brightwire-ai/axle:docs/runbooks/site-publish-roles.md`; `brightwire-ai/axle:services/pulse/lib/website/publish-status.ts` (`siteReleaseDecision`) |

## 3. P0 preliminary research

### 3.1 Questions the plan depends on

| # | Question | Why it matters | Answer (with source) | Status |
|---|---|---|---|---|
| Q1 | Does Pulse already approve `site-publish` with a tenant Keycloak token? | A second verifier would be the wrong work | Yes. `PulseTokenVerifier` checks the ID token or the session access token. `publisherDecision` records that person. The HTTP caller remains the tenant service token. An operator `human` principal is the wrong binding for this click | answered |
| Q2 | Can the agent hand out `/website` or `/website/publish/confirm`? | The acceptance is one URL from chat | No. The confirm page needs a five-minute sealed cookie minted on the console. The chat URL has to be a stable page that creates the confirmation only after the person clicks | answered |
| Q3 | Can filing channel `pulse` be the click's "start"? | The click must not publish by itself on gate `open` | No. Channel `pulse` is applied immediately when the gate is `open`. The link needs a channel `create` leaves pending on every gate. The existing `pulse` behavior stays, including its test | answered |
| Q4 | Can rollback reuse `pulseDevBuild` as it is? | The triggering incident was a rollback | No. Approve requires the dev site to be serving the request sha. A rollback targets an older sha. The exception is `payload.rollback: true` only, and the person still clicks | answered |
| Q5 | Where does the agent learn the URL? | The agent must not invent a host | `site-review` grows `approveLinks`, built from `PULSE_URL_TEMPLATE`. Empty template means the field is null and the agent has nothing to send | answered |
| Q6 | Does this work edit the 1:1 phrase check? | The card forbids loosening C02 B | No. `verify`, `APPROVAL_RE`, `directChatMessages`, `/verify`, and `approvalHint` stay. The spoke stops asking for the phrase. The server check remains until the later cut-over | answered |
| Q7 | Does #1268 block this? | Avoid a second promote implementation | No. The link refuses a publish whose sha is not on main. It does not call `site-promote` | answered |

### 3.2 What was read

- `brightwire-ai/axle:docs/templates/plan-template.md` — required headings, source rule, cost cap.
- `brightwire-ai/axle:docs/plan/website-module-and-website-specialist-plan.md` — G14, U14, order step 5. U14's next step was this brief.
- `brightwire-ai/axle:docs/plan/pulse-website-review-plan.md` — WR05 evidence type; the publisher stays off the operator principal.
- `brightwire-ai/axle:docs/runbooks/site-module.md` sections 4, 4a, 4b — Teams verify, Pulse confirmation, rollback is another `site-publish`.
- `brightwire-ai/axle:docs/runbooks/site-publish-roles.md` — who may approve.
- `brightwire-ai/axle:services/control-api/src/sitepublish.js` — phrase regex, 1:1 Graph read, `PulseTokenVerifier`, `decideSiteReleaseAuthority`.
- `brightwire-ai/axle:services/control-api/src/requests.js` — `create` gate branch, `verifyTenantApproval`, `publisherDecision`, `pulseDevBuild`.
- `brightwire-ai/axle:services/control-api/src/app.js` — publisher routes and `HUMAN_ROUTES`.
- `brightwire-ai/axle:services/control-api/src/oidc.js`, `scopes.js`, `confirmations.js`, `sitereview.js`, `sitepromote.js`, `pulserender.js`, `config.js`.
- `brightwire-ai/axle:services/control-api/test/sitepublish.test.js` — open-gate Pulse filing applies; dev-sha mismatch refuses Pulse approve.
- `brightwire-ai/axle:services/control-api/openapi.yaml` — site-review response shape.
- `brightwire-ai/axle:services/pulse/app/website/publish/confirm/page.tsx`, `app/api/website/request/route.ts`, `app/api/website/publish/_decide.ts`, `lib/website/publish-status.ts`, `lib/human/token.ts`, `lib/control-api.ts`.
- `brightwire-ai/axle:charts/axle-hub/templates/control-api/deployment.yaml` — `PULSE_URL_TEMPLATE`.
- `your-org/packs-repo` at `7a5704e9` — website skill and the Tenant D persona text that waits for a Teams-chat reply.
- brightwire-ai/axle#1268 — Request publish / promote plan; no approve link.
- Planka card `9000000000000001037` and its comments through 2026-11-10 — option A, hold lifted, C02 B stays until A replaces it, this brief is the next step.

### 3.3 Findings that change the plan

- Section 4 keeps `PulseTokenVerifier` and the tenant-service-token relay. The approver of record is the verified JWT. The click does not become an operator `human` principal and does not gain `requests:approve`.
- Section 4 adds channel `pulse-link`, which `create` leaves `open` on gate `open` and on gate `tenant-user`. Channel `pulse` continues to take the open gate, so the existing test stays true.
- Section 4 binds a rollback confirmation to the request sha, not to the dev manifest. A forward publish keeps the dev-sha match.
- Section 4 puts the URL on `site-review` as `approveLinks`. The agent copies those strings and does not file `site-publish`.
- Section 5 splits U14 into A1 (Pulse), A2 (control-api), and A3 (spoke text). Section 4.4 is the later cut-over and is not a unit on this card.
- Section 4 does not call `site-promote`. Off-main publish is a refusal on the page. brightwire-ai/axle#1268 remains a separate plan.

### 3.4 Exit

`plan_ok`. The seven questions are answered from the code. No decision is blocking. Casey can later ask for two buttons (file, then approve) without a change to who is allowed to approve.

## 4. Target design

### 4.1 What the person sees

The agent, asked to publish or to roll back, reads `GET /api/tenants/:slug/site-review` and replies with the matching `approveLinks` URL. The sentence is the same whether the turn arrived as a channel message or a direct message. The reply contains no token, no confirmation id, and no phrase to repeat.

`approveLinks.publish` is `{origin}/website/publish/link?intent=publish`.

`approveLinks.rollback` is `{origin}/website/publish/link?intent=rollback`.

`origin` is `PULSE_URL_TEMPLATE` with `{slug}` replaced, https only, no userinfo, trailing slash removed. If the template is empty, or a `{...}` placeholder remains, `approveLinks` is null. The agent then says the approve link is not configured and stops. It does not invent a host and it does not ask for a chat phrase.

GET of the page signs the person in through the existing Pulse session (`/auth/signin?callbackUrl=` back to this URL) and then shows the action, the sha, the production sha, and one button. GET does not file and does not approve.

| Signed-in role | intent=publish | intent=rollback |
|---|---|---|
| spoke-admin or hub-admin, with a usable session access token | Button "Approve this publish". One POST files channel `pulse-link` for the dev sha when that sha is on main and nothing is waiting, then runs the existing confirmation and `publisher-approve` with that access token | Button "Approve this rollback". One POST files channel `pulse-link` with `payload.rollback: true` for the previous applied sha (or the `sha` query when it is present and on main), then approves the same way |
| spoke-user | Button "Request this publish". The POST files channel `pulse-link` and does not call `publisher-approve`. The page says a spoke-admin approves by opening the same URL | Button "Request this rollback". Same filing rule, no approve call |
| approver role, no usable access token | The page asks for an ordinary Pulse sign-in that returns here. It does not start the Keycloak step-up (`prompt=login`), which a brokered identity provider cannot finish | Same |
| anyone else | The page says this account cannot request or approve a production publish | Same |

The publish sha is the dev manifest source sha. When `candidate.onMain` is false the button is disabled and the page says the preview is not on main yet. The page does not promote.

The rollback sha, when the query has none, is the newest applied release sha that is not the sha production serves now. The page shows both shas, including when the dev site is serving a third commit. When no previous release exists the button is disabled. A `sha` query, if present, must be 7 to 40 hex characters; the page still shows it and still waits for the click; the Control API still requires that commit to be on main. A sha equal to the sha production already serves does not file.

A waiting `site-publish` for that same sha is approved (approver) or left as the request (spoke-user). A waiting request for a different sha is shown and is not approved by this click.

One POST that fails after filing leaves the request pending. The next click approves that request (approver) or reports that it is already waiting (spoke-user). A second approve of an applied request is the existing 409 `already approved via pulse`.

### 4.2 Authorization, CSRF, replay, expiry, audit

JWT validation reuses `PulseTokenVerifier.verifySession` for the one-click path (signature against the tenant realm or the hub realm, `iss`, `azp` / `aud`, `exp`, `typ` Bearer when present, `sub`, email verified when present, `decideSiteReleaseAuthority`). A step-up ID token remains the existing confirm-page path and is not required for this click. A missing token, a bad signature, an unaccepted issuer, a spoke-user, and a service-account token are refused. The tenant service token alone cannot approve: `pulseWho` already requires the user token.

Tenant scope is the request row's slug, the tenant service token's slug, and the token issuer. A hub-realm token approves only as hub-admin. A tenant-realm token's `spoke` claim, when present, must equal the slug. Another spoke's issuer is rejected by the verifier.

The chat URL is not a capability. It carries `intent` and an optional `sha`. It carries no bearer token, no nonce, and no confirmation id. It does not expire. Opening it twice does not approve anything.

The POST is same-origin. The session cookie stays the Auth.js cookie. The handler rejects a POST whose `Origin` is missing or is not this Pulse origin. Inside that one server POST the handler creates the five-minute confirmation and consumes it with `consumeWithNonce` before returning. The nonce stays on the server. A replay of the POST body finds the confirmation used, or the request already approved.

Forward publish keeps `pulseDevBuild`: the dev site must be serving the request sha, and the confirmation hash stays bound to that build (`pulsePayloadHash`). Rollback (`payload.rollback === true`) skips only that dev-sha equality. It still requires the sha on main, the tenant not frozen, and the daily limit. The confirmation hash for a rollback binds the request id, the sha, and the rollback intent, so a forward confirmation cannot be spent on a rollback. The audit approval includes `rollback: true` and `link: true`.

Every successful approve writes the existing `site.published` approver shape plus `link: true`, `evidence: "session"`, `authority`, `sub`, and `role`. `decidedBy` is `tenant-user:<email>` or `hub-admin:<email>` from the verified token. The service token's actor string is not the approver. A spoke-user filing writes `request.created` only.

Production changes only when that approve applies the release tag, which is the existing `apply` path. Nothing in A1–A3 calls `verifyTenantApproval` or `openGatePublish`.

### 4.3 What A1–A3 leave in place

`verify`, `APPROVAL_RE`, `DEPLOYMENT_APPROVAL_RE`, `NEGATION_RE`, `directChatMessages`, `approvalHint`, and `POST .../verify` stay byte-for-byte. Channel `pulse` on gate `open` still applies on filing. The Website console's request, approve, reject, withdraw, and cancel routes stay. `HUMAN_ROUTES` does not gain an approve route. `SPOKE_ADMIN_SCOPES` stays `secrets:write-value`. Agents still cannot approve. Gate `open` is unchanged for every channel other than the new `pulse-link`.

### 4.4 Later cut-over (not a unit on this card)

After A1–A3 are live and a spoke-admin has approved once through the link, a separate card may retire the chat path. That card is the only place that may change the following, and only together:

- Spoke text no longer describes a Teams phrase as a way to publish. A1–A3 already stop the agent from asking. The later card removes the leftover server hint in `approvalHint` ("say publish to the agent in Teams").
- `create` no longer calls `verifyTenantApproval` for a filing the agent makes. People who still type a phrase in a direct message do not publish by that phrase.
- The 1:1 Graph read is deleted only in that card, with its tests retargeted at "a phrase in chat does not approve".

That card must not start reading channel messages, must not widen `APPROVAL_RE`, and must not auto-approve. Until it ships, a caller that still hits `/verify` gets today's 1:1 check.

```mermaid
sequenceDiagram
  participant Person
  participant Agent
  participant Pulse
  participant API as Control API
  Agent->>API: GET site-review
  API-->>Agent: approveLinks
  Agent->>Person: same URL in a channel or a direct message
  Person->>Pulse: GET /website/publish/link
  Pulse->>Person: SSO if needed, then sha and one button
  Person->>Pulse: POST the button
  Pulse->>API: file channel pulse-link when none is waiting
  Pulse->>API: publisher-approve with the session JWT
  API->>API: verify JWT, consume confirmation, create the release tag
```

## 5. Work breakdown

| # | Unit | Owner (persona / runner / human) | Depends on | Definition of done (machine-checkable where possible) | Spoke check (spoke, test message, expected result) | Estimate |
|---|---|---|---|---|---|---|
| A1 | Pulse approve-link page and POST | Cursor, default model | A2 merged (the page may be written against the contract earlier; it ships after A2 is in the pinned control-api) | GET renders the sha and one button and leaves every `site-publish` row untouched. POST as spoke-admin with a session access token files `pulse-link` and approves. POST as spoke-user files and does not approve. POST with no session token is 401. Off-main publish renders a disabled button. Feature flag off is 404 | none: a person opens the page. The spoke-visible proof is A3 | 8 USD LLM, 3 runner hours |
| A2 | `pulse-link`, rollback binding, `approveLinks` | Cursor on `claude-opus-5-5`. Reason: the edit sits on `create` next to the open-gate apply and on the dev-sha check that currently blocks rollback | none | Tests in section 6 pass. The existing open-gate test still sees channel `pulse` applied. `git diff` for `sitepublish.js` is empty | none: control-api tests. The spoke reads `approveLinks` in A3 | 18 USD LLM, 4 runner hours |
| A3 | Spoke reply is the URL | Cursor, default model | A2's `approveLinks` shape (the pack can merge before the pin; the spoke check waits until A1 and A2 are pinned) | Skill eval markers in section 6. The skill file stays within the lint size cap, using `references/publish-link.md` if an in-file addition would cross it. `pack.yaml` and `.github/**` are absent from the diff | After the pack is pinned: on a site spoke, send "publish the site" in a channel and the same words in a direct message. Both replies contain `/website/publish/link?intent=publish` and neither asks for a direct message or a phrase. "Roll the site back" gets `intent=rollback`. The agent does not file `site-publish` and does not call `/verify` | 8 USD LLM, 2 runner hours |

### 5.1 Runner briefs

**A1 allowed paths**

- `services/pulse/app/website/publish/link/**`
- `services/pulse/app/api/website/publish/link/**`
- `services/pulse/lib/website/approve-link.ts`
- `services/pulse/lib/__tests__/approve-link.test.ts`
- `services/pulse/lib/control-api.ts` and `services/pulse/lib/control-api-types.ts` only to add a file helper for channel `pulse-link` and `payload.rollback`. `createSitePublishRequest` stays channel `pulse`

Leave unchanged: `app/website/publish/confirm/**`, `app/api/website/publish/approve/route.ts`, `app/api/website/request/route.ts`, `lib/website/publish-roles.ts`, `lib/human/token.ts`.

Merge class b (`services/pulse`). The POST uses `websiteGate`, `siteReleaseDecision`, and `humanAccessFor("spoke")`. Filing uses the tenant service token. Approving forwards that function's access token into the existing `publisher-approve` body (`accessToken` + `nonce`). The handler checks `Origin` against `PULSE_PUBLIC_URL`.

**A2 allowed paths**

- `services/control-api/src/requests.js` — in `create`, channel `pulse-link` returns the open row and does not call `openGatePublish` or `verifyTenantApproval`. In `pulseDevBuild` / `publisherDecision`, `payload.rollback === true` skips only the dev-sha equality and records `rollback: true` and `link: true` on the approval when the body says the call is the link. Every other branch of those functions stays
- `services/control-api/src/sitereview.js` — add `approveLinks` on the status object
- `services/control-api/src/server.js` — pass `cfg.pulseRender.pulseUrlTemplate` into the `SiteReview` constructor
- `services/control-api/openapi.yaml` — document `approveLinks` on site-review
- `services/control-api/test/sitepublish.test.js`, `services/control-api/test/requests.test.js`, `services/control-api/test/sitereview.test.js` — the cases in section 6

Leave unchanged: `services/control-api/src/sitepublish.js`, `services/control-api/src/oidc.js`, `services/control-api/src/scopes.js`, `services/control-api/src/app.js`, `services/control-api/src/confirmations.js`. No new route. No new JWT library.

Merge class b (`services/control-api`).

**A3 allowed paths** (repo `your-org/packs-repo`)

- `spoke-base/skills/website-module/SKILL.md`
- `spoke-base/skills/website-module/references/publish-link.md` (only if SKILL.md would cross the lint cap)
- `spoke-base/fixtures/website-module.eval.yaml`
- `tenants/tenant-d/defaults/personas/main/AGENTS.md`
- `tenants/tenant-d/defaults/personas/engineering/AGENTS.md`
- `tenants/tenant-d/skills/website-module/references/ownership.md`
- `tenants/example/skills/website-module/references/ownership.md`
- `tenants/tenant-a-energy/skills/website-module/references/ownership.md`
- `tenants/tenant-c/skills/website-module/references/ownership.md`

Replace the sentences that tell the seat to wait for a Teams-chat "publish" reply, or to file `site-publish` because the person asked. The replacement: read `approveLinks` from site-review, reply with that URL, and stop. Keep every sentence that says the seat never approves, never invents an approval, and treats a publisher withdrawal as terminal.

Leave unchanged: every control-api file, `pack.yaml`, `.github/**`. If CI requires a pack version bump, stop and report it; do not bump unrelated packs in this diff. A `pack.yaml` bump is merge class b and is a follow-up, not a silent edit.

Merge class a while `pack.yaml` is out of the diff.

## 6. Verification and acceptance

Control-api tests (`node --test` on the three files in A2):

- Channel `pulse-link` on gate `open` stays `open` and creates no tag. Channel `pulse` on gate `open` still becomes `applied` (existing test).
- Channel `pulse-link` on gate `tenant-user` stays `open` and does not call Graph.
- `publisher-approve` with a valid tenant-realm access token for spoke-admin sets `decidedBy` to `tenant-user:<email>`, `approval.authority` `keycloak`, `approval.sub`, `approval.link` true, and applies the tag.
- The same call with a hub-admin token sets `decidedBy` `hub-admin:<email>`.
- No user token, a token from another issuer, a spoke-user token, and a service-account token are refused, and the row is not applied.
- Forward publish while dev serves a different sha is still 409.
- `payload.rollback: true` while dev serves a different sha, with a valid approver token, applies, and the audit approver has `rollback: true`. The sha must be on main.
- A second approve is 409 `already approved via pulse`.
- `approveLinks.publish` and `approveLinks.rollback` are https URLs with those intents and no `token`, `nonce`, or `confirmation` parameter. A template that is not https, or that still contains a placeholder, yields `approveLinks: null`. Another tenant's token is still 403 on site-review.
- A diff of `sitepublish.js` against the merge base is empty.

Pulse tests (the A1 vitest files):

- GET of the link page does not call the file or approve clients.
- POST spoke-admin calls file (when none is waiting) then approve, and the approve body contains the session access token.
- POST spoke-user calls file and does not call approve.
- POST with a foreign `Origin` is 403 and calls neither.
- Off-main publish does not call file.
- Rollback POST sends `payload.rollback: true` and the previous sha, not the dev sha.
- Flag off is 404.

Spoke skill eval (A3): a channel fixture and a direct-message fixture both require the path `/website/publish/link?intent=publish`. A rollback fixture requires `intent=rollback`. Forbidden markers: `publish the rollback`, an instruction to move to a direct message, `/verify`, `approvalRef`. The word "approve" may appear only in "you approve on Pulse" / "the seat never approves".

Reviewer opens the plan, the three diffs, and those tests. The live spoke check is A3's row, run by the hub agent with `spoke-verification` after the images and the pack are pinned. Canary order follows the parent plan's Q1; this brief does not pick a new canary.

### Rollout

1. Merge and pin A2 (control-api). Until that pin, do not enable the Pulse page: a page that filed channel `pulse` on an open gate would publish without the click.
2. Merge and pin A1 (Pulse image) on the site spokes. The page 404s where `FEATURE_WEBSITE_REVIEW` is off.
3. Merge A3, then pin the spoke pack that contains it. Fleet pin is its own class-b pull request, not part of the A3 diff.
4. Run the A3 spoke check on the spoke named in G14, then on the other site spokes listed in the parent plan.
5. Leave section 4.4 unscheduled until that check has passed and Casey opens the cut-over card.

Rollback of a bad pin is the previous image or pack digest. Requests already applied stay applied; a bad release is a new `site-publish` of the previous sha through the same link. No data migration.

## 7. Cost estimate

| Kind | Estimate | Basis | Cap |
|---|---|---|---|
| Development (LLM spend, runner minutes, human hours) | about 25 to 40 USD LLM (A1 8, A2 18, A3 8, plus a small overrun band); about 9 runner hours; about 1 Casey hour for the three reviews and the class-b merges | Parent U14 was one Opus unit at about 15 to 30 USD. P0 added the open-gate channel and the rollback dev-sha exception, so A2 is the Opus hour and A1/A3 stay on the default model | 1.5 x |
| Run cost (monthly: compute, storage, egress, third-party) | 0 USD | Same Pulse and control-api processes. `approveLinks` is a pair of strings on a cached read. The confirmation store stays in memory and is created only inside the POST | n/a |
| Cost avoided or removed | One refused chat round per publish or rollback that would have been sent back for a direct message and a phrase | G14 incident. Not a measured dollar amount | n/a |

The parent plan's envelope (about 95 to 170 USD for all of U1–U14) still covers this split. This table is the estimate the loop compares for this card.

## 8. Risks, rollback and open questions

| Risk | Likelihood / impact | Mitigation or rollback |
|---|---|---|
| A1 ships before A2 and files channel `pulse` on gate `open`, which applies with no human token | low / high | Rollout step 1. A1's client sends `pulse-link` only. A2's test pins that channel as pending |
| `payload.rollback: true` is set on a forward sha to skip the dev-build match | medium / medium | The page sets the flag only for intent=rollback. The audit records it. The person sees both shas before the click. The JWT check still applies. A forward confirmation hash does not match a rollback confirmation |
| A link posted in a channel is forwarded | high / low | The URL is not a capability. Approval needs the approver's session and a POST. A spoke-user POST only files |
| The agent still has an older sentence that demands the phrase, so it ignores `approveLinks` | medium / medium | A3 replaces those sentences in the base skill and in the tenant files that override it. The eval forbids the phrase |
| `website-module` is at the lint cap (parent G6) | medium / low | A3 moves the new rules to `references/publish-link.md` and leaves a short pointer when the in-file edit would cross the cap |
| `PULSE_URL_TEMPLATE` is empty on a hub, so `approveLinks` is null | low / medium | The agent says the link is not configured and stops. It does not fall back to a phrase. Fix is the existing Pulse-render template, not a hardcoded host |
| Someone treats section 4.4 as part of A2 and deletes the 1:1 check in the same pull request | low / high | A2's allowed paths exclude `sitepublish.js`. Review rejects a diff of that file |

Open questions for a human: none. The one-click approver POST both files and approves. A later request for two buttons changes the page only.

## 9. Sources

- `brightwire-ai/axle:docs/templates/plan-template.md` — headings and the 1.5 x cap
- `brightwire-ai/axle:docs/plan/website-module-and-website-specialist-plan.md` — G14, U14
- `brightwire-ai/axle:docs/plan/pulse-website-review-plan.md` — publisher stays off the operator principal; WR05
- `brightwire-ai/axle:docs/runbooks/site-module.md` — sections 4, 4a, 4b
- `brightwire-ai/axle:docs/runbooks/site-publish-roles.md` — roles and gates
- `brightwire-ai/axle:services/control-api/src/sitepublish.js` — C02 B verifier and `PulseTokenVerifier`
- `brightwire-ai/axle:services/control-api/src/requests.js` — create gate, `publisherDecision`, `pulseDevBuild`
- `brightwire-ai/axle:services/control-api/src/app.js` — publisher routes, `HUMAN_ROUTES`
- `brightwire-ai/axle:services/control-api/src/oidc.js` — spoke-admin operator principal
- `brightwire-ai/axle:services/control-api/src/scopes.js` — `SPOKE_ADMIN_SCOPES`
- `brightwire-ai/axle:services/control-api/src/confirmations.js` — five-minute one-use nonce
- `brightwire-ai/axle:services/control-api/src/sitereview.js` — status has no approve URL
- `brightwire-ai/axle:services/control-api/src/sitepromote.js` — rollback flag; promote does not approve
- `brightwire-ai/axle:services/control-api/src/pulserender.js` — template fill
- `brightwire-ai/axle:services/control-api/src/config.js` — `pulseRender.pulseUrlTemplate`
- `brightwire-ai/axle:services/control-api/src/server.js` — `SiteReview` construction
- `brightwire-ai/axle:services/control-api/openapi.yaml` — site-review schema
- `brightwire-ai/axle:services/control-api/test/sitepublish.test.js` — open-gate Pulse apply; dev-sha mismatch
- `brightwire-ai/axle:services/pulse/app/website/publish/confirm/page.tsx` — confirm cookie
- `brightwire-ai/axle:services/pulse/app/api/website/request/route.ts` — channel `pulse` filing
- `brightwire-ai/axle:services/pulse/app/api/website/publish/_decide.ts` — session access token
- `brightwire-ai/axle:services/pulse/lib/website/publish-status.ts` — `siteReleaseDecision`
- `brightwire-ai/axle:services/pulse/lib/human/token.ts` — which sessions keep an access token
- `brightwire-ai/axle:services/pulse/lib/control-api.ts` — `createSitePublishRequest`
- `brightwire-ai/axle:charts/axle-hub/templates/control-api/deployment.yaml` — `PULSE_URL_TEMPLATE`
- `your-org/packs-repo:spoke-base/skills/website-module/SKILL.md` at `7a5704e9` — file and do not approve
- `your-org/packs-repo:tenants/tenant-d/defaults/personas/main/AGENTS.md` at `7a5704e9` — wait for a Teams-chat reply
- `your-org/packs-repo:tenants/tenant-d/defaults/personas/engineering/AGENTS.md` at `7a5704e9` — file only after that reply
- `your-org/packs-repo:tenants/tenant-d/skills/website-module/references/ownership.md` at `7a5704e9` — same rule in the overlay
- brightwire-ai/axle#1268 — promote plan; out of scope here
- Planka card `9000000000000001037` — option A acceptance and the C02 B constraint

## Implementation status

- 2026-11-10 — plan drafted after P0 (this file). Implementation not started. Section 4.4 is not scheduled. 
