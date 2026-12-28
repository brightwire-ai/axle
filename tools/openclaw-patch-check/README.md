# OpenClaw patch check

Tools for one question: do the gateway image's build-time patches
(`services/gateway-image/patches`) still fit OpenClaw build `<version>`? Refs #2884.

Nothing here is loaded by the image build, by `apply.sh`, or by a running gateway. Nothing here changes the
pinned version. An OpenClaw pin move is owner-gated: see the
[pin-move runbook](../../docs/runbooks/openclaw-pin-move.md).

| File | What it does |
| --- | --- |
| `patch_anchor_report.py fetch` | `npm pack` of `openclaw`, `@openclaw/mattermost` and `@openclaw/msteams` at one version, checksum check against the registry (`dist.integrity`, `dist.shasum`), and the layout the `check-patches` step of `services/gateway-image/cloudbuild.yaml` uses |
| `patch_anchor_report.py report` | Every patch script in check mode against a temporary copy of that layout, as one Markdown table: pass, or the first missing anchor. `--census` adds anchor counts. `--apply-sh` also runs `apply.sh --check` and fails when it exits non-zero (unless `--no-fail`). Exit 3 when a check wrote anything |
| `census_driver.py` | Used by `--census`. Runs one script with recording `_lib` helpers that do not stop at the first miss. Its limits are in its docstring |
| `tree_manifest.py` | Content manifest of a tree (path, type, mode, size, sha256, symlink target), manifest diff, and changed-module listing CLI. Used by `patch_anchor_report.py` and `verify-worked.sh` to prove a check wrote nothing without reading timestamps |
| `test_patch_anchor_report.py` | Unit tests on a fake patch set, including a script that writes in check mode and restores the timestamps. No network |
| `test_verify_worked.py` | Unit tests for the `tree_manifest.py` CLI and the content-manifest checks in `verify-worked.sh` (timestamp-preserving edits inside and outside `dist/`, mode and symlink changes, future/past mtimes, non-idempotent second apply). No network |
| `run-tests.sh` | The one test entry point: the Python tests and the node tests of the helper. Non-zero when either fails |
| `worked/lib/named-patch.mjs` | Proof of form: locate a module by top-level declaration (`function`, `const`/`variable`, or `class`), apply scoped edits inside a named function, constant initializer, or class, and parse static numeric literals with acorn (`parseNumericLiteral`) without executing code |
| `worked/lib/named-patch.test.mjs` | Unit tests of that helper (including static numeric-literal parsing) |
| `worked/lib/sandbox-eval.mjs` | Fail-closed sandbox runner (`unshare --user --net --pid --fork --kill-child`, `node --permission` with zero filesystem/child-process/worker/addon flags, `env: {}`, `cwd: '/'`, timeout) for running code extracted from untrusted packages |
| `worked/lib/sandbox-eval.test.mjs` | Adversarial tests for that sandbox (empty env, fs read/write denial, child-process/worker denial, loopback and external network blocking, `Function` escape resistance, PID namespace isolation and host-process signal denial, timeout, fail-closed on missing/failing `unshare`) |
| `worked/<patch>/patch.mjs` | Four patches re-expressed in that form. Same `--dist --root --mode apply\|check` interface as `patch.py` |
| `worked/xai-usage-failover/behavior.test.mjs` | The cases of that patch's own test, run against functions extracted by name inside `sandbox-eval.mjs` |
| `worked/browser-screenshot-timeout/behavior.test.mjs` | Behavior test of both screenshot timeout sites (no upstream test exists): reads the constant statically via `parseNumericLiteral` and runs `browserScreenshotAction` inside `sandbox-eval.mjs` |
| `verify-worked.sh` | Check mode, apply mode, second apply, `node --check`, the undeclared-identifier guard, sandboxed tests, and a post-test content manifest check on a copy of one build. Uses `tree_manifest.py` content manifests over the whole package copy (not mtimes) to prove check mode, the second apply, and the test suite wrote nothing and to build the changed-module list from the pristine-vs-patched diff |

## Use

```bash
# 1. Fetch one build into an empty directory. Needs npm and network.
python3 tools/openclaw-patch-check/patch_anchor_report.py fetch --version 2026.10.35 --workdir <dir>

# 2. The 29-row table. Exit 0 only when every script passes (add --no-fail to always exit 0).
python3 tools/openclaw-patch-check/patch_anchor_report.py report --package <dir>/package --census --apply-sh

# 3. The worked patches on a newer build. Needs node 24 and `npm ci --prefix tools/isolation` (acorn).
tools/openclaw-patch-check/verify-worked.sh <dir>/package <scratch dir>
```

## Execution boundary

The fetched OpenClaw package is untrusted data. `fetch` runs `npm pack --ignore-scripts`.

- `browser-screenshot-timeout/behavior.test.mjs` parses `DEFAULT_BROWSER_SCREENSHOT_TIMEOUT_MS` statically
  with acorn (`parseNumericLiteral`); it does not execute the initializer.
- Extracted function code in `browser-screenshot-timeout/behavior.test.mjs` and
  `xai-usage-failover/behavior.test.mjs` never runs in the test runner process. It runs only through
  `worked/lib/sandbox-eval.mjs`, which spawns `unshare --user --net --pid --fork --kill-child node --permission`
  with no filesystem, child-process, worker, addon, inspector, or WASI permissions, an empty environment
  (`env: {}`), `cwd: '/'`, and a `SIGKILL` timeout. The PID namespace isolates sandboxed code as PID 1
  (`ppid === 0`) so it cannot signal host processes, and `--kill-child` terminates the forked child if
  `unshare` exits or is killed on timeout.
- `verify-worked.sh` runs the two unchanged repository plugin tests (`mattermost-team-channels` and
  `msteams-channel-reference`) under `env -i unshare --user --net --pid --fork --kill-child node --permission`
  with read-only filesystem access scoped strictly to the patched `dist/` and the test's own directory
  (`cwd: '/'`, isolated PID namespace, no writes, no network, no host environment variables). It runs the two
  worked behavior tests with a stripped environment (`env -i` with `PATH=/usr/bin:/bin`, the `dist` paths,
  `SANDBOX_UNSHARE`, and `ACORN_FROM` when set); those tests parse statically with acorn in the outer process
  and execute extracted code only inside `sandbox-eval.mjs`.
- After the tests complete, `verify-worked.sh` compares a content manifest of the package copy against the
  post-apply snapshot to prove no test modified the copy.
- **Fail closed:** both `sandbox-eval.mjs` and `verify-worked.sh` require Linux
  `unshare --user --net --pid --fork --kill-child` and Node 24 `--permission`. If either is missing or
  rejected, they exit non-zero and refuse to fall back to unsandboxed execution.
- **Remaining limits:**
  - There is no mount namespace, chroot, seccomp filter, or cgroup CPU/memory limit, and `unshare --user`
    without a UID mapping preserves the caller's kernel UID.
  - Filesystem, child-process, worker, and addon restrictions therefore rely on Node's `--permission` model
    (which Node documents as defense-in-depth rather than a kernel-enforced boundary against malicious code)
    rather than OS-level filesystem isolation.
  - Running `run-tests.sh` or `verify-worked.sh` requires a Linux host that allows unprivileged user,
    network, and PID namespaces.

## The report does not write to the package

Check mode is meant to write nothing. `report` does not rely on that:

- Every script, the census driver and `apply.sh --check` run on a temporary copy of `<dir>/package`. The copy
  goes under `TMPDIR` and needs as much free space as the package (about 320 MB for `2026.10.35`). It is
  removed when the report ends.
- After each run the copy's content manifest is compared with the one taken before the run. The comparison
  finds a changed, added or removed file, a changed symlink target and a changed mode. It does not read
  timestamps, so a write that restores the modification time is still found, and a file with a timestamp in
  the future is not counted.
- A write is reported: `UNEXPECTED: <n> path(s) changed in check mode` in the row of the script, one
  `UNEXPECTED:` line per offender after the totals, and the changed paths on stderr. The copy is replaced
  before the next script runs. The report then exits 3, also with `--no-fail`.
- The package itself is compared the same way, before the first run and after the last.

When no check writes, the output is the same as before: the tables in the status note still reproduce byte
for byte.

## Tests

```bash
tools/openclaw-patch-check/run-tests.sh
```

It runs both suites below and exits non-zero when either fails. It needs no network and no fetched package.
It needs `python3`, and `node` with acorn (`npm ci --prefix tools/isolation` once, or `ACORN_FROM`); a missing
tool is a failure, not a skip.

```bash
python3 -m unittest discover -s tools/openclaw-patch-check -p 'test_*.py'
node --test tools/openclaw-patch-check/worked/lib/named-patch.test.mjs tools/openclaw-patch-check/worked/lib/sandbox-eval.test.mjs
```

No CI job runs `run-tests.sh` or `verify-worked.sh`: both are local-only checks today. Adding CI enforcement
is a separate change, outside the scope of the pull request that added these tools, which touches no
workflow, `Makefile` or `ci/` file. The step to add for `run-tests.sh` is one line in the job that already
installs Node 24 and runs `npm ci --prefix tools/isolation`: `tools/openclaw-patch-check/run-tests.sh`.

**Owner checkpoint rule:** The owner checkpoint must not treat `run-tests.sh` or `verify-worked.sh` results
as CI-enforced evidence. Any checkpoint decision that relies on these tools or on the worked patches must
either run the suite on the commit under review and record the commands, commit SHA, date and outcomes, or
explicitly treat the result as unverified by CI. Until CI runs these suites, running them by hand before any
change to this directory is proposed is the only enforcement they have.

## Results on record

[Anchor check of the 29 patch scripts on four builds](../../docs/status/2026-12-26-openclaw-patch-anchor-check.md).
