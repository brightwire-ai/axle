#!/usr/bin/env python3
"""Verification evidence for a live Job or a TTL-expired Argo PostSync hook."""

import json
import sys


def verify(app, job, name):
    if job is not None:
        if job.get("lookup_error"):
            return "Unavailable (Job lookup failed)"
        conditions = {
            c.get("type")
            for c in job.get("status", {}).get("conditions", [])
            if c.get("status") == "True"
        }
        if "Failed" in conditions:
            return "Failed"
        return "Complete" if "Complete" in conditions else "Pending"
    status = app.get("status", {})
    operation = status.get("operationState", {})
    namespace = app.get("spec", {}).get("destination", {}).get("namespace")
    if (
        status.get("sync", {}).get("status") != "Synced"
        or status.get("health", {}).get("status") != "Healthy"
        or operation.get("phase") != "Succeeded"
        or not operation.get("finishedAt")
        or not namespace
    ):
        return "Unavailable (no current successful verification evidence)"
    hooks = [
        r
        for r in operation.get("syncResult", {}).get("resources", [])
        if r.get("kind") == "Job"
        and r.get("name") == name
        and r.get("namespace") == namespace
        and r.get("hookType") == "PostSync"
    ]
    if len(hooks) == 1 and hooks[0].get("hookPhase") == "Succeeded":
        return "Complete (Argo PostSync, Job expired)"
    return "Unavailable (verify hook missing or not successful)"


if __name__ == "__main__":
    try:
        data = json.load(sys.stdin)
        print(verify(data["app"], data["job"], sys.argv[1]))
    except (ValueError, KeyError, IndexError, TypeError, AttributeError):
        print("Unavailable (invalid verification evidence)")
        sys.exit(1)
