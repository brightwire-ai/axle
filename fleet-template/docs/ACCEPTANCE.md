# Post-deployment acceptance

Conformance can exit 0 while checks are skipped. A Healthy application is not evidence that a person finished a workflow. This page is the next step after the install or adopt-release report. It uses only this fleet repository. It does not need a customer document, a private receipt, or a customer identity.

Linked from [NEW_HUB.md](NEW_HUB.md) and from [tools/install/README.md](../tools/install/README.md).

Second-spoke commissioning on an installed hub uses this table as its one commissioning record.
The hub agent follows `spoke-onboarding` in pack `hub-customer` (skill 1.1.0). Copy every FAIL
and every SKIP into that record. A signed-in Teams personal DM or channel mention with no user
yet stays Pending and names the owner.

## 1. Read the report

Record the deployed revision, the release, the report or workflow run id, the profile, and the tenant that was tested. Read every FAIL and every SKIP and its reason. Keep the original report. A rerun writes a new directory and does not replace it.

## 2. Rerun one check

From the root of a generated Azure fleet, with the tenant slug, the Azure prefix, and the original profile in the environment:

```bash
REPORT_DIR=$(mktemp -d)
python3 tools/axle/tools/conformance/run.py \
  --provider azure --azure-prefix "$AZURE_PREFIX" --fleet . --tenant "$TENANT_SLUG" \
  --profile "$PROFILE" --check release-pins --report "$REPORT_DIR"
jq '{runId, profile, tenants, summary, notes, outstanding: [.checks[] | select(.status != "PASS") | {name,status,summary}]}' "$REPORT_DIR/report.json"
```

`tools/axle/tools/conformance/run.py` is the conformance CLI vendored into the fleet. `release-pins` is a read-only check. The new `report.json` is not the original file under `docs/install/`.

## 3. Walk each enabled workflow

For each workflow this installation turned on, run it through the persona and the surface a user would use. Record the tool that ran, the expected result, and a readback that did not come from the same call. Keep these apart:

- a service probe (health, a signed status call)
- an isolated synthetic fixture
- a signed-in user's receipt

If the person who must sign in is not available, mark the row Pending and name the owner. Do not mark it Pass.

## 4. Optional examples

Include a row only for an integration this fleet enabled.

- SharePoint: create a disposable file, edit that same item, read the new bytes, then check a denied site and a revoked grant. Delete the fixture.
- Indexed retrieval: the changed marker, the original citation, and absence after a refresh.
- Teams: delivery on the intended route, team and channel creation under the expected caller role, and a membership change on the team and on a private channel as two checks. Confirm the final state and remove the fixtures.

## 5. Results

Copy this table into the deployment record.

| Workflow and expected result | Revision / UTC | Persona, surface and caller role | Evidence type and readback | Pass / Fail / Pending | Cleanup or follow-up owner |
| --- | --- | --- | --- | --- | --- |
| | | | | | |
