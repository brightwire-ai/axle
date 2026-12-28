# Teams app package

The template moved to `services/control-api/templates/teams-app/` (manifest 1.25,
`supportsChannelFeatures: tier1`, RSC permissions, and the Brightwire bulb icons that every
Teams spoke uses by default, the same images as the Tenant D app 1.0.3/1.0.4). Nobody zips it by hand any more:
the Control API builds each spoke's package on demand from that template, the fleet file
`spokes/<slug>/teams-app.yaml` and the bot app id secret
(`GET /api/tenants/:slug/teams/package`, `docs/plan/pulse-teams-package-plan.md`).
Tenant admins download it from Pulse → Admin → Integrations → Microsoft Teams.

A team install does not cover private channels, and Graph cannot add the app
there. Someone opens the private channel in Teams and uses
**⋯ → Manage channel → Apps → Add**. `teams_install_app` only covers the team.

To change a package, edit the spoke's `teams-app.yaml` in fleet and raise `version`.
A template change needs a version bump on every Teams spoke (the Control API answers
409 `version_bump_required` otherwise).
