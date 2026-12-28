# housekeeping-fallback-coverage

Conversation titles and transcript summaries follow the agent's configured
model fallback chain. This directory also holds the inventory of every
housekeeping model call on the pinned runtime and the regression tests for
them.

Pinned runtime: `openclaw@2026.10.35`. File names and lines below are from the
unpatched package `dist/`.

## Rule

A housekeeping call that is eligible follows the agent's configured fallback
chain (`agents.defaults.model.fallbacks`, or the agent's own `model.fallbacks`)
when the provider is in cooldown, when the primary is exhausted, and after a
restart. A call with an explicit model override stays on that model.

## Inventory

"Reaches runner" means the call goes through `runWithModelFallback`
(`dist/model-fallback-runner-CBkOc0Bz.mjs:110`).

| Path | File and line | Purpose string | Reaches runner | Rule |
|---|---|---|---|---|
| Normal turn | `run-entry-D8mdj1md.mjs:428` (`runFallbackSearch`) | none (agent run) | Yes | Walks the chain. Reference row. |
| Preflight and in-turn compaction | `compact-B2DBvubY.mjs:2240`; override rules at `:2045` and `:2205` | none (`callKind=compaction` in the patched tree) | Yes | Walks the chain. Strict when `agents.defaults.compaction.model` is set, when `modelSelectionLocked` is true, and when `modelFallbacksOverride` is `[]`. Baseline, not changed here. |
| Plugin isolated completion (subagent lane) | `server-plugins-BRgMJmZ_.mjs:332`; call at `:347` | `plugin-completion` | Yes | Walks the chain. Strict when the plugin passes `model` (`fallbacksOverride: []`). Baseline, not changed here. |
| Conversation title | `conversation-label-generator-B7MUIIZy.mjs:92`; attempt lists at `:140-149` and `:185-190` | `conversation-label` | No before this patch. Yes after it. | Utility model once, regular model once, then the configured chain. Strict for an explicit `modelRef` and for a utility-only title. |
| Transcript summary | `capture-summary-D06CXVkB.mjs:124`; model list at `:96` | `transcript-summary` | No before this patch. Yes after it. | Utility model once, primary once, then the configured chain inside the same 20 second budget. This path has no per-call model override. |
| Session activity recap | `server-runtime-subscriptions-BwkM0gRn.mjs:471` | `session-activity-summary` | No | One utility-model call. Not changed here; see Open rows. |
| Session observer digest | `server-runtime-subscriptions-BwkM0gRn.mjs:1861` | `session-observer` | No | Up to two tries on the same utility model. Not changed here; see Open rows. |
| Progress narration | `get-reply-CXeTUzw2.mjs:3842` | `progress-narration` | No | One utility-model call. Not changed here; see Open rows. |
| Plugin `llm.complete`, isolated branch (for example the `llm-task` tool, `llm-task-tool-MzCLzvdp.mjs:102`) | `runtime-llm.runtime-BuwT2FaT.mjs:115` | `plugin-completion` | No | One call on the model the plugin resolved. Not changed here; see Open rows. |
| Plugin `llm.complete`, non-isolated branch | `runtime-llm.runtime-BuwT2FaT.mjs:560` (`completeWithPreparedSimpleCompletionModel`) | none | No | One call on the prepared model. No fallback. Not changed here; see Open rows. |
| Exec auto-review | `exec-auto-reviewer-r0AczbMe.mjs:308` (`completeWithPreparedSimpleCompletionModel`) | none | No | One call on the reviewer model. No fallback: a failed review returns a failure decision. Not changed here; see Open rows. |
| Approval intent | `approval-intent-CX-FUWJV.mjs:55` (`completeWithPreparedSimpleCompletionModel`) | none | No | One call on the prepared model. No fallback. Not changed here; see Open rows. |
| Speech text summary | `tts-core-DT1-VhO1.mjs:60` (`completeWithPreparedSimpleCompletionModel`) | none | No | One call on the prepared model. No fallback. Not changed here; see Open rows. |
| Memory flush | `agent-runner-memory-DC1VyqAR.mjs:892` (`runEmbeddedAgentEntry`) | none (agent run, trigger `memory`) | Yes, through `run-entry-D8mdj1md.mjs:428` | Walks the chain as a normal turn does. Not changed here. |
| Model auth probe | `list.probe-CeOIBI0t.mjs:525` | none | No | Operator command that tests one model on purpose. Stays strict. |
| Isolated completion itself | `isolated-completion-BJ5IsB_q.mjs:249` | passed by the caller | No | One call. It has no fallback loop of its own. |
| Subagent announcement | `subagent-announce-BuNfmvRV.mjs:357` to `subagent-announce-completion-delivery-CYAB8U5U.mjs:283` | none | Through a normal turn | Not a model call. See below. |
| Subagent settlement delivery | `subagent-announce.requester-settle-wake-ClRpIzSn.mjs:503` | none | Through a normal turn | Not a model call. See below. |
| `accepted-result-settlement` | `session-turn-predicate-BgOKZmUW.mjs:77`, `conversation-result-CxEGBHXy.mjs:62`, `session-actor-memory-owner-BcDeM2P2.mjs:5412` | `accepted-result-settlement` | Not applicable | Session-state check. No model call. |

### Subagent announcement and settlement

Neither makes a model call of its own. None of the announce, delivery, or
settle-wake modules calls `runIsolatedCompletion` or a provider client.

- Announcement (`runSubagentAnnounceFlow`) builds the completion event and
  delivers it. Delivery steers the text into the requester's active run
  (`subagent-announce-delivery-vM1C7kWX.mjs:72`), or starts a requester turn
  with the gateway `agent` method
  (`subagent-announce-completion-delivery-CYAB8U5U.mjs:283`), or sends the
  child's result text to the channel with no model
  (`subagent-announce-completion-delivery-CYAB8U5U.mjs:481`).
- The descendant wake (`subagent-announce-BuNfmvRV.mjs:66`) and the requester
  settle wake (`subagent-announce.requester-settle-wake-ClRpIzSn.mjs:503`,
  `sourceTool: "subagent_settle"`) also start a turn with the gateway `agent`
  method.
- A turn started that way is a normal turn: `agent-command-BP2deArp.mjs:3402`
  calls `runEmbeddedAgentEntry`, and `run-entry-D8mdj1md.mjs:428` calls
  `runWithModelFallback`. It walks the configured chain like any other turn.
- The three `accepted-result-settlement` sites pass that string to
  `resolveSessionWorkStartError` (`session-work-start-XsNFv_Pz.mjs:225`). It is
  a session-state predicate.

Not traced: the consumer of the durable `agentTurn` queue entry used for the
generated-media handoff (`subagent-announce-delivery-vM1C7kWX.mjs:738`), and a
requester session bound to an ACP runtime, which runs its turn outside
`runWithModelFallback` exactly as a normal turn to that session does.

### Open rows

Session activity recap, session observer digest, progress narration, and the
isolated branch of plugin `llm.complete` make one utility-model call and do not
reach the runner. The non-isolated branch of plugin `llm.complete`, exec
auto-review, approval intent, and the speech text summary make one direct
`completeWithPreparedSimpleCompletionModel` call and do not reach it either.
They are listed so the gap is on record. This patch does not change them: the
accepted scope for this change is titles and transcript summaries, and each of
these paths needs its own decision on which model the chain starts from.

## What the tests proved

On the unpatched modules a rate-limited provider ends both calls after the
utility and regular model. The title throws
`conversation label generation failed (utility, primary fallback)`. The summary
falls back to the deterministic notes. No configured fallback rung is called.
That is the gap this patch closes.

Compaction and plugin completion already walk the chain. Two baseline facts are
recorded by the tests and not changed here:

- The shared runner hops on a bad request and on a context overflow, and a
  plugin completion also hops on an unclassified error. Compaction keeps an
  unclassified failure on the selected model.
- When every rung fails, the runner's single failure is
  `All models failed (N): ...`, and it quotes each provider's error text.

## Patch

`conversation-label-generator-*.mjs`, `runLabelAttempts`:

- `label-attempts`: a list local to the call for the failed attempts.
- `label-catch`: keeps the error of each failed attempt, and records an attempt
  that answered with empty text.
- `label-chain`: when every attempt failed, continues on the configured chain
  starting at the regular model. Not for an explicit `modelRef`, a utility-only
  title, a chain rung, or a call where one model answered with empty text. It
  passes the caller's `operatorAuthority` to the runner.

`capture-summary-*.mjs`, `summarizeTranscriptsWithModel`:

- `summary-models`: lets one chain rung run a single model.
- `summary-chain`: keeps the error of each failed attempt and, when the utility
  and primary model both failed, continues on the configured chain.

`axle-housekeeping-fallback.mjs` is installed beside them. It calls
`runWithModelFallback` with the agent's configuration and
`skipAuthProfileRuntime: true`, the same way the plugin completion does, so no
cooled primary is probed.

Conditions:

- The chain starts only when every attempt already made failed with a
  failover-classified provider error. A rung that already failed is replayed
  from its recorded error and is not called again. Each rung is called at most
  once.
- A model that answers without an error is not a failed attempt, even when its
  text is empty or unusable. The chain does not start, that model is not called
  again, and the result is the upstream one: with the utility model rate
  limited and an empty answer from the regular model, the title fails with
  `conversation label generation failed (utility)`. The chain also does not
  start when the regular model is not among the failed attempts.
- The title's `operatorAuthority` goes to the runner, as the plugin completion
  passes its own. A rung that `operatorAuthority.modelPolicy` does not allow is
  left out and the next allowed rung is tried. The transcript summary takes no
  operator authority, so it has nothing to pass.
- A bad request (`format`), a context overflow, and an unclassified error do
  not hop, on the first attempts or on a later rung.
- The sentence `Auth profile "<id>" is temporarily unavailable for <target>`
  without a classification is treated as a rate limit, as
  `preflight-compaction-fallback` does for compaction.
- An agent whose own `model.fallbacks` is `[]` has no chain to walk.
- Provider error text stays inside the helper. The title still fails with one
  `conversation label generation failed (...)` error that lists phases only.
  The summary still falls back to the deterministic notes.

Hop log, one line for each rung the chain leaves:

`[housekeeping] model_fallback_hop callKind=<conversation-label|transcript-summary> reason=<reason> from=<provider>/<model>`

No prompt, transcript, or credential text is logged.

Not changed: the primary model, credentials, provider configuration, and the
pin. `agents.defaults.compaction.model`, `modelSelectionLocked`, and
`modelFallbacksOverride` are compaction settings and keep their compaction
behavior.

## Verify

`node --test services/gateway-image/patches/housekeeping-fallback-coverage/housekeeping-fallback.test.mjs`

The same tests run from
`node --test services/gateway-image/patches/preflight-compaction-fallback/preflight-fallback.test.mjs`,
which imports this file. CI and Cloud Build `check-patches` already run that
command.

Set `OPENCLAW_DIST` to an extracted `openclaw@2026.10.35` dist to reuse one.
Otherwise the test packs the package. An unpatched dist is copied and
`apply.sh` patches the copy. A dist that already carries this patch is read as
it is, and the two tests that need unpatched modules are skipped (the upstream
repro, and the missing or repeated anchor). The second apply, the re-check,
and `node --check` still run on a copy of that tree.

The test loads the real fallback runner, failover classifier, title generator,
and transcript summary from that tree in a child process. The provider call,
the provider plugin registry, and the logger are replaced, and third-party
packages are stubs. Compaction and plugin completion run their real call-site
options against the real runner. The auth-profile store is SQLite and is not
loaded: a cooldown is a file the mocked provider reads when its process starts.

Cases, for compaction, plugin completion, titles, and summaries:

- primary rate limit: the next configured rung answers;
- every rung fails: one failure, each rung called once;
- restart: a second process that starts with the persisted cooldown calls only
  the next rung;
- explicit override: no hop (`modelSelectionLocked`,
  `modelFallbacksOverride: []`, plugin `model`, title `modelRef`, utility-only
  title, agent `model.fallbacks: []`);
- bad request, context overflow, and unclassified errors;
- utility model rate limited and an empty or unusable answer from the regular
  model, and the reverse: each model called once, no configured rung, the
  upstream result;
- the utility and regular model are the same model: one call, then the chain;
- an operator model policy that does not allow one rung: the next allowed rung
  answers.

It also checks the patch in `check` and `apply` mode, each marker once, a
second apply as a no-op, and a failing `check` for a missing anchor, a repeated
anchor, and a missing runner or classifier module.

Patch check and apply against an extracted package:

```
python3 services/gateway-image/patches/housekeeping-fallback-coverage/patch.py --dist <dist> --root <package> --mode check
OPENCLAW_DIST=<dist> OPENCLAW_ROOT=<package> services/gateway-image/patches/apply.sh
```

## How it ships

The patch is applied when the gateway image is built (`enabled.txt`,
`patches/apply.sh`). Merging to `main` does not publish an image. Running pods
keep the previous image until the fleet repository pins the new gateway digest.
