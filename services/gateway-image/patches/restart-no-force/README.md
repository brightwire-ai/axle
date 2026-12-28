# restart-no-force

**What it does.** Five seams in the legacy hub patch pack:

1. `restart-*.js`: when a deferred restart's `deferralTimeoutMs` expires, the
   timeout intent no longer carries `force: true`, so the drain honours the
   normal drain window instead of a 25 s hard exit that kills active chats.
2. `server-cron-*.js`: an isolated cron agent setup timeout only logs; it does
   not schedule a gateway restart.
3. `maybeNotifyIsolatedAgentSetupTimeout`: the setup timeout does not latch
   `restartRecoveryPending`.
4. `openclaw-tools-*.js` gateway tool `action=restart`: queue an intent for the
   external restart arbiter instead of `scheduleGatewaySigusr1Restart`.
5. Native `gateway.restart.request` (safe lifecycle): same redirect to the
   arbiter queue.

**Why it existed.** Agents and config reloads triggered in-process restarts
that interrupted busy sessions; the hub added an external restart arbiter
sidecar and needed every restart path to go through it.

**Assessment against openclaw@2026.9.5.**

- Seam 1 anchor is present and unique in `dist/restart-*.mjs`
  (`timeoutIntent: { force: true, ...scheduledReason ? ... }`), so the upstream
  behaviour it changes still exists. A second `force: true` timeout intent
  exists in `server-reload-managed-*.mjs` ("config reload forced restart"),
  which the legacy patch did not cover and which matters more for Axle, where
  Argo-driven ConfigMap updates are the common reload trigger.
- Seams 2-3: `onIsolatedAgentSetupTimeout` and
  `maybeNotifyIsolatedAgentSetupTimeout` still exist (`server-cron-*.mjs`,
  `service-*.mjs`) but the surrounding code changed; the legacy exact-match
  anchors do not apply. UNVERIFIED whether upstream still restarts on setup
  timeout.
- Seams 4-5: `requestSafeGatewayRestart` is gone; `action === "restart"` exists
  in different files. The arbiter these seams targeted is replaced by the Axle
  sidecar, which owns `restart` as an idle-gated, drain-safe directive
  (PRD 10.4, ADR-003). The agent should not be able to restart its gateway at
  all; that is a tool-policy rule for the policy engine, not a dist patch.

**Decision.** Off by default; listed as the only candidate. `patch.py` ports
seam 1 to both `restart-*.mjs` and `server-reload-managed-*.mjs` with
hard-fail anchors. Enable after the canary shows a reload-induced forced
restart interrupting a session (Phase 5 drill "Drift revert" exercises this).
