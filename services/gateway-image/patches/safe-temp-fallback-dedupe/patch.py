#!/usr/bin/env python3
"""Honor a private TMPDIR and deduplicate safe temp-root fallback warnings.

openclaw@2026.10.35. `resolvePreferredOpenClawTmpDir` (bundled into multiple
modules under `dist/`) hardcodes `preferredDir: "/tmp/openclaw"`, ignoring
`TMPDIR`, and logs `[openclaw] ... Using private state temp dir: ...` on every
call when `/tmp` is a non-sticky, group/world-writable mount (such as a
Kubernetes `emptyDir`). During startup that emits the same safe-fallback
warning roughly a thousand times, drowning out distinct initialization problems.

This patch updates every `resolvePreferredOpenClawTmpDir` copy in `dist/` to:
1. Deduplicate identical safe fallback warnings per process via a shared
   `globalThis[Symbol.for("axle.openclaw.safeTempFallbackWarned")]` Set (capped
   at 64 entries) across all bundled chunks. Deduplication is process-wide by
   key, so duplicate notices are suppressed even for caller-supplied
   `options.warn`.
2. Probe `process.env.TMPDIR` first when no explicit `preferredDir` or `tmpdir`
   is passed, `purpose !== "coordination"`, on non-Windows platforms, and
   `TMPDIR` is an absolute path other than `/tmp` (skipped for `TMPDIR=/tmp`).
3. Move the primary `resolveRoot(rootOptions)` probe inside the `try` block for
   non-coordination calls so primary probe errors fall through to the validated
   `$OPENCLAW_STATE_DIR/tmp` fallback instead of aborting immediately.
4. Preserve hard failure (`No safe OpenClaw temp root is available...`) when no
   safe directory exists.

No new imports are added; only already-in-scope bindings and standard globals
are referenced so `check-undeclared.mjs` stays clean across every bundle.
"""

from __future__ import annotations

import os
import sys

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
from _lib import die, parse_args  # noqa: E402

MARKER = "/* axle safe-temp-fallback-dedupe */"
FN_SIGNATURE = "function resolvePreferredOpenClawTmpDir(options = {})"

OLD_FN = """function resolvePreferredOpenClawTmpDir(options = {}) {
	const resolveRoot = loadResolveSecureTempRoot();
	const rootOptions = {
		...options,
		preferredDir: options.preferredDir ?? "/tmp/openclaw",
		fallbackPrefix: "openclaw",
		warningPrefix: "[openclaw]",
		unsafeFallbackLabel: "OpenClaw temp dir",
		skipPreferredOnWindows: true
	};
	const root = resolveRoot(rootOptions);
	if (options.purpose === "coordination") return root;
	let rejected;
	try {
		assertSafeTempAncestors(root, options);
		return root;
	} catch (error) {
		rejected = error;
	}
	const stateDir = options.stateDir ?? resolveStateDir();
	try {
		const fallbackRoot = resolveRoot({
			...rootOptions,
			preferredDir: void 0,
			tmpdir: () => path.join(stateDir, "tmp")
		});
		assertSafeTempAncestors(fallbackRoot, options);
		(options.warn ?? console.warn)(`[openclaw] ${String(rejected)} Using private state temp dir: ${fallbackRoot}`);
		return fallbackRoot;
	} catch (error) {
		throw new Error(`No safe OpenClaw temp root is available. Default root: ${String(rejected)} State fallback ${JSON.stringify(stateDir)}: ${String(error)}`, { cause: error });
	}
}"""

NEW_FN = """function resolvePreferredOpenClawTmpDir(options = {}) {
	/* axle safe-temp-fallback-dedupe */
	const resolveRoot = loadResolveSecureTempRoot();
	const platform = options.platform ?? (typeof process !== "undefined" ? process.platform : "");
	const envTmpDir = options.preferredDir === void 0 && options.tmpdir === void 0 && options.purpose !== "coordination" && platform !== "win32" && typeof process !== "undefined" ? process.env?.TMPDIR?.trim() : void 0;
	const useEnvTmpDir = Boolean(envTmpDir && path.isAbsolute(envTmpDir) && path.resolve(envTmpDir) !== "/tmp");
	const rootOptions = {
		...options,
		preferredDir: useEnvTmpDir ? void 0 : options.preferredDir ?? "/tmp/openclaw",
		...(useEnvTmpDir ? { tmpdir: () => envTmpDir } : {}),
		fallbackPrefix: "openclaw",
		warningPrefix: "[openclaw]",
		unsafeFallbackLabel: "OpenClaw temp dir",
		skipPreferredOnWindows: true
	};
	if (options.purpose === "coordination") return resolveRoot(rootOptions);
	let rejected;
	try {
		const root = resolveRoot(rootOptions);
		assertSafeTempAncestors(root, options);
		return root;
	} catch (error) {
		rejected = error;
	}
	const stateDir = options.stateDir ?? resolveStateDir();
	try {
		const fallbackRoot = resolveRoot({
			...rootOptions,
			preferredDir: void 0,
			tmpdir: () => path.join(stateDir, "tmp")
		});
		assertSafeTempAncestors(fallbackRoot, options);
		const warnedKey = Symbol.for("axle.openclaw.safeTempFallbackWarned");
		let warned = globalThis[warnedKey];
		if (!(warned instanceof Set)) {
			warned = new Set();
			globalThis[warnedKey] = warned;
		}
		const noticeKey = `${String(rejected)}\\0${fallbackRoot}`;
		if (!warned.has(noticeKey)) {
			if (warned.size >= 64) warned.clear();
			warned.add(noticeKey);
			(options.warn ?? console.warn)(`[openclaw] ${String(rejected)} Using private state temp dir: ${fallbackRoot}`);
		}
		return fallbackRoot;
	} catch (error) {
		throw new Error(`No safe OpenClaw temp root is available. Default root: ${String(rejected)} State fallback ${JSON.stringify(stateDir)}: ${String(error)}`, { cause: error });
	}
}"""


def find_targets(dist: str) -> list[str]:
    targets: list[str] = []
    for root, dirs, files in os.walk(dist):
        dirs[:] = sorted(d for d in dirs if d != "node_modules")
        for name in sorted(files):
            if not name.endswith((".mjs", ".js", ".cjs")):
                continue
            full = os.path.join(root, name)
            with open(full, encoding="utf-8", errors="replace") as handle:
                if FN_SIGNATURE in handle.read():
                    targets.append(full)
    return targets


def patch_file(dist: str, file_path: str, mode: str) -> None:
    rel = os.path.relpath(file_path, dist)
    with open(file_path, encoding="utf-8") as handle:
        src = handle.read()
    if MARKER in src:
        print(f"  already applied: {rel}")
        return
    count = src.count(OLD_FN)
    if count == 0:
        die(f"anchor not found in {rel}: {OLD_FN[:80]!r}")
    if count != 1:
        die(f"anchor not unique ({count}x) in {rel}")
    if mode == "check":
        print(f"  anchor ok: {rel}")
        return
    with open(file_path, "w", encoding="utf-8") as handle:
        handle.write(src.replace(OLD_FN, NEW_FN, 1))
    print(f"  patched: {rel}")


def main() -> None:
    args = parse_args(
        "honor private TMPDIR and deduplicate safe temp-root fallback warnings"
    )
    dist = args.dist
    targets = find_targets(dist)
    if not targets:
        die(f"no files containing {FN_SIGNATURE!r} found under {dist}")
    has_primary = any(
        os.path.basename(p).startswith("tmp-openclaw-dir-") and p.endswith(".mjs")
        for p in targets
    )
    if not has_primary:
        die(
            f"expected tmp-openclaw-dir-*.mjs among matched targets under {dist}: {targets}"
        )
    for file_path in targets:
        patch_file(dist, file_path, args.mode)


if __name__ == "__main__":
    main()
