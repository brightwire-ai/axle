#!/usr/bin/env python3
"""stale-ops.py: read `kubectl get applications.argoproj.io -o json` on stdin, print what wait.sh must do so Argo CD
converges on the fleet's current state (U17):

  terminate <app>  an operation still Running against revisions the Application no longer targets, started more than
                   STALE_OP_SECONDS (default 600) ago. Argo CD never abandons such an operation by itself (hub-boards
                   and spoke planka sat 15 hours on a PVC of a superseded chart); once it is terminated, auto-sync
                   syncs the current target.
  sync <app>       an Application whose last operation Failed or Errored. Auto-sync does not retry a target it already
                   failed on, even after the ApplicationSet changed its values, and a failed hook of a Synced
                   Application is never rerun.
"""

import datetime
import json
import os
import sys


def revisions(d):
    return list(d.get("revisions") or ([d["revision"]] if d.get("revision") else []))


def main():
    limit = int(os.environ.get("STALE_OP_SECONDS", "600"))
    now = datetime.datetime.now(datetime.UTC)
    for app in json.load(sys.stdin).get("items", []):
        name, st = app["metadata"]["name"], app.get("status") or {}
        op, sync = st.get("operationState") or {}, st.get("sync") or {}
        phase = op.get("phase")
        if phase == "Running":
            started = op.get("startedAt")
            if not started:
                continue
            age = (
                now - datetime.datetime.fromisoformat(started.replace("Z", "+00:00"))
            ).total_seconds()
            running, target = (
                revisions((op.get("operation") or {}).get("sync") or {}),
                revisions(sync),
            )
            if running and target and running != target and age > limit:
                print(f"terminate {name}")
        elif phase in ("Failed", "Error"):
            # OutOfSync: auto-sync does not retry the target. Synced: a hook failed (a PostSync verify that ran before
            # a server it checks existed, U17) and nothing reruns it.
            print(f"sync {name}")


if __name__ == "__main__":
    main()
