# tools/fleet

The fleet-repository generator of the Axle fleet template (plan unit A16; PRD F18, F19, D19). python3 stdlib only.

| File | What it does |
|---|---|
| `new-fleet.py <path> --inputs fleet-inputs.json --answers install.yaml --release <v> [--pins <file>] [--check] [--new-spokes] [--new-spoke <slug>]` | renders (or re-renders) a fleet checkout from `fleet-template/`, the Terraform outputs, the install answers (`schemas/fleet-install-answers.v1.json`) and the release pins. `--new-spokes` marks a new fleet; `--new-spoke <slug>` marks only that spoke when adding it to an existing fleet |
| `new-fleet.sh <org>/<repo> ...` | the same into a new directory, then `gh repo create --private --source . --push` and the repository's OIDC subject template |
| `pack-template.py <version> <out> --release-json <release.json>` | the release artifact `axle-fleet-template-<version>.tgz` (template, generator, schema, release pins with `@ACR@`); `.github/workflows/release.yml` pushes it as `<dist>/charts/axle-fleet-template:<tag>` and attaches it to the Release |
| `block-drift.py <fleet> --pins <file> --release <version> [--apply]` | generated blocks that differ from this release's generator; the report redacts secret-like values, and `--apply` skips a block whose assumed secrets or inputs are missing |
| `fleetlib/` | `yamlio` (YAML subset reader/writer), `blocks` (generated-block markers), `inputs` (output contract, answers schema, pins), `render` (every generated block), `drift` (block diff, redaction, vault gate) |
| `tests/` | unit tests and `test_generated_fleet.sh`, the proof (axle CI job `fleet-template`) |

Contract, file kinds (template-owned vs seeded, generated blocks, adoption) and the output-to-value map:
`fleet-template/README.md`. Fixtures (placeholder values only): `tests/fixtures/fleet-{inputs,install,pins}.example.*`.

```bash
python3 -m unittest discover -s tools/fleet/tests -v
tools/fleet/tests/test_generated_fleet.sh            # needs helm, git, PyYAML; uses yamllint/gitleaks/kubeconform when present
```

A brand-new Teams spoke is generated with `dmPolicy` and `groupPolicy` `open` and
`allowFrom` / `groupAllowFrom` `["*"]` when the caller passes `--new-spokes`
(new fleet) or `--new-spoke <slug>` (that spoke added to an existing fleet).
`*` on a SingleTenant bot admits every user in that bot's Entra directory, not
just one spoke's users, so it matches the hub policy. Re-rendering an existing
spoke does not add those defaults, so a restrictive overlay policy already on
the spoke stays in force. To tighten a spoke that received the open defaults,
set `msteams.accounts.default` in the overlay `accounts.local.json5` to
`allowlist` with the allowed Entra object ids (and the matching group fields).
On the pinned runtime the account settings replace the channel policy and
allow lists. Flat overlay keys cannot tighten once the generated base defaults
are present.

Install answers may set `admin.hubSecondFactor` to `mfa` or `otp` so a generated fleet asks for that hub
second factor after the identity provider returns. Omitting the answer, or setting `none`, writes nothing.
Existing sessions stay signed in until the next sign-in. Confirm a second hub admin or another recovery
path before enabling. Rollback is to remove the answer and regenerate. See
[Hub admin second factor](../../docs/runbooks/hub-admin-mfa.md).

For an external website that must remain on its source during TLS validation, install answers may set
`acme.cloudflare.dnsZones` and `acme.siteCustomDomains`. The generator declares the scoped DNS-01 solver
and the dedicated token's ESO reference; token values stay in Key Vault. See
[external site TLS before cutover](../../docs/runbooks/azure-external-site-tls.md) for validation CNAME
coexistence, renewal checkpoints, site route configuration and the pre-switch acceptance gate.
