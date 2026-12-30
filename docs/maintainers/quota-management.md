# Quota management

This page defines how the internal maintainer paces work across subscription quotas. It implements [`size-concurrency`](policy.md#size-concurrency) alongside [`separate-apps`](policy.md#separate-apps), [`route-work`](policy.md#route-work), and [Internal & Trusted Maintainers](internal-maintainers.md).

If this page disagrees with [policy.md](policy.md) or [`.github/maintainer-policy.yml`](../../.github/maintainer-policy.yml), the two policy files win. Quota modes adjust concurrency, routing, and cadence; they never weaken CI, cross-model review, merge, or security gates ([policy.md](policy.md), [AGENTS.md](../../AGENTS.md)). Do not borrow or share another maintainer's quota.

## Quota pools

The internal maintainer draws from three subscription quota sources. The checker records modes for three primary pools (`grok`, `agy`, and `claude`), plus an independent check for Antigravity's separate Claude/GPT pool. Pools reset independently, so modes are evaluated per pool.

| Pool ID | Source | Counting windows and scope |
| --- | --- | --- |
| `grok` | Grok Bot plan | One weekly window shared with other apps on the plan. If there are no extra credits, work stops at 100%. |
| `agy` | Antigravity (primarily its Gemini pool) | Weekly and 5-hour windows shared by all Gemini models, including the orchestrator. Both windows determine the `agy` pool mode. |
| `claude` | Claude Code | Weekly all-models limit (applies to every Claude Code job) and a separate top-model weekly limit (applies to the top model). The checker records both and sets the `claude` pool mode to the more restrictive of the two. Extra usage may be disabled. |

Antigravity's separate Claude/GPT pool also has its own weekly and 5-hour windows. The checker records and evaluates that separate pool independently; it does not determine the primary `agy` pool mode.

## Reading each pool

- **`grok` (Grok Bot plan).** Read the assistant's usage report. This check costs a little usage, so check approximately every 4 hours.
- **`agy` (Antigravity).** Run `agy usage --json`. Headless Antigravity runs need `SSH_TTY` set to a non-empty value.
- **`claude` (Claude Code).** Run `claude -p /usage --output-format stream-json --verbose`, and read `rate_limit_event` lines in job logs.

Both CLI checks spend no tokens.

## Pacing rule

Evaluate every quota window separately before computing a pool mode. For each window:

- **`used`** is the percentage of that window consumed. If the provider reports a remaining fraction, `used = (1 - remaining fraction) * 100`.
- **`elapsed`** is `100 * time since the window started / window length`, clamped to `0–100%`. Unless a start time is reported, the window starts at its reset time minus 7 days (weekly window) or 5 hours (5-hour window).

Apply the pacing rule to every window first, in order:

| Mode | Condition |
| --- | --- |
| `light` | `used >= 85%`, or the window is exhausted. |
| `full` | `used <= elapsed` and `used < 70%` (when not exhausted). |
| `conserve` | Otherwise (ahead of the clock with `used > elapsed`, or `used >= 70%` and `used < 85%`). |

If no reset time is available for a window, apply only the `70%` and `85%` thresholds (`light` if `used >= 85%` or the window is exhausted, `full` if `used < 70%`, otherwise `conserve`).

Modes are ordered from least to most restrictive: `full < conserve < light`.

- Do not average or combine percentages across windows. A pool's mode is the most restrictive mode among its counting windows.
- Full power resumes automatically after a reset, once all applicable windows allow it.

## Governing pools and effective mode

The `grok` (Grok Bot) pool applies to every job. A coding or review job also uses the pool of the tool and model running it. The job's effective mode is the most restrictive of `grok` and that coder's pool across all applicable windows and buckets:

| Job / tool and model | Governing pools and windows | Effective mode |
| --- | --- | --- |
| Every job (baseline) | `grok` (weekly window) | `grok` pool mode |
| Antigravity Gemini models (including the orchestrator) | `grok` (weekly) + `agy` (Gemini weekly and 5-hour windows) | Most restrictive of `grok` and `agy` |
| Antigravity Claude/GPT models | `grok` (weekly) + Antigravity's separate Claude/GPT pool (its weekly and 5-hour windows, evaluated independently of `agy`) | Most restrictive of `grok` and both windows of the separate Claude/GPT pool |
| Claude Code | `grok` (weekly) + `claude` (weekly all-models limit and separate top-model weekly limit) | Most restrictive of `grok` and `claude`; avoid the top model when its bucket is not in `full` mode |

## Work modes

| Mode | Parallel jobs in the maintainer VM | Allowed work and cadence |
| --- | --- | --- |
| `full` | Up to 6 | Backlog worker picks up new issues hourly. Use cloud coding agents for new work and top-model cross-reviews. |
| `conserve` | Up to 3 | Prefer the pool with the most headroom. Pick up fewer new issues. |
| `light` | Up to 2 | No new feature work. Only merge green PRs, watch CI, fix and review in-flight PRs, and handle urgent security work. Pause the backlog worker, and drop teammate assistants' frequent check-ins to every 4–6 hours. |

The shared `max-jobs` cap (`full` = 6, `conserve` = 3, `light` = 2) comes from the overall mode — the most restrictive of `grok` and the preferred coding pool — and does not override a more restrictive effective mode for a specific tool and model.

Do not start work that remaining quota cannot finish ([`size-concurrency`](policy.md#size-concurrency)). Security reports still follow [`vulnerability-reports`](policy.md#vulnerability-reports).

## Routing

- Send coding and review work to the pool with the most headroom.
- Before starting a job, check the effective mode for that specific tool and model so routing and the shared `max-jobs` cap do not overrun a shorter window or a top-model bucket.
- Before running a job on Antigravity's separate Claude/GPT pool, check both of its windows and use the more restrictive mode together with `grok`.
- Avoid the top model when its bucket is not in `full` mode (including the separate top-model weekly limit on `claude`).
- Cross-review must still use a different model family from the author ([`cross-review`](policy.md#cross-review), [cross-review procedure](multi-maintainer.md#cross-review)).

## Mechanism

- `maint-quota` runs in the maintainer VM every 2 hours.
- Each run writes per-pool modes to `quota/state.json` under the `maint-ctl` state directory and appends history to `quota/history.jsonl`.
- It sets the shared `max-jobs` cap from the overall mode, which is the most restrictive of `grok` and the preferred coding pool: `full` = 6, `conserve` = 3, `light` = 2.
- Before starting a job, check the effective mode for that specific tool and model; the shared cap does not override a more restrictive mode for that job.
- `maint-ctl` warns in `light` mode. Setting `MAINT_QUOTA_ENFORCE=1` enables enforcement.
- Routines read the mode before starting work.

## Saving effort

- In `conserve` and `light` modes, stop chasing a reviewer bot with repeated fix passes.
- Avoid noisy polling ([watch recipes](watch-recipes.md)).
- Batch VM calls.
