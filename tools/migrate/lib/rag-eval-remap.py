"""Validate and remap a migrated held-out set; run inside the target rag-api pod."""

import argparse
import json
import math
import sys

# stdin scripts run from /; rag-api package is installed under /app.
sys.path.insert(0, "/app")


def plan(questions, live_sources, live_names, mappings):
    updates, missing = [], []
    for q in questions:
        source = q.get("expected_source")
        target = source
        for old, new in mappings:
            if source and source.startswith(old):
                target = new + source[len(old) :]
                break
        live = (
            target in live_sources
            if target
            else q.get("expected_doc_name") in live_names
        )
        if not live:
            missing.append(
                {"id": q["id"], "source": target, "name": q.get("expected_doc_name")}
            )
        elif target != source:
            updates.append((q["id"], target))
    return updates, missing


def passes(run, baseline):
    return (
        run["n"] > 0
        and run["stale"] == 0
        and run["errors"] == 0
        and run["mrr"] is not None
        and run["mrr"] >= baseline
    )


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--map", action="append", default=[], metavar="GS_PREFIX=AZ_PREFIX")
    p.add_argument("--apply", action="store_true")
    p.add_argument("--baseline-mrr", type=float)
    p.add_argument("--mode", choices=["vector", "hybrid"], default="hybrid")
    p.add_argument("--rerank", action="store_true")
    a = p.parse_args()
    if a.baseline_mrr is not None and (
        not math.isfinite(a.baseline_mrr) or not 0 <= a.baseline_mrr <= 1
    ):
        p.error("--baseline-mrr must be in [0, 1]")
    mappings = []
    for pair in a.map:
        old, sep, new = pair.partition("=")
        if (
            not sep
            or not old.startswith("gs://")
            or not new.startswith("az://")
            or not old.endswith("/")
            or not new.endswith("/")
        ):
            p.error(
                "--map requires gs://bucket/prefix/=az://account/container/prefix/ (trailing slashes required)"
            )
        if any(old.startswith(o) or o.startswith(old) for o, _ in mappings):
            p.error("source map prefixes must not overlap")
        mappings.append((old, new))
    import psycopg2
    from app import config
    from app import eval as ev

    if a.apply and a.rerank:
        from app import rerank

        if rerank.provider() is None:
            raise SystemExit(
                "ABORT: rerank requested but provider is disabled; nothing changed"
            )
    conn = psycopg2.connect(config.database_dsn())
    try:
        conn.set_session(readonly=not a.apply)
        # Serialize an apply with eval question imports so validation and updates see one set.
        if a.apply:
            with conn.cursor() as cur:
                cur.execute("LOCK TABLE eval_questions IN SHARE ROW EXCLUSIVE MODE")
        questions = ev.list_questions(conn)
        sources, names = ev.live_sources(conn)
        updates, missing = plan(questions, sources, names, mappings)
        print(
            json.dumps(
                {
                    "questions": len(questions),
                    "would_remap": len(updates),
                    "missing": missing,
                    "dry_run": not a.apply,
                }
            )
        )
        if not questions or missing:
            raise SystemExit(
                "ABORT: empty set or missing targets; no changes committed. Resolve dropped connector documents explicitly; do not reseed to hide them."
            )
        if not a.apply:
            return
        with conn.cursor() as cur:
            for qid, source in updates:
                q = next(q for q in questions if q["id"] == qid)
                cur.execute(
                    "UPDATE eval_questions SET expected_source=%s, qkey=%s WHERE id=%s",
                    (
                        source,
                        ev.qkey(q["question"], source, q.get("expected_doc_name")),
                        qid,
                    ),
                )
        conn.commit()
        if a.baseline_mrr is None:
            return
        from app import main as m

        def search(q):
            return m._do_search(
                conn,
                m.SearchRequest(
                    query=q["query"],
                    mode=q["mode"],
                    rerank=q["rerank"],
                    top_k=q["top_k"],
                    per_document=q.get("per_document"),
                    access=m.AccessScope(all=True),
                ),
            )

        run = ev.run(
            conn,
            [{"mode": a.mode, "rerank": a.rerank}],
            search,
            record=True,
            embed_profile=config.embed_profile(),
        )[0]
        print(
            json.dumps(
                {
                    "run": run,
                    "baseline_mrr": a.baseline_mrr,
                    "pass": passes(run, a.baseline_mrr),
                }
            )
        )
        if not passes(run, a.baseline_mrr):
            raise SystemExit("FAIL: held-out retrieval parity gate")
    finally:
        conn.rollback()
        conn.close()


if __name__ == "__main__":
    main()
