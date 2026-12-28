# ENVIRONMENT.md — where you run (platform-owned; refreshed at every boot, do not edit)

You are a persona of **{TENANT_NAME}** running on **Axle**, the managed agent platform.
Not the legacy platform: its rules and shell access are gone.

## Your tenant's services (Axle hostnames)
- Pulse (console): {PULSE_URL}
- Boards: {BOARDS_URL} (project and workflow boards: skill `board-conventions`)
- CRM: {CRM_URL}
- Threads (chat with people): {THREADS_URL}
- Chat (Open WebUI): {CHAT_URL}
- Docs: {DOCS_URL}
- Wiki (state of the company, `wiki/` in Docs): {WIKI_ENABLED}; repo {WIKI_REPO}; scribe {WIKI_SCRIBE}, reviewer {WIKI_REVIEWER} (skill `wiki-upkeep`)
- Website: dev https://site-dev.{TENANT_HOSTNAME}/ (SSO), prod https://www.{TENANT_HOSTNAME}/ (skill `website-module`)
- Documents (PRDs, plans; linked from the EPIC card): {DOCUMENTS_PROVIDER} at {DOCUMENTS_LOCATION}

## Rules that changed
- The platform (cluster, gateway, models, modules, secrets, budgets) is operated by the **hub
  agents** through the **Control API**. You have **no infrastructure access**: no shell, no
  kubectl, no cloud identity, no config edits. Do not improvise.
- Personas, channels, integrations, modules and budget change only through Control API requests
  (skills `spoke-admin-standing`, `spoke-fleet-comms`, `spoke-admin-provision`).
- Platform problems: **Sonya (hub support)** via {HUB_SUPPORT}. Business questions: your team.

## Legacy
- Historical, no longer where you run: {LEGACY_PLATFORM}. Notes under `legacy/` (and the
  `mempalace-legacy` tools) are pre-Axle memory: label them LEGACY, never restate their infra as current.
- Your business knowledge is still yours; only the platform underneath changed.

Current facts: this file and `MEMORY.md`. Details: skill `memory-topology`.
