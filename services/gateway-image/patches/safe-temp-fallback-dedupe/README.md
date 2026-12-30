# safe-temp-fallback-dedupe

## Why

In `openclaw@2026.10.35`, `resolvePreferredOpenClawTmpDir` (bundled into 11
modules under `dist/`) hardcodes `preferredDir: "/tmp/openclaw"`, ignoring
`TMPDIR`. When `/tmp` is a non-sticky, group- or world-writable mount (such as a
Kubernetes `emptyDir`), OpenClaw safely falls back to `$OPENCLAW_STATE_DIR/tmp`,
but logs `[openclaw] ... Using private state temp dir: ...` on every invocation.
During a healthy gateway startup that emits roughly a thousand identical
warnings, drowning out distinct initialization issues.

## What the patch changes

Patches every bundled copy of `resolvePreferredOpenClawTmpDir(options = {})`
under `dist/`:

1. When the caller omits `preferredDir` and `tmpdir`, `purpose !== "coordination"`,
   the platform is not Windows, and `process.env.TMPDIR` is an absolute path
   other than `/tmp`, probes `TMPDIR` first so a private `0700` directory
   configured via `TMPDIR` succeeds on the first probe with zero fallback warnings.
2. When falling back to `$OPENCLAW_STATE_DIR/tmp`, deduplicates identical
   `(rejection, fallbackRoot)` notices per process via a shared `globalThis`
   `Set` keyed by `Symbol.for("axle.openclaw.safeTempFallbackWarned")` (capped
   at 64 entries) so repeated probes across all 11 chunks emit at most one
   warning per process.
3. Preserves the hard failure (`No safe OpenClaw temp root is available...`)
   when no safe directory exists, and preserves `purpose: "coordination"` and
   explicit `preferredDir` / `tmpdir` behavior.

No new imports or helper files are added.

## Assessment for `openclaw@2026.10.35`

- Anchors verified across all 11 modules containing
  `function resolvePreferredOpenClawTmpDir(options = {})`, including
  `tmp-openclaw-dir-*.mjs`.
- Leaves temp-ancestor security checks (`assertSafeTempAncestors`) and
  fail-closed behavior completely intact.
- Drop this patch if a future upstream OpenClaw release honors a private
  `TMPDIR` and/or deduplicates the safe-fallback warning per process.
