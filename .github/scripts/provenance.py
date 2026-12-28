#!/usr/bin/env python3
"""SLSA v1 provenance predicate for one published image (card BP03; ADR-008 (3) amendment 2026-09-25).

Written by the publish job of .github/workflows/build-images.yml and attached with
`cosign attest --type slsaprovenance1` using the KMS cosign key. The statement is only as trustworthy as
the key: image-publisher@, the only identity that may sign with it, federates solely from that workflow
file at refs/heads/main (BP02). Admission (BP06) therefore verifies (a) the key and (b) the builder id
below, which names the workflow file and ref.

Reads the GitHub Actions environment; prints the predicate JSON to stdout.
  provenance.py --service <key> --image <registry ref> --digest sha256:<hex>
  provenance.py --service <name> --image <dist ref> --digest sha256:<hex> --source <ar ref>@sha256:<hex> \
                [--source-revision <sha>] [--source-repo <url>]

With --source the statement describes a distribution copy (plan unit A6, the distribute job of build-images.yml): this
workflow did not build the artifact, it copied a digest that already verified with the release key from the source
ref to the distribution registry. buildType says so, and resolvedDependencies names the source image and the git
revision it was built from (its org.opencontainers.image.revision / .source labels), not this run's commit.
"""

import argparse
import json
import os
import re


def env(name):
    v = os.environ.get(name, "")
    if not v:
        raise SystemExit(f"{name} is not set")
    return v


def main(argv=None):
    ap = argparse.ArgumentParser()
    subject = ap.add_mutually_exclusive_group(required=True)
    subject.add_argument("--service")
    subject.add_argument("--chart")
    ap.add_argument("--image", required=True)
    ap.add_argument("--digest", required=True)
    ap.add_argument("--source", default="")
    ap.add_argument("--source-revision", default="")
    ap.add_argument("--source-repo", default="")
    a = ap.parse_args(argv)
    if not re.fullmatch(r"sha256:[0-9a-f]{64}", a.digest):
        raise SystemExit("bad digest")
    if a.source and not re.fullmatch(
        r"[a-z0-9.-]+(:[0-9]+)?(/[a-z0-9._-]+)+@sha256:[0-9a-f]{64}", a.source
    ):
        raise SystemExit("--source must be <host>/<path>@sha256:<hex>")
    if a.source and a.source.rsplit("@", 1)[1] != a.digest:
        raise SystemExit(
            "--source digest differs from --digest: a distribution copy keeps the digest"
        )
    if a.source_revision and not re.fullmatch(r"[0-9a-f]{40}", a.source_revision):
        raise SystemExit("--source-revision must be 40 hex")
    if a.source_repo and not re.fullmatch(r"https://[A-Za-z0-9./_-]+", a.source_repo):
        raise SystemExit("--source-repo must be an https URL")
    server, repo, sha = (
        env("GITHUB_SERVER_URL"),
        env("GITHUB_REPOSITORY"),
        env("GITHUB_SHA"),
    )
    workflow_ref = env(
        "GITHUB_WORKFLOW_REF"
    )  # <owner>/<repo>/.github/workflows/<file>@<ref>
    run_id, attempt = env("GITHUB_RUN_ID"), env("GITHUB_RUN_ATTEMPT")
    if a.chart:
        build_type = "https://github.com/brightwire-ai/axle/.github/workflows/publish-charts.yml@v1"
        ext_params = {
            "workflow": {
                "ref": env("GITHUB_REF"),
                "repository": f"{server}/{repo}",
                "path": workflow_ref.split("@", 1)[0].split("/", 2)[2],
            },
            "chart": a.chart,
            "event": env("GITHUB_EVENT_NAME"),
        }
    else:
        build_type = "https://github.com/brightwire-ai/axle/.github/workflows/build-images.yml@v1"
        ext_params = {
            "workflow": {
                "ref": env("GITHUB_REF"),
                "repository": f"{server}/{repo}",
                "path": workflow_ref.split("@", 1)[0].split("/", 2)[2],
            },
            "service": a.service,
            "event": env("GITHUB_EVENT_NAME"),
        }
    predicate = {
        "buildDefinition": {
            "buildType": build_type,
            "externalParameters": ext_params,
            "internalParameters": {
                "github": {
                    "event_name": env("GITHUB_EVENT_NAME"),
                    "repository_id": os.environ.get("GITHUB_REPOSITORY_ID", ""),
                    "repository_owner_id": os.environ.get(
                        "GITHUB_REPOSITORY_OWNER_ID", ""
                    ),
                }
            },
            "resolvedDependencies": [
                {
                    "uri": f"git+{server}/{repo}@{env('GITHUB_REF')}",
                    "digest": {"gitCommit": sha},
                }
            ],
        },
        "runDetails": {
            "builder": {"id": f"{server}/{workflow_ref}"},
            "metadata": {
                "invocationId": f"{server}/{repo}/actions/runs/{run_id}/attempts/{attempt}"
            },
            "byproducts": [
                {"name": a.image, "digest": {"sha256": a.digest.split(":", 1)[1]}}
            ],
        },
    }
    if a.source:
        bd = predicate["buildDefinition"]
        bd["buildType"] = (
            "https://github.com/brightwire-ai/axle/.github/workflows/build-images.yml#distribute@v1"
        )
        bd["externalParameters"]["source"] = a.source
        deps = [
            {
                "uri": f"oci://{a.source.rsplit('@', 1)[0]}",
                "digest": {"sha256": a.digest.split(":", 1)[1]},
            }
        ]
        if a.source_revision:
            repo = (a.source_repo or "").split("/tree/", 1)[0]
            deps.append(
                {
                    "uri": f"git+{repo}" if repo else "git",
                    "digest": {"gitCommit": a.source_revision},
                }
            )
        # The workflow checkout that ran the copy, kept last: it is the copier's code, not the artifact's.
        bd["resolvedDependencies"] = deps + bd["resolvedDependencies"]
    print(json.dumps(predicate, sort_keys=True))


if __name__ == "__main__":
    main()
