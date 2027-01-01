# Axle coding runner image

`services/runner` builds the image the Control API launches as a Kubernetes
Job in the `runners` namespace (PRD 9.3). One Job = one claim = one pull
request. The image is Node 24 + `git` + `gh`. The base is pinned by digest in
the Dockerfile (`node:24-bookworm-slim@sha256:…`, F5). It runs as uid 1000
with a read-only root filesystem, and has **no npm dependencies**.

## Contract with the Control API

Environment provided by the Job:

| Variable | Meaning |
| --- | --- |
| `AXLE_CONTROL_API_URL` | e.g. `http://control-api.platform.svc.cluster.local:8080` |
| `RUNNER_JOB_ID` | uuid of the `runners` record |
| `RUNNER_BOOTSTRAP_TOKEN` | single-purpose bearer, expires in about 15 minutes; used for the claim and the result post only |
| `RUNNER_REPO` | informational (`owner/name`); the claim is authoritative |
| `RUNNER_VALIDATE_PR_METADATA` | optional opt-in enforcement (default off); injected per applicable Job by the Control API (which is the primary gate). When `true`, validates pull-request coding (`llm`) `Class` and `Playbook` brief metadata after claim and before cloning or running work; non-PR claims (`pullRequest: false`), edit tasks (`task.kind: 'edit'`), and server-verified review continuations (`prMetadataExempt: 'review-continuation'` with `reviewId`, stamped only by the Control API; an arbitrary `reviewId` alone never skips validation) are skipped |
| `HOME=/tmp`, cwd `/work` | `/tmp` and `/work` are emptyDir volumes; everything else is read-only |

Flow (`src/runner.mjs`):

1. `POST {AXLE_CONTROL_API_URL}/api/runners/{RUNNER_JOB_ID}/claim` with the
   bootstrap bearer and body `{}`. Response:
   `{id, repo, base, branch, title, body, task: {kind: 'edit', ops: [...]}, commitMessage, author: {name, email}, github: {token, expiresAt}, controlApiUrl}`.
   Non-2xx: the status is logged (never the body) and the process exits **3**.
   When `RUNNER_VALIDATE_PR_METADATA=true` and the claim is a pull-request coding (`llm`) brief (not `pullRequest: false`, not `task.kind: 'edit'`, and not a Control API–verified review continuation carrying `prMetadataExempt: 'review-continuation'` with `reviewId`), the runner validates `Class` (`green`, `a`, `b`, or `core`, with optional trailing reason) and `Playbook` (`bug-fix`, `feature`, `refactor`, or `babysit`, with optional trailing reason, plus `bug-fix` failing command or waiver) as defense in depth before cloning or running work, posting a failed result with actionable refusal details and exiting **1** on mismatch.
2. `git clone --depth 50 --branch <base> https://github.com/<repo>.git /work/repo`.
   The GitHub token is passed only as
   `-c http.https://github.com/.extraheader=AUTHORIZATION: basic base64(x-access-token:<token>)`;
   never in the URL and never in a logged argv. `GIT_TERMINAL_PROMPT=0`,
   `user.name`/`user.email` from `author`, `commit.gpgsign=false`,
   `core.hooksPath=/dev/null`.
3. Branch: `git checkout -b <branch>`. If the branch already exists on origin
   it is fetched first. If its tip carries this job's `Runner: <RUNNER_JOB_ID>`
   trailer (a previous attempt of the same Job) the branch is rebuilt from
   `base` and later pushed with `--force-with-lease=<branch>:<seen sha>`, so
   re-runs are idempotent. If it was created by anyone else the runner checks
   it out and commits on top; it never force-pushes over foreign work.
4. `task.ops` are applied in order (`src/lib.mjs` `applyOps`). Paths are
   repo-relative; `..`, absolute paths, `.git/...` and symlinks resolving
   outside `/work/repo` are rejected before anything is written.
   - `append-line {path, line}`: create if missing; ensure trailing newline; append `line\n`.
   - `write {path, content, allowShrink?}`: create parents; write verbatim. Over an existing file the
     write is refused (the run fails, nothing is pushed) when the new content is a placeholder
     (empty, whitespace, a lone `PLACEHOLDER`/`TODO`/`TBD`/`FIXME`/`...`, or a one-line `TODO: ...`) or
     when a file over `RUNNER_SHRINK_MIN_BYTES` (default 2048) shrinks by more than
     `RUNNER_MAX_SHRINK_RATIO` (default 0.8), unless the op sets `allowShrink: true`.
   - `replace {path, find, replace, all?}`: literal (non-regex) replace of the first or all occurrences; error if `find` is absent.
   - `fetch {path, blob, size, contentType, sha256, host}` (plan WR15): binary media under `site/media/`. The
     Control API downloaded and checked the file at brief time and uploaded it as a git blob; the runner reads
     the blob from the GitHub API with the claim token, checks it hashes to `blob` (and is at most 10 MiB) and
     writes the bytes, so the commit tree references that same blob. The runner never downloads the original URL.
     A brief may name SharePoint instead of a URL (`sharepoint: {drive_id, item_id}`), but only when that tenant's
     runner policy sets `fetchSources: ["sharepoint"]` (off by default). The Control API reads the bytes through
     mcp-sharepoint `sharepoint_download_file` as the brief's tenant before the Job exists. When that brief is
     filed during a user's turn, the Control API forwards the turn's Microsoft actor (`X-Axle-Actor`) on the
     download so the user's own ACL applies. The claim still carries only the blob form (`host` is `sharepoint`).
     The runner never calls SharePoint, never sees the drive or item id or the actor, and never creates or follows
     a sharing link.
   - anything else fails the run.
5. `git add -A`; empty diff is the failure `no changes produced`. Commit with
   `commitMessage` plus the trailers `Runner: <RUNNER_JOB_ID>` and
   `Signed-off-by: <author.name> <author.email>` (`--no-verify`). The sign-off
   uses the same name and email as `user.name` and `user.email`.
6. `git push -u origin <branch>` (force-with-lease only in the re-run case above).
   When that push is rejected because the remote branch moved (`non-fast-forward`
   or `fetch first`), the runner fetches the branch, rebases its unpushed commits
   onto the fetched tip, and pushes once more without force. A rebase conflict
   aborts the rebase and fails the run. The error names the commits that moved
   the branch and their authors. A checkpoint that cannot be rebased says so in
   the progress note.
7. `POST https://api.github.com/repos/<repo>/pulls` with
   `{title, head, base, body, maintainer_can_modify: true}`. A 422 falls back
   to `GET .../pulls?head=owner:branch&state=open` and reuses the PR. The body
   is the claim body plus the footer
   `Opened by the Axle coding runner \`<id8>\` (Control API job). Requester and audit trail live in the Control API \`runners\` record.`
   When the claim carries `runId`, the footer also has `Run: \`<runId>\`. That id is the append-only audit record. A claim without it keeps this footer.
8. `POST {controlApiUrl || AXLE_CONTROL_API_URL}/api/runners/{id}/result` with
   `{status: 'succeeded', pr: {url, number, branch, sha}, log}` or, on any
   failure, `{status: 'failed', error, log}` and exit **1**. When a checkpoint
   already opened a pull request, that failure also carries `pr`. `log` is the
   last 4 KiB of the runner's own lines; `error` is at most 2 KiB.

Exit codes: `0` success, `1` failure after a claim (result posted), `2`
missing/invalid environment (before any network call), `3` claim rejected.

## `llm` tasks (plan C62)

When the claim carries `task: {kind: 'llm', brief, verify[]}` the runner does not apply
ops. It writes the brief (task, allowed paths, verify steps, rules) to a file under
`$HOME`, runs the coder CLI from `RUNNER_CODER_COMMAND` (argv, no shell; `{brief-file}`
is the prompt path) inside `/work/repo`. With `RUNNER_CODER_COMMAND` and `RUNNER_CODER_ENGINE` both unset the
command defaults to `openclaw agent exec` (see [Coding engine](#coding-engine)). The child environment
points both `OPENAI_BASE_URL`/`OPENAI_API_KEY` and, on the Claude Code engine,
`ANTHROPIC_BASE_URL`/`ANTHROPIC_AUTH_TOKEN` at LiteLLM with the per-run key from
`claim.llm` and strips every runner, GitHub and vendor credential. The coder gets the
run's timeout minus a margin. Before the CLI starts, the runner writes a Claude Code
`PreToolUse` hook into a private `CLAUDE_CONFIG_DIR` (not the checkout) and puts a `git`
client on `PATH`. The hook allows `git fetch origin [branch]` for this repository,
`node --test`, test commands already declared in the checkout (`npm`/`pnpm`/`yarn`
`test` or `test:*` / `test-*` scripts, and `make test` where a Makefile has a `test`
target), and lint scripts already declared the same way (`lint`, `lint:*`, `lint-*`).
A lint script the coder adds or rewrites after discovery is not allowed. The hook re-reads those scripts, their `pre`/`post` hooks, and the Makefile,
and refuses the command if the coder changed them after the run started. It refuses every other fetch, `git push` (including this job's own branch),
`git commit`, `gh`, and remote changes. A runner-owned proxy process is what actually runs `git fetch`: it re-checks that
`origin` is still `https://github.com/<claim.repo>`, attaches the claim's GitHub token
only for that fetch, and never puts the token in the coder's environment or argv. The
proxy is a separate process so the token never enters the coder. The coder itself is
spawned asynchronously, which is what lets a checkpoint commit run while it is still
working. Other bash stays on the previous path (`acceptEdits` plus
the command's `--disallowedTools`). Tests: `test/coder-policy.test.mjs`. Afterwards `git status` lists every changed file. A file outside `claim.paths.policy`
(repo entry globs, `null` = whole repo) or outside `claim.paths.owns` (the card's OWNS,
`[]` = no narrowing) is dropped from the commit and named in the report. In-scope files
are kept. If every change is outside those paths, nothing is pushed and the run fails
(`diff outside the allowed paths; no in-scope changes kept`). While the coder runs, the
runner commits and pushes in-scope work about every `RUNNER_CHECKPOINT_SECONDS` (default
180, range 30..900) and opens one draft pull request, then posts `POST /api/runners/:id/progress`.
A checkpoint whose push is rejected and cannot be rebased says so in that progress note.
The default Claude user turn is the brief itself (`{brief}`), not a pointer at the
system prompt. When a deployed command still uses that pointer, the coding-turn
proxy copies the `## Task` section into the user turn. After 6 assistant turns
that called only read tools, and no in-scope edit yet, the proxy adds one
reminder to the latest tool result. After 12 assistant turns with still no
in-scope worktree change, it stops. The failure names the read and write tool
counts (`no in-scope edit after N turns (R read tools, W write tools)`), so a
read-only run and a run whose write tools did not land are told apart. An
in-scope edit skips the reminder and the stop. The wall-clock no-work timer
still stops a clean worktree at 60% of the job and includes the same counts.
A call to a tool the request does not declare (for example a provider-native
name such as `google:python_interpreter`) gets a reminder on the latest tool
result that names the tool and the declared tools. The third call of the same
unavailable tool with no in-scope edit stops the run without another model
call (`repeated unavailable tool call: <name>; tool <name> is not available and
was called N times with no in-scope edit`), ahead of the 12-turn stop. A tool
the request lists counts only when its result is flagged
`is_error` and its whole text is a tool-lookup failure naming that tool. The
proxy remembers every tool it has seen declared. A remembered tool that the
request does not list (a summary turn or a child agent sends `tools` omitted,
empty, or narrowed) counts only when its result's whole text is such a failure.
A tool never declared counts whatever its result says, except in a request that
omits `tools` when none was declared earlier: its tool scope is unknown, and a
call counts only on such a failure. A result flagged `is_error: false` never
counts as one. The guard acts only when
the request's latest message is a tool result and the latest assistant turn
made the unavailable call: a text-only assistant turn, a later successful call,
or a trailing user prompt gets no reminder and no stop. This guard
also covers a job billed directly on LiteLLM: for the aliases `coder`,
`reviewer`, and `max` (with or without `litellm/`) the coder's base URL is a
loopback proxy (`src/litellm-guard.mjs`) in front of LiteLLM, or in front of
the spend gate when the ceiling is on. That proxy applies only this guard. It
forwards every other request, the coder's own key header, and each response
unchanged, and it does not apply the read-only reminder, the 12-turn stop, or
the pace stop. When the model endpoint fails while a request body is still
uploading, its 502 carries `connection: close` and the socket is closed after
the answer. Tests: `test/unavailable-tool.test.mjs`,
`test/litellm-guard.test.mjs`.
A coder timeout or non-zero exit that still has in-scope work (or an earlier checkpoint)
reports `failed` with that draft PR so the next dispatch of the card continues the branch.
A `pullRequest: false` preview push is not checkpointed and is not pushed on timeout.
The same destructive-write guard as the `write` op
compares every changed tracked file with its HEAD content and reverts and fails the run
(`destructive write refused`) unless `task.allowShrink` is `true` or a list of globs covering the
file; deletions are not checked. Spend so far is read from the key's own
record (`GET /key/info`). `claim.llm.budgetUsd` is an estimate (the key's soft budget, an
alert, never a stop); a non-zero exit with spend at or above it says so in the error. The PR body is the claim body plus a `## Runner
report (llm)` block (brief line, files, VERIFY checkboxes, spend of budget, coder exit).
The result carries `spend_usd`. Tests: `test/llm.test.mjs`.

## Coding engine

`RUNNER_CODER_ENGINE` is `claude` or `openclaw`. When it is unset, the first token of
`RUNNER_CODER_COMMAND` selects the engine (`openclaw` or `claude`); any other command,
including an unset one, defaults to `openclaw`. The default command is `OPENCLAW_CODER_COMMAND`,
matching the `openclaw` CLI shipped in the default public runner image. Before cloning the
repository for an `llm` job, `runner.mjs` checks that the configured coder binary exists on
`PATH` and fails fast with an actionable error if it is missing.

OpenClaw argv, from `openclaw agent exec --help` on `openclaw@2026.9.5` (build `ec9c1a1`),
read 2026-10-23. Every flag below is one that help printed:

```text
openclaw agent exec --message-file {brief-file} --cwd {repo-dir} --state-dir {state-dir} --config {config-file} --model {model} --timeout {timeout-seconds} --json
```

`{state-dir}` is a directory the runner creates under `$HOME` (`/tmp/openclaw/state` when
`HOME=/tmp`). `{config-file}` is the run config next to it. `{model}` is `litellm/` plus
the claim model when that model has no provider prefix, so fleet `default` becomes
`litellm/default`. The config provider is `litellm`, `api: openai-completions`, `baseUrl`
the claim URL plus `/v1`, `apiKey` the text `${OPENAI_API_KEY}` (the file does not contain
the key), `agentRuntime.id` `openclaw`, and `request.allowPrivateNetwork` true.
`acp.enabled` is false. `plugins.deny` is `["codex"]` (this package warns that the plugin
is not installed; the warning does not fail the process).

`openclaw agent --help` also offers `--local` ("run the embedded agent locally"). Measured
on this package with no Gateway running: `openclaw agent --local` does execute the embedded
agent in the CLI process and POSTs to the configured LiteLLM URL. It has no `--cwd`,
`--state-dir`, or `--config`. Without `OPENCLAW_CONFIG_PATH` it reports
`Unknown model: litellm/default`. `agent exec` is the headless command help describes as
one isolated embedded turn, and it is the argv above. A connection error is retried up to
8 times with a backoff that `--timeout` did not cut short; the runner's own deadline
(claim timeout minus 90 s) still kills the process.

Help has no flag that denies `git commit`, `git push`, or `gh`. The runner writes `git`
and `gh` wrappers under `$HOME/openclaw/bin`, puts that directory first on the child
`PATH`, and sets `tools.exec.pathPrepend` to the same directory. The wrappers exit 126 for
`git commit`, `git push`, and any `gh` command, and pass other git commands through to the
proxy client, which is the next `git` on `PATH`. A same-repo `git fetch origin` therefore
still uses the claim token, and a push is refused by the wrapper before the proxy. The
runner process still commits and opens the pull request. The OpenClaw env does not set
`ANTHROPIC_MODEL` or `ANTHROPIC_DEFAULT_*_MODEL`.

## Claude turn budget

`prepareCoder` sets `--max-turns` on a `claude` argv. The number is `RUNNER_MAX_TURNS` when
that is an integer from 1 to 4000. Otherwise it is `max(120, ceil(timeoutSeconds / 2))`,
capped at 4000. A job with `timeoutSeconds` 3600 gets 1800 turns. The floor of 120 is the
old fleet cap, kept for short jobs. The ceiling stops a bad timeout from creating an
unbounded loop. The wall-clock deadline (claim timeout minus 90s) is still what ends a run
that is making progress.

A `--max-turns` already in `RUNNER_CODER_COMMAND` is replaced. Fleet hub values still say
`--max-turns 120` (2026-10-18). That flag ended runner `26eaf6a7` on 2026-10-26 during an
An earlier change rebased while `timeoutSeconds` was 3600. The replacement is why a one-hour job is
not cut off at 120 turns, and why the fleet command does not have to change for this image.
The flag `blockerLoop` is not set.

`runners.llm.maxTurns` on the hub chart is the optional `RUNNER_MAX_TURNS` value. Unset, the
formula above applies.

## LiteLLM aliases on the Claude path

Claude Code 2.1.278 warns when a model id is not in its catalog (`Model 'default' is not in
the list of available models`, and the catalog line that names `behavesAs`). The per-run
LiteLLM key is minted with `models: [<alias>]`, so the API request has to keep that alias.
`ANTHROPIC_DEFAULT_*_MODEL` is not set to the alias.

For `default`, `litellm/default`, `coder`, `litellm/coder`, `coding`, `litellm/coding`, and the
other role aliases in `HUB_MODEL_ALIASES`, the runner writes a Claude Code `modelPicker` row
whose `model` is the alias and whose `behavesAs` is `claude-sonnet-4-5` (a catalog id in
2.1.278; the dated id in that build is `claude-sonnet-4-5-20250929`). `behavesAs` changes
client handling only. The request model stays the alias, so a claim model of `coding` is what
the proxy receives. `AXLE_CLAUDE_MODEL` records the catalog id. A `claude-*` claim model is
passed through and gets no row. An alias outside the list gets no row, and Claude Code rejects
that name. On the OpenClaw command a bare alias becomes `litellm/<alias>` (`coding` is
`litellm/coding`) and the provider model id stays the bare alias.

The default public image installs `openclaw@2026.9.5` (MIT) and leaves `CODER_NPM_PACKAGE`
empty by default (`@anthropic-ai/claude-code` is not shipped in the default public image).
Removing `@anthropic-ai/claude-code` drops the legacy ~234 MB Claude Code CLI layer from the
default image (measured 2026-10-23 on `node:24-bookworm-slim`, where both CLIs together were
841 MB). That is image disk size, not the Job's 512Mi memory request. A failed
`openclaw agent exec` wrote 2.3 MiB of state under `/tmp`, under the 256Mi tmp
emptyDir. Node 24's npm 11 did not run package install scripts (`allowScripts`);
`openclaw --version` still succeeds.

## Security posture (PRD 9.3)

- **No cluster API.** The Job runs with `automountServiceAccountToken: false`;
  the image contains no kubectl and the script never talks to the API server.
- **Repo-scoped GitHub token** from the claim (a GitHub App installation
  token limited to the target repository, minted by the Control API). It is
  held in process memory, sent only as an HTTP header (`fetch`) or a git
  `extraheader`, and stripped from the child-process environment along with
  the bootstrap token.
- **Bootstrap token is single-use** and short-lived; it authorises exactly the
  claim and the result post for `RUNNER_JOB_ID`.
- **Redaction.** Every log line and error message passes through
  `redact()` (`ghs_…`, `ghp_…`, `github_pat_…`, `axr_…`, `Bearer …`,
  `basic …`) before it is printed or posted.
- **Egress** is limited by NetworkPolicy to the Control API, LiteLLM and the
  public internet on 443 (GitHub, package registries). No SSH: `openssh-client`
  is deliberately not installed and the smoke step asserts `ssh` is absent.
- **Filesystem.** Root is read-only; `/app` is `chmod a-w`; only `/tmp` and
  `/work` (emptyDir) are writable. Edit ops cannot leave `/work/repo` or
  touch `.git/`.
- **Build.** Network at build time is apt, the pinned npm packages (`CODER_NPM_PACKAGE`
  and `OPENCLAW_NPM_PACKAGE`), and the pinned, sha256-verified `gh` release tarball fetched
  in a throw-away stage (the runtime stage has no curl). No remote scripts are piped to a shell.

## `gh` and the coder CLI

The image ships GitHub CLI `2.76.2` (linux amd64, sha256 from
`gh_2.76.2_checksums.txt` on the release page, verified in the Dockerfile).
`runner.mjs` does not use it (the PR is opened with the REST API via `fetch`)
and the coder never gets a GitHub token. The default public image installs `openclaw`
(`OPENCLAW_NPM_PACKAGE`, MIT) globally, pinned in the Dockerfile and in `cloudbuild.yaml`,
and leaves `CODER_NPM_PACKAGE` empty by default. The smoke step asserts `openclaw` is on the
PATH, that `claude` is absent from the default image, that `openclaw --version` matches the
pin, and that an unset `RUNNER_CODER_COMMAND` resolves to the OpenClaw argv.

## Upgrade note: removing `@anthropic-ai/claude-code`

The default public runner image no longer ships `@anthropic-ai/claude-code` (`CODER_NPM_PACKAGE`
is empty by default) and defaults `RUNNER_CODER_ENGINE` / `RUNNER_CODER_COMMAND` to `openclaw`.
Installations whose fleet values set `runners.llm.coderCommand` (or `RUNNER_CODER_COMMAND`) to
a `claude` command must switch to the OpenClaw argv (or unset `runners.llm.coderCommand` to
use the built-in OpenClaw default), or supply `CODER_NPM_PACKAGE` in a private image build,
before adopting this image; otherwise `llm` jobs fail fast before cloning with a missing-binary
error. Custom commands whose first token is neither `claude` nor `openclaw` (for example a
wrapper script) also resolve to the `openclaw` engine by default, receiving OpenClaw env vars,
config, and deny wrappers instead of `ANTHROPIC_*` variables; private builds that wrap Claude
Code must invoke `claude` directly or set `RUNNER_CODER_ENGINE=claude`.

## Build

```sh
cd services/runner && npm test && npm run lint          # unit tests, syntax check

gcloud builds submit --project <project> --config services/runner/cloudbuild.yaml \
  --substitutions=_TAG=dev-$(git rev-parse --short HEAD),_REVISION=$(git rev-parse HEAD),_KMS_KEY=gcpkms://projects/<p>/locations/<l>/keyRings/<r>/cryptoKeys/<k> \
  services/runner
```

Steps: `test` -> `build` -> `smoke` (read-only root, tmpfs `/tmp` and
`/work`, uid 1000, versions, `/app` immutable, no ssh, exit 2 fast without
`RUNNER_JOB_ID` with networking disabled) -> `push` (digest to
`/workspace/image-digest.txt` and `IMAGE_DIGEST` in the log) -> `sign`
(cosign v2.4.1, KMS key from `_KMS_KEY`; `_SIGN=false` for unsigned dev builds).
Bump `_GH_VERSION`/`_GH_SHA256` (and the Dockerfile ARG defaults) together.

Local equivalent:

```sh
docker build -t axle-runner-test services/runner
docker run --rm --read-only --tmpfs /tmp --tmpfs /work --user 1000:1000 --network none axle-runner-test; echo "exit $?"   # 2
```
