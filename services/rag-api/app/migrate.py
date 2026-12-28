"""Migration entrypoint for the module Sync hook: `python -m app.migrate`.

Applies app.schema idempotently as the module role and prints one JSON line.
Exit 1 on any error (Argo marks the sync Failed before the rollout).
"""

import json
import sys

import psycopg2

from . import config, schema


def main() -> int:
    conn = psycopg2.connect(config.database_dsn())
    try:
        result = schema.apply(
            conn,
            config.EMBEDDING_DIMENSIONS,
            config.EMBEDDING_MODEL,
            config.CREATE_EXTENSION,
        )
    finally:
        conn.close()
    print(json.dumps({"type": "rag.migrate", **result}))
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except Exception as e:  # noqa: BLE001
        print(
            json.dumps({"type": "rag.migrate", "error": str(e)[:400]}), file=sys.stderr
        )
        sys.exit(1)
