# Read-Only Card-Event Visibility and Editor-History Read Design (Unit 8)

Source: brightwire-ai/axle:docs/plan/hub-project-loop-plan.md (Unit 8 follow-up: cross-responder event visibility and editor provenance).

This document is a design only. It does not implement the read, and it does not enable any card move. **Card moves stay fail-closed** until a separate implementation delivers the read contract below and is explicitly enabled. This pull request introduces no new table, no auth change, no write path, and no new tool.

## Problem

A card move must be preceded by proof that every pending and claimed card event for that card, across all responders, is visible, and that editor history since the decision anchor is known (docs/plan/hub-project-loop-plan.md, "Ownership and races"). Today no read provides that proof:

- `mention_queue` alone is not cross-responder complete visibility. The hub mention queue (services/control-api/src/fastpath.js) carries assistant-owned pending events for the hub-admin assistant; it does not carry `run-turn` directives that other responders (e.g. fastpath-dispatched runners) have claimed for the same card. Reading one queue cannot establish completeness.
- `card_events_pending` is not a tool. There is no available surface named `card_events_pending`; a design must not assume one exists. Any read must be built from components that actually exist in the Control API.

## Read contract

A single read-only operation, given `cardId` and `decisionAnchor` (an existing reference on the card marking Casey's DECIDED scope, e.g. a comment ID or timestamp), returns:

### 1. Visibility: `complete` | `incomplete` | `unknown`

- `complete` — every pending and claimed card-event id for that card, across all responders, was enumerated. "Pending" means events accepted by a responder but not yet claimed (e.g. hub mention-queue event rows for the card); "claimed" means work a responder has taken (e.g. `run-turn` directives in `queued` or `dispatched` status correlated to the `cardId`, as recorded alongside the in-flight suppression set in fastpath.js). Completeness is a property of the union across all responder sources, not of any single queue.
- `incomplete` — some responder sources could be queried but at least one could not be fully enumerated (partial listing, source error, or access limitation). Known-missing events make this the result.
- `unknown` — completeness cannot be determined. This is the result when: no valid `decisionAnchor` is provided or found; a queried source is unreachable; or **a responder-filtered empty queue is observed**. An empty result after filtering to one responder, or after querying only the sources the caller can see, must be reported as `unknown`, never `complete`: absence of observed events is not evidence that no responder holds pending or claimed work for the card. Only an explicit, cross-responder enumeration that positively accounts for each responder source may yield `complete`.

### 2. Editor history since `decisionAnchor`

A list of `{actor, timestamp}` for every edit to the card after the anchor, derived from card activity (e.g. comments and card actions readable through the existing Planka surface). Two failure modes, both fail-closed:

- *Insufficient*: history cannot be retrieved or the anchor cannot be resolved to a point in time; an empty list is valid only when history retrieval itself succeeded.
- *Unauthorized*: any actor in the history is neither Casey nor a recognized hub agent persona.

The read reports these facts; it never mutates the card, queues, or directives, and it grants no move authority. Consumers treat any non-`complete` visibility or insufficient/unauthorized editor history as a refusal to move (fail-closed).

## Two-responder acceptance

Implementation must be accepted against a scenario with at least two distinct responders holding work for the same card (e.g. a pending mention-queue event and a claimed `run-turn` directive). Required outcomes:

1. Both ids appear in a `complete` result.
2. When the caller's view is filtered to one responder and that filtered view is empty while another responder holds work, the result is `unknown`, not `complete`.
3. Unreachable or partially enumerable sources yield `incomplete` or `unknown`, never `complete`.

## Why this is design-only

Enumerating cross-responder event ids requires new read logic in the Control API that unions mention-queue pending events with directive-claimed work per card — functionality that does not exist today and must not be smuggled into a docs-only change. `mention_queue` covers only assistant-owned pending events; `card_events_pending` is not a tool; and Planka comments provide history and anchors but are not the event queue. Until the read above is implemented, reviewed, and enabled, per-card mutations remain fail-closed per docs/plan/hub-project-loop-plan.md.
