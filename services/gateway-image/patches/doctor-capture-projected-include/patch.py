#!/usr/bin/env python3
"""Allow projected ConfigMap ($include) symlinks in Doctor pre-migration capture.

openclaw@2026.10.35: `captureUpdateRecoveryBaseline` calls
`resolveBackupConfigCapture` without `allowIncludeAliases: true`, so a Kubernetes
projected ConfigMap mount such as `/axle/policy/policy.json -> ..data/policy.json`
fails with "include alias cannot be represented in this archive" wrapped as
"file identity could not be pinned". Standalone `openclaw doctor --fix` then
logs "Original state capture was unavailable ... Doctor will continue" and
mutates agent SQLite databases without a verified pre-migration recovery point.

This patch:
1. Enables `allowIncludeAliases: true` for `captureUpdateRecoveryBaseline` only
   (ordinary tar backup archives continue to reject include aliases).
2. Pins include-alias symlink identity (`dev`, `ino`, `ctimeMs`), canonical
   `realpath` target, and target regular-file `(dev, ino)` across `revalidate()`
   and post-capture `observed` verification so a `..data` rotation during capture
   fails closed even when `readlink` is unchanged and the old directory still
   exists.
3. Preserves specific `BackupConfigCaptureError` messages instead of masking
   them under "file identity could not be pinned".
4. When `AXLE_REQUIRE_PRE_MIGRATION_CAPTURE=1` (or `true`/`yes`) is set, makes
   `preserveDoctorOriginalState` throw `DoctorMaintenanceRefusalError` before
   any state mutation instead of logging and continuing.
"""

from __future__ import annotations

import os
import shutil
import sys

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
from _lib import die, find_one, parse_args  # noqa: E402

HERE = os.path.dirname(os.path.abspath(__file__))
MARKER = "/* axle doctor-capture-projected-include */"
MODULE = "axle-doctor-capture-projected-include.mjs"

BACKUP_IMPORT = (
    f"import {{ pinIncludeAliasIdentity as axlePinIncludeAliasIdentity }} "
    f'from "./{MODULE}"; {MARKER}\n'
)

BASELINE_IMPORT = (
    "import { assertObservedSymlinkContentPath as axleAssertObservedSymlinkContentPath } "
    f'from "./{MODULE}"; {MARKER}\n'
)

DOCTOR_IMPORT = (
    "import { "
    "formatRequiredCaptureRefusalMessage as axleFormatRequiredCaptureRefusalMessage, "
    "shouldRequirePreMigrationCapture as axleShouldRequirePreMigrationCapture "
    f'}} from "./{MODULE}"; {MARKER}\n'
)

BACKUP_ASSERT_VAR_OLD = "\tlet assertRootAlias;\n"
BACKUP_ASSERT_VAR_NEW = (
    "\tlet assertRootAlias;\n\tconst axleIncludeAliasAssertions = [];\n"
)

BACKUP_PIN_OLD = '\t\tif (sourcePath !== snapshot.path && targets[sourcePath] !== canonicalPath) throw captureError(sourcePath, "include target changed or is unavailable");\n'
BACKUP_PIN_NEW = (
    '\t\tif (sourcePath !== snapshot.path && targets[sourcePath] !== canonicalPath) throw captureError(sourcePath, "include target changed or is unavailable");\n'
    "\t\tif (includeAliasesAllowed && (linkStat.isSymbolicLink() || canonicalPath !== sourcePath)) axleIncludeAliasAssertions.push(await axlePinIncludeAliasIdentity({\n"
    "\t\t\tsourcePath,\n"
    "\t\t\tcanonicalPath,\n"
    "\t\t\tlinkStat,\n"
    "\t\t\tstat,\n"
    "\t\t\tcaptureError\n"
    "\t\t}));\n"
)

BACKUP_CATCH_OLD = (
    "\t} catch (error) {\n"
    '\t\tthrow captureError(sourcePath, "file identity could not be pinned", error);\n'
    "\t}\n"
)
BACKUP_CATCH_NEW = (
    "\t} catch (error) {\n"
    "\t\tif (error instanceof BackupConfigCaptureError) throw error;\n"
    '\t\tthrow captureError(sourcePath, "file identity could not be pinned", error);\n'
    "\t}\n"
)

BACKUP_REVALIDATE_OLD = (
    "\t\trevalidate: async () => {\n\t\t\tawait assertRootAlias?.();\n"
)
BACKUP_REVALIDATE_NEW = (
    "\t\trevalidate: async () => {\n"
    "\t\t\tawait assertRootAlias?.();\n"
    "\t\t\tfor (const assertIncludeAlias of axleIncludeAliasAssertions) await assertIncludeAlias();\n"
)

BASELINE_CALL_OLD = (
    "\t\tconst configCapture = await resolveBackupConfigCapture(configuration, {\n"
    "\t\t\tenv,\n"
    '\t\t\tpluginValidation: "core-only"\n'
    "\t\t});\n"
)
BASELINE_CALL_NEW = (
    "\t\tconst configCapture = await resolveBackupConfigCapture(configuration, {\n"
    "\t\t\tenv,\n"
    '\t\t\tpluginValidation: "core-only",\n'
    "\t\t\tallowIncludeAliases: true\n"
    "\t\t});\n"
)

BASELINE_OBSERVED_OLD = "\t\t\t\tif (before.target !== void 0 && await fs.readlink(pathname) !== before.target) throw new Error(`Original update resource link changed during capture: ${pathname}`);\n"
BASELINE_OBSERVED_NEW = (
    "\t\t\t\tif (before.target !== void 0 && await fs.readlink(pathname) !== before.target) throw new Error(`Original update resource link changed during capture: ${pathname}`);\n"
    "\t\t\t\tawait axleAssertObservedSymlinkContentPath(pathname, entry);\n"
)

DOCTOR_LOG_OLD = "\t\tparams.runtime.log(`Original state capture was unavailable: ${formatErrorMessage(error)}. Doctor will continue; take a verified backup and run openclaw doctor --fix after resolving the capture failure. Inspect retained evidence manually before restoring state.`);\n"
DOCTOR_LOG_NEW = (
    "\t\tif (axleShouldRequirePreMigrationCapture(params.env)) throw new DoctorMaintenanceRefusalError(axleFormatRequiredCaptureRefusalMessage(formatErrorMessage(error)), {\n"
    '\t\t\tkind: "data-at-risk",\n'
    '\t\t\treason: "unreadable-state"\n'
    "\t\t}, { cause: error });\n"
    "\t\tparams.runtime.log(`Original state capture was unavailable: ${formatErrorMessage(error)}. Doctor will continue; take a verified backup and run openclaw doctor --fix after resolving the capture failure. Inspect retained evidence manually before restoring state.`);\n"
)


def already(path: str) -> bool:
    with open(path, encoding="utf-8") as handle:
        return MARKER in handle.read()


def patch_file(path: str, edits: list[tuple[str, str]], mode: str) -> None:
    name = os.path.basename(path)
    with open(path, encoding="utf-8") as handle:
        src = handle.read()
    if MARKER in src:
        print(f"  already applied: {name}")
        return
    for old, _new in edits:
        count = src.count(old)
        if count != 1:
            die(f"anchor count {count} in {name}: {old[:90]!r}")
    if mode == "check":
        print(f"  anchor ok: {name}")
        return
    for old, new in edits:
        src = src.replace(old, new, 1)
    with open(path, "w", encoding="utf-8") as handle:
        handle.write(src)
    print(f"  patched: {name}")


def install(dist: str, mode: str) -> None:
    if mode != "apply":
        return
    src = os.path.join(HERE, MODULE)
    if not os.path.isfile(src):
        die(f"missing {src}")
    shutil.copyfile(src, os.path.join(dist, MODULE))
    print(f"  installed: {MODULE}")


def main() -> None:
    args = parse_args(
        "allow projected ConfigMap ($include) symlinks in Doctor pre-migration capture"
    )
    dist = args.dist
    backup_capture = find_one(
        dist,
        "backup-config-capture-*.mjs",
        "async function resolveBackupConfigCapture({ snapshot, writeOptions }, options = {}) {",
    )
    baseline_capture = find_one(
        dist,
        "update-recovery-baseline-capture-*.mjs",
        "function captureUpdateRecoveryBaseline(params) {",
    )
    doctor_capture = find_one(
        dist,
        "doctor-original-capture-*.mjs",
        "async function preserveDoctorOriginalState(params) {",
    )
    if (
        already(backup_capture)
        and already(baseline_capture)
        and already(doctor_capture)
    ):
        print(f"  already applied: {os.path.basename(backup_capture)}")
        print(f"  already applied: {os.path.basename(baseline_capture)}")
        print(f"  already applied: {os.path.basename(doctor_capture)}")
        install(dist, args.mode)
        return
    patch_file(
        backup_capture,
        [
            (
                "//#region src/infra/backup-config-capture.ts\n",
                BACKUP_IMPORT + "//#region src/infra/backup-config-capture.ts\n",
            ),
            (BACKUP_ASSERT_VAR_OLD, BACKUP_ASSERT_VAR_NEW),
            (BACKUP_PIN_OLD, BACKUP_PIN_NEW),
            (BACKUP_CATCH_OLD, BACKUP_CATCH_NEW),
            (BACKUP_REVALIDATE_OLD, BACKUP_REVALIDATE_NEW),
        ],
        args.mode,
    )
    patch_file(
        baseline_capture,
        [
            (
                "//#region src/infra/update-recovery-baseline-capture.ts\n",
                BASELINE_IMPORT
                + "//#region src/infra/update-recovery-baseline-capture.ts\n",
            ),
            (BASELINE_CALL_OLD, BASELINE_CALL_NEW),
            (BASELINE_OBSERVED_OLD, BASELINE_OBSERVED_NEW),
        ],
        args.mode,
    )
    patch_file(
        doctor_capture,
        [
            (
                "//#region src/commands/doctor-original-capture.ts\n",
                DOCTOR_IMPORT + "//#region src/commands/doctor-original-capture.ts\n",
            ),
            (DOCTOR_LOG_OLD, DOCTOR_LOG_NEW),
        ],
        args.mode,
    )
    install(dist, args.mode)


if __name__ == "__main__":
    main()
