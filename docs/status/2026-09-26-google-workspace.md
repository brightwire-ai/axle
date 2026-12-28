# Google Workspace parity: status (started 2026-09-26)

Plan: `docs/plan/google-workspace-parity-plan.md` (merged 2026-09-27). Board "Google Workspace parity",
EPIC card with decisions GW-D1..GW-D8 (built to the recommendations; no amendment on the card yet).
Executor: one Claude Code session on the operator seat. Canary: `tenant-a`, then `brightwire`.

## Cards

| Card | State | PRs | Notes |
|---|---|---|---|
| GW01 Terraform identities | Merged, **needs apply** | earlier change | `delegation_accounts` variable (server -> slugs): keyless `<server>-<slug>@`, tokenCreator for `mcp-<server>@`; preconditions on server and slug. Targeted plan from main: 12 to add (2 server GSAs, 2 Workload Identity bindings, 2 `int--` conditions, 3 delegation accounts, 3 grants), 0 change, 0 destroy |
| GW02 Register `mcp-gdrive` | Fleet PR open (draft until the apply) | (converter, this note); | Tenants tenant-a and brightwire, writes on, both gateway tenant lists, release-catalogue target; image 0.3.0 below |
| GW03 Enable `mcp-gmail` | Fleet PR open (draft until the apply) | earlier change | Renders cleanly; brightwire secrets exist, tenant-f and tenant-e stay "not configured" |
| GW04 C24 acceptance | Packs merged and built; fleet PR open (draft, after #415) | agent-packs #88; | Every persona allows `gdrive-<id>/*`; `documents.provider: gdrive`, `pack.groups: [office, google-workspace]`; local renders show 2 (tenant-a) and 15 (brightwire) persona clients |
| GW05 Docs markdown renderer | Merged | earlier change | Markdown bodies rendered to native Docs structure; tables filled from indices Docs reports; 56 tests with a structural Docs fake |
| GW06 Sheets tools | Merged | earlier change | `gdrive_sheet_create/read/write/append/add`, `gdrive_get_file`; 64 tests; hub manifest copy and chart test updated |
| GW07 `google-workspace` skill group | Merged | agent-packs #86 | spoke-base 0.3.9: `google-drive`, `google-docs`, `google-sheets` with eval fixtures |
| GW08 `gmail-client` skill | Merged | agent-packs #87 | sales 0.1.4 |
| GW09 Calendar / Slides | Waiting on Casey's yes | | |
| GW10 Closeout | Docs merged; live dates pending | this PR | Runbook §2 group step and §2a Gmail; triage rows marked done |

## Artifacts

| Artifact | Digest | Built from |
|---|---|---|
| `mcp-gdrive` 0.3.0 (`dev-f9cc935`) | `sha256:f3b2ac57d1f9cabfcebb5de12222210ac0f999821fa19f592cbbc2271a218da0` | axle main f9cc935, Cloud Build 2ad24824, cosign `axle/cosign` |
| `packs/tenants/tenant-a` 0.1.10 | `sha256:9dc262364742f56f95ff3dc4d88ddfb5cfa076dc8b343f7f56ef6d1b60ed0979` | agent-packs main 5c65b9e, Cloud Build 5c444f7d |
| `packs/tenants/example` 0.1.10 | `sha256:0848e988d1ef6fcc108aff384487c81c15de068dac94137efd110613764b6f47` | agent-packs main 5c65b9e, Cloud Build 4f2f2fbd |

The gateway policy comes from the hub chart's copy of the gdrive manifest. The six tools added in GW06 pass the
gateway once an `axle-hub` chart built from axle main f9cc935 or later is pinned; the eight C24 tools work with the
current pin.

## Verification log

Not run yet: every live check needs the GW01 apply, the Drive folder shares and the tenant secrets
(EPIC card checklist). Entries follow `docs/runbooks/mcp-server-porting.md` §4.

## Retro (so far)

- `mcp-gdrive` was code-complete since 2026-09-22 but never deployed because no Terraform created its GSA; the
  runbook promised per-tenant delegation accounts that nothing modelled. A server's runbook step that names an
  identity should point at the Terraform input that creates it (now `delegation_accounts`).
- Two agent-packs PRs from different sessions both labelled spoke-base 0.3.9 on the same night; the content on main
  was consistent, but version bumps in shared packs need a check of `origin/main` right before the merge.
- What the next Google tenant needs: its slug in `delegation_accounts` (apply), a folder shared with
  `gdrive-<slug>@`, two `int--gdrive--<slug>--*` secrets, and three fleet value lines (server tenant, gateway
  tenant, spoke `documents` plus `pack.groups`) plus `gdrive-<persona>/*` in its tenant pack.
