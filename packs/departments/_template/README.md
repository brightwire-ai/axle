# Department pack template

A department pack composes on `spoke-base` (`extends: spoke-base`) and adds the personas
and skills one department needs. Copy this directory to `departments/<name>/`, then:

1. `pack.yaml`: copy `pack.yaml.example`, set `name`, `description`, `requiredMcpServers`
   (governed-gateway server packages the skills call), the personas (templates, tool
   allow/deny, risk-tier decisions), and list every skill with `owner`, `description` and a
   `verification` fixture. `inherit.personas: none` replaces the base default assistant with
   the department team; everything else is inherited unless narrowed.
2. `defaults/personas/<id>/{SOUL,IDENTITY}.md` and a shared `defaults/personas/AGENTS.md`.
   Every `SOUL.md` ends with the line `<!-- human-reply -->`. That line is the include of
   `spoke-base/templates/human-reply.md` (no fluff, no flattery, blunt truth, no tailoring to
   feelings, push back). Do not copy the fragment in. `tools/validate-pack.py` fails a SOUL
   that omits the line. Persona voice stays in the rest of the file.
   Templates are tenant-neutral: use the placeholders `{TENANT_NAME}`, `{PRINCIPAL}`,
   `{INDUSTRY}`, `{BUSINESS_CONTEXT}`, `{PRIMARY_CHANNEL}` and declare them in the manifest.
   Tenant-specific text (people, products, hostnames) stays out of the pack; the tenant
   supplies it through the persona request's `identity` field or the overlay.
3. `defaults/agents.local.json5`: the overlay seed with one `entries` row per persona.
4. `skills/<name>/SKILL.md` with the frontmatter contract (`name`, `description`,
   `metadata.owner/version/verification`) and `fixtures/<name>.eval.yaml`. Skills must not
   name tenants, hostnames, project ids or credentials and must not shell out (there is no
   shell on a spoke); integrations are MCP tools behind the governed gateway.
5. `tools/build-pack.sh departments/<name>`, `python3 tools/validate-pack.py departments/<name>`,
   `tools/lint-skill.sh --pack departments/<name>`, `tools/eval-skill.sh --pack departments/<name>`,
   then `tools/compose-pack.sh departments/<name> .build/<name>` to see the flat pack the
   image will carry.
6. Release: `cloudbuild.yaml` with `_PACK=departments/<name>`, `_IMAGE=packs/departments/<name>`.

Minimal packs (persona-only, zero skills) are fine: the personas still get every spoke-base
skill and the office group where the profile enables it.

Current department packs and their clustering come from axle
`docs/plan/skill-triage-2026-09-20.md` Section 6 and its "Implementation status".
