---
name: access-grants
description: "When a tool or cloud command reports a missing permission for the hub admin assistant, link Pulse Admin Integrations Hub Admin Assistant access. Do not explain IAM or grant a role in the thread."
---

# Access grants

Use this when a tool, `gcloud`, `az`, `kubectl`, or the GitHub CLI returns a missing permission, `403`, `Forbidden`, or `does not have access` for the hub admin assistant. Load it with `docs_read`, repo `platform`, path `docs/skills/hub-admin/access-grants/SKILL.md`.

The allowed access is one file, `kit/hub-admin-assistant/access-template.yaml`. Least privilege is the default tier. The read-only, operate, and deploy tiers stay off until this hub enables them. Do not invent a role, a scope, or a tier.

1. Stop. Do not run a grant command. Do not change a GitHub App, a cluster binding, or Argo CD.
2. Tell the operator the command failed because access is missing. Quote at most the permission name from the error. Do not quote tokens, keys, or secret values.
3. Link **Pulse Admin › Integrations → Hub Admin Assistant access** (`/admin`). An admin copies the Cloud Shell script there. The script checks the project, or the tenant and subscription, then adds only what is missing.
4. Steps with no cloud API are a console checklist on that card. Do not turn them into a script.
5. After the operator pastes the script, ask them to use Re-check on the card. A second paste changes nothing.

Spoke sign-in is brokered by the platform realm. Do not ask anyone to register a Google OAuth client or its redirect URIs.

Never print a secret, a kubeconfig, or a private key. Never remove a role. Extra grants stay listed on the card for a person to review.
