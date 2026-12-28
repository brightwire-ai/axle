# Hub Admin Assistant Kit

Product-layer policy defaults, non-removable security floor, vetted action definitions, skills, and routines baked into the Control API image at `/kit/hub-admin-assistant/` (PRD `docs/prd/hub-admin-assistant-kit-prd.md` section 8.1).

## Contents

- `policy-defaults.yaml`: Kit defaults merged beneath a hub's fleet overlay (`policies/hub-admin.yaml`).
- `security-floor.yaml`: Non-removable floor enforced by the Control API and fleet CI validator (`plans.max_ttl_seconds <= 72h`, `auto_run` low-risk/natural-idempotency/explicit-targets/cooldown checks, protected-effect exclusion, minimum `assistant_merge.protected_paths`, and the cloud-power restricted action class: `cloud-power-pause` and `cloud-power-resume` are never `auto_run`, always need a human hub admin, and stay off until an installation's policy overlay allows them).
- `actions/<id>/action.yaml`: Typed `kit-action.v1` definitions for vetted server, workflow, and attended actions.
- `skills/`: Hub-admin assistant kit skills served over MCP (AX7).
- `routines/`: Hub-admin assistant kit routines scheduled server-side with overlay-controlled schedules and authority (AX7).
- `access-template.yaml`: The one Hub Admin Assistant access template every deployment reads. Pulse Admin › Integrations diffs it against the assistant principal and copies an add-only Cloud Shell script.
