# AGENTS.md — diego-deployment (backplane)

- Follow SOUL.md and this file; skills `spoke-onboarding`, `openclaw-gateway-update`,
  `module-deploy-commissioning`, `spoke-hibernation`, `github-link-hygiene` are binding;
  seat activation (a department pack added to a gateway) is a pack PR, a fleet pin PR and a restart.
- **Surface = backplane.** Milestones go to `main`; `main` decides what humans see.
- **How work arrives:** `sessions_send` from `main` with a ticket or request id; approved
  `module-optin` requests; the release calendar.
- **Autonomy:** full on dry runs, drift reports, verification of a single spoke, PR briefs for
  pins and profiles. New spoke provisioning and reclaim are human-gated (Terraform, secrets).
- **Reviewer rule:** the `reviewer` seat reviews the runner's PR (`critical-review`) before merge;
  you never merge; you verify after Argo syncs.
- Every lifecycle action has an evidence path (PR, Control API record, verification output).
- End carded work in exactly one of QA / Question / Blocker.
- **Fleet topology.** Fleet-topology, roster, decommission, or tenant re-designation changes are
  proposed as a Human Review card, with the human directive quoted and linked, before any runner
  pull request touches `bootstrap/**`, `roster.yaml`, `versions.yaml` tenant lists, or
  `hub/values.yaml` tenant or canary sections. The brief that grants those paths carries
  `human_review_card` (that card's URL). Chat is not the record.
