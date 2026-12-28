# Content-repo site standard

The files a tenant content repo needs for the website module. The bytes the
provisioner writes are `services/control-api/templates/content-repo/`
(`check-site.sh` is the source of the site step; `CODEOWNERS` is the owner
block). This page is the human checklist. The owner placeholder `__OWNER__`
defaults to `@clean-casey`. Pass `@org/team` only when that GitHub team
already exists. A CODEOWNERS line that names a missing team is ignored, so
nobody is required. Auth stays whatever `publish.yml` already has for that
tenant. It is not copied from Brightwire.

A new `module-optin` for `site` opens one content PR with:

| Path | What it does |
|---|---|
| `.github/workflows/publish.yml` | Embedded Brightwire site check. Push to `main` and `site-preview/<slug>`, tags `site-v*`. The heavy publish job runs on `main` and `site-v*` and still waits on gitleaks and the npm schema. A push to `site-preview/<slug>` runs `publish-preview` (site check and the dev upload, no `needs`). Both dev paths write `website/src/main/` (last push wins) and `website/src/main/.published` last. A `site-v*` release writes `website/release.published` last. Brand, dashboards, kiosk, docs and wiki stay on `main`. |
| `.github/CODEOWNERS` | `/site/pages/**/*.astro` and `/site/components/` carry no hub person owner (reviewed by the tenant reviewer seat); `/site/site.yaml`, `/site/redirects.yaml` and `/.github/` default to `@clean-casey` (or the `--owner` override) |

The site check is embedded in the workflow. The content structure check refuses
`.sh` outside `kiosk/`, so `.github/axle/check-site.sh` is not written into the
content repo. There is no separate `site-preview.yml`.

## Dashboard validation, dataset producers, publish removal, and text-is-data checks

Four helper scripts in `services/control-api/templates/content-repo/` implement
the Phase 2 and Phase 6 content-repo checks from the [Spoke build lane PRD](../../prd/spoke-build-lane-prd.md):

| Template script | What it checks / does |
|---|---|
| `check-dashboards.mjs` | Validates both `pulse.dashboard.v1` and `pulse.dashboard.v2` documents under `dashboards/` against [`schemas/pulse-dashboard.v1.json`](../../../schemas/pulse-dashboard.v1.json) and [`schemas/pulse-dashboard.v2.json`](../../../schemas/pulse-dashboard.v2.json) conventions, enforces `visibility: "shared"` and unique `section/id` keys, and checks every column referenced by a v2 dashboard against datasets declared locally under `datasets/` (`datasets/<name>/manifest.json`, `datasets/<name>.json`, `datasets/<name>.yaml`, and tenant-declared `datasets/<name>/producer.{json,yaml,yml}` or `datasets/<name>.producer.json`). Emits a warning if a dataset is not declared locally and fails hard (exit 1) when a declared dataset is missing a referenced column. |
| `check-dataset-producers.mjs` | Validates tenant-declared dataset producers (`pulse.dataset-producer.v1`, [`schemas/pulse-dataset-producer.v1.json`](../../../schemas/pulse-dataset-producer.v1.json)) under `datasets/<name>/producer.{json,yaml,yml}` or `datasets/<name>.producer.json`. Enforces allowlisted spoke-safe kinds (`static-csv`, `static-json`, `derived-query`, `scheduled-export`), rejects unknown fields, embedded credentials, path traversal / symlink escapes, `publicSafe: true` with restricted `audience`, duplicate names or columns, CSV/JSON data-column mismatches, manifest column conflicts, and `derived-query` dependency cycles. |
| `publish-remove.mjs` | Publishes validated `dashboards/` documents to `dashboards/shared/<section>/<id>.json` and records every managed key in `dashboards/shared/.published-manifest.json` (`axle.content-publish-manifest.v1`). On subsequent runs (including rollbacks), removes deleted repository documents **only** if they appear in the prior publish manifest—never deleting unrelated or UI-authored objects it did not publish. Supports `--dest-dir <dir>` (local), `--dest gs://<bucket>` (GCP), and `--dest az://<account>/<container>` (Azure), plus `--dry-run` and `--json`. |
| `check-text-is-data.mjs` | Enforces F17 (*text is data*): compares a git commit range (`--base <ref> --head <ref>`) or unified diff (`--diff <file>`) and lists every newly added outbound URL/host, newly referenced dataset, and newly added message recipient/email/webhook (for example `https://outside.example.com/...`, `alerts@example.com`, or a webhook URL). When any new item is introduced outside explicit allowlists (`--allow-host`, `--allow-dataset`, `--allow-recipient`), emits a machine-readable JSON report (`axle.text-is-data.v1`) with `autoMergeBlocked: true` and exits non-zero (1) so auto-merge is blocked pending tenant approver review. |

### Tenant-declared dataset producers (`pulse.dataset-producer.v1`)

Tenants may declare spoke-safe dataset producers directly in their content repository (Spoke Build Lane PRD Question 14) at `datasets/<name>/producer.json`, `datasets/<name>/producer.yaml`, `datasets/<name>/producer.yml`, or `datasets/<name>.producer.json`:

- **Allowlisted kinds:** `static-csv`, `static-json`, `derived-query`, and `scheduled-export` (no shell commands, no inline credentials, and no external unapproved URLs).
- **Fail-closed schema:** `additionalProperties: false` rejects unknown keys (such as `apiKey`, `token`, or `connectionString`). `publicSafe` defaults to `false` and cannot be `true` when `audience` restricts access (`scope: "groups"`).
- **Automatic dashboard column check:** `check-dashboards.mjs` automatically loads declared `columns` from every `pulse.dataset-producer.v1` file (for example `sales_summary` or `demo_metrics`), so any `dashboards/*.json` querying a missing column on a tenant-declared producer fails CI hard.

Example CLI invocations in CI or a local checkout:

```bash
node check-dataset-producers.mjs --root .
node check-dashboards.mjs --root .
node publish-remove.mjs --root . --dest "gs://$DASHBOARDS_BUCKET" --sha "$GITHUB_SHA"
node check-text-is-data.mjs --root . --base "$BASE_SHA" --head "$HEAD_SHA" --json
```

The Control API opt-in does not rewrite a workflow that already publishes the site.
Existing spokes get the standard from a checkout, not from a second opt-in. The
apply script below adds the `.published` marker lines when the site step is the
standard check and those lines are missing.

## Roll out to existing site spokes

From a checkout of the content repo (this script does not clone):

```
node tools/site/apply-content-standard.mjs --list
node tools/site/apply-content-standard.mjs --slug <slug> --repo <checkout>
node tools/site/apply-content-standard.mjs --slug <slug> --repo <checkout> --owner @org/team --write
```

The default is a dry-run. `--owner` defaults to `@clean-casey`. `--write`
updates the checkout. Open a PR from that diff. Do not merge it while checks
are red, and do not approve your own PR.

`publish.yml` is upgraded when its site step is still the old inline check
(`site/ holds content only`) or a step that calls `bash .github/axle/check-site.sh`.
That upgrade adds `site-preview/<slug>` beside `main` on the push trigger, widens a
preview-only dev step from the first cut of this standard back to `main` on the
heavy job, adds a `publish-preview` job for that branch (site check and dev upload,
without waiting on gitleaks or the npm schema), and writes `website/src/main/.published`
and `website/release.published` after the upload. A standard site step that already
publishes the site gets the fast job and any missing marker lines. A hand-edited
site step, including Brightwire's, is left as it is and named in the output when
the file already has `site-preview/<slug>`; add the marker writes and the fast job
by hand or the spoke keeps the 15-minute full check and the slow preview path.
CODEOWNERS gains only the path lines that are missing. Existing owner lines are kept.

Fleet snapshot 2026-10-06 (`your-org-fleet` `spokes/<slug>/modules.yaml` and
`hub/values.yaml` `runners.tenantContentRepos`). Spokes without the site
module are omitted; their opt-in writes this standard.

| Spoke | Site module | Content repo | Rollout note |
|---|---|---|---|
| brightwire | enabled | `your-org/content-repo` | Hand-tuned `publish.yml` with `site-preview/brightwire` as the only dev source (Casey's preview-first flow, content 5a9b6c0). The script will not replace that site step. Add the `publish-preview` job, the `.published` markers, and a `main` dev publish by hand. CODEOWNERS already names `@clean-casey` on the site paths and `/.github/`. |
| tenant-d | enabled | `your-org/content-repo` | Standard applied by content #113 (2026-10-06) with dev publish on `site-preview/tenant-d` only, so main merges stopped reaching dev. Re-apply so `main` publishes on the heavy job and preview pushes use `publish-preview`. |
| tenant-a | enabled | `your-org/content-repo` | Apply the dry-run; write when the diff is the standard files. |
| tenant-c | enabled | `your-org/content-repo` | Same as tenant-a. |
| canary | present, `enabled: false` | `your-org/content-repo` | Apply when the module is turned on, or earlier so the first real publish is already on the standard. |

tenant-b, tenant-e and tenant-f had no site module on this snapshot.
