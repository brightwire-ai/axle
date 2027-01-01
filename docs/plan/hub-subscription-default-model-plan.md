# Hub subscription default-model Save: implementation plan

| Field | Value |
|---|---|
| Status | implemented (this pull request) |
| Author | The hub runner, 2026-11-19 |
| Reviewer(s) | `reviewer` (routine `docs/**`); Casey (Class B: this plan's PR needs one human decision) |
| Decision | Casey, 2026-11-19 (card 9000000000000001146) |
| Date | 2026-11-19 |
| Cost estimate | dev: USD 120, about 5 runner cards · run: none (one extra Control API route and one Pulse route) |

## 1. Summary

On Hub Pulse **Model sign-ins**, a hub admin picks the default OpenAI or xAI model for one spoke and presses **Save**. Save configures that spoke: it writes only that spoke's one fleet key (`sidecar.modelAuthChain.openaiModel` or `.xaiModel`) and **merges the change itself once its checks are green**, under the fleet's existing `hubAgent.mergeWhenGreen` grant. It must not leave a draft that the same hub admin then approves — the Save is the decision, not a proposal.

## 2. Current state (verified 2026-11-19, this checkout)

| Area | Today | Source |
|---|---|---|
| C90.1 checks | `proposeDefaultModel` refuses a change when the subscription model list is unreadable, the id is not on that list, or the running gateway image does not know the id (`pickerFor`: `readable`, `options[].submittable`) | `brightwire-ai/axle:services/control-api/src/modelauth.js` |
| The one-key edit | `setSubscriptionModel` writes only `sidecar.modelAuthChain.<family>Model` in `spokes/<slug>/values.yaml` (fleet.setPathScalar, comments kept); the key becomes `AXLE_SUBSCRIPTION_MODEL_OPENAI` / `AXLE_SUBSCRIPTION_MODEL_XAI` in the spoke gateway deployment | `brightwire-ai/axle:services/control-api/src/modelauth.js`, `brightwire-ai/axle:charts/axle-spoke/templates/deployment-gateway.yaml` |
| Spoke picker | Spoke Admin -> Integrations offers **Propose change**: `POST /api/tenants/:slug/model-auth/default-model` opens a **DRAFT** fleet PR (tenant token, own slug) that a human merges by hand; nothing is merged, synced or restarted from there | `brightwire-ai/axle:services/pulse/components/subscription-model-picker.tsx`, `brightwire-ai/axle:services/pulse/app/api/admin/model-auth/default-model/route.ts` |
| Hub page | `/models` and the tenant detail section render the Model sign-ins table (Sign in / Sign out / Refresh for hub admins); no default-model control | `brightwire-ai/axle:services/pulse/components/hub/model-auth-view.tsx` |
| Merge gate | `assertCanMerge` requires completed green checks; an explicit fleet `hubAgent.mergeWhenGreen` grant lets a hub agent merge green, a or b without a separate review, never core. `spokes/**` is class b and `hubAgent.mergeWhenGreen` includes b | `brightwire-ai/axle:services/control-api/src/repomerge.js`, `brightwire-ai/axle:services/control-api/src/mergeclasses.js`, `your-org/fleet-repo:policies/merge-classes.yaml` |
| Rollout | A merged `spokes/<slug>/values.yaml` change reaches the spoke through the normal Argo CD sync; the gateway reads the new env on its pod roll. No restart path exists in Pulse | `brightwire-ai/axle:charts/axle-spoke/templates/deployment-gateway.yaml` |

## 3. Decision (Casey, 2026-11-19)

The hub Save is **not** the spoke Propose change. A hub admin pressing Save has already made the decision, so the Control API completes it: same C90.1 checks, same one-key edit, then the Control API opens the fleet pull request **non-draft** on its own branch and merges it when its checks are green, gated exactly like a hub agent's merge (`assertCanMerge` with caller kind `hub-agent` and the fleet's `hubAgent.mergeWhenGreen` classes). No draft is left for the same hub admin to approve, and the audit carries the model ref, the file and the pull request number — no account email.

## 4. Target Save path (as implemented)

1. **Hub page** (`brightwire-ai/axle:services/pulse/components/hub/model-auth-view.tsx`): one selector per signed-in `openai` or `xai` row, in the row's Actions cell (hub admins only; viewers get neither the selector nor any button — the table columns are unchanged). The control fetches its own options in the browser (GET `/api/admin/model-auth/hub-default-model?slug=<spoke>&family=<openai|xai>`): the spoke's reported subscription list through the same `subscriptionModelPicker` the spoke Integrations tab uses, read as the hub admin. The current default is marked; an id the spoke's gateway image does not know yet is listed but cannot be saved. There is no restart button: after the merge the spoke's normal sync rolls the gateway.
2. **Pulse route** (`brightwire-ai/axle:services/pulse/app/api/admin/model-auth/hub-default-model/route.ts`): hub mode only — a spoke 404s it, and the spoke's own Propose change route 404s in hub mode, so the two never meet. Same-origin JSON, `pulse-admin` role, and the signed-in hub admin's own token only (no service-token fallback). The GET returns the picker; the POST body `{slug, family, model}` goes to the Control API through the shared client (`brightwire-ai/axle:services/pulse/lib/control-api.ts` `saveDefaultModel`, the sibling of `proposeDefaultModel`), constructed with the admin's token and the target spoke's slug. The wait for the pull request's checks is long, so the write waits far past the default client timeout. The C90.1 refusals are answered as plain language with their status; checks still pending answer 202 with the reason (the pull request stays open, never a draft) and the admin presses Save again once they finish.
3. **Control API route** `POST /api/tenants/:slug/model-auth/default-model/save` (`brightwire-ai/axle:services/control-api/src/app.js`, `src/modelauth.js` `saveDefaultModel`): a hub-realm hub-admin human only — the tenant token (the spoke's Propose change), the hub token, hub agents and tenant-realm humans are refused 403. It reuses the C90.1 checks (`checkedDefaultModel`, shared with `proposeDefaultModel`), composes the same one-key edit (`setSubscriptionModel`), and opens a non-draft pull request on `model-auth/<slug>/<family>-model-save` (a branch of its own: the spoke Propose change branch holds a draft, and a draft cannot merge).
4. **The merge** (`mergeDefaultModelPr`): before anything is merged the diff is verified — exactly one file, `spokes/<slug>/values.yaml`, whose changed lines are only the one `sidecar.modelAuthChain.<family>Model` key line (plus the `sidecar:` / `modelAuthChain:` block lines the edit adds when the key is absent), one of which sets the key to the saved model (`assertOneKeyDiff`); the head file must be byte-identical to the composed change and the head must be the commit that was pushed. **Any other file or any other key refuses the merge.** The class comes from `policies/merge-classes.yaml` (`spokes/**` is b) and the merge goes through `assertCanMerge` as caller kind `hub-agent` with `hubAgent.mergeWhenGreen`: green checks (none failed, none pending, at least one) are required, class b merges only under the explicit grant, core never. Checks still pending past a bounded inline wait (the same pattern as a site promotion) leave the pull request **open, not a draft**, with the reason. A head that moved, or a base that moved past the pull request, is refused rather than merged.
5. **Audit** (`model-auth.default-model.saved`): the model ref, the from-value, the file, the key, the pull request number and whether it merged. No account email.

## 5. Unchanged on purpose

- **Spoke Admin -> Integrations stays Propose change** (`brightwire-ai/axle:services/pulse/components/subscription-model-picker.tsx`): its route stays spoke-only (`brightwire-ai/axle:services/pulse/app/api/admin/model-auth/default-model/route.ts`), still opens a draft, and still does not merge.
- **The OpenAI subscription model probe plan is unchanged** (`brightwire-ai/axle:docs/plan/openai-subscription-model-probe-plan.md`): this plan adds no probe, no chain change and no gateway patch; the Save only sets the fleet value the probe plan already reads.
- **Anthropic is out of scope**: the Save offers the `openai` and `xai` families only (`PICKER_FAMILIES`).
- **No restart button**, no sync trigger, no chart or policy change: `policies/**`, `charts/axle-hub/templates/control-api/**` and `charts/axle-spoke/**` are untouched; the spoke gateway picks the new model up on its normal sync after the fleet merge. The hub page files (`app/models/page.tsx`, `app/fleet/[slug]/page.tsx`) and the hub routing table (`lib/hub/control-api.ts`) are untouched too: the control fetches its own options and the Save rides the tenant-scoped client.

## 6. Tests

- `brightwire-ai/axle:services/control-api/test/model_auth.test.js` (the merge-path fake lives in the test file): the Save's checks and one non-draft merged pull request under the grant; **a wider fleet diff (another key or another file) is refused and never merged**; no grant, failed checks, a moved head and pending checks each refuse; the HTTP principal matrix (hub-realm hub-admin human only); `assertOneKeyDiff` shape cases.
- `brightwire-ai/axle:services/pulse` — `components/__tests__/hub-default-model-view.test.tsx` (the selector per signed-in family in the Actions cell, viewers excluded, columns unchanged), `app/api/admin/model-auth/__tests__/hub-default-model.test.ts` (the route: hub only, CSRF, role, the admin's token, the picker read, the save, the refusals), `lib/__tests__/control-api-save.test.ts` (the client call).

## 7. Hub catalogue and fleet file (axle#1593)

A healthy OpenAI OAuth read does not attach a model list to `models.authStatus`. `models.list` does: each row carries `available`. The sidecar reports `available: true` rows as the subscription catalogue and every listed id as the gateway catalog. A list with no `available` boolean stays `{error: not-readable}`. The image catalog is not copied in. An unknown id, an id the gateway does not list, and an unreadable catalogue are still refused. Only a signed-in hub admin can Save.

Save for the hub tenant writes `hub/agents-values.yaml` (`FLEET_HUB_AGENTS_VALUES_PATH`, default that path): the hub gateway's axle-spoke values. A spoke stays on `spokes/<slug>/values.yaml`. The pull request names the seats whose reported chain is a subscription prefix plus a LiteLLM tail, and the seats it leaves alone (`engineering` stays on the coding alias; a pinned chain is unchanged). The key edit does not touch the fallback tail.

### Release

Ship the sidecar, the Control API, and hub Pulse together. Until the sidecar from this release has reported, the selector stays disabled and says `not-readable`. The Control API from this release is what writes `hub/agents-values.yaml`. Pulse from this release is what shows the file and the seats.

### Adoption

1. Roll the three images. Wait for one model-auth report (the sidecar interval, or Refresh on Model sign-ins).
2. A signed-in hub admin opens Model sign-ins, picks an allowed ChatGPT model, and presses Save.
3. Confirm the fleet pull request changes only `sidecar.modelAuthChain.openaiModel` in `hub/agents-values.yaml`, names the seats, and merges when its checks are green and the file's class is in `hubAgent.mergeWhenGreen`.
4. The hub gateway picks the value up on its normal sync. A fresh unpinned planning seat then leads with that model and keeps its LiteLLM fallback. Nothing is restarted from Pulse.

### Rollback

Save the previous model again (the pull request's From value), or revert that pull request. The reconciler follows the fleet value on its next tick. The LiteLLM fallback tail was not edited, so reverting the one key restores the previous default. An unreadable catalogue still refuses a Save.

## 8. Gateway target (hub or spoke)

The default-model control names its gateway. The hub gateway writes `hub/agents-values.yaml` only. A spoke writes `spokes/<slug>/values.yaml` and, when that file's allowlist does not already list them, the subscription egress hosts the hub already allows (`openai.com` and `chatgpt.com` for OpenAI, `x.ai` for xAI, each with a leading dot so the spoke proxy admits the name and its subdomains). The pull request title and body name the gateway. A request whose `target` is `hub` while the slug is a spoke is refused, and the hub file is not written.

A gateway that has reported no sign-in for the chosen provider is refused before a pull request is opened. The refusal says the change would fall back to the LiteLLM `default` alias. Hub credentials are not copied onto a spoke. The spoke still needs its own subscription sign-in; adding the model key and the egress hosts does not create that sign-in.

## 9. Connecting a spoke that never signed in (axle#2077)

A spoke that has never signed in reports no provider, so sections 4 and 8 had nothing to act on. The status report now also carries two facts, and Hub Pulse reads them.

- `capabilities`: the subscription families the gateway image can serve. Where the spoke runs its own egress proxy (`egress.proxy.enabled`), each family carries a probe: the sidecar asks the proxy for a tunnel to the provider's sign-in hosts and records whether the proxy admitted it. The probe never sends a credential.
- `seats`: each seat's model policy from the chain reconciler. `subscription` seats take the subscription default. `coding`, `tier`, `kept`, `pinned` and `unmanaged` seats keep their own model.

### What a hub admin does

1. Open Models & Subscriptions and find the spoke. A family the gateway serves and nobody has signed in to is a **Not connected** row with a **Connect** action. A viewer sees the same row with no action.
2. Press Connect. The dialog reads `GET /api/tenants/{slug}/model-auth/connect` and states the network access before anyone is asked to authorize. When the spoke proxy refuses the provider hosts, the dialog names them and offers a scoped fleet change.
3. Approve the change. `POST /api/tenants/{slug}/model-auth/egress` opens one pull request that adds only that family's hosts to `spokes/<slug>/egress-allowlist.yaml`, checks that the diff is exactly that, and merges it when its checks are green under `hubAgent.mergeWhenGreen`. Nothing is synced or restarted from Pulse.
4. After the spoke's normal sync, press Recheck. A status refresh carries a new probe. While the fleet file lists the hosts and the proxy still refuses them, the dialog says the change has not rolled out, and Start sign-in stays disabled. It is also disabled while the spoke's last report is stale. Approving again while the checks are still running reuses the open pull request and does not push a new commit.
5. Press Start sign-in and give the one-time code to the subscription owner. The credential is stored on that spoke's gateway. The row then reports the connection.
6. Pick a model and Save as in sections 4 and 8. The pull request and the note under the table name the seats that take the default and the seats that keep a separate policy.

### Read-only Spoke Pulse

`controlApi.modelAuthSpokeWrites: false` on the hub chart sets `MODEL_AUTH_SPOKE_WRITES=off`. The Control API then refuses sign-in, sign-out, clear-cooldown and default-model requests made with a spoke's own token, and the status answer carries `management: hub`. Spoke Pulse shows connection health and the effective default model with no buttons. A status refresh from the spoke still works; cancelling a sign-in a hub admin started does not. The default is `true`. Set it to `false` only after steps 1 to 6 pass on the deployment's test spoke.

### Rollout order

Ship the Control API and Hub Pulse first, then the spoke chart and sidecar. A spoke on an older sidecar reports neither fact: Hub Pulse says so and offers no Connect action for it, and everything in sections 4 to 8 keeps working.
