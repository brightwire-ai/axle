# Placeholder: policy-engine plugin

The policy-engine plugin source belongs in `axle/plugins/policy-engine`
(plan 3.2) and is staged into this directory by the `stage-plugins` step in
`cloudbuild.yaml`. Nothing is committed here except this note; the Dockerfile
fails the build if `package.json` is absent so an unstaged image cannot ship
without the mandatory policy engine (PRD 17).

Shape expected (from the current implementation in the seed repository):

```
policy-engine/
  README.md               hooks, builtins, turnReadBudget config, runtime API
  package.json            "openclaw": { "extensions": ["./dist/index.js"] }
  openclaw.plugin.json    id: policy-engine; configSchema { enabled, adminPolicies, specialistRedirects, specialistsPath, turnReadBudget }
  dist/index.js           register(): before_tool_call, after_tool_call, message_received, before_agent_run, agent_end, gateway_stop hooks at priority 80, fail-closed
  dist/{engine,builder,builtins,card-spawn,specialist-redirect,turn-read-budget,turn-read-budget-enforcer,types}.js
```

The chart loads it from `/axle/plugins-builtin/policy-engine` and feeds its
config via `$include` of `/axle/policy/policy.json`.
