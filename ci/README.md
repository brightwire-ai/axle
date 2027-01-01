# CI

Workflows live in `.github/workflows/` and are maintained through the `your-org-agent` GitHub App. Gate catalog: `docs/plan/axle-implementation-plan.md` Section 3.4.

| Script | What | Job |
|---|---|---|
| `chart_publish_plan.py` | which charts `publish-charts.yml` publishes | `charts` |
| `doc_lint.py` | the install docs name only Terraform outputs, chart values, paths and links that exist; chart comments name real outputs (plan unit A13) | `doc-lint` |
| `maintainer_policy_lint.py` | `docs/maintainers/policy.md` and `.github/maintainer-policy.yml` carry the same ids, summaries, and merge classes | `lint` |
| `hub_admin_kit_lint.py` | hub-admin routine front matter validates against `docs/routines/schema/hub-admin-routine.v1.json`; hub-admin skills and routines carry no installation values (baseline `hub_admin_kit_wording_baseline.json`, counts only go down) | `doc-lint` |

```bash
python3 -m unittest discover -s ci -p 'test_*.py'
python3 ci/doc_lint.py
python3 ci/maintainer_policy_lint.py
python3 -m unittest discover -s ci -p 'test_maintainer_policy.py'
python3 ci/hub_admin_kit_lint.py
```

## Lint

`make lint` is the entry point. It installs the pinned tools into `.tools/` (`make lint-tools`) and runs the checks below. `make lint-fix` applies the autofixes ruff and Biome know how to make. `.pre-commit-config.yaml` runs `make lint`.

The `lint` job in `.github/workflows/ci.yml` runs `make lint` and fails when it exits non-zero. It has no draft skip, so a draft pull request runs it. Branch protection is unchanged; add the job there only in a follow-up.

Real customer names are never checked in. The layering pattern, `ci/pack_public_guard.py`, `packs/tools/lint-skill.sh` and the fleet layering test hold placeholders only. When the `SCRUB_DENYLIST` environment variable is set (the repository secret of that name, in the format `tools/oss/scan.sh` reads), each of them also checks the real names and reports a hit by path and line only. Pull request CI never receives the secret (no `pull_request` workflow references secrets), so there each guard prints a note that the real-name check did not run. `.github/workflows/real-names.yml` runs the guards with the secret on the merge queue, on `main` and daily, and fails when the secret is missing.

Versions are pinned in `ci/lint-versions.env`. Download checksums for those versions and the platforms `ci/lint-tools.sh` supports are pinned in `ci/lint-tool-checksums.env`. The installer verifies each download before use and fails closed on a mismatch.

| Check | What | Autofix |
|---|---|---|
| layering | the core-knows-no-tenants grep from the `layering` job; with `SCRUB_DENYLIST` set, also the real-name scan (`ci/private_denylist.sh`) | no |
| doc-lint, hub-admin | `ci/doc_lint.py`, `ci/maintainer_policy_lint.py`, and `ci/hub_admin_kit_lint.py` | no |
| yamllint | `fleet-template/` with `fleet-template/.yamllint.yaml`, yamllint 1.35.1, the same pin as fleet CI | no |
| shellcheck | every tracked `*.sh` (the older CI steps still check only their named scripts) | no |
| ruff | `ruff check` and `ruff format --check` (`ruff.toml`, default line length 88, Python 3.11) | `make lint-fix` |
| biome | JS/TS lint and format (`biome.json`: spaces, width 2, line width 100, single quotes). Pulse keeps its own ESLint in the image build | `make lint-fix` |
| actionlint | `.github/workflows` | no |
| tflint | `terraform/` with `terraform/.tflint.hcl` | no |

Terraform `fmt -check` and `validate` already run in `.github/workflows/terraform.yml` (`terraform fmt -recursive -check` and `make -C terraform validate` / `validate-azure`). This suite does not run them again. `make -C terraform fmt-check` and `make -C terraform validate` remain the local form of those jobs.

These stay in their own CI jobs, not in `make lint`: gitleaks, the chart test suites (helm lint and kubeconform), and the pytest / node test jobs.

`make lint` must pass. Clear a finding with a mechanical change (`make lint-fix` for ruff and Biome; targeted edits for the others) before opening a pull request. Add the job to branch protection only after it is green on main.
