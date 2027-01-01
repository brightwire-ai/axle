# Google Workspace agent capabilities: superseded PRD

- **Status:** Superseded by `workspace-agent-capabilities-prd.md`.

The Google-only v0.1 is superseded by the
[Axle Workspace agent capabilities and governance PRD](workspace-agent-capabilities-prd.md), v0.2, 2026-09-28.
The original version is preserved in repository history.

The current PRD defines shared Axle capabilities, policy, protected ingestion/retrieval, CRM publication,
per-persona autonomy and onboarding for both Google Workspace and Microsoft 365.
Google-specific DWD, mailbox, Shared Drive and delivery-control requirements are in
[section 8.2](workspace-agent-capabilities-prd.md#82-google-workspace-mapping).

Future implementation plans must use that shared PRD. The former Phase 1 organization-wide interactive mail access,
deferred per-user RAG trimming and Google-only implementation estimate are superseded. Organization-wide ingestion
never implies unrestricted interactive retrieval. No capability is activated by this documentation change.
