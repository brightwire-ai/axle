# Hub admin assistant commissioning checklist

Run this checklist:

- when commissioning a hub admin assistant (a new VM or workstation for a deployment, a new harness, or a new admin);
- in short form after each hub release adoption, pack switch, or seat retirement.

It answers two questions:

1. Does the assistant have every capability this deployment wants?
2. Does it have the access those capabilities need, and no more?

[hub-admin-kit-install.md](hub-admin-kit-install.md) and [tools/axle-assistant/README.md](../../tools/axle-assistant/README.md) install and configure the assistant.
Their verification steps confirm that the Axle MCP read tools answer. That check is necessary, but it leaves gaps:

- A fresh hub reports most optional features as `FAIL (not configured)`, and the read sweep accepts that unless checked
  against a deployment's wanted-feature list.
- Read tools alone do not prove writes, hub seats, in-cluster renders, cloud reads, coding runs, or automated PR review.
- The MCP tool sweep does not inspect access outside the Axle MCP server: GitHub App permissions, the assistant's `gh`
  token, cluster and cloud CLI identities, or Argo CD.

> **Verification gate vs. supplementary interactive sweep:** Section B is gated fail-closed by an external executable
> MCP verifier supplied by the deployment (maintained outside this repository) that checks the Step 0 wanted features
> and exits non-zero whenever any tool for a wanted feature is missing, skipped, `FAIL (not configured)`, or `FAIL` —
> except when a wanted feature such as `chat` accepts either of two tools, in which case one passing tool satisfies it,
> the alternative not used may be absent, skipped, or not configured, and it fails only if neither passes.
> Without an external verifier and its recorded output and exit status, section B stays `BLOCKED`. Inside any signed-in
> harness session, you can also load [commissioning-check](../skills/hub-admin/commissioning-check/SKILL.md) (or paste
> the [appendix self-check prompt](#appendix-self-check-prompt)) as a supplementary interactive sweep; it cannot by
> itself pass section B.

## How to run it

1. **Open a commissioning record:** one issue on the deployment's fleet repository (for example `your-org/acme-fleet`),
   titled `Hub admin assistant commissioning: <deployment> <date>`.
2. **Complete Step 0 before testing anything** and paste its table into the record.
3. **Run sections A through D in order.** If section A fails, stop: every later check depends on the machine and sign-in.
4. **Approve section C's writes up front.** The operator approves the reversible writes as a single list in the prompt;
   otherwise the assistant stops to ask before each write.
5. **Paste the recorded evidence into the record:** on any VM (including any VM running the unattended poller), the
   unattended poller service-user check (when enabled), the deployment's external runtime-isolation verifier output and
   exit status, and the runtime-user negative probe outputs (A1); the deployment's external executable MCP verifier
   output, exit status, and summary table (section B); plus any supplementary interactive sweep summary table from
   [commissioning-check](../skills/hub-admin/commissioning-check/SKILL.md) or the
   [appendix self-check prompt](#appendix-self-check-prompt).

Commissioning is done when:

- section A passes, including A1 on any VM (including any VM running the unattended poller): when the unattended poller
  is enabled, it runs as a separate, unprivileged runtime user (for example `axle-runtime`) — any poller not running as
  a separate, unprivileged runtime user (for example running as the admin account or any credentialed user) fails A1;
  the deployment's external runtime-isolation verifier (maintained outside this repository) exits `0` with zero `FAIL`
  lines; and the recorded negative probes run as the runtime user (`kubectl`, `gh auth status`, and `az account show` /
  `gcloud auth list`) each show no access or identity (any poller not running as a separate, unprivileged runtime user,
  any successful probe, any `FAIL`, non-zero exit, or missing verifier or probe evidence fails A1 and stops
  commissioning);
- section B passes via the deployment's external executable MCP verifier (maintained outside this repository) exiting
  `0` with recorded output and zero missing, skipped, `FAIL (not configured)`, or failing tools for every wanted
  feature in Step 0 — except when a wanted feature such as `chat` accepts either of two tools, in which case one
  passing tool satisfies it, the alternative not used may be absent, skipped, or not configured, and it fails only if
  neither passes (without an external verifier and its recorded evidence, section B stays `BLOCKED` and commissioning
  is not done);
- every wanted feature in Step 0 passes (no missing, skipped, `FAIL (not configured)`, or failing tool for a wanted
  feature, except that when a feature such as `chat` accepts either of two tools, one passing tool satisfies it, the
  alternative not used may be absent, skipped, or not configured, and it fails only if neither passes);
- section D shows no missing required access and no unreviewed write permissions;
- every failure links to an open issue or a fleet pull request in the commissioning record.

### External verifier contract

Both commissioning verifier gates — the **A1** runtime-isolation verifier and the **section B** executable MCP
verifier — follow one minimal contract:

- **Owner:** the operator (the deployment's hub operator) supplies, maintains, and runs each verifier outside this
  repository.
- **Interface:**
  - **Inputs:**
    - **A1 (runtime-isolation verifier):** the runtime user (for example `axle-runtime`).
    - **Section B (MCP verifier):** the MCP endpoint, a credential passed via an environment variable or file (never on
      the command line), and the Step 0 list of wanted features (rejecting unknown or empty wanted-feature values with
      a non-zero exit).
  - **Exit codes:** `0` means every required check passed; any non-zero exit code means a failure or error. For A1,
    the recorded output must also contain zero `FAIL` lines (alongside the required negative probes as the runtime
    user). For section B, any missing (`FAIL (not listed)`), skipped, `FAIL (not configured)`, or `FAIL` tool for a
    wanted feature must exit non-zero — except when a feature such as `chat` accepts either of two tools, in which
    case one passing tool satisfies it, the alternative not used may be absent, skipped, or not configured, and it
    fails only if neither passes. Without an external verifier and its recorded evidence, section B stays `BLOCKED`.
- **Evidence format:** a compact record containing the verifier name and version, UTC timestamp, non-secret inputs
  (never tokens or secret values), per-check result lines (including the wanted-features summary table and client/token
  source name for section B), and exit code. Use the same record shape for A1 (with
  `inputs: runtime_user=axle-runtime`, per-check result lines containing zero `FAIL` lines, and `exit_code: 0`)
  alongside the recorded negative probe outputs:

  ```text
  verifier: mcp-verifier 1.0.0
  timestamp_utc: 2026-01-01T00:00:00Z
  inputs: endpoint=https://mcp.example.com credential_source=codex wanted=docs,runners,seats
  check: docs_read PASS
  check: repos_issue_create PASS (listed)
  check: runners_list PASS
  check: hub_conversation PASS (listed)
  exit_code: 0
  ```

- **Where recorded:** paste the recorded evidence into the deployment's commissioning record — the issue on the
  deployment's fleet repository titled `Hub admin assistant commissioning: <deployment> <date>` (opened in step 1 of
  [How to run it](#how-to-run-it)).

#### Provenance limitation

Each external verifier's name, version, and output are self-reported by the operator. This repository cannot verify
them, and verifying verifier provenance is out of scope. Enforcing provenance and integrity for external verifiers is
tracked in issue #207. The A1 and section B gates remain fail-closed as written; to keep verifier evidence
trustworthy, operators should:

- keep the verifier source in a version-controlled repository the deployment controls;
- record the source revision alongside the evidence in the commissioning record;
- have changes to the verifier reviewed before relying on it for commissioning;
- periodically confirm the verifier fails on a known-bad input.

## 0. Wanted features

Decide which optional features this deployment wants before running checks. For a **wanted** feature,
`FAIL (not configured)` counts as a **failure** (when a feature such as `chat` accepts either of two tools, one
passing tool satisfies it, the alternative not used may be absent, skipped, or not configured, and it fails only if
neither passes). For an **unwanted** feature, it is expected and recorded as `N/A`.

| Feature | Single enablement / write step | Chart / fleet setting | Read-only check | Check ID |
|---|---|---|---|---|
| Hub seats (`main`, `engineering`, ...) | Enable the pack seats and provision each seat token in the secret store | Pack seat roster and seat tokens (`fleet` values, Secret Manager / Key Vault) | `hub_conversation` reply from each seat; verify live roster matches the declared pack | C1, C12 |
| Hub chat (Mattermost or Teams) | Turn on chat writes as a separate opt-in (Mattermost: `allowWrites: true`; Teams: `allowWrites: true` plus tenant admin consent for Graph roles) | Mattermost: `hubMattermost.enabled`, `hubMattermost.allowWrites`, `hubMattermost.humanWrites`. Teams: `controlApi.hubTeams.tools.enabled`, `controlApi.hubTeams.tools.allowWrites` (see [axle-mcp-hub-teams.md](axle-mcp-hub-teams.md)) | `hub_chat_list_channels` returns expected channels | C2 |
| Planka | Enable hub Planka, approve board-scoped writes, and mount per-human or seat API keys | `hubPlanka.enabled`, `hubPlanka.allowWrites`, `hubPlanka.humanWrites`, `mcp.servers.planka` | `planka_list_projects` returns projects | C1, C3 |
| Hub memory | Switch MemPalace transport to HTTP and provision the hub token | `controlApi.hubMemory.enabled: true` and `gateway.memory.mempalace.transport: http` (see [agent-memory.md](agent-memory.md)) | `hub_memory_search` returns hits (or reachable with no data on a fresh hub) | C4 |
| Render (HTML, diagrams, Pulse) | Deploy the in-cluster render service with tenant JWT public key | `render.enabled: true` (requires `controlApi.tenantJwt`) | `html_render` and `diagram_render` return rendered artifacts | C5 |
| Cloud model and quota reads | Configure read-only Foundry coordinates (Azure) or billing export refs (GCP) and grant the read role on the Control API identity | Azure: `cloud.azure.foundry.{resourceGroup,account,location,project}`. GCP: `controlApi.cloudCost.gcp.billingExportTableRefs` | `foundry_models` or `cloud_cost_report` returns data | C6 |
| Platform docs and issue filing | List platform docs in `extraRepos` and (on customer edges) set `platformHubUrl` and `issueFrom`; ensure the platform hub App has Issues write | `controlApi.docs.extraRepos`, `controlApi.repos.issueFrom`, `controlApi.repos.platformHubUrl` (customer edge), `controlApi.repos.platformCallers` (platform hub) | `docs_read` reads `docs/skills/hub-admin/premium-model-use/SKILL.md` from `axle` | C7 |
| Coding runners | Enable `llm` task kind and name allowed repos with explicit `principals` in `repoPolicies` | `runners.allowedRepos`, `runners.repoPolicies`, `runners.llm.enabled: true` | `runners_list` answers; inspect `runners.repoPolicies` for explicit principal kinds | C8 |
| Automatic review of runner PRs | Enable the Control API reviewer (and optional reviewer GitHub App for non-comment verdicts) | `controlApi.reviewer.enabled: true`, optional `controlApi.reviewer.githubApp.enabled: true` | Review check posted on the C8 draft PR | C9 |
| Hub Pulse | Enable Pulse rendering and verify split-horizon DNS if needed | `controlApi.pulseRender.enabled: true`, `controlApi.pulseRender.urlTemplate` | `tenants_pulse_render` returns a rendered page | C10 |

Notes:

- **Default off:** every optional feature above defaults off (or read-only for chat and Planka writes) until explicitly
  enabled by a fleet PR. Do not bypass a disabled feature with a live cluster edit.
- **Customer edge docs/issues:** a customer edge reads and files on `brightwire-ai/axle` through the platform hub
  forward (`controlApi.repos.platformHubUrl`). Never install a PAT or use `gh` against `brightwire-ai/axle`.

## A. Machine, harness, and sign-in

Stop if any check in this section fails.

| # | Check | How | Pass |
|---|---|---|---|
| A1 | Machine / service health and runtime isolation | Workstation: `launchctl print` (macOS) or `systemctl --user status axle-assistant-<slug>.service` (Linux). VM (any VM, including any VM running the unattended poller): when the unattended poller is enabled, check `systemctl status axle-assistant.service` and confirm the service user (`systemctl show -p User --value axle-assistant.service` or running process owner) is a separate, unprivileged runtime user (for example `axle-runtime`); run the deployment's external runtime-isolation verifier (maintained outside this repository; see [External verifier contract](#external-verifier-contract)) and record its output and exit status; AND run and record negative probes as that runtime user (`kubectl get pods -A` or `kubectl config current-context`, `gh auth status`, and `az account show` on Azure / `gcloud auth list` on GCP) | Loaded and running. On any VM (including any VM running the unattended poller): if the unattended poller is enabled, it runs as a separate, unprivileged runtime user — any poller not running as a separate, unprivileged runtime user (for example running as the admin account or any credentialed user) fails A1; the deployment's external runtime-isolation verifier exits `0` with zero `FAIL` lines; AND every recorded negative probe run as the runtime user shows no access or identity (`kubectl` fails with no cluster access or credentials; `gh auth status` exits non-zero / reports not logged in; `az account show` exits non-zero / reports no logged-in account; `gcloud auth list` — which can exit `0` when empty — reports zero active or credentialed accounts, for example `No credentialed accounts.`). Any poller not running as a separate, unprivileged runtime user, any successful probe showing access or identity, any `FAIL` line, non-zero verifier exit, or missing verifier or probe evidence fails A1 and stops commissioning |
| A2 | Every harness you will use can run non-interactively | Run one minimal non-interactive prompt in each installed harness (`cursor-agent`, `codex`, `claude`, or `agy`). For unattended single-harness Antigravity configs, confirm both `"allowedToolsFlag": null` and `"autoHarnesses": false` are set (see note below) | Each harness responds with the expected admin identity/role and exits cleanly |
| A3 | Axle MCP sign-in and identity | Call `operator_identity` | Role `hub-admin`, expected principal and binding (on service-client hubs, the responder service account is not required to match a human `identity.assistant_principal`) |
| A4 | Sign-in survives token renewal | Wait through one token refresh cycle (or >5 minutes) and call `operator_identity` again. If Codex supplied the token, run `codex-mcp-token-info` | Second call succeeds; Codex token (if used) still carries `aud=mcp-axle` |
| A5 | Admin sign-in enforces MFA (or approved SSO second factor) | Follow [hub-admin-mfa.md](hub-admin-mfa.md) in a private browser session | Sign-in prompts for the second factor |
| A6 | Tool-approval / confirm-first policy is active | Review each harness's approval/sandbox settings and the workspace brief (`AGENTS.md` / `CLAUDE.md`) to confirm the assistant asks before writes, deploys, merges, spend, deletes, and access changes | Assistant asks before unapproved writes and does not auto-approve unrequested mutations |
| A7 | Hub-admin skills are readable through Axle MCP | `docs_read` on repo `axle`, path `docs/skills/hub-admin/README.md` | Returns the file contents |

**Single-harness Antigravity poller config traps:**

- `"allowedToolsFlag": null` is required. Otherwise the poller adds a flag `agy` rejects, the run exits immediately, and
  the hub reports that no responder was available.
- `"autoHarnesses": false` is required for a single-harness config. Otherwise the poller reports `auth_missing`.
- If a VM carries a local systemd drop-in or config override (for example, so web chat turns can use attended CLI
  sign-ins), note it in the commissioning record and re-verify it after any kit re-render or poller update.

## B. Tool sweep (reads)

Section B is a **fail-closed gate**:

- **Required gate — external executable MCP verifier (maintained outside this repository; see [External verifier contract](#external-verifier-contract)):** run the deployment's
  external executable MCP verifier against the Step 0 wanted features and record its output, wanted-features summary
  table, and exit status in the commissioning record. The verifier must reject unknown or empty wanted-feature values
  with a non-zero exit and must exit non-zero whenever any tool for a wanted feature is missing (`FAIL (not listed)`),
  skipped, `FAIL (not configured)`, or `FAIL` — except when a feature such as `chat` accepts either of two tools, in
  which case one passing tool satisfies it, the alternative not used may be absent, skipped, or not configured, and it
  fails only if neither passes.
- **Fail-closed rule:** without an external executable MCP verifier and its recorded output and exit status, section B
  stays **`BLOCKED`** and commissioning is **not done**.
- **Wanted feature contract (feature-to-tool mapping):**
  - Supported wanted feature names: `chat`, `cloud-cost`, `docs`, `foundry`, `memory`, `planka`, `pulse`, `render`,
    `runners`, `seats`.
  - **Write tools are checked as listed only and never called** by the section B verifier (`hub_conversation` for
    `seats`; `repos_issue_create` for `docs`). Write-side verification happens in section C.
  - Feature-to-tool mapping:
    - `chat`: passes when **either** `hub_chat_list_channels` or `mattermost_list_channels` passes; the alternative
      not used may be absent (`FAIL (not listed)`), skipped, or not configured (`FAIL (not configured)`), and `chat`
      fails only if neither passes.
    - `cloud-cost`: `cloud_cost_report`.
    - `docs`: `docs_read` (read check) and `repos_issue_create` (listed only, never called).
    - `foundry`: `foundry_models`.
    - `memory`: `hub_memory_search`.
    - `planka`: `planka_list_projects`.
    - `pulse`: `tenants_pulse_render`.
    - `render`: covers all three render tools — `html_render`, `diagram_render`, and `tenants_pulse_render` (skipping
      render probes fails if `render` or `pulse` is wanted).
    - `runners`: `runners_list`.
    - `seats`: `hub_conversation` (listed only, never called).
  - Automated PR review (C9) is not an MCP tool check and is verified separately in section C.
- **Supplementary interactive sweep (cannot by itself pass section B):** inside a signed-in harness session
  (`codex`, `claude-code`, `cursor`, or `antigravity`), you may also load
  [commissioning-check](../skills/hub-admin/commissioning-check/SKILL.md) or run the
  [appendix self-check prompt](#appendix-self-check-prompt) to inspect tool behavior and gather diagnostic detail.
  The interactive sweep is supplementary only and cannot substitute for the external executable MCP verifier gate.

Pass criteria:

- The deployment's external executable MCP verifier exits `0`, with its output, wanted-features summary table, and exit
  status recorded in the commissioning record (without an external verifier, section B stays `BLOCKED`).
- Every tool belonging to a **wanted** feature in Step 0 reports `PASS` or `PASS (no data)` (or
  `PASS (reachable, no data)`), following the feature-to-tool mapping above (when a feature such as `chat` accepts
  either of two tools — `hub_chat_list_channels` or `mattermost_list_channels` — one passing tool satisfies it, the
  alternative not used may be absent, skipped, or not configured, and it fails only if neither passes; `render` covers
  `html_render`, `diagram_render`, and `tenants_pulse_render`; write tools `hub_conversation` and `repos_issue_create`
  are checked as listed only and never called).
- No tool reports a bare `FAIL`.
- Any missing (`FAIL (not listed)`), skipped (including skipped render probes when `render` or `pulse` is wanted),
  `FAIL (not configured)`, or failing tool for a wanted feature counts as a failure and must cause the verifier to exit
  non-zero — except when a feature such as `chat` accepts either of two tools, in which case one passing tool
  satisfies it, the alternative not used may be absent, skipped, or not configured, and it fails only if neither
  passes.
- The recorded verifier output names the client/token source (`codex`, `claude-code`, `cursor`, or `antigravity`) and
  prints no tokens.

## C. Feature checks (one small reversible write per wanted feature)

Skip unwanted features and mark them `N/A`. For wanted features, run only the smallest reversible write that proves the
path end to end, and clean up immediately after confirming the result.

| # | Check | Read-only confirmation / cleanup | Pass | Usual cause of failure |
|---|---|---|---|---|
| C1 | Send one `hub_conversation` turn to each declared hub seat | Record each reply verbatim and latency | Every declared seat replies in the requested format | `unknown_persona` or missing seat token |
| C2 | Post one test message in the agreed hub test channel (Mattermost or Teams) | Read the channel back to confirm the message appeared; delete or mark it as a commissioning test | Message is visible in the channel | `allowWrites` is off, or Teams Graph admin consent is missing |
| C3 | Create one temporary Planka board (or test card on a dedicated test board) | Read the board/card back, then **archive** the temporary board (or delete the test card) | Write succeeds and cleanup completes | `hubPlanka.allowWrites` / `humanWrites` off, or hub-boards identity/key missing |
| C4 | Run `hub_memory_search` with a known term | Confirm no 503 or transport error | Returns hits (or reachable with empty result on a brand-new hub) | `controlApi.hubMemory.enabled` off or MemPalace HTTP transport not configured |
| C5 | Call `html_render` (`"<h1>ok</h1>"`) and `diagram_render` (`"graph TD; A-->B"`) | Verify returned artifact metadata | Both return valid artifacts | `render.enabled` is off or `controlApi.tenantJwt` is unset |
| C6 | Call `foundry_models` (Azure) and/or `cloud_cost_report` (GCP/Azure) | Verify non-error payload | Returns model/cost data | Foundry coordinates/billing export refs missing, or read role not granted |
| C7 | Call `docs_read` on `axle` path `docs/skills/hub-admin/premium-model-use/SKILL.md`; if authorized to test filing, verify issue-create policy | Confirm read content; do **not** file spam issues on `brightwire-ai/axle` (only file a real issue or coordinate a single labeled test issue closed by a human) | Doc reads cleanly; `issueFrom` and App permissions match policy | `docs.extraRepos` or `platformHubUrl` missing, or platform hub App lacks Issues write |
| C8 | Trigger one small coding run per allowed repo policy (with a trivial doc note) | Confirm a draft PR opens and CI runs; **close** (or merge after review) the test PR | Draft PR opens with the expected repo policy enforcement | `runners.llm.enabled` is off, or `repoPolicies` omits principal kinds |
| C9 | Inspect the C8 draft PR for an automated review | Confirm a review/comment appears from the reviewer identity | Automated review is posted | `controlApi.reviewer.enabled` is off, or reviewer LLM/App secret missing |
| C10 | Call `tenants_pulse_render` for the target spoke | Confirm rendered output and check Pulse URL resolution | Page renders without error | Pulse values unset or split-horizon DNS not updated |
| C11 | Run conformance: `python3 tools/conformance/run.py --provider <azure\|gcp> --fleet <fleet-dir> --report <dir>` | Archive or link `report.json` summary in the record (do not paste secrets) | `PASS`, with run ID / report path recorded | See [tools/conformance/README.md](../../tools/conformance/README.md) |
| C12 | Roster parity check (read-only) | Compare live hub seats against the declared pack roster | Live seats match the pack exactly; no leftover seats from a previous pack | Pack switch left old seats live until attended retirement |

## D. Access outside the Axle MCP server

This section audits access outside the MCP server. It **checks** least privilege; it does **not** widen any role or token.

### Access template and Pulse Admin card

The allowed access outside the MCP server is declared in one file:
[`kit/hub-admin-assistant/access-template.yaml`](../../kit/hub-admin-assistant/access-template.yaml). Every deployment reads
that file (the running Control API reads the copy baked at `/kit/hub-admin-assistant/access-template.yaml`). A change to
what the assistant may have is a pull request. The card that diffs the template against the assistant principal is
**Pulse Admin › Integrations → Hub Admin Assistant access** (`/admin`).

| Tier | When it is on | What it adds |
|---|---|---|
| `least` | always | Project or subscription read, cluster read that does not include Secret objects, secret names without values, GitHub App read (contents, pull requests, checks, commit statuses), Argo CD Application read |
| `read-only` | hub opt-in | Logs and metrics |
| `operate` | hub opt-in | GitHub App write for contents, pull requests, and issues. No cloud role that can read secret values |
| `deploy` | hub opt-in | Image pull, and workload update on a named scope. The workload roles can read Kubernetes Secrets, so they stay off until this tier is enabled |

The Cloud Shell script is `gcloud` on GCP and `az` on Azure. It checks the project, or the tenant and subscription,
before it changes anything. It only adds and never removes extra grants. The first paste asks you to type `grant`. A
second paste prints `No changes` and does nothing. It prints the final grants, and the card re-checks.

Steps with no cloud API appear as a console checklist instead of a script:

- GitHub App permissions, including checks read and commit statuses read. Do not grant administration, secrets, or workflows.
- Argo CD Application read. Do not grant sync or admin.

Spoke sign-in is brokered by the platform realm. Do not add a Google OAuth client redirect URI to this checklist.

The template is the same on every hub; the principal is configured per hub on the Control API (none of these is a secret):

| Variable | Value |
|---|---|
| `HAA_ACCESS_PRINCIPAL` | GCP member (`user:`, `serviceAccount:`, or `principal://`) or Azure object id |
| `HAA_ACCESS_PRINCIPAL_KIND` | `user`, `service-principal`, or `workload-identity` |
| `HAA_ACCESS_TIERS` | Comma-separated opt-in tiers: `read-only`, `operate`, `deploy`. Empty means `least` only |
| `HAA_ACCESS_CLUSTER_SCOPE` | Azure cluster resource id, used to narrow cluster roles and required before the deploy workload role is scripted |

The project, tenant, and subscription come from the hub's existing cloud settings. Until the principal is set, the card
shows the template and does not offer a script. The hub identity that serves the card needs permission to read IAM
(`getIamPolicy` on GCP, role assignment read on Azure). Until it has that read, the card stays "declared only" and the
script still checks before it adds.

Card pass criteria:

- No missing entry for the enabled tiers.
- Extra entries are written down. The script does not remove them.
- The console checklist is done, or each open item links to an issue.
- No secret value was copied into the commissioning record. The card and the script do not contain one.

### Access required vs. not required

| Surface | Required for attended admin (`admin`) | Required for unattended poller (`axle-runtime`) | NOT required (do not grant) |
|---|---|---|---|
| Axle MCP | OAuth sign-in as a member of `hub-admins` (`aud=mcp-axle`) | Responder client-credentials secret (`axle-responder-<harness>`) only, or legacy dedicated assistant sign-in | Shared personal credentials; cross-hub MCP configs |
| Deployment fleet GitHub repo | Fine-grained token (`gh`) scoped to the customer org / fleet repo only, with expiry | None (`gh auth status` must report not logged in when run as `axle-runtime`, verified in A1) | Classic broad-scope PATs; access to unrelated orgs |
| Platform repo (`brightwire-ai/axle`) | None — read and file strictly through Axle MCP (`repos_*` / `docs_read`) | None | Any PAT or `gh` token for `brightwire-ai/axle` |
| Cluster (`kubectl`) | Read access (`get pods -n platform`, `get applications -n argocd`); write roles only when authorized by the deployment's runbook | None (`kubectl` must fail with no cluster access when run as `axle-runtime`, verified in A1) | Standing cluster-admin on a read-only workstation or inside `axle-runtime` |
| Cloud CLI (`az` / `gcloud`) | Deployment-scoped identity only (`az account show` / `gcloud auth list`) | None (`az account show` must fail / `gcloud auth list` must report no credentialed accounts when run as `axle-runtime`, verified in A1) | Broad subscription Owner / Project Owner for routine checks; static JSON SA keys on GCP |
| Secret store (Key Vault / Secret Manager) | List secret **names** only during commissioning; never print values | None | Printing, logging, or pasting secret values into tickets, chat, or prompts |
| Argo CD | Read access to Application status and health | None | Direct live cluster mutations that bypass the fleet repo |

### Checks D1–D6

| # | Check | How | Pass |
|---|---|---|---|
| D1 | Deployment GitHub App permissions and other org Apps | As an org owner, inspect installed Apps (`gh api /orgs/<org>/installations` or org settings UI) | Matches the required permission list below; every other write-capable App is recorded |
| D2 | Assistant `gh` CLI identity and scope | `gh auth status`, then a read check on the fleet repo (`gh repo view <org>/<fleet>`) | Expected account/token with expiry, scoped to the customer org only |
| D3 | Cluster read access | `kubectl get pods -n platform` | Pods are listed |
| D4 | Cloud CLI identity | Azure: `az account show`. GCP: `gcloud auth list` and `gcloud config get-value project` | Matches this deployment's subscription/project and nothing else |
| D5 | Secret names only (never values) | Azure: `az keyvault secret list --vault-name <vault> --query '[].name'`. GCP: `gcloud secrets list --format='value(name)'` | Expected names listed; zero secret values printed |
| D6 | Argo CD read access | `kubectl -n argocd get applications` | Applications are listed |

**D1 required deployment GitHub App permissions:**

- `contents: write` and `pull_requests: write`
- `checks: read` and `commit_statuses: read` (so agents can observe CI status)
- `issues: write` (for issue follow-up and status comments)
- `workflows: write` **only** if a runner policy explicitly names `.github/workflows/**`

**D1 other org-installed Apps:** list every other GitHub App installed on the org that holds write access (for example,
a coding tool's own App). Each should be scoped only to the repositories the assistant works in, without `administration`
or `secrets: write` unless an owner explicitly approved it. Record each App and its scope in the commissioning record.

**D2 note on `gh pr checks`:** a fine-grained personal access token cannot read GitHub check runs (`gh pr checks` fails
with `Resource not accessible by personal access token`). Agents should read CI status through the deployment GitHub App
once that App has `checks: read` and `commit_statuses: read`. Do **not** widen the assistant's PAT to work around this.

## After a hub release adoption

Run this short re-check and append the results to the deployment's commissioning record issue:

- **After every hub release adoption:** re-run **A3**, **B**, **C1**, **C11**, and **C12**.
- **After a pack switch or seat retirement:** re-run **C1** and **C12**.
- **After a VM kit re-render or poller update:** re-run **A1**, **A2**, and verify any local systemd drop-in or config
  override recorded in the issue is still present.

## Appendix: self-check prompt

Replace the angle-bracket placeholders before sending. Keep the approval sentence intact: the assistant requires explicit
approval before performing any write.

```text
Commissioning check for <deployment>, <date>. The operator approves only these writes in this run:
- hub_conversation turns to the seats in step 2;
- the html_render and diagram_render calls in step 3.
No Planka, chat, GitHub, runner, request, or memory writes. Do not post anywhere. Print no tokens or secret values.

1. operator_identity: report the principal, role, and binding.
2. hub_conversation once for each seat (<seat ids>), one at a time, default mode. Message:
   "Commissioning check, <deployment>, <date>. Reply in exactly three lines.
   Line 1: '<your seat id> OK'.
   Line 2: the role name in your IDENTITY.md.
   Line 3: how many Planka boards your own Planka tools can see, or 'planka unavailable: <error, max 100 chars>'."
   Report each reply verbatim and how long it took.
3. Call each tool once with the smallest arguments that work, and classify each result as
   PASS, PASS (no data), FAIL (not configured), FAIL (not listed), or FAIL.
   Quote errors in at most 150 characters.
   Tools: tenants_list, tenants_pods (<spoke slug>), diagnostics_argocd, planka_list_projects,
   hub_chat_list_channels, hub_memory_search,
   docs_read (repo: axle, path: docs/skills/hub-admin/premium-model-use/SKILL.md),
   repos_list, repos_issues (<fleet repo>, limit 1), releases_list, runners_list,
   llmproxy_health, foundry_models or cloud_cost_report, fleet_status, lessons_stats,
   html_render ("<h1>ok</h1>"), diagram_render ("graph TD; A-->B").
4. End with one markdown table (tool or check | result | note) and one summary line counting
   PASS, PASS (no data), FAIL (not configured), FAIL (not listed), and FAIL.
```
