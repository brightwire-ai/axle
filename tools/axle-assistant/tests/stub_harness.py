#!/usr/bin/env python3
"""Record argv and selected env, then exit 0. No network."""

import json
import os
import sys

path = sys.argv[1]
argv = sys.argv[2:]
payload = {
    "argv": argv,
    "postId": os.environ.get("AXLE_MENTION_POST_ID"),
    "responder": os.environ.get("AXLE_RESPONDER"),
    "text": os.environ.get("AXLE_MENTION_TEXT"),
}
open(path, "w").write(json.dumps(payload))
