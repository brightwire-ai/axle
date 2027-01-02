# Runbook: migrating a legacy spoke to an Axle tenant

Plan Section 9 (Phase 7), PRD 23. Tooling: `tools/migrate/` (README there). The private, per-tenant
plan with names, hostnames, and inventories lives in the fleet repo under `docs/migration/`; this
runbook is the generic procedure and the parity requirements.

## Principles

1. The legacy project stays production and **read-only for the migration tooling** until a human
   cuts a tenant over. The tools only read from it (`kubectl get/exec` with `cat`/`find`/`tar -c`,
   `gcloud ... list`, `gcloud storage ls/rsync` as source). Two legacy operations are not reads and
   are left to the coordinator: `gcloud sql export` (writes an object in the legacy project) and any
   one-off Job in a legacy namespace (creates a Kubernetes object).
2. Tenants are **re-provisioned from packs** on Axle; only their data moves. Configuration is
   converted, never copied: the legacy `openclaw.json` was tenant-writable and carried base-owned
   settings (exec mode, providers, plugins) that the Axle base now owns (PRD 10.5).
3. **Memory and skills must be as good or better.** Memory files move verbatim with a sha256
   manifest; indexes are rebuilt; a recall test runs against every migrated spoke.
4. **Rollback is trivial until cutover**: the legacy spoke is untouched, so a failed migration is
   deleted on the Axle side and repeated.

## State classes

| Class | Legacy paths (under the gateway state dir) | Treatment |
|---|---|---|
| 1 identity/config | `openclaw.json`, `agents/accounts/bindings/mcp.local.json5`, `workspace/*.md` (SOUL, IDENTITY, USER, BRAND, AGENTS, HEARTBEAT, TOOLS), `agents/<id>/workspace/*.md`, `agents/<id>/agent/models.json` | exported as data, **converted**: roster `list` -> `entries`, per-persona `tools` -> department pack manifest, bot tokens -> Secret Manager + `${ENV}` placeholders, MCP entries -> governed gateway through the sidecar loopback proxy; identity files become the department pack's persona templates |
| 2 memory | `workspace/MEMORY.md`, `workspace/memory/*.md`, `agents/<id>/workspace/{MEMORY.md,memory/}`, MemPalace palace dir, `state/gmail-ingest` | **verbatim** to `workspace/`, `workspace/personas/<id>/`, `memory/mempalace/`, `runtime/state/gmail-ingest/`; sha256 manifest checked after import |
| 3 tenant skills | `workspace/skills/<name>` not in the seed manifest | triaged (`docs/plan/skill-triage-*.md`); kept ones to `tenant-skills/` (unsigned, tenant-owned); the rest dropped or rewritten into packs |
| 4 regenerable | `memory/*.sqlite` (memorySearch indexes), `.mempalace-venv`, `codex-home`, `browser`, `npm`, `state/openclaw.sqlite`, caches | **not migrated**; rebuilt on the new spoke |
| 5 residue | sessions/trajectories, `workspace/tmp`, `archive`, `cron`, `devices`, `identity`, `credentials`, `logs` | exported, **redacted** (`lib/redact.py`), archived to `gs://<project>-<slug>-backups/legacy/<ts>/`; never imported live. Cron jobs are re-authored on Axle (legacy stored them in the state sqlite) |

## Procedure

1. **Inventory** (read-only): `inventory.sh <slug>`; commit `inventory-<slug>.md` to the fleet
   `docs/migration/`. Decide: personas to keep, skills keep/drop, modules to opt in, channels.
2. **Terraform tenant** (needs-apply PR, never applied by tooling): add the slug to `tenant_slugs`
   -> tenant GSA, Workload Identity bindings, six tenant buckets, Secret Manager prefix IAM.
3. **Export**: `export-state.sh <slug>` (classes 1-3 staged locally, class 5 redacted to the backup
   bucket); `export-modules.sh <slug> --pvc --realm --buckets` prints the plan, `--execute` runs the
   reads that are possible from the operator seat (PVC tars from pods that have `tar`, realm read,
   bucket rsync). Database dumps: no legacy module pod carried both a dump client and its DSN, so the
   coordinator runs one of the two documented alternatives and drops the `.sql.gz` (plain pg_dump,
   `--no-owner --no-privileges`, gzip) into `${MIGRATE_HOME}/<slug>/modules/latest/<module>.sql.gz`.
4. **Convert**: `convert-overlay.py <slug> [--dm-open]` -> `converted/overlay/*.local.json5`,
   `department-pack/<slug>/`, `values-fragment.yaml`, `secrets-map.tsv`, `report.md`. Review the
   report (decisions, hostnames in persona texts, unported MCP servers). Routing: the converter adds a
   `{type: route, agentId: main, match: {channel: mattermost, accountId: default}}` binding for every
   Mattermost tenant. The legacy roster was a `list` with one `default: true` agent, which owned the
   channel's default account implicitly; with `agents.ownership=explicit` and more than one agent
   OpenClaw 2026.9.5 refused to guess and dropped the inbound message
   (`AgentSelectionRequiredError: ... account default routing has no explicit owner`; the
   2026-09-21 finding, DMs to the main persona's bot unanswered). The same refusal was
   confirmed on the current pin, OpenClaw 2026.10.35. DM policy: accounts keep the legacy
   `dmPolicy` (`pairing` answers a DM only after a pairing approval, which no operator path grants on
   Axle; `allowlist` keeps its user ids). `--dm-open` rewrites `pairing` to `open`; the internal tenant
   runs open, a customer tenant decides at cutover (checklist below).
5. **Provision**: `provision-spoke.sh <slug> --commit`; fleet PR (CI: yamllint, structure). Mint the
   tenant secrets listed in `provision-<slug>.md` (gateway token, MCP token + hash, LiteLLM virtual
   key with the tenant budget, Control API token, Pulse secrets, module DB passwords; databases and
   roles per `module-authoring.md` 5 + `sql-hardening.md`); `secrets-copy.sh <slug> --execute
   --from-overlay` for the values that must survive (bot tokens, `TWENTY_APP_SECRET`, Akaunting
   `APP_KEY`, integration credentials under `int--<server>--<slug>--*`). Wait for `spoke-<slug>`
   Synced/Healthy and the realm bootstrap to converge `client-<slug>`.
5a. **Microsoft tenants: CRM sign-in.** When the tenant signs in with Microsoft, pass `--microsoft-sso` (or
   provision after the realm brokers Microsoft: `tenantRealms[<slug>].identityProviders` `providerId: microsoft`).
   `provision-spoke.sh` then writes `twenty.auth.microsoft` and `AUTH_MICROSOFT_APIS_CALLBACK_URL` under the
   **twenty** entry and lists the human Entra steps in `provision-<slug>.md`: a separate multi-tenant app in the
   customer's tenant (Twenty uses the `common` endpoint; the realm's single-tenant broker app cannot be reused),
   redirect URIs `https://<slug>-crm.<domain>/auth/microsoft/redirect` and
   `.../auth/microsoft-apis/get-access-token`, assignment required, and
   `tenant--<slug>--TWENTY_MICROSOFT_CLIENT_ID` / `_SECRET` in Secret Manager before the fleet PR merges
   (`modules/twenty/README.md` "Sign-in methods", Microsoft spoke checklist). Fleet CI `twenty-auth` fails a
   PR that puts the block under another module or leaves it off a Microsoft spoke.
5b. **Overlay changes after import**: the sidecar's `apply-overlay-patch` directive patches
   `agents.local.json5` and `mcp.local.json5` only (`services/sidecar/src/overlay.js` contract). A
   binding or account-policy change is a `kubectl exec` edit of `bindings.local.json5` /
   `accounts.local.json5` in the gateway pod (`.bak` copy first, `openclaw config validate` in the
   gateway container afterwards) followed by the `restart` directive: the hybrid reload applies
   `dmPolicy` changes in place but `bindings` take effect only on restart (Brightwire 2026-09-21).
5c. **Crons from git** (`crons-import.sh <slug> [--dry-run]`): a spoke's standing gateway jobs are
   declared in `crons.yaml` at the root of its content repository (`brightwire-ai/<slug>-content`),
   one entry per job with owner persona, schedule, timeout, budget lane, necessity tag and the message
   (schema in `tools/migrate/lib/crons-plan.py`; the cron-job-authoring rules are enforced: isolated,
   light context, explicit timeout, `--no-deliver` unless a channel target is named). The tool converges
   the gateway to the file by `declarationKey` (add / edit / disable undeclared jobs under the tenant's
   prefix; `--prune` removes them) through `openclaw cron` in the gateway container; heartbeats,
   memory-core jobs and hand-made jobs outside the prefix are never touched. Legacy jobs are re-authored
   into the file, not copied (the legacy inventory and dispositions live in the fleet
   `docs/migration/<slug>-automations.md`); the pack-declared crons of card C06 replace the tool once
   the chart applies them.
6. **Import state**: `import-state.sh <slug> --restart`. Transport is a digest-pinned one-off Job
   co-located with the gateway pod (pod affinity on the hostname topology; Autopilot forbids node
   affinity on `kubernetes.io/hostname`; the sidecar mounts `/state` read-only outside
   `overlay/` and `tokens/`; the gateway container has no shell). Verification is `sha256sum -c`
   inside the pod. Fallback when the node has no room: fleet PR `gateway.replicas: 0` for the
   duration, then any node.
6b. **Relabel legacy memory** (`relabel-legacy-memory.sh <slug>`, idempotent; `--dry-run` first): every
   carried `MEMORY.md`/`memory/` moves under `legacy/` in each persona workspace with the LEGACY banner,
   a fresh `MEMORY.md` points at `ENVIRONMENT.md`, legacy `AGENTS.md` get the Axle preamble; the fleet
   values add `gateway.memory.search.extraPaths: [legacy]` so recall still covers the tree
   (`docs/runbooks/agent-memory.md` 9.2). For the internal tenant this runs right after the import; for
   a **customer tenant it is a cutover-day step** (checklist below): until cutover the legacy spoke keeps
   writing memory and `import-state.sh` re-runs for the final delta, and the relabel would have to be
   repeated. Casey decides per tenant; the tool does not run unattended.
7. **Import modules**: `import-modules.sh <slug> --pr`, wait for the module Application to run
   restore -> migrate -> verify, then `--unset --pr`. PVC contents with `--pvc`. A Mattermost
   restore is followed by the OpenID link (`mm-openid-map.sh <slug>`, section below) in the same
   or the next fleet PR: without it the first SSO login of every restored account fails.
8. **Test**: `test-spoke.sh <slug> --fleet-doc`; commit `test-<slug>-<ts>.md`. All checks PASS or
   SKIP with an accepted reason.
9. **Cutover** (human, one step per tenant; see the fleet plan's checklist): certificates for the
   legacy hostnames on the Axle edge, DNS repoint, pause the legacy gateway (`kubectl scale` on the
   legacy cluster), watch the first hour, keep legacy untouched for the rollback window.

## Spoke wiki

Every spoke, internal or customer, gets a wiki (`docs/runbooks/spoke-wiki.md`): `wiki/**` in the tenant's
private content repository, published to the tenant's own documents store and RAG index, kept current by the
tenant's own personas through the tenant-scoped Control API. Provisioning turns it on (`provision-spoke.sh`
writes `wiki.enabled: true` and the repo name); the customer decides which two personas are scribe and
reviewer. The hub never reads a spoke wiki; the product wiki (hub) is a different artefact with its own
distribution rule (next section).

## Product wiki and customer spokes

The product wiki (docs repo `axle-docs`, `wiki/**`; Fleet Operations Guide section 13) is published only to
the internal Brightwire tenant's documents store (`documents/product-wiki/`), where its Docs site and RAG
corpus pick it up. Customer spokes do **not** receive it: no tenant docs bucket other than Brightwire's is a
publish target, so a customer's agents and Docs site never see platform documentation unless a human enables
it for that tenant by adding the tenant's docs bucket as a publish target in the docs repo's workflow (a
deliberate, per-tenant step after cutover, never a default of provisioning or migration).

## Mattermost OpenID linking at cutover

Every tenant that restores a legacy Mattermost database runs this once after the restore.

Why: the restored `users` rows carry the legacy sign-in method, `authservice=''` (e-mail/password)
or `authservice='gitlab'` (the legacy realm through the GitLab-compatible provider) with the legacy
realm's ids in `authdata`. Axle Mattermost is OpenID-only (`MM_EMAILSETTINGS_ENABLESIGNINWITHEMAIL=false`
pinned by the chart) and looks a login up by `(authservice='openid', authdata=<OIDC sub>)`; when that
misses and the e-mail already exists with another method, the login stops with "There is already an
account associated with that email address using a sign in method other than openid". Nothing from the
operator seat can fix that: `PUT /users/{id}/auth` is local-mode only, `mmctl user migrate-auth` knows
ldap/saml only, and ad-hoc psql against a tenant database is not allowed (PRD M4). The fix is a module
hook that runs as the module identity inside the tenant namespace, from a map in the fleet.

1. Generate the map (read-only; Keycloak admin API with the hub admin password through a pipe, the
   restored accounts through `mmctl --local user list` over exec, or `--realm-only` when exec is not
   permitted for the seat):
   ```bash
   tools/migrate/mm-openid-map.sh <slug>          # prints the block; --write patches modules.yaml
   ```
   Output, per e-mail that exists on both sides (subs are the realm user ids, UUIDs, not secrets):
   ```yaml
         authLink:
           enabled: true
           users:
             casey@example.com: 11111111-2222-3333-4444-555555555555
   ```
   Mattermost accounts without a realm user are listed on stderr and stay as they are (they cannot
   sign in until a realm user with that e-mail exists; re-run the tool then).
2. Fleet PR: paste the block under the Mattermost entry's `values:` in `spokes/<slug>/modules.yaml`
   (the entry may also need the module chart version that carries the hook, `>= 0.0.0-dev.20260921` with
   `authLink`). Merge. The module Application goes OutOfSync (the pod template carries a hash of the map),
   auto-sync runs backup (-3) -> restore if set (-2) -> **authlink (-1)** -> the Recreate rollout (0, the
   server restarts and drops its user cache) -> verify (PostSync).
3. Watch: `kubectl -n spoke-<slug> logs job/module-mattermost-authlink` shows one line per e-mail
   (`linked (was authservice='', ...) -> openid, rows updated: 1`, `already linked`, or a `WARN`/`ERROR`)
   and a `done: linked=N already=N skipped=N errors=N` summary; the Job fails on an `ERROR` (malformed
   mapping, or a sub that is already the `authdata` of another account: `users.authdata` is UNIQUE).
   Then the user signs in with the SSO button; the account keeps its id, teams, channels and history.
4. Leave `authLink` in place: the hook is idempotent (an account already carrying `openid` + that sub
   with no password is a no-op) and documents who was linked. Unsetting it later renders no hook and
   rolls the server once more.

What the hook changes, per mapped e-mail whose account still uses e-mail/password or a service in
`authLink.fromServices` (default `['', 'gitlab']`; ldap/saml accounts are never touched):
`authservice='openid'`, `authdata=<sub>`, `password=''`, `failedattempts=0`, `emailverified=true`,
`updateat=now`. `mfaactive`/`mfasecret` stay: Mattermost enforces MFA only for e-mail and LDAP
accounts, OpenID logins never consult them. Values reach SQL only as psql variables (`:'email'`,
`:'sub'`), never by string interpolation. The chart test `modules/mattermost/chart/tests/test_authlink.sh`
covers quoting, hostile input, collisions and idempotency (against a real PostgreSQL with
`AUTHLINK_TEST_DSN`).

## Parity requirements

- **memorySearch**: legacy spokes used a hosted OpenAI embedding model; Axle routes every model
  call through LiteLLM (Vertex only). Requirement: a LiteLLM embedding deployment
  (`text-embedding-005` or `gemini-embedding-001` on Vertex) reachable with the tenant virtual key,
  and the base `agents.defaults.memorySearch` pointed at it. Indexes are rebuilt after import (restart
  directive or the first memory query); `test-spoke.sh` reports the index presence and runs the
  recall test. The recall test needs `gateway.http.endpoints.chatCompletions.enabled` in the tenant
  values for a conversational answer (`provision-spoke.sh` sets it through `baseConfigOverrides`).
  When that endpoint is disabled, `test-spoke.sh` verifies the facts through the main agent's
  `openclaw memory search` instead and records `memory-search` in the result. Current gateways
  use `workspace/main/MEMORY.md` and the per-agent database under `runtime/agents/main/agent/`;
  the suite asks the memory manager for its chunk count and vector index state rather than
  assuming the older `runtime/memory/*.sqlite` layout. A pass against current notes does not
  replace the import manifest or demonstrate parity with the source tenant's notes.
- **MemPalace**: every legacy spoke carried a palace directory and a local `mempalace-mcp` stdio
  server. The palace is copied verbatim to `memory/mempalace/`; the tool surface needs either
  `mempalace-mcp` in the gateway image (stdio, palace path under the state PVC) or a MemPalace module
  with an MCP server package behind the governed gateway. Until one exists the palace is preserved but
  not queryable; `convert-overlay.py` reports it as a pending server.
- **RAG**: the legacy `rag-api` per spoke with a `<slug>_rag` database. Needs the `rag-api` module
  (in progress). Vectors: copy when the embedding model is identical; otherwise re-embed from the
  source documents (the dump is kept either way).
- **Skills**: pack skills verified by hash (`/axle/skills`); tenant skills under `tenant-skills/` are
  compared with the triage list.
- **Exec**: legacy spokes ran `tools.exec.mode: full`; Axle denies `exec`/`process` (ADR-002).
  Skills that shelled out are rewritten or dropped per the triage; `test-spoke.sh` asserts the deny.

## Cutover checklist (template; one per tenant in the fleet plan)

1. `test-spoke.sh <slug>` green on the same day; `import-state.sh <slug>` re-run for the final memory
   delta, then `relabel-legacy-memory.sh <slug>` (legacy notes under `legacy/`, fresh `MEMORY.md`,
   `ENVIRONMENT.md` in every workspace; verify a "where do you run" question answers Axle / hub agents,
   a legacy question answers with the LEGACY label, and a business fact from the legacy notes is recalled).
1b. Spoke wiki (`docs/runbooks/spoke-wiki.md`): `wiki.enabled: true` is already in the provisioned values;
   confirm the customer's `wiki.scribe` / `wiki.reviewer` (two personas), the content repo's `wiki/` exists
   (template `docs/templates/spoke-wiki`, seeded with business facts from the relabelled legacy notes and
   the tenant's Boards/CRM/Threads names, sources cited), the `publish wiki` step is in the repo's workflow,
   and the daily `wiki-upkeep` cron exists on the gateway. Legacy memory is a seed source once; from cutover
   the spoke's own personas keep the wiki.
1c. DM policy decision: converted persona accounts keep the legacy `dmPolicy` (`pairing` / `allowlist`);
   on Axle a `pairing` account never answers a DM because nothing grants the pairing. Decide per tenant
   whether to open DMs (`convert-overlay.py --dm-open` before the final import, or edit
   `accounts.local.json5` in the pod and issue the `restart` directive; step 5b). Brightwire runs `open`
   (2026-09-21); `allowlist` accounts were left as configured. `test-spoke.sh` fails when an enabled
   Mattermost account has no route binding.
2. Certificate for the legacy customer hostnames on the Axle edge (Certificate Manager DNS
   authorization per hostname; needs-apply).
3. HTTPRoutes for the legacy hostnames on the spoke (Pulse, modules), mapped to the Axle services.
4. Announce; lower DNS TTLs the day before.
5. Repoint DNS for the customer hostnames to the edge address.
6. Pause the legacy gateway (`kubectl -n <legacy ns> scale deploy/openclaw-gateway --replicas=0`,
   Casey-executed); Mattermost bots on the legacy Mattermost stop answering.
7. Watch: gateway health, audit stream, first conversations, module logins (Microsoft tenants: "Continue with
   Microsoft" on the CRM sign-in page works for an assigned user; step 5a).
8. Rollback within the window: DNS back, scale the legacy gateway to 1; the Axle spoke stays for a
   second attempt.
9. After the retention window: legacy namespace paused, databases exported once more for the
   archive, then deleted with the project decommission (plan 9).
