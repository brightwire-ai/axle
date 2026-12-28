# Snapshot export

`tools/oss/export-snapshot.sh` builds the tree that can become the first commit of the public repository. It reads one commit of this checkout, writes a new local repository with that tree and no history, and checks the result. It does not push, and it does not create a repository on a forge. Cut-over stays with Casey: he creates the public repository and pushes this commit by hand.

## Usage

Run it from the source checkout. `SCRUB_DENYLIST` is the same value `tools/oss/scan.sh` reads. Set it in the environment before the command. The script does not print it and does not copy it into the snapshot.

```bash
SCRUB_DENYLIST="$SCRUB_DENYLIST" tools/oss/export-snapshot.sh <commit> <out-dir>
```

`<out-dir>` must not already exist, and it must not be inside the source checkout. The manifest is written next to it, at `<out-dir>.manifest.json`.

Exit 0 means the snapshot passed the scrub scan and gitleaks. Exit 1 means the scan or gitleaks found something. Exit 2 means the denylist is missing or rejected, `oss/SCRUB.md` is not on the commit, a scrub row is unsafe, or gitleaks cannot be run. A non-zero exit deletes the output directory and does not leave a snapshot or a manifest.

## What is included

The script reads `oss/SCRUB.md` at the chosen commit. A row whose action is `drop` or `move` is left out. `move` means the file stays in the private archive and is not copied anywhere else. `oss/` is left out, and so is `.gitleaksignore`. Every other tracked file is included, including rows marked `rewrite`, except paths named by a directory prefix.

`tools/oss/exclude-prefixes.txt` sits next to this script. The export reads that copy, not a copy stored in the chosen commit. A line is a directory prefix. A tracked file matches when it is that directory or sits under it. Matching files are removed before the scrub scan and before gitleaks, and the manifest records them with reason `excluded`. `modules/akaunting/` is on the list, so the module and its patched image stay available for a pilot deployment and are not part of the public snapshot. A denylist hit inside an excluded prefix does not fail the export.

The output is a new repository with one commit on `main` and no remote. The commit author is `Axle snapshot <snapshot@example.com>`. There is no parent commit, so history from the source repository is not in the snapshot.

The manifest lists every included path and every excluded path with the reason `drop`, `move`, `private`, or `excluded`. It also counts those paths by reason and by the first path segment. It is not part of the snapshot commit. Keep it with the private checkout: excluded paths can name installations.

## Checks

After the commit, the script runs `tools/oss/scan.sh` in the snapshot. A hit is printed as `path:line:` and the matching text is not printed.

It then runs gitleaks with default rules. The repository allowlist and `.gitleaksignore` are not used. A finding is printed as `path:line:rule` and the secret is not printed. `gitleaks` must be on `PATH`. If it is not, Docker runs `ghcr.io/gitleaks/gitleaks:v8.24.3`. If neither is available, the export exits 2.

## After a clean export

In the output directory, with no secret in the environment, run the unit tests and doc lint:

```bash
make test
make lint-docs
```

`make lint-docs` is the doc lint. Those commands do not need `SCRUB_DENYLIST`.

Exporting `main` stays red until `oss/SCRUB.md` is on that commit and the scan finds nothing in the files that remain. Drop and move rows are omitted here. Rewrite rows stay, so a name that is still in a rewrite row fails the export. Publishing the directory is a separate step.
