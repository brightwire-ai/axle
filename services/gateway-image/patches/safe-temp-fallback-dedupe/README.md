# safe-temp-fallback-dedupe

## Why

In `openclaw@2026.10.35`, `resolvePreferredOpenClawTmpDir` (bundled into multiple
modules under `dist/`) hardcodes `preferredDir: "/tmp/openclaw"`, ignoring
`TMPDIR`. `axle-spoke` keeps `TMPDIR: /tmp` so generic temporary files stay on
the bounded `/tmp` `emptyDir` instead of accumulating on the persistent state
PVC. Because Kubernetes mounts `/tmp` as a non-sticky, group- or world-writable
mount, OpenClaw safely falls back to `$OPENCLAW_STATE_DIR/tmp` (`runtime/tmp`,
mode `0700`), but logs `[openclaw] ... Using private state temp dir: ...` on
every invocation. During a healthy gateway startup that emits roughly a thousand
identical warnings, drowning out distinct initialization issues.

## What the patch changes

Patches every bundled copy of `resolvePreferredOpenClawTmpDir(options = {})`
under `dist/`:

1. When falling back to `$OPENCLAW_STATE_DIR/tmp`, deduplicates identical
   `(String(rejected), fallbackRoot)` notices per process across all bundled
   chunks via a shared `globalThis` `Set` keyed by
   `Symbol.for("axle.openclaw.safeTempFallbackWarned")`. Deduplication is
   process-wide by key, so once a key is reported by any chunk, subsequent calls
   with the same key are suppressed even if a caller passes a custom
   `options.warn` sink. The `Set` clears at 64 entries to keep memory bounded;
   log volume stays bounded because the rejection text and fallback path are
   deterministic.
2. When the caller omits `preferredDir` and `tmpdir`, `purpose !== "coordination"`,
   the platform is not Windows, and `process.env.TMPDIR` is an absolute path
   other than `/tmp`, probes `TMPDIR` first so a private `0700` directory
   configured via `TMPDIR` succeeds on the first probe with zero fallback
   warnings (skipped for `axle-spoke`'s default `TMPDIR=/tmp`).
3. Moves the primary `resolveRoot(rootOptions)` call inside the `try` block for
   non-coordination calls, so a throw from the primary probe falls through to
   the validated `$OPENCLAW_STATE_DIR/tmp` fallback instead of aborting
   immediately. `purpose: "coordination"` still runs outside the `try` block and
   propagates directly.
4. Preserves `assertSafeTempAncestors` checks, explicit `preferredDir` / `tmpdir`
   precedence, and the hard failure (`No safe OpenClaw temp root is available...`)
   when no safe directory exists.

No new imports or helper files are added.

## Assessment for `openclaw@2026.10.35`

- Anchors verified across all modules containing
  `function resolvePreferredOpenClawTmpDir(options = {})`, including
  `tmp-openclaw-dir-*.mjs`.
- Leaves temp-ancestor security checks (`assertSafeTempAncestors`) and
  fail-closed behavior completely intact.
- Drop this patch if a future upstream OpenClaw release deduplicates the
  safe-fallback warning per process and/or honors a private `TMPDIR`.
