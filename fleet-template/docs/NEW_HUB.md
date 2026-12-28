# New hub

This repository is the fleet (desired state) of one Axle installation, generated from the Axle fleet template
(`.axle-fleet.yaml` records the template and release versions). It holds configuration only: Argo CD applies it,
nothing in it is a credential.

Installing the hub is one workflow run, after Terraform and the person steps (the runbook's section 2 lists them
with their owners):

1. Apply `terraform/azure/envs/_template` of the release and write `terraform output -json > fleet-inputs.json`
   (never committed).
2. Generate this repository: `tools/fleet/new-fleet.sh <org>/<repo> --inputs fleet-inputs.json --answers install.yaml
   --release <version>` from the release's fleet template (it runs `gh repo create --private` and the first push).
3.    Put the GitHub App Argo CD reads this repository with into the admin vault (`admin--GITHUB-APP-ID`,
   `admin--GITHUB-APP-INSTALL-ID`, `admin--GITHUB-APP-PRIVATE-KEY`), the Control API's App (contents: write,
   pull requests: write, metadata: read, checks: read, statuses: read) into the platform vault (`platform--control-api--GITHUB-APP-{ID,INSTALL-ID,PRIVATE-KEY}`), with
   `tools/customer/github-apps.py` from the Axle checkout. Install both Apps on this repository only. While the release
   registry is private, set the repository secrets `AXLE_DIST_USERNAME` and `AXLE_DIST_TOKEN`. Then run
   **Actions -> install** on `main`. The
   workflow signs in as the Terraform identity `installer`, whose ids are in `.axle-fleet.yaml`
   ([tools/install/README.md](../tools/install/README.md)).
4. Read the conformance report in the run summary; it is also committed to `docs/install/`. Then follow
   [docs/ACCEPTANCE.md](ACCEPTANCE.md). A skipped conformance row is not a finished workflow.
5. A hub admin then runs `operator-principal` with their Axle MCP token (401 means the Control API rejected the
   token; 403 means the account is not in `axle-hub-admins`) and the spoke-acceptance skill (`hub-conversation`
   needs a person's token, ADR-010).

The full procedure, with every precondition, the human steps and recovery, is the Azure hub install runbook:
`docs/runbooks/azure-hub-install.md` in the Axle repository, at the release this repository was rendered from
(`.axle-fleet.yaml` `generated.release`). `docs/install/README.md` there indexes the Terraform reference, the
conformance checks, the MSP access and the mail runbooks.

Day two: a new release arrives as a pins PR from **Actions → adopt-release**. That PR also lists generated
blocks that differ from the adopted release's generator (names and a diff; secret-like values redacted) and
writes a drifted block only when the secrets and inputs it assumes already exist. A new tenant is a `tenants[]`
entry in the install answers plus a Terraform apply and a generator re-run, which changes only the generated blocks.
To opt a testbed fleet into scheduled weekday `main` adoption (11:00 UTC, auto-merging after CI checks pass), set
repository variable `AXLE_TESTBED` to `true`; unset `AXLE_TESTBED` to pause the schedule. Rolling back an adoption is
a `git revert` of the merged adoption pull request.

Hub agents on this installation, including a customer hub, keep their own pull requests with the hub admin kit
skill `docs/skills/hub-admin/pr-cleanup/SKILL.md` (Axle repository). `policies/hub-admin.yaml` `pr_cleanup` is the
per-hub config: which repositories, the stale-draft threshold, and the labels that exempt a draft or hold a pull
request. The template adopts the stale-draft rule and leaves `repos` empty, so the pass uses this hub's allowlist.
Put this hub's repositories in `repos` when the allowlist is wider than the queue these agents should touch.
The pass never deletes a branch, never closes a non-draft unless a merged pull request superseded it, and never
touches a hold or human-gated pull request.
