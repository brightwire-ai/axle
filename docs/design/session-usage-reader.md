# Session usage reader

| Field | Value |
|---|---|
| Status | Design note for the pre-authorized Step 3 reader (the read-only session-store reader behind Test 0). A design, not a decision and not a runtime change |
| Related issues | #2758 (topology and evaluation plan), #2887 (image republish for plugin-only changes) |
| Plan units | MA230 (this note), MA231 to MA234 (build), MA235 (Test 0), MA236 (diagnostic check, later) |
| Read against | `main` at `e784cd6b`. Every path, symbol, and line number below was checked at that commit. Section 13 lists where the source spec and the tree differ |
| Runtime pin | OpenClaw `2026.10.35` (`OPENCLAW_VERSION`, `services/gateway-image/build.yaml` line 13) |
| Format | Design & Trade-Off Note ([maintainer policy](../maintainers/policy.md)): options considered, pros and cons, blast radius, non-goals, `VERIFY` plan |
| Companions | [Topology analysis and evaluation plan](specialist-cohort-topology-and-eval.md), [context-management PRD](../prd/context-management-prd.md) |

## 1. Summary

The evaluation plan on #2758 starts with Test 0: reproduce the call counts and stored cost of recorded runs from the gateway's own session stores, and join each specialist run to the `main` run that caused it. Nothing in the repository can do that today. The stores are read by hand, and a hand-off carries no id that both sides store.

This note fixes the design of a small reader so that the build units do not each decide it again:

- **Where it lives.** A sidecar module, exposed by one `GET` route on the existing sidecar listen port, beside `GET /agent-liveness`.
- **How runs are joined.** Only on an id that the store holds. Never by timestamp or proximity.
- **What it refuses.** Any store whose schema version is not on a fixed allow-list.
- **What it returns.** Numbers and ids from a closed list. No text.
- **What it cannot do.** Write, migrate, copy into the state tree, or answer when its flag is off.

Two facts are still open and are recorded as open rather than assumed (sections 3.3 and 8.3). Both need one read-only check by the testbed hub admin on the feature testbed. MA233 does not start until the second one is recorded.

Words used below. A seat is one agent entry on a gateway, and `main` is the front seat. A hand-off sends work from `main` to a specialist seat. A run is one agent run in a seat's session. The seat store is a seat's own SQLite file. The gateway-wide store is the one SQLite file the gateway keeps for all seats. The status port is the sidecar's single HTTP listen port (`cfg.listenPort`, `services/sidecar/src/config.js` line 83, env `AXLE_LISTEN_PORT`, chart value `sidecar.port`, default `9090`). The code has no symbol named "status port"; this note uses the term for that port.

## 2. Placement

### 2.1 Chosen

| Piece | Location | Unit |
|---|---|---|
| Reader module | `services/sidecar/src/session-usage.js` (new; does not exist today) | MA233 |
| Route | One `GET` route in `services/sidecar/src/main.js`, beside `GET /agent-liveness` (line 346) | MA234 |
| Flag | `sidecar.sessionReader.enabled` and `AXLE_SESSION_READER` (section 6) | MA234 |
| Diagnostic check on `run-diagnostic` | A later, separate caller of the same module | MA236, not part of MA230 to MA234 |

`GET /agent-liveness` is the closest existing route: a state read for the Control API, with no session contents and no model turn (the comment at `main.js` line 347 says so). The reader follows that shape.

### 2.2 Options considered

| Option | Pros | Cons | Result |
|---|---|---|---|
| **A. Sidecar module plus a status-port route** | The sidecar already mounts the state volume and already opens SQLite read-only (`readLabelIndex`). No new port, no new NetworkPolicy. The testbed hub admin can read it for Test 0. One module serves the later diagnostic check. | A new route on a port whose routes have no per-request authentication, so the boundary is the NetworkPolicy plus the flag (section 5). | **Chosen** |
| B. Diagnostic check only (a check on `run-diagnostic`) | Reuses the directive path and its result plumbing. Reachable by the verification lane. | Test 0 is read by the testbed hub admin on the status port, and the automated lane is blocked today. A directive result is a poor fit for a windowed, per-run payload. | Not chosen now. Built later as MA236 on the same module |
| C. Read inside the gateway (plugin or gateway patch) | The gateway owns the stores, so there is no cross-container WAL question. | A gateway patch or plugin runs in the model's process, widens the patch set on a pinned runtime, and needs a gateway image republish for every change. | Held as the fallback in section 8.3 only |
| D. Offline tool against a copied store | No runtime change at all. | Copies session content out of the pod, which is the thing the closed payload exists to avoid. Not repeatable by the lane. | Rejected |

## 3. Join contract per router path

### 3.1 What the router does today

Checked in `plugins/specialist-router/dist/`:

| Symbol | Location | What it does today |
|---|---|---|
| `executeDelegate(toolCallId, params, ctx)` | `index.js` line 43 | Router entry for the `delegate_to_specialist` tool |
| `audit(entry)` | `index.js` line 25 | Logs one JSON line. It copies only `caller`, `specialist`, `mode`, `status`, `sessionKey`, `ok`, `reason`. No hand-off id and no run id |
| `resolveDispatchPlan(cfg, ctx)` | `router.js` line 288 | Chooses the path |
| `hasExternalChatRoute(ctx)` | `router.js` line 275 | True when the turn has an external chat delivery route |
| `resolveTargetSessionKey` | `router.js` line 227 | Returns `agent:<specialist>:main` while `requestSessions` is false (the chart default, `gateway.specialistRouter.requestSessions`, `charts/axle-spoke/values.yaml` line 851) |
| `formatHandoffPacket` | `router.js` line 235 | Builds the packet. The first line is the title `# Handoff to <specialist>`. It writes no id line today |

### 3.2 The three paths

| Path | How it is chosen | What links the specialist run to `main` today | Where the link is stored | Gap that MA231 closes |
|---|---|---|---|---|
| **In-process** (`mode: 'subagent'`) | `dispatchMode: subagent`, or `dispatchMode: sessions_send` with no external chat route, which sets `fallback: true` (`router.js` lines 304 to 316) | `idempotencyKey` is `delegate-<toolCallId>`, or `delegate-<randomUUID>` when `toolCallId` is empty (`index.js` lines 127 to 130). It is passed to `subagent.run` (call at line 131, key at line 135). In the pinned runtime the agent request's idempotency key becomes the run id, so the specialist **run id** is that key. The user turn is stored with `message_idempotency_key` equal to `"<runId>:user"`. | The specialist's seat store. The tool result returns `runId` (`index.js` line 215), read from `started.runId` (line 140). | The id is host-set, but it is not in the packet or the audit line, and it derives from `main`'s tool call id, which the reader does not see as a `main` run id. |
| **Durable** (`mode: 'sessions_send'`, `status: 'dispatch_required'`) | `dispatchMode: sessions_send` and an external chat route | The router starts nothing. It builds `sessionsSendArgs` (`index.js` lines 247 to 251) and returns it with `status: 'dispatch_required'` (audit at lines 297 to 304, result at lines 305 to 316). The model then calls `sessions_send`. The gateway patch `services/gateway-image/patches/sessions-send-provenance-run/` adds `inputProvenance.runId`, the run id of the `main` run that called `sessions_send`. | The provenance of the specialist's stored user message. Only the primary delivery carries it; the detached reply and announce steps do not (patch `README.md`). | No router id anywhere. The provenance run id joins the specialist run to `main`'s run directly, if the live store keeps it (section 3.3). |
| **Direct `sessions_send`** | The router is not loaded (the chart default, `gateway.specialistRouter.enabled: false`), or the model calls `sessions_send` itself | The same provenance `runId` as the durable path, when the patch is applied (it is listed in `services/gateway-image/patches/enabled.txt`). | Same as durable. | Not a routed hand-off, so it never carries a router id. Reported separately (Test 0 step 5). |

Two facts in this table come from the pinned OpenClaw package, not from this repository: that the idempotency key becomes the run id with a `"<runId>:user"` message key, and that transcript persistence writes the provenance onto the stored user message. The repository does confirm the patch side. `patch.py` in the patch directory writes `runId` from `options.requesterTurnRunId`, and `provenance-run.test.mjs` checks that the schema and the normaliser keep `runId` and that the reply step has none. MA232's fixture and MA233's tests are where the package facts become checked facts in this repository.

One more branch exists in `executeDelegate`: when a send function is injected through `_setSessionsSendForTests` (`index.js` lines 252 to 295), the router sends by itself and returns `sent.runId`. That is a test seam. It is not a fourth production path, and the reader does not treat it as one.

### 3.3 Rules

1. **Join only on a stored id.** The allowed ids are the stamped hand-off id (after MA231), the in-process run id `delegate-<toolCallId>` or `delegate-<randomUUID>`, and the provenance `runId`.
2. **Never join by timestamp or by proximity.** Two runs that are close in time are not joined. There is no fallback heuristic.
3. **A run with no stored id is reported `unjoined`.** It still appears with its own numbers.
4. **Open: does a live store hold the provenance `runId`?** The code path that writes it is confirmed. Whether a live store still holds it cannot be read from the repository. It stays open until the testbed hub admin's read-only check on the feature testbed. Test 0 step 5 (the direct send) runs only if that check finds it.

| Check | State | Owner |
|---|---|---|
| A live seat store holds `provenance.runId` on a `sessions_send` user message | **Pending** | Testbed hub admin, read-only |

### 3.4 The MA231 hand-off id

MA231 adds one id so that both routed paths join the same way. This note fixes its rules:

- The router mints it: random hex, one per validated hand-off. Denied and invalid calls mint none.
- The model never supplies it. It is never `follow_up_key`.
- It appears as one fixed-form line directly under the packet title, for example `Handoff-Id: <hex>`, matched by one fixed pattern.
- The same value is in the tool result on both paths (the in-process success result and the `dispatch_required` result) and in the audit line.
- With `requestSessions` on and no `follow_up_key`, the same value may be the `req:` session key suffix that `resolveTargetSessionKey` mints today with `crypto.randomBytes(6)`.
- The in-process `idempotencyKey` stays unchanged.

**Known risk, durable path.** The packet reaches the specialist only if the model passes `sessionsSendArgs.message` to `sessions_send` unchanged. The router's instruction asks for that ("verbatim", `index.js` line 314), but nothing enforces it. If the model rewrites the message, the id line can be lost, and that hand-off is reported `unjoined` unless the provenance `runId` is present. MA235 shows how often the model passes the packet through.

## 4. Schema version guard

### 4.1 Versions and stores

| Store | Path under the state directory | Constant in the pinned package | Allowed `user_version` |
|---|---|---|---|
| Seat store | `runtime/agents/<seat>/agent/openclaw-agent.sqlite` | `OPENCLAW_AGENT_SCHEMA_VERSION` | 27 |
| Gateway-wide store | `runtime/state/openclaw.sqlite` | `OPENCLAW_STATE_SCHEMA_VERSION` | 22 |

- The state directory is `cfg.stateDir` (`services/sidecar/src/config.js` line 177, env `AXLE_STATE_DIR`, default `/state`).
- The source of truth is the pinned package, OpenClaw `2026.10.35`. Neither constant appears anywhere in this repository (a search at the commit above finds no match). The repository shows 27 only as test stamps: `charts/axle-spoke/tests/test_agent_db_migrate.sh` lines 123 and 187, and `services/sidecar/test/overlay-admission.test.js` line 290. The value 22 is not in the repository at all. Both values are taken from the package and are pinned into the reader as its allow-list.
- The two store paths are confirmed by the keys of `tools/migrate/tests/fixtures/live-schema-ddl.json`.

### 4.2 The check

1. Open the store read-only (section 8).
2. Read `PRAGMA user_version` before any other query.
3. Compare with the allow-list. Continue only on an exact match for every store the request opens.

On a mismatch, a missing file, or an unreadable version, the reader returns:

```json
{ "ok": false, "code": "unsupported_schema" }
```

with the observed and expected version numbers only. It returns **no** run rows, counts, tokens, or cost. It does not try to read an unknown layout and it does not migrate.

### 4.3 Fixtures and pin moves

- `tools/migrate/tests/fixtures/live-schema-ddl.json` records the older schema: `user_version` 21 for the seat store and 17 for the gateway-wide store. It is **not** the reader's fixture. MA232 builds a new fixture at 27 and 22 with synthetic rows.
- A runtime pin move changes these versions, and a pin move is owner-gated. The allow-list is extended in the same owner-gated change as the pin move, with a second fixture (planned as MA430). The reader never widens the allow-list on its own, and no configuration value can widen it.

## 5. Callers and network boundary

- The route lives on the existing status port, next to `/agent-liveness`. **No new port and no NetworkPolicy change.**
- `NetworkPolicy/sidecar-ingress-from-control-api` (`charts/axle-spoke/templates/networkpolicies.yaml` line 245) admits the Control API pods on `sidecar.port`, plus the image-generation hub pod only when `sidecar.imageGenPublicKey` is set (line 262).
- The reader route, like `/agent-liveness`, carries no per-request authentication. Some other routes on the port add their own check (a loopback-only test, or a signed persona on the image-generation hand-off), but the port has no shared authentication layer. The boundary for the reader is therefore that NetworkPolicy plus the default-off flag.
- Test 0 (MA235) is read by the testbed hub admin. The verification lane cannot reach the status port. It reaches the reader only later, through the MA236 diagnostic check.
- The reader adds no caller identity of its own and returns no caller data.

## 6. Default-off flag

| Layer | Contract |
|---|---|
| Chart value | `sidecar.sessionReader.enabled`, default `false`. The `sidecar` object in `charts/axle-spoke/values.schema.json` has `additionalProperties: false`, so MA234 must declare the key there or every install fails validation |
| Env | `AXLE_SESSION_READER`, read in `services/sidecar/src/config.js` as true **only when the value is exactly `'true'`**, the same comparison as `stripExclusiveTools` (line 266) |
| Template | `charts/axle-spoke/templates/deployment-gateway.yaml` renders `AXLE_SESSION_READER` **only when the value is true**. With the value unset or false, the rendered manifest is byte-identical to today's |
| Route, flag off | **HTTP 404** with the same body an unknown path gets (`{ "error": "not found" }`, `main.js` line 518). Not 403. The answer does not reveal that the route exists |

One difference from the neighbouring env to note for MA234: `AXLE_STRIP_EXCLUSIVE_TOOLS` (`deployment-gateway.yaml` line 1394) is rendered always, as `"true"` or `"false"`. The reader env must not copy that form, because an always-rendered `"false"` would change every manifest. It is wrapped in a condition instead.

Neither key exists in the repository today; both are introduced by MA234.

## 7. Closed payload: numbers and ids only

### 7.1 Allowed fields per run

| Field | Kind |
|---|---|
| Seat id | Id |
| Session id | Id |
| Run id | Id |
| Hand-off id, or `null` | Id |
| Target seat id | Id |
| Join status | Enum: `joined`, `unjoined` |
| Model call count | Number |
| Token sums: input, cache read, cache write, output | Numbers |
| Stored cost (`usage.cost.total`) | Number. The sidecar holds no price table and computes no cost |
| First-call input tokens | Number |
| Stop reasons with counts | Enum values and numbers |
| Tool names with call counts and error counts (`isError`) | Tool names and numbers |
| Start and end timestamps | Numbers |

The response also carries `undecodableRows` (a number) and, on refusal, the `code` and the version numbers of section 4.

### 7.2 Never returned

Prompt or response text, packet text, tool arguments or results, file paths, session keys, channel, account, person, or deployment identifiers, and skill paths.

### 7.3 Rules

- **Tool names.** A tool name is an identifier from the runtime's tool list. A name that does not match `^[a-zA-Z0-9_.:-]{1,64}$` is returned as `other`.
- **Undecodable rows.** A row whose `event_zstd` value cannot be decoded (with `node:zlib`) is counted in `undecodableRows` and skipped. It is never returned.
- **Field walk.** A test walks every field of every response and fails on any string that is not an allowed id, an enum value, or a tool name. A new field therefore fails the test until the allowed list is changed on purpose.

## 8. Read-only guarantee

### 8.1 How the stores are opened

- Open each store with `new DatabaseSync(path, { readOnly: true })` from `node:sqlite`. This is the pattern in `readLabelIndex` (`services/sidecar/src/memorysearch.js`, function at line 224, open at line 229).
- Then run `PRAGMA query_only = ON`. This is new: no sidecar source file sets it today.
- Close the handle after each call, in a `finally` block as `readLabelIndex` does.

### 8.2 What the reader never does

- Only `SELECT` statements and `PRAGMA` reads.
- No `INSERT`, `UPDATE`, or `DELETE`. No `VACUUM`, no checkpoint, no journal-mode change, no schema write.
- No file copy into the state tree.
- No long-lived handle and no cache of rows between calls.

The mount backs this up. The sidecar mounts `/state` with `readOnly: {{ not .Values.sidecar.stateWritable }}` (`deployment-gateway.yaml` line 1592), and `sidecar.stateWritable` defaults to `false` (`values.yaml` line 1046). The mount is a second barrier and not the guarantee: a gateway that sets `sidecar.stateWritable` has a writable mount, and the reader must be just as read-only there.

### 8.3 Live-open verification: pending

The runtime keeps these stores in WAL mode. A read-only open of a WAL store needs the write-ahead log and its shared-memory index. On a read-only mount the reader cannot create or update those files, and the gateway container is writing at the same time. Whether a read-only open then succeeds from the sidecar cannot be answered from the repository.

| Check | State | Owner |
|---|---|---|
| One read-only open of a live WAL seat store from the sidecar container while the gateway writes, followed by `PRAGMA user_version` | **Pending** | Testbed hub admin, on the feature testbed |

The result is recorded in this note by a follow-up docs change. **MA233 does not start until that result, and the choice below if it failed, is recorded.**

Fallback decision rule, applied only if the open fails:

| Fallback | Choose it when | Cost |
|---|---|---|
| **Bounded copy** to a temporary directory outside the state tree, opened read-only there, removed after the call | The failure is only about creating or mapping the WAL side files on a read-only mount, and a copy of the store plus its WAL opens cleanly and consistently | Disk and time grow with store size, so the copy needs a size cap and a refusal code above it. Session content sits briefly in a temporary directory, which must be the sidecar's own scratch space and never the state tree |
| **Gateway-side read** (option C in section 2.2) | A copy cannot be made consistent while the gateway writes, or the store is too large to copy within the cap | A gateway patch or plugin, a gateway image republish, and a larger review surface on the pinned runtime |

The preference is the bounded copy, because it keeps the reader in the sidecar and leaves the gateway image alone. The gateway-side read is chosen only when the copy fails one of the two conditions above. Either way the closed payload, the schema guard, and the flag contract are unchanged.

## 9. Request shape

Fixed once here, for MA234 and for MA236 later.

| Parameter | Rule |
|---|---|
| Method | `GET` |
| `seat` | Required. `^[a-z][a-z0-9-]{0,40}$` |
| `since`, `until` | Required. Epoch milliseconds. The window is at most 14 days |
| `mode` | Closed list, default `runs` |
| Tool-name lists | Optional and bounded. Reserved for later count modes |
| Row cap | Applies to every call |
| Bad input | HTTP 400 with a code only. No echo of the input |

The seat pattern is the same seat-id shape the router already uses (`callerAgentId`, `index.js` line 39). The seat value is used only after it matches, so it cannot carry a path segment into the store path.

## 10. Relation to the context-management PRD

Phase 0 of the [context-management PRD](../prd/context-management-prd.md) plans a gateway log line, `component: "axle_context"`, on every completion. That line measures new traffic as it happens. The reader measures what the stores already hold, which is what Step 3 and Test 0 need. The two do not overlap: the log line stays in that PRD and is not built here, and the reader emits no log line of that kind.

## 11. Non-goals

- No write to any store.
- No new port and no NetworkPolicy change.
- No model call.
- No change to router behaviour in MA230.
- No skill-id or session-class output (MA239).
- No 14-day counts (MA313).
- No migration and no support for a schema version outside the allow-list.
- No price table and no cost computation in the sidecar.

## 12. Blast radius

| Area | With the flag off (default) | With the flag on |
|---|---|---|
| Rendered spoke manifest | Byte-identical to today | One extra sidecar env |
| Sidecar routes | The reader path answers the same 404 as any unknown path | One extra `GET` route, admitted by the existing NetworkPolicy |
| Session stores | Not opened | Opened read-only for the length of one call |
| Gateway process | Unchanged | Unchanged. A WAL reader does not block the writer, but section 8.3 is where that is proven |
| Router | Unchanged by MA232 to MA234. MA231 adds an id line, a result field, and an audit field, and only when `gateway.specialistRouter.enabled` is true | Same |
| Images | MA231 republishes the gateway image. MA232 to MA234 rebuild the sidecar image | Same |
| Other callers of `audit` output | A new field in a JSON log line. Consumers that read named fields are unaffected | Same |

Files each unit touches:

| Unit | Files |
|---|---|
| MA230 | `docs/design/session-usage-reader.md` only |
| MA231 | `plugins/specialist-router/dist/index.js`, `plugins/specialist-router/dist/router.js`, `plugins/specialist-router/test/specialist-router.test.js`, one republish comment line in `services/gateway-image/build.yaml` |
| MA232 | New fixture and fixture test under `services/sidecar/test/`, with a README beside the fixture that records the generation command |
| MA233 | New `services/sidecar/src/session-usage.js` and its test under `services/sidecar/test/` |
| MA234 | `services/sidecar/src/main.js`, `services/sidecar/src/config.js`, sidecar tests and `services/sidecar/README.md`, `charts/axle-spoke/values.yaml`, `charts/axle-spoke/values.schema.json`, `charts/axle-spoke/templates/deployment-gateway.yaml`, `charts/axle-spoke/tests/test_sidecar.sh` |

`schemas/spoke-values.schema.json` is not edited by MA234; a later unit mirrors the key.

## 13. Anchor check against the source spec

The source spec's anchors were re-read at the commit in the header. Most hold exactly. The differences:

| Spec statement | What the tree shows |
|---|---|
| `sessionsSendArgs` at `index.js` lines 297 to 315; `dispatch_required` result at lines 306 to 312 | `sessionsSendArgs` is built at lines 247 to 251. The `dispatch_required` audit call is lines 297 to 304 and the result is lines 305 to 316 |
| `idempotencyKey` passed to `subagent.run` at line 135 | The call starts at line 131; line 135 is the `idempotencyKey` property |
| `readLabelIndex` at `memorysearch.js` line 229 | The function is at line 224; line 229 is the `DatabaseSync` open |
| The sidecar mount at `deployment-gateway.yaml` lines 1591 to 1592 | The `/state` mount is lines 1590 to 1592; the `readOnly` expression is line 1592 |
| Render the reader env "near `AXLE_STRIP_EXCLUSIVE_TOOLS`", same pattern | The config comparison (`=== 'true'`) is the same pattern. The template pattern is not: that env is rendered always. Section 6 records the difference |
| Status port routes carry no per-request authentication | True for `/agent-liveness` and for the reader. Some other routes on the port add their own check. Section 5 states the narrower claim |
| "Status port" | No symbol has that name. The port is `cfg.listenPort` / `sidecar.port` |
| Runtime facts: idempotency key becomes run id; `"<runId>:user"`; provenance persisted on the user message; the two schema constants | Not verifiable in this repository. They are package facts. The patch directory confirms only that `runId` is written into `inputProvenance` and survives the schema and the normaliser. The patch `README.md` still names OpenClaw 2026.9.5 in its anchor heading, while `patch.py` is written against 2026.10.35 |
| Three router paths | Correct for production. `executeDelegate` has a fourth branch, the `_setSessionsSendForTests` seam, noted in section 3.2 |

Everything else in the spec matched: `executeDelegate` line 43, `audit` line 25, the key at lines 127 to 130, `runId` at line 215, `resolveTargetSessionKey` 227, `formatHandoffPacket` 235, `hasExternalChatRoute` 275, `resolveDispatchPlan` 288, `/agent-liveness` at `main.js` 346, `stateDir` at `config.js` 177, `stripExclusiveTools` at 266, the NetworkPolicy name at line 245, `AXLE_STRIP_EXCLUSIVE_TOOLS` at line 1394, `stateWritable` at `values.yaml` 1046, the fixture versions 21 and 17, the three test stamps of 27, and the `build-images` push paths.

## 14. Sequencing

### 14.1 Order

| Batch | Units | Condition to start |
|---|---|---|
| 1 | MA230 alone | None. It merges before any code unit starts |
| 2 | MA231 and MA232, in parallel | MA230 merged. The two share no files |
| 3 | MA233 | MA232 merged **and** the read-only open choice of section 8.3 recorded |
| 4 | MA234 | MA233 merged |
| 5 | MA235 (Test 0), run by the testbed hub admin | MA231, MA233, and MA234 merged and published |

### 14.2 Collision with a pull request

As of the source spec, a pull request (Refs #2775) touches `plugins/specialist-router/dist/index.js`, `plugins/specialist-router/test/specialist-router.test.js`, `services/sidecar/src/main.js`, `charts/axle-spoke/templates/deployment-gateway.yaml`, and `charts/axle-spoke/values.yaml`. Its state was not re-checked for this note, which was written without network access. MA231 and MA234 branch after #2911 merges or is closed, or rebase onto it, so that the router and status-port edits do not collide. Line numbers in this note are for `main` before #2911 and will move if it merges.

### 14.3 Image republish (Refs #2887)

- `plugins/specialist-router/**` is an `extraPaths` entry of `services/gateway-image/build.yaml` (line 19). An `extraPaths` entry selects the gateway image only inside a `build-images` run that has already started.
- `build-images` starts on a push to `main` only for `services/**`, `schemas/build-manifest.v1.json`, the workflow file itself, and `.github/scripts/**` (`.github/workflows/build-images.yml` line 43). A change under `plugins/` alone starts no run, so it publishes no image.
- **MA231** therefore also adds or changes a republish comment line in `services/gateway-image/build.yaml`. That file is under `services/**` and starts the run. No such line exists in the file today, so the first unit to need one adds it.
- Other planned units edit the same line, so those pull requests **merge one at a time**.
- Before Test 0 is queued, confirm that a `build-images` run on `main` published a gateway image that contains MA231.
- **MA232 to MA234** change `services/sidecar/**`, which starts `build-images` and rebuilds the sidecar image. They need no republish line. MA234's chart changes go through `publish-charts`.
- **MA230** is docs only and publishes nothing.

### 14.4 Zero workflow edits

None of MA230 to MA234 edits a file under `.github/workflows/`. The #2887 option that adds `plugins/**` to the workflow paths is a separate pipeline change and is not part of these units. The republish comment line is what lets MA231 avoid it.

## 15. `VERIFY` plan

All unit tests use synthetic fixtures. No live store, no deployment data, and no model call.

| Unit | Commands | Exit criteria |
|---|---|---|
| MA231 | `node --test plugins/specialist-router/test/specialist-router.test.js`; `cd tools/delegation-eval && python3 -m unittest discover -s tests -v` | One id per validated hand-off, the same value in the packet line, the tool result (in-process success and `dispatch_required`), and the audit line. In-process `idempotencyKey` unchanged. Router disabled: nothing changes. Denied and invalid calls mint no id |
| MA232 | `cd services/sidecar && npm test && npm run lint` | The fixture holds both stores' table definitions as the pinned package creates them, `user_version` 27 and 22, with `event_zstd` and `session_entry_snapshots` present. Rows are synthetic: one direct run, one hand-off pair, one compressed row, one run with no id |
| MA233 | `cd services/sidecar && npm test && npm run lint` | Exact numbers from the fixture. Runs that share a session are cut by run id. Unknown schema returns `unsupported_schema` and no numbers. A window over 14 days or a missing seat is refused. No text field appears (the field walk of section 7.3). A write attempt on the read-only handle fails |
| MA234 | `cd services/sidecar && npm test && npm run lint`; `cd charts/axle-spoke && bash tests/run.sh`; `helm template` with the flag unset, compared with `main` | Flag unset or false: 404 with the unknown-path body, and no manifest difference. Flag true: `AXLE_SESSION_READER=true` is rendered and the route returns MA233 output. Bad query: 400. Schema mismatch: `unsupported_schema`. No NetworkPolicy difference |
| MA235 | The Test 0 Validation Spec on #2758, run by the testbed hub admin | Schema guard, reproduction of recorded counts and stored cost, one fresh joined hand-off on each routed path, the negative join, output hygiene, and the default-off 404 |
| All | `make lint test` | Clean |

Testbed checks that gate the build, both read-only and both owned by the testbed hub admin:

1. The live-open check of section 8.3 (gates MA233).
2. The provenance `runId` check of section 3.3 (gates Test 0 step 5 only).

### MA230 acceptance checklist

- [x] `docs/design/session-usage-reader.md` is the only changed file.
- [x] It covers placement, the join contract, the schema guard, callers and boundary, the flag, the payload, the read-only guarantee, the request shape, the PRD relation, and the non-goals, with file paths and symbols checked against the tree.
- [x] The join table names all three paths and states that runs are never joined by timestamp.
- [x] The schema guard names 27 and 22, the source constants, and `unsupported_schema` with no run numbers.
- [x] The flag contract names `sidecar.sessionReader.enabled`, `AXLE_SESSION_READER`, and HTTP 404.
- [x] The payload list is closed, and the forbidden fields are listed.
- [x] The read-only open result is recorded as still pending with the testbed hub admin, with the fallback decision rule.
- [x] `python3 -m unittest discover -s ci -p 'test_doc_lint.py'` passes.
- [x] Public-text hygiene: no customer, tenant, or deployment names, no secrets, hostnames, internal URLs, or board ids.
