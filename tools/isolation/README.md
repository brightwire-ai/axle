# Five synthetic users isolation fixture

Synthetic fixture only. It does not use a signed-in person, a live cluster, or customer rows. Signed-in human receipts remain Casey.

`OPENCLAW_DIST` is the OpenClaw dist to import. Paths are derived from this file's URL. The native session rows are written with `replaceSessionEntrySync` and `recordSessionParticipant`, which install the dist's own agent schema. No predecessor schema file is read. `OPENCLAW_STATE_DIR` and `OPENCLAW_HOME` are temporary directories created by the fixture. `HOME`, `USERPROFILE`, and `CODEX_HOME` are not set.

`AXLE_ISOLATION_EXPECT=baseline` (the default) exits 0 when the original 8 same-persona memory admissions are still present. `AXLE_ISOLATION_EXPECT=enforced` requires `AXLE_MEMORY_SESSION_ISOLATION=1` on a dist where `services/gateway-image/patches/memory-session-isolation` has been applied, and exits 0 when own and same-user sessions are readable and the cross-user boundary holds. The generic session guard is still expected to admit those 8 pairs; the patch does not change it.

`AXLE_MIRROR_PLUGIN` is optional. When it points at the vendor actor module, that stamp test runs. SharePoint actor enforcement always runs.

Firm-shared memory files and `memory_entry_origins` have no person identity. The report marks that boundary `unproven`.

```bash
npm install --no-audit --no-fund --prefix tools/isolation
OPENCLAW_DIST="$OPENCLAW_DIST" AXLE_ISOLATION_EXPECT=baseline \
  node --experimental-strip-types --import ./tools/isolation/register.mjs --test tools/isolation/five-user-isolation.mjs
```

The patch proof, including the flag-off regression and the flag-on boundary, is:

```bash
OPENCLAW_DIST="$OPENCLAW_DIST" \
  node --test services/gateway-image/patches/memory-session-isolation/isolation.test.mjs
```

The report line is `FIVE_USER_ISOLATION_REPORT` followed by one JSON object.

## Session tools

`five-user-session-tools.mjs` drives the native `sessions_history`, `sessions_list`, `sessions_search`, `session_status`, `sessions_send`, and `sessions` reset/archive closures. Gateway methods are mocked. It does not send mail or chat. `OPENCLAW_DIST` must be a copy where `services/gateway-image/patches/session-tool-isolation` has been applied. The pristine dist is not the target.

`AXLE_SESSION_TOOL_EXPECT=baseline` requires `AXLE_SESSION_TOOL_ISOLATION` to be unset or not `1`, and expects the 8 same-persona private DM reads. `AXLE_SESSION_TOOL_EXPECT=enforced` requires `AXLE_SESSION_TOOL_ISOLATION=1` and expects those 20 cross-user reads and sends to be denied. Memory files stay `unproven`. The whole gate stays NO-GO.

```bash
OPENCLAW_DIST="$OPENCLAW_DIST" \
  node --test services/gateway-image/patches/session-tool-isolation/isolation.test.mjs
```

The report line is `SESSION_TOOL_ISOLATION_REPORT` followed by one JSON object.

The spoke chart keeps both runtime flags off. `gateway.sessionIsolation.sessionTools`
and `gateway.sessionIsolation.memorySessions` default to `false`, and the default
render does not set `AXLE_SESSION_TOOL_ISOLATION` or `AXLE_MEMORY_SESSION_ISOLATION`.
Set a flag to `true` to render that variable as `1`. Check peer and specialist
handoffs and persona routing on a testbed before enabling either flag on a spoke.
Non-session memory files have no person identity, so that boundary stays unproven.
Do not also set the same names in `gateway.extraEnv`.

## User profiles

`five-user-profile.mjs` imports a copy of the pristine OpenClaw 2026.9.5 dist. Set `OPENCLAW_PRISTINE` to the pinned package dist. The runner copies it and deletes only that temp copy. It calls native `users.prefs.get`, `users.prefs.set`, `users.setDisplayName`, `recordShortTermRecalls`, `rankShortTermPromotionCandidates`, `applyShortTermPromotions`, and `readAgentMemoryFile`. Preference reads are bound to `authenticatedUserProfile.profileId`. A direct identity-row change is reported as privileged database corruption. Workspace `memory_get` stays unproven. The whole gate stays NO-GO.

```bash
OPENCLAW_PRISTINE=/path/to/openclaw-2026.9.5/dist node tools/isolation/run-five-user-profile.mjs
```

The report line is `PROFILE_ISOLATION_REPORT` followed by one JSON object. This is a diagnostic baseline: a passing fixture can record `promotionBoundary=fail` and `wholeGate=NO-GO`; it never green-lights the rollout. The executed case joins the fact to one native private session, then a different persisted user in the same persona reads the promoted fact through native `memory_get`. No real identities or network are used.

The loader resolves bare imports from this folder's `node_modules`. Two packages the lock does not ship are fixture stand-ins, not admission policy: `entities` returns the input text, and `p-limit` is a small concurrency gate so the native tool module can finish loading. Any other missing package throws `fixture-stub` if called. Local runs use the installed Node. CI uses Node 24.
