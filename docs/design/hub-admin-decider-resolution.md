# Hub admin decider resolution

| Field | Value |
|---|---|
| Status | Gap note. Proposal only. Not a runtime change, not a policy migration, and not an identity-provider grant |
| Issue | #130 |
| Related | #83 (separate human hub-admin group from assistant service accounts); #131 (assistant setup index) |
| Design sources | [hub admin kit PRD](../prd/hub-admin-kit.md) sections 6.4 and 6.5, phase 7; [hub admin kit plan](../plan/hub-admin-kit-plan.md) P7.1 to P7.3 |
| Operator policy | [hub admin policy](../runbooks/hub-admin-policy.md); schema [`schemas/hub-admin-policy.v1.json`](../../schemas/hub-admin-policy.v1.json) |
| Setup index | Assistant setup and delegation is indexed separately in draft [pull request 333](https://github.com/brightwire-ai/axle/pull/333) at `docs/runbooks/hub-assistant-setup-and-delegation.md`. This note does not copy that index |

This note compares current decision-mention resolution with the kit design (`identity.deciders_group`) and proposes a backwards-compatible, least-privilege path. Identity design stays owner-gated. Nothing here changes auth, identity, schema, chart, or fleet behavior.

## 1. What is implemented

Decision mentions today resolve to one chat handle.

| Piece | Current behavior |
|---|---|
| Schema | [`schemas/hub-admin-policy.v1.json`](../../schemas/hub-admin-policy.v1.json) (and the two byte-identical copies) accepts optional `identity.hub_admins_group`. It has no `identity.deciders_group` and no `identity.assistant_clients`. `handles.hub_admin` is required. `identity` rejects unknown keys (`additionalProperties: false`). |
| Fleet template | [`fleet-template/policies/hub-admin.yaml`](../../fleet-template/policies/hub-admin.yaml) sets `handles.hub_admin` and `decision_mention.mention: policy.handles.hub_admin`. It does not set `identity.hub_admins_group` or `identity.deciders_group`. |
| F9 reply check | `decisionMentionRefusal` in [`services/control-api/src/hub-admin-policy.js`](../../services/control-api/src/hub-admin-policy.js) requires a message that starts with the decision prefix to contain `@` plus `handles.hub_admin` as a whole word. A longer token such as `@hub-admins` does not satisfy `@hub-admin`. The check reads the policy file only. It does not list a group. |
| Policy serve path | `GET /api/hub/admin-policy` and MCP `operator_policy` return the file (plus kit overlay fields). They do not return a resolved `deciders` list. |
| Directory reader | [`HubAdminDirectory`](../../services/control-api/src/hub-admins.js) is a read-only Keycloak reader. The chart grants the dedicated directory client the realm-management role `view-users` only. `controlApi.hubDirectory.enabled` defaults to `false`. |
| Live authorization | `isHubAdminSubject` is uncached and fails closed on a disabled account, a service account, a non-member, or any directory failure. Group-overage tokens fail closed in [`chat-identities.js`](../../services/control-api/src/chat-identities.js). |
| Chat identity | Enrollment maps an immutable provider user id (Mattermost user id, Teams tenant and object id, board user id) to a hub-realm Keycloak subject. Matching never uses username, display name, or email. A fleet Mattermost binding still requires a live hub-admin group check. |
| Display listing | `listHubAdmins` lists enabled human members of one group, cached for five minutes by default. The comment on that method names P7 deciders. No Control API caller uses the listing for the F9 check or for `operator_policy`. |
| Directory group name | The reader takes the group from chart/env `KEYCLOAK_HUB_ADMINS_GROUP` (default `hub-admins`). Policy `identity.hub_admins_group` is stored and served. It does not select the directory group. |

Authorization of a signed-in hub admin already comes from the token group claim. Adding or removing a hub admin remains an identity-provider change.

## 2. What is not implemented

The kit design asks for group-based deciders. None of the following is on `main`:

- Schema key `identity.deciders_group`. A fleet file that set it would fail validation today.
- Schema key `identity.assistant_clients`.
- Handle resolution from a Keycloak subject to a Mattermost handle or a Teams object id for decision mentions.
- `deciders` on `GET /api/hub/admin-policy` or `operator_policy`.
- Flag `controlApi.hubAdminPolicy.resolveDeciders` (the plan names default `false`).
- F9 accepting any resolved decider handle.
- Teams Graph mention entities per decider.
- Chart values `controlApi.hubAdmins.people[]`.
- Wiring `identity.hub_admins_group` from the policy file into `HubAdminDirectory`.
- Subgroup paths. The PRD example `hub-admins/deciders` is outside the directory reader's constructor group pattern (`A-Z`, `a-z`, `0-9`, `.`, `_`, `-`, length 1 to 64). `listHubAdmins` does not re-check that pattern on `groupName`. A later resolver must refuse a slash path rather than search an unexpected group.
- Using the five-minute listing cache as an authorization source. The reader already forbids that for hub-admin checks. Decider resolution must keep the same split.

The PRD compatibility sentence says that when `deciders_group` is set it wins over `handles.hub_admin`. That switch is not implemented. Until a reviewed change lands, the single handle remains the only F9 authority.

## 3. Proposed path

The proposal is opt-in and default-off. Existing hubs keep single-handle behavior until a later, separately reviewed change adds the schema key, the flag, and the resolver.

### 3.1 Keep the current contract until opt-in

1. If `identity.deciders_group` is absent, F9 continues to require `@` plus `handles.hub_admin`. `handles.hub_admin` stays required.
2. Setting `identity.hub_admins_group` alone does not change who a decision mention names.
3. A harness still reads handles from `operator_policy`. It does not resolve people itself.

### 3.2 Resolve membership by stable subject id

When a later change turns the flag on and the policy sets `deciders_group`:

1. List members through the existing read-only `HubAdminDirectory` reader. Do not add a write role. Do not grant `manage-users`, `query-users`, or `query-groups` unless a separate review shows `view-users` cannot list that group.
2. Keep only enabled human accounts. Drop service accounts. Issue #83 may later split humans from assistant clients; until that lands, the listing filter is what keeps a responder client from becoming a decider.
3. Identify each member by Keycloak subject. Map that subject to a chat identity through the existing enrollment and SSO link (or a reviewed fleet binding keyed by subject and provider user id). Never infer a handle, a role, or membership from a display name, username, or email local-part.
4. `listHubAdmins` may feed a display list. Live authorization of a person who claims to decide still uses the uncached membership check, the same way `resolveHubAdminAuthor` does today.
5. A decider who cannot be mapped to exactly one chat identity is omitted from the mention list and recorded as unresolved. The resolver does not guess a handle.

### 3.3 Fail closed. Never widen.

| Condition | Required behavior |
|---|---|
| Flag off, or `deciders_group` unset | Single-handle F9, unchanged. |
| Directory disabled, timeout, 401, 5xx, or malformed body | Do not invent members. Keep requiring `handles.hub_admin`, or refuse the decision reply. Do not treat every hub admin, every signed-in user, or every cached name as a decider. |
| Group missing | Same as directory failure. An empty mention list is not "anyone may decide". |
| Group present and empty after filters | Do not fall back to the parent hub-admin group, to display names, or to the whole realm. Keep the single handle or refuse. |
| Cached listing older than its TTL, or a member removed from the group | Drop the stale member before the next mention list. A cached listing never grants a decision. |
| Subject mismatch: chat id maps to subject A, directory says subject B, binding disagrees with SSO, duplicate mapping, wrong tenant, group overage | Fail closed for that identity. Do not pick the display-name match. |
| Unresolved handle | F9 does not accept a free-typed name that is not a resolved handle or the compatibility `handles.hub_admin`. |

Widening means accepting a mention, a decision, or a policy read for a principal who is not a current mapped member of the configured group (or the compatibility single handle). The proposal never does that on error, on an empty group, or during migration.

### 3.4 Compatibility window

During migration, `handles.hub_admin` remains valid. A reply that mentions the single handle continues to pass F9 even after group resolution is opted in, until a later deprecation review. Group resolution may add handles. It does not remove the compatibility handle in the same change that first lists the group.

Deprecating `handles.hub_admin`, changing F9 to require a resolved decider only, or making `deciders_group` win over the single handle, is a separate review.

## 4. Separate review: scopes and policy migration

This issue makes no live permission change. The following items need their own review before any implementation pull request:

| Item | Why it is separate |
|---|---|
| Any identity-provider role beyond the existing `view-users` grant on `control-api-directory` | A new scope is an IAM change. The owner holds IAM and consent. |
| Enabling `controlApi.hubDirectory` on a hub that still has it off | Turns on directory reads. Default remains off. |
| Adding `identity.deciders_group` to schema v1 and the fleet template | Policy schema change. Copies must stay byte-identical. |
| Fleet pull request that sets `deciders_group` or `resolveDeciders: true` | Class core policy. The hub admin approves. |
| Subgroup paths, extra group-query roles, or a new directory client | Broader read than the current reader. |
| Teams mention entities and `controlApi.hubAdmins.people[]` | New identity bindings. |
| Issue #83 group split | Changes who may sit in `hub-admins`. Decider listing must be re-checked after that model lands. |
| Returning email on a `deciders` payload, as the PRD sketch shows | Email is not an authority key. A later API review decides whether email is needed at all. Subject and resolved handle are enough to mention. |

No chart, realm, schema, or fleet file changes in this note.

## 5. Test plan

Implementation is out of scope here. A later code change should add tests that fail on today's single-handle checker only after the opt-in exists. Until then, the cases below are the acceptance plan.

| Case | Expect |
|---|---|
| Flag off, or `deciders_group` omitted | `Decision needed:` without `@` plus `handles.hub_admin` is refused. `@hub-admins` still does not satisfy `@hub-admin`. Policy serve path has no `deciders` field, or the field is absent. |
| Flag on, group unset | Same single-handle behavior. |
| Empty group | No extra handles. F9 still requires the compatibility handle, or the reply is refused. The parent hub-admin group is not substituted. |
| Group of service accounts only | Listing is empty after the human filter. Same as empty group. |
| Stale membership | After TTL, a removed subject is absent from the mention list. A decision claim from that subject fails the live membership check even if a cache entry still exists. |
| Provider timeout, 401, 404, 5xx, or non-JSON | No widened handle set. Error is closed: compatibility handle or refuse. |
| Directory disabled | Same fail-closed result. |
| Identity mismatch | SSO subject and fleet binding disagree: refuse. Duplicate provider mapping: refuse. Teams tenant mismatch: refuse. Group overage: refuse. |
| Display name equals a handle | A matching display name with a different subject does not enroll, mention, or authorize. |
| Unmapped member | Member with no chat identity is omitted. F9 does not accept a guessed handle. |
| Compatibility handle during opt-in | `@` plus `handles.hub_admin` still passes F9. |
| Least privilege of the reader | Chart test continues to show `view-users` and no write role on the directory client. A proposal that needs another role stops for the separate review in section 4. |

Existing coverage to keep green: `services/control-api/test/hub_admin_policy.test.js` (F9 single handle), `services/control-api/test/chat_identities.test.js` (directory fail-closed and no display-name match).

## 6. Non-goals

- Changing `decisionMentionRefusal`, `HubAdminDirectory`, chat identity enrollment, or token group mapping.
- Editing draft pull request 333 files: `docs/runbooks/hub-assistant-setup-and-delegation.md`, `docs/runbooks/hub-admin-kit-install.md`, `docs/runbooks/hub-admin-assistant-commissioning.md`, `docs/skills/hub-admin/README.md`.
- Shipping `identity.deciders_group` or turning on directory listing for mentions.
- Inferring operators from chat display names.
- Naming a deployment, a tenant, a hostname, or a person. Installation values stay in the fleet policy file. Placeholders such as `example.com` belong in examples.

## 7. VERIFY

Docs only:

```
python3 -m unittest discover -s ci -p 'test_doc_accuracy.py'
bash ci/lint.sh docs
make lint
git diff --check
```
