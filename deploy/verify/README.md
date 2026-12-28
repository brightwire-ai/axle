# deploy-verify

Checks for an install board. The hub admin assistant runs this on the customer VM and pastes the summary onto the Planka card. This library writes files only. It does not post to Planka, GitHub, or any other service.

It lives next to `deploy/templates/` because each check id is the `verify.id` on an install manifest card. `tools/conformance/` stays the separate "is it installed" suite; `azure-conformance` shells out to it when a fleet checkout and an `az` login are both present.

## Close rule

A card closes only when every check its `verify` id expands to has a RESULT status of `pass`. `skip`, `fail`, and a missing result leave the card open. Cards with no `verify` id are manual. The helper never marks those satisfied.

`e2e-standard` on `p4-e2e` is a set: SSO, chat, a model call, Planka, a Control API issue and comment, mail, backup/DR evidence, and that profile's cost tags. The runner writes one RESULT file per member plus `e2e-standard.RESULT.json`. The rollup does not satisfy the card by itself. Each member has to pass. Satisfaction is by check id in one output directory, so a passing `sso-login` result also satisfies the earlier SSO card.

```js
import { cardsSatisfied } from './lib/satisfy.mjs';

const report = cardsSatisfied('/tmp/axle-verify', { profile: 'azure-customer' });
// report.satisfied, report.open, report.manual
```

Latest timestamp wins when a directory has more than one result for the same check id. Use one directory per install.

## Run

```
node deploy/verify/run.mjs --profile azure-customer --card p3-sso --out /tmp/axle-verify
node deploy/verify/run.mjs --profile gcp-hub --set e2e-standard --out /tmp/axle-verify
```

`--set e2e-standard` is the `p4-e2e` card. Exit 0 when every check in that run passed, 1 when any failed, 2 when any skipped and none failed, 3 on usage. `SUMMARY.md` in the output directory is the comment to paste.

Each `*.RESULT.json` file matches `result.schema.json`: check id, status `pass` | `fail` | `skip`, UTC timestamp, evidence (`link`, `log`, or `note`), and the card key. Evidence is redacted before it is written. Token values, JWTs, private keys, secret query parameters, and email addresses are not kept.

## Credentials

Checks read environment variables or the existing `az`, `gcloud`, and `kubectl` login. They skip, with a reason, when the variable or the login is absent. A missing login is a skip. A refused resource or a down endpoint is a fail.

Chat, mail, the Control API issue, and the model completion do not send anything unless `AXLE_VERIFY_ALLOW_MUTATIONS=1`. That keeps a shell which happens to have a token from filing an issue or spending a completion.

| Variable | Check |
|---|---|
| `AXLE_SSO_URL` | `sso-login`, anonymous login redirect |
| `AXLE_SSO_USERINFO_URL`, `AXLE_SSO_TOKEN` | `sso-login`, a read of userinfo. The claim value is not recorded |
| `AXLE_TEAMS_SEND_URL`, `AXLE_TEAMS_READ_URL`, `AXLE_TEAMS_TOKEN` | `chat-roundtrip` Teams pair |
| `AXLE_CHAT_SEND_URL`, `AXLE_CHAT_READ_URL`, `AXLE_CHAT_TOKEN` | `chat-roundtrip` hub chat pair (Mattermost or another surface) |
| `AXLE_MAIL_SEND_URL`, `AXLE_MAIL_READ_URL`, `AXLE_MAIL_TOKEN` | `mail-roundtrip` |
| `AXLE_CONTROL_API_URL`, `AXLE_CONTROL_API_TOKEN`, `AXLE_CONTROL_API_REPO` | `control-api-issue` (repo defaults to `axle`). Files and comments. Does not close the issue |
| `AXLE_MODEL_URL`, `AXLE_MODEL_KEY`, `AXLE_MODEL_NAME` | `model-call` (`AXLE_MODEL_NAME` defaults to `default`) |
| `AXLE_PLANKA_URL`, `AXLE_PLANKA_TOKEN` | `planka-reachability`. Without the token the board list is not read, so the check skips |
| `AXLE_SPOKE_NAMESPACE` | `spoke-health`, comma-separated namespace names |
| `AXLE_GATEWAY_NAME`, `AXLE_GATEWAY_NAMESPACE` | `gateway-health` (default `axle-edge` in `platform`) |
| `AXLE_BACKUP_EVIDENCE` | `backup-dr`, a JSON file `{ "backup": { "object": "az://…" }, "restore": { "verified": true } }` |
| `AXLE_AZURE_PREFIX` | `azure-cost-tags`, tag keys on `rg-<prefix>-{network,platform,data,tenants}` and a consumption budget |
| `AXLE_GCP_PROJECT`, `AXLE_GCP_BILLING_ACCOUNT` | `gcp-cost-tags`, `axle-managed-by` on clusters and an axle budget channel or budget |
| `AXLE_TF_DIR` | `azure-terraform-plan` or `gcp-terraform-plan`, `terraform plan -detailed-exitcode` only |
| `AXLE_FLEET_DIR`, `AXLE_CONFORMANCE_REPORT` | `azure-conformance` |

`azure-preflight` is `az account show`. It passes when the subscription state is Enabled. The rest of the runbook preflight stays on the card checklist.

Cost tag keys are the ones Terraform already sets: Azure `axle-managed-by`, `axle-installation`, `axle-profile`, and `axle-plane`; GCP `axle-managed-by` on the cluster. The check records keys and budget names, not secret values.

## Tests

```
node --test deploy/verify/test/*.test.mjs
```

The schema test fails if a manifest `verify` id has no check. HTTP and CLI are mocked. Nothing in the tests calls a customer environment.
