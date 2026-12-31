# Planka shared-board membership

| Field | Value |
|---|---|
| Status | Design note plus a default-off implementation. Not enabled. No live access change |
| Issue | #132 |
| Flag | `MCP_PLANKA_PENDING_BOARD_MEMBERSHIP` (mcp-planka) and `pendingBoardMembershipEnabled` (Control API chat identities). Both default off |
| Runtime | [`services/mcp/planka/src/pending-membership.ts`](../../services/mcp/planka/src/pending-membership.ts), board creation in [`services/mcp/planka/src/server.ts`](../../services/mcp/planka/src/server.ts), first-sign-in hook in [`services/control-api/src/chat-identities.js`](../../services/control-api/src/chat-identities.js) |

An authorized requester of an assistant-created shared board can be left unable to see that board when they have not signed in to Planka yet. Board creation can add only users that already exist. A named member who does not exist fails creation. A default editor who does not exist is skipped. Nothing later applied that skipped requester membership at first sign-in.

This note compares three approaches, records the choice, and documents the default-off path. Enabling the flag is an access change and needs a separate review.

## 1. Approaches compared

| Approach | What it would do | Why it was not chosen, or why it was |
|---|---|---|
| Existing identity hook | [`modules/planka/chart/scripts/identities.sh`](../../modules/planka/chart/scripts/identities.sh) provisions persona accounts and keys. The human-admins hook converges listed humans after they already have a Planka user | The identity hook does not create future human requesters. Matching humans by email at the next sync would still miss a board created between request and first sign-in, and a realm-wide editor default would widen unrelated boards |
| Explicit authorized membership at creation | Add the requester immediately when the board is created | Works only when that person already has a Planka user. An explicit name with no user still fails creation. Guessing a user from display name, username or email would violate the stable-identity rule |
| First-sign-in reconciliation | Record a pending grant keyed by verified subject and board. Apply it only when that same subject signs in, enrolls to exactly one Planka user id, and project policy still allows the shared board | Chosen. The requester can see the intended board after a later first sign-in. No other user, private project, or tenant gains visibility |

## 2. Chosen behavior

Membership uses the stable verified identity the Control API already resolves: the authenticated principal subject, then the enrolled Planka user id. A raw request header is not the grant subject. Display name, username and email never grant.

Enablement depends on signed identity headers. Unsigned human headers are not enough to record or apply a pending grant.

1. Flag off: board creation is unchanged. No pending grant is stored. First sign-in grants nothing.
2. Flag on, shared project, verified requester subject present, requester has no unique enrolled Planka user yet: record a pending grant for that subject and board only. The create reply may include `membersPending: true`.
3. Flag on, private project: record nothing and grant nothing.
4. First sign-in: Control API enrolls the Planka user id to the verified subject, then calls the reconciler. mcp-planka adds that one user as a board editor when the pending grant still exists, the project is still shared, and project policy still allows it.
5. Ambiguous match, identity mismatch, missing user, other tenant, unrelated subject, revoked grant, or policy denial: grant nothing. A revoked or denied grant is dropped.
6. Retry: adding a user who is already a member is success. Membership is not duplicated.
7. Standing project members keep whatever access they already have. This path does not add them to a new board unless they are the authorized requester of that board.

Least privilege: only the authorized requester of that board gains access through this path.

## 3. Fail closed

| Condition | Result |
|---|---|
| Flag off, or flag value other than `true` | No pending record, no reconcile grant |
| Missing or invalid subject | No pending record |
| Subject taken from a raw request header rather than the Control API verified identity | No pending record |
| Unsigned identity headers | Enablement blocked; no pending record |
| Reconcile caller is not a hub admin | `not_hub_admin`, no grant |
| Pending store at its size cap | New grant refused |
| Pending grant past its expiry | Row dropped, no grant |
| Private project, or project later private | No grant |
| Enrolled subject differs from the pending subject | `identity_mismatch`, no grant |
| More than one candidate Planka user id | `ambiguous_match`, no grant |
| Planka user id absent | `missing_user`, no grant |
| Reconcile tenant differs from the credential tenant | `tenant_mismatch`, no grant |
| Duplicate Planka enrollment for one subject | `duplicate_mapping`, no grant |
| Directory down, disabled account, or not a hub admin at enrollment | Enrollment or reconcile refused |
| Membership revoked before sign-in | Pending row gone, no grant |
| Project policy denies | Pending row dropped, no grant |

## 4. Migration and rollback

Migration, when a later review enables the flag:

1. Keep the flag off while the images roll.
2. Provide a durable pending-grant store with the same size cap and expiry. The default-off draft keeps grants in process memory, which is enough for tests and is not a live store.
3. Require signed identity headers, and take the grant subject from the Control API verified principal.
4. Wire the Control API reconciler to mcp-planka for the same tenant. Until that wire exists, enrollment does not change board membership.
5. Turn the flag on only after that review. Do not add a realm-wide editor default.

Rollback:

1. Set the flag off. New boards stop recording pending grants. Reconcile becomes a no-op.
2. Drop remaining pending rows. Do not add those users.
3. Board memberships already applied stay until an operator removes them with the existing board-member tools. Rollback of the flag does not widen anyone else.

No chart default, fleet pin, or live membership is changed by this note.

## 5. Tests

- Requester without a Planka user: pending grant recorded; after first sign-in, that user is on the board.
- Ambiguous match: no grant.
- Identity mismatch: no grant.
- Revoked before sign-in: no grant.
- Missing first login: requester stays off the board.
- Retry: one membership.
- Private project, unrelated user, other tenant, standing member who is not the requester: no visibility change.
- Flag off: current create behavior.
- Grant subject comes from the Control API verified identity, not a raw request header.
- Reconcile without a hub-admin check grants nothing.
- Store size cap refuses a new grant. Expired grants are dropped.

## 6. Non-goals

- Enabling the flag on any deployment.
- Changing the identities hook or human-admins hook.
- Matching a requester by display name, username or email.
- Adding every standing project member to every new board.
- A live access change.

## 7. VERIFY

```
npm --prefix services/mcp/planka run build
npm --prefix services/mcp/planka test
node --test services/control-api/test/chat_identities.test.js
make lint
git diff --check
```
