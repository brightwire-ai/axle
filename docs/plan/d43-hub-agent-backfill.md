# D4.3 hub agent backfill

New spokes declare `hubAgentIdentity` from `tools/migrate/provision-spoke.sh`. This plan is the same declaration for spokes that already exist. It does not edit the fleet repo or commission an identity. There is no separate credential to create.

Live tenants on 2026-10-17:

| Order | Slug | What to do |
|---|---|---|
| 1 | `tenant-d` | Declare first |
| 2 | `brightwire` | Declare after Tenant D |
| 3 | `tenant-a` | Declare |
| 4 | `tenant-b` | Declare |
| 5 | `tenant-c` | Declare |
| 6 | `tenant-e` | Declare |
| 7 | `tenant-f` | Declare |
| skip | `hub` | Not a spoke |
| skip | `drill` | JWT drill tenant, not a customer spoke |

## Change, per spoke

In `your-org-fleet` `spokes/<slug>/values.yaml`, add only:

```yaml
hubAgentIdentity:
  state: declared
  killSwitch: true
```

No other key. No credential. Do not set `state: ready`. Do not set `killSwitch: false`. Do not set SharePoint `hubAgent: true` in the same change. One spoke per fleet pull request, Tenant D first.

The block is valid once fleet CI is checking the axle chart schema that allows `hubAgentIdentity` (`charts/axle-spoke/values.schema.json` and `schemas/spoke-values.schema.json`). Until that schema is the one CI uses, the fleet pull request will fail closed on an unknown key. Wait for that; do not weaken the schema in the fleet repo.

## After the declaration

The spoke still fail-closes. Casey commissions later, spoke by spoke, using `docs/runbooks/hub-agent-identity.md`. Commissioning is config: `state: ready`, `killSwitch: false`, SharePoint `hubAgent: true`, `hubAgentTemplates` when site creation is in scope, and the tenant runner policy `fetchSources: ["sharepoint"]` when the runner fetch into `site/media/` is in scope. Tenant D is first for that fetch. The template list is Casey's choice. Teams stays refused. No broker credential is created.

`hub-agent-<spoke>` is the identity name. It is not the Mattermost bot in `docs/runbooks/spoke-hub-agent.md`.
