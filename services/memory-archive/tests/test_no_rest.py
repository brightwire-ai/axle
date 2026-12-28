"""The service must never talk to the Mattermost REST API: it hides posts
before the Entry cap cutoff, so the exporter reads Postgres directly.
"""

from pathlib import Path


def test_no_rest_client_string_anywhere_in_the_service():
    # assembled so this test's own source is not a hit
    needle = "/api" + "/v4"
    service = Path(__file__).resolve().parents[1]
    offenders = []
    for path in sorted(service.rglob("*")):
        if not path.is_file() or path.suffix == ".pyc":
            continue
        try:
            text = path.read_text(encoding="utf-8")
        except (OSError, UnicodeDecodeError):
            continue
        if needle in text:
            offenders.append(path.relative_to(service).as_posix())
    assert offenders == []
