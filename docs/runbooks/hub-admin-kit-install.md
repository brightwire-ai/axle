# Hub admin assistant kit install

The one section a hub install links to for the hub admin assistant: a workspace folder on the hub admin's workstation, authenticated to that hub's Axle MCP with the hub's responder service client (`axle-responder-<harness>`, or a dedicated assistant account on legacy hubs), and the `axle-assistant` poller that wakes the harness when work is queued. Design: [hub admin kit PRD](../prd/hub-admin-kit.md) sections 6.6 and 7 (F10, F11, HK-D7 as amended in v0.3, HK-D8). Tool reference: [`tools/axle-assistant`](../../tools/axle-assistant/README.md).

Nothing here changes a cluster. Fleet values are pull requests to the hub's fleet repository; the workstation steps are local.

Setup and delegation across the supported CLI harnesses are indexed in [hub assistant setup and delegation](hub-assistant-setup-and-delegation.md).

## Per-deployment macOS user

One macOS user per deployment (`tenant-a-admin`, then `tenant-d-admin`), not the hub admin's own desktop account. Claude Code
keeps its login in that user's login keychain, and the MCP config is that user's. The account that signs in to the
Axle MCP must be a member of the hub's hub-admin group (`axle-hub-admins` on Entra). Confirm that membership before
the first sign-in: a token from outside the group is 403, which is a different failure from 401 `invalid token`.
A 401 from this hub's Control API is [How to report a deployment issue](#how-to-report-a-deployment-issue).

A desktop login as that user unlocks the keychain for the session. To keep your own desktop signed in, SSH to the
Mac as that user instead:

1. System Settings → General → Sharing → Remote Login. Allow all users, or only the deployment user.
2. From your own Terminal: `ssh <user>@localhost`, then the deployment user's password. `whoami` prints that user.
3. Once per SSH session, before `claude`: `security unlock-keychain ~/Library/Keychains/login.keychain-db` with the
   same password. Claude Code and the MCP sign-in can then save their tokens.
4. If the keychain does not exist, the account has never logged in on the desktop. Create it once with
   `security create-keychain login.keychain-db` and type the account password at the prompt (do not pass it as an
   argument). Then `security default-keychain -s login.keychain-db` and
   `security list-keychains -d user -s login.keychain-db`. Unlock it as in step 3.
5. When `claude` or `/mcp` shows a sign-in URL, open it in a private window so the desktop user's sessions stay
   separate. Sign in with that deployment's Claude account, then the hub admin login at `auth.<zone>`.

`sudo -iu <user>` from your own Terminal has no login keychain, so the Claude or MCP token may not save. Each new
SSH session needs step 3 again. `exit` returns to your own shell.

Section 3 writes the workspace MCP config (`https://mcp.<zone>/mcp`). The first `claude` in that user's home still
has to sign in; the files do not carry a token.

## 1. Prerequisites

| Item | What | Who |
|---|---|---|
| Hub MCP edge | `https://mcp.<zone>` answers `GET /me` with a bearer. The hub install's conformance report is green | operator |
| Assistant identity (HK-D7 v0.3, HK-D8) | Service-client hubs (default) authenticate unattended runs through the `axle-responder-<harness>` service client below; interactive sessions sign in as a hub admin in `identity.hub_admins_group` (`hub-admins` on a Keycloak-only hub, `axle-hub-admins` on Entra). A dedicated assistant account is only needed on legacy hubs that still set `identity.assistant_principal` | hub admin (identity provider) |
| Responder client | `keycloak.realmBootstrap.hubRealm.responderClients` lists `axle-responder-<harness>` (for example `axle-responder-claude-code`) in the fleet `hub/values.yaml`; the realm bootstrap Job has written Secret `keycloak-client-axle-responder-<harness>` in the platform namespace. The fleet `mentionRouter` rule `hub-admin-assistant` lists the responder, and `mentionRouter.queue.callers` admits the client as kind `service-account` | operator, fleet pull request |
| Policy file | `policies/hub-admin.yaml` in the hub's fleet repository with `hub.slug`, `handles`, `channels`, and `hours` (plus optional `identity.hub_admins_group`). `identity.assistant_principal` is deprecated and optional for legacy hubs that still set it; its absence is never a blocker. Served read-only as the MCP tool `operator_policy` | hub admin, fleet pull request |
| Workstation | `python3` (an absolute path launchd or systemd can run; on macOS not the Command Line Tools stub), the harness CLI (`claude`, `cursor-agent`, or `codex`), and a checkout of this repository | hub admin |

The bootstrap writes files without the policy file or the MCP edge being reachable; the first check reports what is missing.

## 2. Load the responder secret

On a machine that can read the Secret, put the client secret into the workstation's secret store without printing it. One item per hub: service `axle-responder-<harness>.<slug>`, account `client-secret`. macOS:

```bash
security add-generic-password -U -s axle-responder-<harness>.<slug> -a client-secret \
  -w "$(kubectl -n platform get secret keycloak-client-axle-responder-<harness> -o go-template='{{.data.clientSecret}}' | base64 -d)"
```

Linux (Secret Service): pipe the same `kubectl … | base64 -d` into `secret-tool store --label axle-responder-<harness> service axle-responder-<harness>.<slug> account client-secret`. Never echo the value, paste it into a ticket or card, or keep it in a shell variable. Details: [Claude Code guide, Token](../../tools/axle-assistant/guides/claude-code.md#token).

## 3. Run the bootstrap

```bash
python3 tools/axle-assistant/bootstrap.py \
  --hub-mcp https://mcp.<zone> \
  --responder <harness> --harness <harness> \
  --dir ~/hub-admin-<slug>
```

Pass `--assistant-principal <assistant account email>` only on legacy hubs that still authenticate with a dedicated assistant account (`identity.assistant_principal`). `--harness` is `claude-code`, `cursor`, or `codex`. `--hub-slug` defaults to the folder name after `hub-admin-`. `--platform` defaults to `launchd` on macOS and `systemd` on Linux. `--issuer` defaults to `https://auth.<zone>/realms/hub`. The bootstrap refuses to overwrite an existing file; `--force` replaces the files it writes and leaves `jobs/` alone.

It writes `CLAUDE.md`, `AGENTS.md`, `.cursor/rules/hub-admin.mdc` (one template), `.mcp.json` and `.cursor/mcp.json` (MCP server `axle` at `https://mcp.<zone>/mcp`), `config.json` for the poller, `workspace.json`, the launchd plist or systemd unit with absolute paths, and `jobs/`. No token or secret is written. Per-harness notes: [Claude Code](../../tools/axle-assistant/guides/claude-code.md), [Cursor](../../tools/axle-assistant/guides/cursor.md), [Codex](../../tools/axle-assistant/guides/codex.md).

## 4. First check

The bootstrap runs `tokenCommand` and calls `GET <hub-mcp>/me`. A pass looks like this (values are placeholders):

```text
First check:
  PASS GET /me: role hub-admin, 58 tools including operator_identity, docs_list, docs_read

Next steps:
1. Sign in: open ~/hub-admin-<slug> in the harness and log in to MCP server `axle` (https://mcp.<zone>/mcp) as a hub admin on a service-client hub (or as the dedicated assistant account on a legacy hub).
2. In that signed-in session, check (MCP tool calls need the interactive login):
   - operator_identity: role hub-admin (matches `identity.assistant_principal` only on legacy hubs that set it)
   - docs_list docs/skills/hub-admin: lists README.md
   - operator_policy: hub.slug <slug> (absence of deprecated `identity.assistant_principal` is not a blocker)
   ...
5. Enable the poller: cp …/launchd/axle.assistant.<slug>.plist ~/Library/LaunchAgents/… && launchctl bootstrap gui/$(id -u) …

First check passed for GET /me. Finish step 2 in a signed-in session.
```

Failures and their fix:

| Output | Fix |
|---|---|
| `FAIL token: tokenCommand failed` | The secret item is missing or the client id or issuer is wrong (section 2) |
| `FAIL GET /me returned HTTP 401` | The responder client is not in the realm, or its token audience is not `mcp-axle` |
| `FAIL GET /me role is None` | The client's service account is not in the hub-admin group |
| `FAIL GET /me allowedTools is missing …` | The MCP edge image predates the tool; pin the current mcp-axle |
| `FAIL operator_identity names <x>, but this hub's assistant principal is <y>` | Only on legacy hubs that set `identity.assistant_principal` (or when `--assistant-principal` was passed): the harness is signed in as the wrong account. Log out of the MCP server and sign in as the configured assistant account |
| `FAIL operator_policy hub.slug is …` | The workspace points at another hub's MCP edge, or `--hub-slug` is wrong |

Step 2 needs the signed-in session because an MCP tool call uses the interactive OAuth login, not the poller's client-credentials token. Run the three calls in the harness, save the `operator_identity` and `operator_policy` output as JSON, and confirm:

```bash
python3 tools/axle-assistant/bootstrap.py --check-only --dir ~/hub-admin-<slug> \
  --identity-json identity.json --policy-json policy.json
```

That rerun ends `First check passed.` or exits 1.

Access outside the MCP server is a separate check. [Commissioning part D](hub-admin-assistant-commissioning.md) uses `kit/hub-admin-assistant/access-template.yaml` and **Pulse Admin › Integrations → Hub Admin Assistant access**.

## 5. Enable the poller

Test one wait first: `python3 tools/axle-assistant/axle_assistant.py --config ~/hub-admin-<slug>/config.json once` must log `idle` and must not start the harness. Then run the enable command the bootstrap printed:

- macOS: `cp ~/hub-admin-<slug>/launchd/axle.assistant.<slug>.plist ~/Library/LaunchAgents/` then `launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/axle.assistant.<slug>.plist`.
- Linux: copy `systemd/axle-assistant-<slug>.service` to `~/.config/systemd/user/`, then `systemctl --user daemon-reload && systemctl --user enable --now axle-assistant-<slug>.service`.

The log is `~/hub-admin-<slug>/jobs/axle-assistant.log` on macOS and the user journal on Linux. The first read in every session is `docs_read`, repo `platform`, path `docs/skills/hub-admin/README.md`, then `operator_policy`.

A second hub on the same workstation is a second folder with its own `--dir`, `.mcp.json`, secret item, and unit label. The kit never reads another hub's folder.

For the full commissioning walkthrough before unattended operation, see [hub-admin-assistant-commissioning.md](hub-admin-assistant-commissioning.md).

## 6. Rollback

1. Stop the poller: `launchctl bootout gui/$(id -u)/axle.assistant.<slug>` (macOS) or `systemctl --user disable --now axle-assistant-<slug>.service` (Linux), and remove the copied unit file. The mention router offers queued work to the next responder in the rule; nothing is lost.
2. If the responder should stop getting work at all, remove it from the fleet `hub-admin-assistant` rule (fleet pull request).
3. Delete the workspace folder and the secret item (`security delete-generic-password -s axle-responder-<harness>.<slug> -a client-secret`, or `secret-tool clear service axle-responder-<harness>.<slug> account client-secret`). Nothing else on the workstation was changed.

## How to report a deployment issue

The customer hub admin assistant stays on this hub. It diagnoses with a read-only Azure sign-in, and it changes
the cluster only by a pull request to this hub's fleet repository, which Argo CD applies. Brightwire's Axle MCP
is a different installation, so it has no view of this hub's server config. A live `az` or `kubectl` write drifts
from that repository, and Argo CD puts the cluster back.

Diagnose with a read-only Azure sign-in.

| Use | Leave alone |
|---|---|
| `az` reads (`show`, `list`, `get`), and `az aks get-credentials` for the cluster-user kubeconfig | `az aks get-credentials --admin`, and any `az` create, update, delete, or role change |
| `kubectl get`, `kubectl describe`, `kubectl logs` | `kubectl apply`, `edit`, `delete`, `patch`, `scale`, `exec`, `port-forward`, `debug`, `cp`, and `get secrets` |
| JWT claim names: `iss`, `aud`, `azp` or `appid`, `tid`, `oid` or `sub`, `roles` or `groups`, `exp` | The token, its signature, client secrets, private keys, kubeconfig credentials, and Secret objects |

The assistant's Azure identity is read-only. The recommended roles are Azure Reader on the hub subscription or its
resource groups, Azure Kubernetes Service Cluster User Role (the cluster-user kubeconfig), and Azure Kubernetes
Service RBAC Reader on the cluster (read-only access to most objects in every namespace; Secrets, roles, and role
bindings stay out). The operator seat uses the custom `cluster_readers` role instead, which includes pod logs
([Azure hub install](azure-hub-install.md#37-seat-access) section 3.7). This page does not change either assignment.

Decode claims without printing the token. Put the raw bearer, or a `Bearer ` header, in `TOKEN` without echoing it,
run the decoder, then `unset TOKEN`. Do not pass the token as an argument.

```bash
python3 - <<'PY'
import os, json, base64
raw = os.environ["TOKEN"].strip()
if raw[:7].lower() == "bearer ":
    raw = raw.split(None, 1)[1]
part = raw.split(".")[1]
part += "=" * ((4 - len(part) % 4) % 4)
claims = json.loads(base64.urlsafe_b64decode(part))
keep = ("iss", "aud", "azp", "appid", "tid", "oid", "sub", "roles", "groups", "exp")
print(json.dumps({k: claims[k] for k in keep if k in claims}, indent=2))
PY
```

Then take one path:

1. A configuration fix is a pull request to this hub's fleet repository. That covers a missing `controlApi.operator`
   block, a pin, or any other values change the runbook names. Argo CD applies the merge. Leave the live cluster
   unchanged.
2. A product defect is a case where those documented steps were followed and the product still failed. Control API
   HTTP 401 `invalid token` after `operator_identity` succeeds, once `hub/values.yaml` has the operator block and
   the pod has rolled, is that case. File it with `repos_issue_create` (`repo` `axle`) on this hub's Axle MCP.
   On a customer edge that call is signed with the edge's existing fleet App key and forwarded to the platform
   hub, which files it with the platform hub's fleet App. Do not use a PAT or `gh`. The
   [Deployment issue](../../.github/ISSUE_TEMPLATE/deployment-issue.md) template is the body shape.

Redact before the issue is written. The body carries symptoms; environment and versions (chart pin, image tags,
release); the claim names above and never the token; the commands run and their output after redaction; expected
versus actual; and what was already tried, including any fleet pull request. Replace a secret a command printed
with `[redacted]`. Leave tenant content (messages, documents, prompts, mail) out.
