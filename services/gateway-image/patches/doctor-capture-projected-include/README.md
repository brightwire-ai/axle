# doctor-capture-projected-include

**Status: on** (`enabled.txt`). Targets `openclaw@2026.10.35`.

## Why it exists

During an upgrade, `agent-db-migrate` runs `openclaw doctor --fix --non-interactive`
against a spoke gateway whose ConfigMaps are mounted as Kubernetes projected
volumes (`/axle/base/openclaw.json -> ..data/openclaw.json` and
`/axle/policy/policy.json -> ..data/policy.json`).

In upstream `openclaw@2026.10.35`:

1. `captureUpdateRecoveryBaseline` (`update-recovery-baseline-capture-*.mjs`)
   already records symlinked config entries (`kind: "symlink"`, `target`,
   `contentPath`) alongside their canonical regular-file targets, but calls
   `resolveBackupConfigCapture` without `allowIncludeAliases: true`.
2. `resolveBackupConfigCapture` (`backup-config-capture-*.mjs`) rejects the
   projected `/axle/policy/policy.json` include alias with `"include alias
   cannot be represented in this archive"`, then re-wraps that error as `"file
   identity could not be pinned"`.
3. `resolveBackupConfigCapture` does not re-pin include-alias symlinks inside
   `revalidate()`, and `update-recovery-baseline-capture`'s post-capture
   `observed` check compares only `fs.readlink(pathname)` (which remains
   `"..data/policy.json"` even if Kubernetes rotates `..data` to a new
   timestamped directory while the old directory still exists).
4. `preserveDoctorOriginalState` (`doctor-original-capture-*.mjs`) logs
   `"Original state capture was unavailable: ... Doctor will continue..."` and
   allows Doctor to mutate agent SQLite databases without a pre-migration
   recovery point.

## What this patch changes

- Passes `allowIncludeAliases: true` from `captureUpdateRecoveryBaseline` only
  (ordinary tar backup archives still reject include aliases).
- Pins each include-alias symlink (`dev`, `ino`, `ctimeMs`), its canonical
  `realpath`, and its regular-file target (`dev`, `ino`) in `revalidate()`.
- Re-checks `realpath(pathname) === entry.contentPath` in
  `update-recovery-baseline-capture`'s post-capture `observed` check so a
  `..data` rotation fails closed even when `readlink` is unchanged.
- Preserves specific `BackupConfigCaptureError` messages instead of masking
  them behind `"file identity could not be pinned"`.
- When `AXLE_REQUIRE_PRE_MIGRATION_CAPTURE` is `1`, `true`, or `yes`, causes
  `preserveDoctorOriginalState` to throw `DoctorMaintenanceRefusalError`
  (`kind: "data-at-risk"`, `reason: "unreadable-state"`) before state repair
  starts instead of logging and continuing.

## Security invariants

- File identity checks are never relaxed: only regular-file targets pinned by
  canonical path, `(dev, ino)`, and symlink metadata are accepted.
- Error messages never read or emit policy file contents.
- Without `AXLE_REQUIRE_PRE_MIGRATION_CAPTURE`, standalone Doctor keeps its
  upstream log-and-continue behavior.

## Anchors (`openclaw@2026.10.35`)

- `backup-config-capture-*.mjs`: `resolveBackupConfigCapture`
- `update-recovery-baseline-capture-*.mjs`: `captureUpdateRecoveryBaseline`
- `doctor-original-capture-*.mjs`: `preserveDoctorOriginalState`
- Helper installed at `dist/axle-doctor-capture-projected-include.mjs`

## Tests

Standalone (no extracted OpenClaw package needed):

```bash
node --test services/gateway-image/patches/doctor-capture-projected-include/projected-include.test.mjs
```

Against an extracted `openclaw@2026.10.35` package (includes pristine repro
and patched verification):

```bash
OPENCLAW_DIST=<openclaw/dist> node --test services/gateway-image/patches/doctor-capture-projected-include/projected-include.test.mjs
```

Against a patched OpenClaw install with dependencies (real `doctor --fix`
capture of the synthetic projected layout and v21 DB):

```bash
OPENCLAW_BIN=<patched-openclaw> node --test services/gateway-image/patches/doctor-capture-projected-include/real-doctor-capture.test.mjs
```
