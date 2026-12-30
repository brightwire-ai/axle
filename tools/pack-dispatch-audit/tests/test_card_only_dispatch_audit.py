"""Behavioral tests for the read-only card-only runner dispatch auditor."""

from __future__ import annotations

import base64
import contextlib
import hashlib
import importlib.util
import io
import json
import os
import re
import sys
import tempfile
import unittest
from pathlib import Path

TOOL = Path(__file__).resolve().parents[1] / "card_only_dispatch_audit.py"
REPO_ROOT = TOOL.parents[2]

_spec = importlib.util.spec_from_file_location("card_only_dispatch_audit", TOOL)
audit = importlib.util.module_from_spec(_spec)
sys.modules[_spec.name] = audit
_spec.loader.exec_module(audit)

INLINE = (
    "{repo, title, body, reason, ticket, review: true, task: {kind: edit, ops: [...]}}"
)
PREVIEW = (
    '{"repo": "<repo>", "pullRequest": false, "branch": "site-preview/<slug>", '
    '"task": {"kind": "edit", "ops": []}}'
)


def classify(text: str) -> list[tuple[str, str, tuple[str, ...]]]:
    """(route, verdict, extra keys) for every finding in ``text``."""
    with tempfile.TemporaryDirectory() as tmp:
        path = Path(tmp) / "sample.md"
        path.write_text(text, encoding="utf-8")
        findings = audit.audit_paths([path], report_mentions=True)
    return [(item.route, item.verdict, item.extra_keys) for item in findings]


def audit_text(text: str, *, report_mentions: bool = True) -> list[audit.Finding]:
    """Run ``audit_paths`` against a temporary file containing ``text``."""
    with tempfile.TemporaryDirectory() as tmp:
        path = Path(tmp) / "sample.md"
        path.write_text(text, encoding="utf-8")
        return audit.audit_paths([path], report_mentions=report_mentions)


def run_cli(*argv: str) -> tuple[int, str]:
    stdout = io.StringIO()
    with contextlib.redirect_stdout(stdout):
        code = audit.main(list(argv))
    return code, stdout.getvalue()


def digests(root: Path) -> dict[str, str]:
    return {
        path.as_posix(): hashlib.sha256(path.read_bytes()).hexdigest()
        for path in sorted(root.rglob("*"))
        if path.is_file()
    }


class TempDirCase(unittest.TestCase):
    def setUp(self) -> None:
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)

    def write(self, relative: str, text: str) -> Path:
        path = self.root / relative
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text, encoding="utf-8")
        return path


class ContractMirrorTest(unittest.TestCase):
    def test_inline_keys_match_the_control_api_list(self) -> None:
        source = REPO_ROOT / "services/control-api/src/card-dispatch.js"
        text = source.read_text(encoding="utf-8")
        start = text.index("CARD_DISPATCH_BRIEF_KEYS = Object.freeze([")
        block = text[start : text.index("]);", start)]
        live = re.findall(r"'([A-Za-z_]+)'", block)
        self.assertEqual(sorted(live), sorted(audit.INLINE_BRIEF_KEYS))

    def test_preview_allowed_keys_match_openapi_schema(self) -> None:
        source = REPO_ROOT / "services/control-api/openapi.yaml"
        lines = source.read_text(encoding="utf-8").splitlines()
        start = lines.index("    SitePreviewPush:")
        props_idx = lines.index("      properties:", start)
        live = []
        for line in lines[props_idx + 1 :]:
            if not line.startswith("        "):
                break
            match = re.match(r"^        ([A-Za-z_][A-Za-z0-9_]*):", line)
            if match:
                live.append(match.group(1))
        self.assertEqual(sorted(live), sorted(audit.PREVIEW_ALLOWED_KEYS))


class RouteTest(unittest.TestCase):
    def test_dispatch_routes(self) -> None:
        cases = {
            "POST /api/runners": "operator",
            "POST /api/hub/runners": "hub",
            "POST /api/tenants/<slug>/runners": "tenant",
            "POST /api/tenants/{slug}/runners": "tenant",
            "POST /api/tenants/demo-team/runners": "tenant",
            "call runners_create with the card": "runners_create",
            "call mcp__hub__runners_create with the card": "runners_create",
        }
        for text, route in cases.items():
            with self.subTest(text=text):
                self.assertEqual(
                    [item.route for item in audit_text(text)],
                    [route],
                )

    def test_non_dispatch_routes_produce_no_findings(self) -> None:
        for text in (
            "GET /api/runners/<id>",
            "POST /api/runners/<id>/ready",
            "GET /api/runners/<id>/subscription",
            "GET /api/tenants/<slug>/runners/<id>",
            "POST /api/tenants/<slug>/runners/<id>/ready",
            "GET /api/runners",
            "hub__runners_create_v2 and my_runners_created",
            "REPOST /api/runners",
            "my_runners_create and xrunners_create",
        ):
            with self.subTest(text=text):
                self.assertEqual(audit_text(f"{text} {INLINE}"), [])

    def test_exact_runners_suffix_boundary(self) -> None:
        for text in (
            "POST /api/runners.json",
            "POST /api/hub/runners.json",
            "POST /api/tenants/<slug>/runners.json",
            "POST /api/tenants/demo-team/runners.yaml",
            "POST /api/runners.v2",
            "POST /api/runners..",
            "POST /api/runners%2F1",
            "POST /api/runners~1",
            "POST /api/runners:cancel",
        ):
            for body in (INLINE, '{"cardId": "<id>"}', '{"evil": 1}'):
                with self.subTest(text=text, body=body):
                    self.assertEqual(audit_text(f"{text} {body}"), [])

        for text, expected_route in (
            ("POST /api/runners.", "operator"),
            ("POST /api/runners. Next step", "operator"),
            ("POST /api/runners?token=x", "operator"),
            ("POST /api/runners:\n", "operator"),
            ("POST /api/hub/runners.", "hub"),
            ("POST /api/tenants/<slug>/runners.", "tenant"),
        ):
            with self.subTest(text=text):
                self.assertEqual(
                    [item.route for item in audit_text(text)],
                    [expected_route],
                )


class ClassifyTest(TempDirCase):
    def test_card_only(self) -> None:
        for body in (
            '{"cardId": "<id>"}',
            '{"card": "<card URL>"}',
            '{"cardId": "1234567890"}',
            '{"card": "https://boards.example.com/cards/42", "cardId": "42"}',
            "{card}",
            "{card | cardId}",
            "{cardId: <id>}",
        ):
            with self.subTest(body=body):
                self.assertEqual(
                    classify(f"POST /api/runners {body}"),
                    [("operator", "card-only", ())],
                )

    def test_json_loose_and_none_shapes_in_cli_json(self) -> None:
        path = self.write(
            "shapes.md",
            'POST /api/runners {"cardId": "<id>"}\n'
            f"POST /api/runners {INLINE}\n"
            "POST /api/runners\n",
        )
        code, output = run_cli("--json", "--report-mentions", str(path))
        self.assertEqual(code, 0)
        self.assertEqual(
            [item["shape"] for item in json.loads(output)["findings"]],
            ["json", "loose", "none"],
        )

    def test_escaped_quotes_inside_a_quoted_string(self) -> None:
        text = r'notes: "POST /api/tenants/<slug>/runners {\"cardId\": \"<id>\"}"'
        self.assertEqual(classify(text), [("tenant", "card-only", ())])

    def test_obsolete_inline_and_optional_loose_markers(self) -> None:
        self.assertEqual(
            classify(f"| Runners | `POST /api/runners {INLINE}` from a card |"),
            [
                (
                    "operator",
                    "obsolete-inline",
                    ("repo", "title", "body", "reason", "ticket", "review", "task"),
                )
            ],
        )
        self.assertEqual(
            classify(
                "POST /api/hub/runners {repo, title?, tier?: fast|deep, owns: [...]}"
            ),
            [("hub", "obsolete-inline", ("repo", "title", "tier", "owns"))],
        )

    def test_multi_line_and_continuation_shapes(self) -> None:
        text = (
            "intro\n"
            "- A runner opens it: `POST /api/runners {repo, title, body, review: true,\n"
            "  task: {kind: edit, ops: [{op: replace|write, path, ...}]}}`; then wait.\n"
        )
        (finding,) = audit_text(text)
        self.assertEqual(
            (finding.line, finding.route, finding.verdict, finding.extra_keys),
            (
                2,
                "operator",
                "obsolete-inline",
                ("repo", "title", "body", "review", "task"),
            ),
        )

        cont = 'POST /api/hub/runners\n{\n  "cardId": "77",\n  "tier": "deep"\n}\n'
        (cont_finding,) = audit_text(cont)
        self.assertEqual(
            (
                cont_finding.line,
                cont_finding.route,
                cont_finding.verdict,
                cont_finding.extra_keys,
            ),
            (1, "hub", "card-with-extras", ("tier",)),
        )

        self.assertEqual(
            classify("POST /api/runners with that body; keep the id.\n{repo, title}\n"),
            [("operator", "no-body", ())],
        )

        long_shape = "POST /api/runners {\n" + "\n".join(
            f'  "{key}": "x",' for key in ("repo", "title", "body", "reason", "base")
        )
        self.assertEqual(
            classify(long_shape),
            [("operator", "obsolete-inline", ("repo", "title", "body", "reason"))],
        )

    def test_card_with_extras_and_invalid_card_ref(self) -> None:
        self.assertEqual(
            classify('POST /api/runners {"cardId": "<id>", "budget_usd": 1}'),
            [("operator", "card-with-extras", ("budget_usd",))],
        )
        self.assertEqual(
            classify('POST /api/runners {"card": "<card URL>", "note": "x"}'),
            [("operator", "card-with-extras", ("note",))],
        )
        for body in (
            '{"cardId": 123}',
            "{cardId: 123}",
            '{"cardId": "12ab"}',
            '{"cardId": "' + "1" * 33 + '"}',
            '{"card": 123}',
            '{"card": "https://boards.example.com/cards/42", "cardId": "43"}',
        ):
            with self.subTest(body=body):
                self.assertEqual(
                    classify(f"POST /api/runners {body}"),
                    [("operator", "invalid-card-ref", ())],
                )

    def test_preview_push_only_on_the_tenant_route(self) -> None:
        self.assertEqual(
            classify(f"POST /api/tenants/<slug>/runners {PREVIEW}"),
            [("tenant", "site-preview-push", ())],
        )
        for route_text, route in (
            ("POST /api/hub/runners", "hub"),
            ("POST /api/runners", "operator"),
            ("runners_create", "runners_create"),
        ):
            with self.subTest(route=route):
                self.assertEqual(
                    classify(f"{route_text} {PREVIEW}"),
                    [
                        (
                            route,
                            "preview-on-wrong-route",
                            ("repo", "pullRequest", "branch", "task"),
                        )
                    ],
                )

    def test_preview_push_rejects_extra_keys_and_disallowed_values(self) -> None:
        tenant = "POST /api/tenants/<slug>/runners"
        base_preview = '"pullRequest": false, "branch": "site-preview/x"'
        self.assertEqual(
            classify(f'{tenant} {{"cardId": "<id>", "pullRequest": false}}')[0][1],
            "card-with-extras",
        )
        self.assertEqual(
            classify(f'{tenant} {{"pullRequest": false, "branch": "feature/x"}}')[0][1],
            "obsolete-inline",
        )
        self.assertEqual(
            classify(f'{tenant} {{"branch": "site-preview/<slug>"}}')[0][1],
            "obsolete-inline",
        )
        self.assertEqual(classify(f"{tenant} {INLINE}")[0][1], "obsolete-inline")

        self.assertEqual(
            classify(f'{tenant} {{{base_preview}, "evil": 1}}'),
            [("tenant", "obsolete-inline", ("pullRequest", "branch", "evil"))],
        )
        path = self.write("preview.md", f'{tenant} {{{base_preview}, "evil": 1}}\n')
        self.assertEqual(run_cli("--strict", str(path))[0], 1)

        for extra_pair in (
            '"pull": 12',
            '"tier": "deep"',
            '"budget_usd": 5',
            '"timeout_seconds": 300',
            '"ticket": "T-1"',
            "...",
            '"review": true',
            '"review": "false"',
            '"base": "develop"',
        ):
            with self.subTest(extra_pair=extra_pair):
                verdict = classify(f"{tenant} {{{base_preview}, {extra_pair}}}")[0][1]
                self.assertEqual(verdict, "obsolete-inline")

        full_valid = (
            '{"repo": "<repo>", "title": "Update home", "body": "note", '
            '"base": "main", "branch": "site-preview/x", "reason": "site tweak", '
            '"pullRequest": false, "review": false, "owns": ["site/**"], '
            '"task": {"kind": "edit", "ops": []}}'
        )
        self.assertEqual(
            classify(f"{tenant} {full_valid}"),
            [("tenant", "site-preview-push", ())],
        )
        self.assertEqual(
            classify(f'{tenant} {{{base_preview}, "base": null}}'),
            [("tenant", "site-preview-push", ())],
        )
        self.assertEqual(
            classify(f'{tenant} {{{base_preview}, "base": "<base>"}}'),
            [("tenant", "site-preview-push", ())],
        )

    def test_runners_create_and_non_body_braces(self) -> None:
        self.assertEqual(
            classify("call `runners_create` with `{card}`"),
            [("runners_create", "card-only", ())],
        )
        self.assertEqual(
            classify("runners_create {repo, title, body}")[0][1], "obsolete-inline"
        )
        self.assertEqual(
            classify('{"name": "runners_create", "parameters": {"type": "object"}}'),
            [("runners_create", "no-body", ("type",))],
        )
        self.assertEqual(
            classify("POST /api/runners {}"), [("operator", "no-body", ())]
        )

    def test_two_routes_on_one_line_keep_their_own_shapes(self) -> None:
        text = f'POST /api/runners {INLINE}; POST /api/hub/runners {{"cardId": "<id>"}}'
        self.assertEqual(
            [(route, verdict) for route, verdict, _ in classify(text)],
            [("operator", "obsolete-inline"), ("hub", "card-only")],
        )
        text = f"POST /api/runners, then POST /api/hub/runners {INLINE}"
        self.assertEqual(
            [(route, verdict) for route, verdict, _ in classify(text)],
            [("operator", "no-body"), ("hub", "obsolete-inline")],
        )


class FailClosedTest(TempDirCase):
    def test_unrecognized_key_beside_a_card_or_brief_key(self) -> None:
        for body, extras in (
            ('{"cardId": "<id>", ...}', ("...",)),
            ('{"cardId": "<id>", "foo.bar": 1}', ("foo.bar",)),
            ('{"cardId": "<id>", "bad key": 1}', ("bad key",)),
            ("{card, ...rest}", ("...rest",)),
            ('{"cardId": "<id>", : 1}', (": 1",)),
        ):
            with self.subTest(body=body):
                self.assertEqual(
                    classify(f"POST /api/runners {body}"),
                    [("operator", "card-with-extras", extras)],
                )
        self.assertEqual(
            classify('POST /api/runners {"repo": "x", "foo.bar": 1, ...}'),
            [("operator", "obsolete-inline", ("repo", "foo.bar", "..."))],
        )

    def test_unrecognized_key_label_is_one_bounded_line(self) -> None:
        text = (
            'POST /api/runners {"cardId": "<id>", '
            '"see https://boards.example.com/x ' + "k" * 80 + '": 1}'
        )
        ((_, verdict, extras),) = classify(text)
        self.assertEqual(verdict, "card-with-extras")
        self.assertEqual(len(extras), 1)
        self.assertLessEqual(len(extras[0]), audit.KEY_LABEL_MAX)
        self.assertNotIn("example.com", extras[0])

    def test_malformed_json_and_malformed_bodies_are_flagged(self) -> None:
        card_key = "cardId"
        tenant = "POST /api/tenants/<slug>/runners"
        malformed_cases = (
            # Trailing commas (plain, spaced, CLI -d, escaped, YAML single-quoted)
            ('POST /api/runners {"cardId": "<id>",}', "operator", ()),
            ('POST /api/runners {"cardId": "42", }', "operator", ()),
            ('POST /api/runners -d \'{"cardId": "<id>",}\'', "operator", ()),
            (r'x: "POST /api/runners {\"cardId\": \"<id>\",}"', "operator", ()),
            (
                r"""x: 'POST /api/runners {\n "cardId": "42",\n}'""",
                "operator",
                (),
            ),
            # Leading, double, and comma-only shapes
            ('POST /api/runners {,"cardId": "<id>"}', "operator", ()),
            (
                'POST /api/runners {"card": "<url>", , "cardId": "<id>"}',
                "operator",
                (),
            ),
            ("POST /api/runners {card,}", "operator", ()),
            ("POST /api/runners {,}", "operator", ()),
            # Missing value after colon / empty pipe alternative
            ('POST /api/runners {"cardId":}', "operator", ()),
            (f"POST /api/runners {{{card_key}:}}", "operator", ()),
            ("POST /api/runners {card | }", "operator", ()),
            # Malformed JSON inside card body
            ("POST /api/runners {\"cardId\": '42'}", "operator", ()),
            ('POST /api/runners {"cardId": NaN}', "operator", ()),
            ('POST /api/runners {"cardId": True}', "operator", ()),
            ('POST /api/runners {"cardId": undefined}', "operator", ()),
            # Malformed JSON inside tenant preview body
            (
                f'{tenant} {{"pullRequest": false, "branch": "site-preview/x",}}',
                "tenant",
                (),
            ),
            (
                f'{tenant} {{"pullRequest": false, "branch": "site-preview/x", '
                '"task": {"kind": "edit",}}',
                "tenant",
                (),
            ),
            (
                f'{tenant} {{"pullRequest": false, "branch": "site-preview/x", '
                '"owns": ["site/**",]}}',
                "tenant",
                (),
            ),
            (
                f'{tenant} {{"pullRequest": false, "branch": "site-preview/x", '
                '"repo": "a/b" "title": "c"}}',
                "tenant",
                (),
            ),
            (
                f'{tenant} {{"pullRequest": false, "branch": "site-preview/x", '
                '"task": bad}}',
                "tenant",
                (),
            ),
            # Malformed non-card body in body position
            ('POST /api/runners {"evil": 1,}', "operator", ("evil",)),
        )
        for text, route, extras in malformed_cases:
            with self.subTest(text=text):
                self.assertEqual(classify(text), [(route, "malformed-body", extras)])

        # End-to-end CLI check: report exits 0, --strict exits 1, --json marks loose
        path = self.write("malformed.md", 'POST /api/runners {"cardId": "<id>",}\n')
        report_code, report_out = run_cli(str(path))
        self.assertEqual(report_code, 0)
        self.assertIn("malformed-body", report_out)
        strict_code, json_out = run_cli("--strict", "--json", str(path))
        self.assertEqual(strict_code, 1)
        (item,) = json.loads(json_out)["findings"]
        self.assertEqual((item["verdict"], item["shape"]), ("malformed-body", "loose"))

        # Malformed braces in response position stay no-body
        self.assertEqual(
            classify('POST /api/runners returns {"id": "1",}'),
            [("operator", "no-body", ("id",))],
        )

        # Clean loose/pseudocode shapes remain accepted
        for text, expected in (
            ("POST /api/runners {card}", ("operator", "card-only", ())),
            ("POST /api/runners {card | cardId}", ("operator", "card-only", ())),
            (f"POST /api/runners {{{card_key}: <id>}}", ("operator", "card-only", ())),
            ("POST /api/runners {'cardId': '<id>'}", ("operator", "card-only", ())),
            ('POST /api/runners {"cardId": <id>}', ("operator", "card-only", ())),
            (
                'POST /api/runners {"card": <card URL>}',
                ("operator", "card-only", ()),
            ),
            ('POST /api/runners {"cardId": [...]}', ("operator", "card-only", ())),
            (
                'POST /api/runners {"card": {{card_url}}}',
                ("operator", "card-only", ()),
            ),
            (
                f"{tenant} {{pullRequest: false, branch: site-preview/<slug>}}",
                ("tenant", "site-preview-push", ()),
            ),
        ):
            with self.subTest(loose=text):
                self.assertEqual(classify(text), [expected])

    def test_placeholder_braces_do_not_mask_a_later_body(self) -> None:
        header = '-H "Authorization: Bearer ${TOKEN}"'
        self.assertEqual(
            classify(
                f'POST /api/runners {header} -d \'{{"repo": "x", "title": "y"}}\''
            ),
            [("operator", "obsolete-inline", ("repo", "title"))],
        )
        self.assertEqual(
            classify(f'POST /api/runners {header} -d \'{{"cardId": "<id>"}}\''),
            [("operator", "card-only", ())],
        )
        self.assertEqual(
            classify("POST /api/runners for {project} with {repo, title}"),
            [("operator", "obsolete-inline", ("repo", "title"))],
        )
        self.assertEqual(
            classify("POST /api/runners ${{ secrets.TOKEN }} {repo, title}"),
            [("operator", "obsolete-inline", ("repo", "title"))],
        )
        self.assertEqual(
            classify('POST /api/runners\n{} {"cardId": "<id>", "tier": "deep"}\n'),
            [("operator", "card-with-extras", ("tier",))],
        )

    def test_only_placeholder_braces_is_a_mention(self) -> None:
        (f1,) = audit_text("POST /api/runners with ${TOKEN}")
        self.assertEqual((f1.shape, f1.verdict), ("none", "no-body"))
        (f2,) = audit_text("POST /api/runners for {project} and {}")
        self.assertEqual(
            (f2.shape, f2.verdict, f2.extra_keys), ("loose", "no-body", ("project",))
        )

    def test_first_body_wins_and_escaped_quotes_work(self) -> None:
        self.assertEqual(
            classify('POST /api/runners {"cardId": "<id>"}, not the old {repo, title}'),
            [("operator", "card-only", ())],
        )
        self.assertEqual(
            classify(r'POST /api/runners {"note": "say \" } \"", "repo": "x"}'),
            [("operator", "obsolete-inline", ("note", "repo"))],
        )
        self.assertEqual(
            classify(r'POST /api/runners {"cardId": "<id>", "note": "a \", b"}'),
            [("operator", "card-with-extras", ("note",))],
        )
        self.assertEqual(
            classify(
                r'x: "POST /api/runners {\"title\": \"fix \\\"a, b\\\"\"} and '
                r'POST /api/hub/runners {repo: \"a, b\"}"'
            ),
            [
                ("operator", "obsolete-inline", ("title",)),
                ("hub", "obsolete-inline", ("repo",)),
            ],
        )
        self.assertEqual(
            classify(r'x: "POST /api/runners returns {\"a\": \"}\"} -d {\"repo\": 1}"'),
            [("operator", "obsolete-inline", ("repo",))],
        )
        self.assertEqual(
            classify(r'x: "POST /api/runners {\"a\": \"}\"}"'),
            [("operator", "non-card-body", ("a",))],
        )

    def test_literal_card_references_refused_and_accepted(self) -> None:
        for body in (
            '{"cardId": null}',
            '{"cardId": true}',
            '{"cardId": false}',
            '{"card": ""}',
            '{"card": null, "cardId": ""}',
            '{"card": "  "}',
            '{"card": "not a card"}',
            '{"card": "http://boards.example.com/cards/42"}',
            '{"card": "https://boards.example.com/cards/42#top"}',
            '{"card": true, "cardId": "42"}',
            "{cardId: null}",
        ):
            with self.subTest(refused=body):
                self.assertEqual(
                    classify(f"POST /api/runners {body}"),
                    [("operator", "invalid-card-ref", ())],
                )
        for body in (
            '{"card": "", "cardId": "42"}',
            '{"card": null, "cardId": "<id>"}',
            '{"card": "42"}',
            '{"card": " 42 ", "cardId": "42"}',
            '{"card": "https://boards.example.com:8443/b/1/cards/42/?v=1"}',
            '{"card": "https://<host>/cards/<id>"}',
            '{"card": "$CARD_URL"}',
            "{card: CARD_URL}",
        ):
            with self.subTest(accepted=body):
                self.assertEqual(
                    classify(f"POST /api/runners {body}"),
                    [("operator", "card-only", ())],
                )

    def test_preview_push_needs_the_boolean_false(self) -> None:
        tenant = "POST /api/tenants/<slug>/runners"
        branch = '"branch": "site-preview/<slug>"'
        escaped_branch = branch.replace('"', '\\"')
        self.assertEqual(
            classify(f'{tenant} {{"pullRequest": "false", {branch}}}'),
            [("tenant", "obsolete-inline", ("pullRequest", "branch"))],
        )
        self.assertEqual(
            classify(f"{tenant} {{pullRequest: false, branch: site-preview/<slug>}}"),
            [("tenant", "site-preview-push", ())],
        )
        self.assertEqual(
            classify(
                f'x: "{tenant} {{\\"pullRequest\\": \\"false\\", {escaped_branch}}}"'
            ),
            [("tenant", "obsolete-inline", ("pullRequest", "branch"))],
        )

    def test_list_item_continuation_boundaries(self) -> None:
        for text in (
            "- POST /api/runners\n- '{\"cardId\"'\n- 'repo:'\n",
            "    - POST /api/runners\n    - {repo, title}\n",
            "  * POST /api/runners\n- {repo, title}\n",
            "    POST /api/runners\n  - {repo, title}\n",
        ):
            with self.subTest(sibling=text):
                self.assertEqual(classify(text), [("operator", "no-body", ())])

        for text in (
            "- POST /api/runners\n  - {repo, title}\n",
            "- `POST /api/runners`\n  `{repo, title}`\n",
            "POST /api/runners:\n- {repo, title}\n",
            "POST /api/runners\n> {repo, title}\n",
        ):
            with self.subTest(nested=text):
                self.assertEqual(
                    classify(text), [("operator", "obsolete-inline", ("repo", "title"))]
                )

    def test_next_route_bounds_the_shape_window(self) -> None:
        text = (
            'POST /api/runners {"cardId": "<id>", POST /api/hub/runners {}\n'
            '"tier": "deep"}\n'
        )
        self.assertEqual(
            classify(text),
            [("operator", "unbalanced-body", ()), ("hub", "no-body", ())],
        )

    def test_key_without_a_value_is_a_loose_shape(self) -> None:
        shapes = [
            audit_text(f"POST /api/runners {body}")[0].shape
            for body in ('{"cardId"}', '{"cardId": "<id>", "card"}', '{"cardId": "1"}')
        ]
        self.assertEqual(shapes, ["loose", "loose", "json"])


class QuotedLiteralTest(unittest.TestCase):
    def test_double_quoted_key_is_read_exactly(self) -> None:
        for body, extras in (
            ('{"cardId?": "42"}', ("cardId?",)),
            ('{"cardId ": "42"}', ('"cardId "',)),
            ('{" card": "42"}', ('" card"',)),
            ('{"\'cardId\'": "42"}', ("'cardId'",)),
            (r'{"card\\Id": "42"}', ("card\\Id",)),
            (r'x: "POST {\"cardId?\": \"42\"}"', ("cardId?",)),
        ):
            with self.subTest(body=body):
                self.assertEqual(
                    classify(f"POST /api/runners {body}"),
                    [("operator", "invalid-card-ref", extras)],
                )
        # Invalid JSON escape \I is flagged as malformed-body.
        self.assertEqual(
            classify(r'POST /api/runners {"card\Id": "42"}'),
            [("operator", "malformed-body", (r'"card\Id"',))],
        )
        self.assertEqual(
            classify('POST /api/runners {"cardId": "42", "cardId?": "43"}'),
            [("operator", "card-with-extras", ("cardId?",))],
        )
        self.assertEqual(
            classify('POST /api/runners {"repo ": "x", "title": "y"}'),
            [("operator", "obsolete-inline", ('"repo "', "title"))],
        )

    def test_escaped_key_and_loose_key_markers(self) -> None:
        self.assertEqual(
            classify(r'POST /api/runners {"card\u0049d": "42"}'),
            [("operator", "card-only", ())],
        )
        for body in ("{cardId?: <id>}", "{'cardId': '<id>'}", '{"cardId"?: "<id>"}'):
            with self.subTest(body=body):
                self.assertEqual(
                    classify(f"POST /api/runners {body}"),
                    [("operator", "card-only", ())],
                )

    def test_double_quoted_card_value_is_a_json_string(self) -> None:
        for body in (
            r'{"cardId": "12\\34"}',
            r'{"cardId": "12\34"}',
            r'{"cardId": "4\2"}',
            r'{"card": "4\\2"}',
            r'x: "POST {\"cardId\": \"12\\\\34\"}"',
            '{"cardId": "42\n"}',
            '{"cardId": "42\t"}',
            '{"card": "\n42"}',
            '{"cardId": "42" "43"}',
        ):
            with self.subTest(refused=body):
                self.assertEqual(
                    classify(f"POST /api/runners {body}"),
                    [("operator", "invalid-card-ref", ())],
                )
        for body in (
            r'{"cardId": "4\u0032"}',
            r'{"card": "https:\/\/boards.example.com\/cards\/42", "cardId": "42"}',
        ):
            with self.subTest(accepted=body):
                self.assertEqual(
                    classify(f"POST /api/runners {body}"),
                    [("operator", "card-only", ())],
                )

    def test_array_and_object_card_values_are_refused(self) -> None:
        for body in (
            '{"cardId": []}',
            '{"cardId": {}}',
            '{"card": ["42"]}',
            '{"card": {"id": "42"}}',
            '{"cardId": ["<id>"]}',
            '{"card": {"id": "<id>"}, "cardId": "42"}',
            "{card: [42]}",
        ):
            with self.subTest(body=body):
                self.assertEqual(
                    classify(f"POST /api/runners {body}"),
                    [("operator", "invalid-card-ref", ())],
                )

    def test_duplicate_key_keeps_the_last_value(self) -> None:
        self.assertEqual(
            classify('POST /api/runners {"cardId": "42", "cardId": 123}'),
            [("operator", "invalid-card-ref", ())],
        )
        self.assertEqual(
            classify('POST /api/runners {"cardId": 123, "cardId": "42"}'),
            [("operator", "card-only", ())],
        )
        self.assertEqual(
            classify('POST /api/runners {"cardId": "<id>", "tier": "a", "tier": "b"}'),
            [("operator", "card-with-extras", ("tier",))],
        )

    def test_escaped_and_literal_whitespace_in_one_line_strings(self) -> None:
        self.assertEqual(
            classify(
                r'{"prompt": "POST /api/runners {\n  \"repo\": \"o/r\",'
                r'\n\t\"title\": \"t\"\n}"}'
            ),
            [("operator", "obsolete-inline", ("repo", "title"))],
        )
        self.assertEqual(
            classify(r'{"prompt": "POST /api/runners {\n  \"cardId\": \"42\"\n}"}'),
            [("operator", "card-only", ())],
        )
        self.assertEqual(
            classify(r"""x: 'POST /api/runners {\n "repo": "x",\n "title": "y"}'"""),
            [("operator", "obsolete-inline", ("repo", "title"))],
        )
        self.assertEqual(
            classify(
                r'x: "POST /api/runners returns {\n\"a\": \"}\"} -d {\"repo\": 1}"'
            ),
            [("operator", "obsolete-inline", ("repo",))],
        )
        for escape in (r"\n", r"\r", r"\t", r"\r\n"):
            with self.subTest(escape=escape, case="invalid-ref"):
                self.assertEqual(
                    classify(
                        f"x: 'POST /api/runners {{{escape} \"cardId\": 123{escape}}}'"
                    ),
                    [("operator", "invalid-card-ref", ())],
                )
            with self.subTest(escape=escape, case="preview"):
                self.assertEqual(
                    classify(
                        f"x: 'POST /api/tenants/<slug>/runners {{{escape} "
                        f'"pullRequest": false,{escape} '
                        f'"branch": "site-preview/a"{escape}}}\''
                    ),
                    [("tenant", "site-preview-push", ())],
                )
            with self.subTest(escape=escape, case="trailing-comma"):
                self.assertEqual(
                    classify(
                        f'x: \'POST /api/runners {{{escape} "cardId": "42",{escape}}}\''
                    ),
                    [("operator", "malformed-body", ())],
                )
        self.assertEqual(
            classify(r'x: "POST /api/runners {\\n \"cardId\": 123\\n}"'),
            [("operator", "invalid-card-ref", ())],
        )

    def test_literal_escapes_inside_a_value_are_not_whitespace(self) -> None:
        card_key = "cardId"
        self.assertEqual(
            classify(
                r"""x: 'POST /api/runners {\n "title": "a,\n}", "repo": "x\t"\n}'"""
            ),
            [("operator", "obsolete-inline", ("title", "repo"))],
        )
        for body in (
            r'{"cardId": "4\n2"}',
            r"{'cardId': '42\n'}",
            f"{{{card_key}: 4\\n2x}}",
        ):
            with self.subTest(body=body):
                self.assertEqual(
                    classify(f"POST /api/runners {body}"),
                    [("operator", "invalid-card-ref", ())],
                )


class AuditPathsTest(TempDirCase):
    def test_directory_walk_picks_the_scanned_suffixes(self) -> None:
        line = f"POST /api/runners {INLINE}\n"
        for name in ("a.md", "b.yaml", "c.yml", "d.json", "e.json5"):
            self.write(f"walk/{name}", line)
        for name in ("f.txt", "g.py", "h.js", "noext"):
            self.write(f"walk/{name}", line)
        findings = audit.audit_paths([self.root / "walk"])
        self.assertEqual(
            [Path(item.path).name for item in findings],
            ["a.md", "b.yaml", "c.yml", "d.json", "e.json5"],
        )
        self.assertEqual({item.verdict for item in findings}, {"obsolete-inline"})

    def test_mentions_are_reported_only_on_request(self) -> None:
        path = self.write("m.md", "Dispatch with `POST /api/runners`.\n")
        self.assertEqual(audit.audit_paths([path]), [])
        findings = audit.audit_paths([path], report_mentions=True)
        self.assertEqual(
            [(item.verdict, item.shape, item.line) for item in findings],
            [("no-body", "none", 1)],
        )

    def test_unreadable_files_are_findings(self) -> None:
        bad = self.root / "bad.md"
        bad.write_bytes(b"POST /api/runners \xff\xfe {repo}\n")
        missing = self.root / "missing.md"
        findings = audit.audit_paths([self.root, missing])
        self.assertEqual(
            [(Path(item.path).name, item.verdict, item.line) for item in findings],
            [("bad.md", "unreadable", 0), ("missing.md", "unreadable", 0)],
        )

    def test_sorted_by_path_then_line(self) -> None:
        self.write(
            "z.md",
            f'POST /api/runners {{"cardId": "<id>"}}\n\nrunners_create {INLINE}\n',
        )
        self.write("a/b.md", f"x\nPOST /api/hub/runners {INLINE}\n")
        findings = audit.audit_paths([self.root / "z.md", self.root])
        self.assertEqual(
            [(Path(item.path).name, item.line) for item in findings],
            [("b.md", 2), ("z.md", 1), ("z.md", 3)],
        )
        self.assertEqual(findings, audit.audit_paths([self.root]))

    def test_excerpt_is_truncated_and_hosts_are_replaced(self) -> None:
        path = self.write(
            "e.md",
            'POST /api/runners {"card": "https://boards.internal.example.com/cards/9", '
            '"title": "' + "t" * 400 + '"}\n',
        )
        (finding,) = audit.audit_paths([path])
        self.assertEqual(finding.verdict, "card-with-extras")
        self.assertLessEqual(len(finding.excerpt), 160)
        self.assertEqual(len(finding.excerpt), 160)
        self.assertIn("https://<host>/cards/9", finding.excerpt)
        self.assertNotIn("example.com", finding.excerpt)

    def test_summary_counts(self) -> None:
        self.write("packs/hub/skills/x/SKILL.md", f"POST /api/runners {INLINE}\n")
        self.write(
            "packs/hub/MEMORY.md",
            f'POST /api/runners {{"cardId": "<id>"}}\nPOST /api/runners {INLINE}\n',
        )
        self.write("packs/spoke/a.md", f"POST /api/tenants/<slug>/runners {PREVIEW}\n")
        self.write("loose.md", 'POST /api/runners {"cardId": 5}\n')
        summary = audit.summarize(audit.audit_paths([self.root]))
        self.assertEqual(
            summary,
            {
                "total": 5,
                "flagged": 3,
                "by_verdict": {
                    "card-only": 1,
                    "invalid-card-ref": 1,
                    "obsolete-inline": 2,
                    "site-preview-push": 1,
                },
                "by_pack": {"(other)": 1, "packs/hub": 3, "packs/spoke": 1},
            },
        )
        self.assertEqual(
            audit.summarize([]),
            {"total": 0, "flagged": 0, "by_verdict": {}, "by_pack": {}},
        )

    def test_pack_directory_is_the_nearest_packs_ancestor(self) -> None:
        line = f"POST /api/runners {INLINE}\n"
        self.write("packs/outer/vendor/packs/inner/a.md", line)
        self.write("packs/outer/packs/b.md", line)
        self.write("packs/c.md", line)
        summary = audit.summarize(audit.audit_paths([self.root]))
        self.assertEqual(
            summary["by_pack"],
            {"(other)": 1, "packs/inner": 1, "packs/outer": 1},
        )


class CliTest(TempDirCase):
    def setUp(self) -> None:
        super().setUp()
        self.clean = self.write(
            "clean/ok.md",
            'POST /api/hub/runners {"cardId": "<id>"}\n'
            f"POST /api/tenants/<slug>/runners {PREVIEW}\n"
            "Then `POST /api/runners` again.\n",
        )
        self.flagged = self.write("flagged/old.md", f"POST /api/runners {INLINE}\n")

    def test_report_mode_exits_zero_with_findings(self) -> None:
        code, output = run_cli(str(self.flagged))
        self.assertEqual(code, 0)
        self.assertIn("obsolete-inline", output)
        self.assertIn("1 finding(s), 1 flagged", output)

    def test_strict_exits_one_on_a_flagged_finding(self) -> None:
        self.assertEqual(run_cli("--strict", str(self.flagged))[0], 1)
        self.assertEqual(run_cli("--strict", str(self.root))[0], 1)
        self.assertEqual(run_cli("--strict", str(self.root / "absent.md"))[0], 1)

    def test_strict_exits_one_for_each_flagged_verdict(self) -> None:
        cases = {
            "obsolete-inline": f"POST /api/runners {INLINE}\n",
            "card-with-extras": 'POST /api/runners {"cardId": "<id>", ...}\n',
            "preview-on-wrong-route": f"POST /api/hub/runners {PREVIEW}\n",
            "invalid-card-ref": 'POST /api/runners {"cardId": null}\n',
            "unbalanced-body": 'POST /api/runners {"cardId": "<id>"\n',
            "malformed-body": 'POST /api/runners {"cardId": "<id>",}\n',
            "non-card-body": 'POST /api/runners {"evil": 1}\n',
            "unreadable": b"POST /api/runners \xff\xfe\n",
        }
        self.assertEqual(sorted(cases), sorted(audit.FLAGGED_VERDICTS))
        for verdict, content in cases.items():
            with self.subTest(verdict=verdict):
                path = self.root / "strict" / f"{verdict}.md"
                path.parent.mkdir(exist_ok=True)
                if isinstance(content, bytes):
                    path.write_bytes(content)
                else:
                    path.write_text(content, encoding="utf-8")
                code, output = run_cli("--strict", "--json", str(path))
                self.assertEqual(code, 1)
                payload = json.loads(output)
                self.assertEqual(
                    [item["verdict"] for item in payload["findings"]], [verdict]
                )
                self.assertEqual(run_cli(str(path))[0], 0)

    def test_default_paths_are_the_two_hub_packs(self) -> None:
        self.assertEqual(audit.DEFAULT_PATHS, ("packs/hub", "packs/hub-customer"))
        line = f"POST /api/runners {INLINE}\n"
        for pack in ("hub", "hub-customer", "spoke-base"):
            self.write(f"cwd/packs/{pack}/a.md", line)
        self.addCleanup(os.chdir, os.getcwd())
        os.chdir(self.root / "cwd")
        code, output = run_cli("--strict", "--json")
        self.assertEqual(code, 1)
        self.assertEqual(
            [item["path"] for item in json.loads(output)["findings"]],
            ["packs/hub-customer/a.md", "packs/hub/a.md"],
        )

    def test_strict_exits_zero_when_nothing_is_flagged(self) -> None:
        code, output = run_cli("--strict", "--report-mentions", str(self.clean))
        self.assertEqual(code, 0)
        for verdict in ("card-only", "site-preview-push", "no-body"):
            self.assertIn(verdict, output)

    def test_json_output_parses(self) -> None:
        code, output = run_cli("--json", str(self.root))
        self.assertEqual(code, 0)
        payload = json.loads(output)
        self.assertEqual(
            [item["verdict"] for item in payload["findings"]],
            ["card-only", "site-preview-push", "obsolete-inline"],
        )
        self.assertEqual(
            sorted(payload["findings"][0]),
            ["excerpt", "extra_keys", "line", "path", "route", "shape", "verdict"],
        )
        self.assertEqual(payload["summary"]["flagged"], 1)
        self.assertEqual(output, run_cli("--json", str(self.root))[1])

    def test_scanned_files_are_byte_identical_after_a_run(self) -> None:
        (self.root / "bad.yaml").write_bytes(b"\xff\xfe")
        before = digests(self.root)
        run_cli("--json", "--strict", "--report-mentions", str(self.root))
        run_cli(str(self.root))
        self.assertEqual(digests(self.root), before)


# Brief keys the card route refuses, plus `draft`, which is also not a card key.
NEARBY_DISPATCH_KEYS = frozenset(audit.INLINE_BRIEF_KEYS) | {"draft"}
# Known non-dispatch brace shapes that can sit near a runners route mention.
KNOWN_NON_DISPATCH_SHAPES = frozenset(
    {
        frozenset({"method", "path", "body"}),
        frozenset({"repo", "path"}),
        frozenset({"repo", "path", "ref"}),
        frozenset({"repo", "q"}),
        frozenset({"repo", "state"}),
        frozenset({"type", "reason", "ticket", "params"}),
        frozenset({"reason"}),
    }
)
# plan-document kept a fenced body 32 lines after the route; 10 lines missed it.
NEARBY_ROUTE_WINDOW = 80
PACK_SCAN_SUFFIXES = audit.SCAN_SUFFIXES


def _shape_keys(body: str, *, is_balanced: bool) -> tuple[str, ...]:
    keys, _, _, _ = audit._parse_keys(body, is_balanced=is_balanced)
    return keys


def nearby_dispatch_bodies(text: str) -> list[tuple[int, tuple[str, ...], str]]:
    """Brace or fenced JSON bodies within 80 lines of a POST …/runners route.

    The forward-reading auditor looks only after the route, so a body written
    above `POST /api/runners` is invisible to it. A 10-line window also missed
    a body more than 10 lines after a bare route mention.
    """
    lines = text.splitlines()
    hits: list[tuple[int, tuple[str, ...], str]] = []
    for index, line in enumerate(lines):
        if not audit.DISPATCH_ROUTE_RE.search(line):
            continue
        start = max(0, index - NEARBY_ROUTE_WINDOW)
        stop = min(len(lines), index + NEARBY_ROUTE_WINDOW + 1)
        window = "\n".join(lines[start:stop])
        for _, _, body, is_balanced in audit._brace_groups(window, 0, len(window)):
            keys = _shape_keys(body, is_balanced=is_balanced)
            keyset = frozenset(keys)
            if not keyset or keyset <= frozenset(audit.CARD_KEYS):
                continue
            if keyset in KNOWN_NON_DISPATCH_SHAPES:
                continue
            refused = tuple(key for key in keys if key in NEARBY_DISPATCH_KEYS)
            if refused:
                hits.append((index + 1, refused, body))
    return hits


def scan_pack_nearby_bodies(
    pack_roots: list[Path],
) -> list[tuple[str, int, tuple[str, ...]]]:
    findings: list[tuple[str, int, tuple[str, ...]]] = []
    for root in pack_roots:
        for path in sorted(root.rglob("*")):
            if not path.is_file() or path.suffix.lower() not in PACK_SCAN_SUFFIXES:
                continue
            text = path.read_text(encoding="utf-8")
            rel = path.resolve().relative_to(REPO_ROOT).as_posix()
            for line, keys, _ in nearby_dispatch_bodies(text):
                findings.append((rel, line, keys))
    return findings


class BodyBeforeRouteTest(unittest.TestCase):
    def test_detector_flags_a_json_body_written_before_the_route(self) -> None:
        text = (
            "Brief ONE runner:\n"
            "```json\n"
            '{"repo": "<docs repo>", "title": "wiki", "body": "pages", '
            '"reason": "wiki", "ticket": "wiki-2026-12-29", "review": true, '
            '"draft": true, "task": {"kind": "edit", "ops": []}}\n'
            "```\n"
            "`control_api_request POST /api/runners <that body>`\n"
        )
        hits = nearby_dispatch_bodies(text)
        self.assertTrue(hits)
        keys = set(hits[0][1])
        self.assertLessEqual({"repo", "title", "body", "task", "draft"}, keys)

    def test_tool_signature_and_repo_tree_args_are_not_dispatch_bodies(self) -> None:
        text = (
            "Every call goes through `control_api_request {method, path, body?}`.\n"
            "Read `repo_tree {repo: agent-packs, path: departments/demo}`.\n"
            "`repo_search {repo, q}` locates a file, then `repo_read {repo, path, ref?}`.\n"
            'Then `control_api_request POST /api/runners {"cardId": "<id>"}`.\n'
        )
        self.assertEqual(nearby_dispatch_bodies(text), [])

    def test_detector_flags_a_body_more_than_ten_lines_after_the_route(self) -> None:
        gap = "\n".join(f"note {n}" for n in range(32))
        text = (
            "`control_api_request POST /api/runners`\n"
            f"{gap}\n"
            "```json\n"
            '{"repo": "<platform repo>", "title": "docs(plan): topic", '
            '"review": true, "task": {"kind": "edit", "ops": []}}\n'
            "```\n"
        )
        hits = nearby_dispatch_bodies(text)
        self.assertTrue(hits)
        self.assertLessEqual({"repo", "title", "review", "task"}, set(hits[0][1]))

    def test_card_body_with_owns_is_not_exempt(self) -> None:
        text = 'POST /api/runners {"cardId": "<id>", "owns": ["wiki/**"]}\n'
        hits = nearby_dispatch_bodies(text)
        self.assertTrue(hits)
        self.assertIn("owns", hits[0][1])

    def test_hub_packs_have_no_brief_keys_within_lookahead_of_a_runners_route(
        self,
    ) -> None:
        packs = [REPO_ROOT / path for path in audit.DEFAULT_PATHS]
        findings = scan_pack_nearby_bodies(packs)
        self.assertEqual(findings, [])


class RepositorySnapshotTest(unittest.TestCase):
    def test_hub_packs_have_no_flagged_dispatch_examples(self) -> None:
        packs = [REPO_ROOT / path for path in audit.DEFAULT_PATHS]
        before = {pack: digests(pack) for pack in packs}
        findings = audit.audit_paths(packs)
        self.assertEqual({pack: digests(pack) for pack in packs}, before)
        snapshot = sorted(
            (Path(item.path).relative_to(REPO_ROOT).as_posix(), item.verdict)
            for item in findings
            if item.verdict in audit.FLAGGED_VERDICTS
        )
        self.assertEqual(snapshot, [])

    def test_fixture_marker_lists_are_not_read_as_a_body(self) -> None:
        findings = audit.audit_paths(
            [REPO_ROOT / "packs" / "spoke-base" / "fixtures"], report_mentions=True
        )
        self.assertTrue(findings)
        self.assertFalse(
            [item for item in findings if item.verdict in audit.FLAGGED_VERDICTS]
        )
        self.assertFalse([item for item in findings if "## BRIEF" in item.excerpt])


class UnbalancedAndUnknownBodyTest(TempDirCase):
    def test_unbalanced_bodies_are_flagged_and_fail_strict(self) -> None:
        cases = (
            'POST /api/runners {"cardId":"<id>"',
            'POST /api/runners -d \'{"cardId":"<id>"\'',
            "POST /api/runners {",
            'POST /api/runners\n{\n  "cardId": "<id>"',
            'POST /api/runners {\n  "cardId": "<id>",\n\n\n\n  "tier": "deep"\n}',
            r'x: "POST /api/runners {\"cardId\": \"<id>\""',
        )
        for text in cases:
            with self.subTest(text=text):
                self.assertEqual(classify(text), [("operator", "unbalanced-body", ())])
        self.assertEqual(
            classify(
                'POST /api/tenants/<slug>/runners {"pullRequest": false, '
                '"branch": "site-preview/demo"'
            ),
            [("tenant", "unbalanced-body", ())],
        )
        self.assertEqual(
            classify('POST /api/runners {"evil": 1'),
            [("operator", "unbalanced-body", ("evil",))],
        )
        ((_, unclosed_verdict, _),) = classify('POST /api/runners {"cardId": "<id>}')
        self.assertIn(unclosed_verdict, ("invalid-card-ref", "unbalanced-body"))
        self.assertEqual(
            classify('POST /api/runners {\n\n  "cardId": "<id>"\n\n}'),
            [("operator", "card-only", ())],
        )

        path = self.write("unbalanced.md", 'POST /api/runners {"cardId":"<id>"\n')
        code, output = run_cli(str(path))
        self.assertEqual(code, 0)
        self.assertIn("unbalanced-body", output)
        self.assertEqual(run_cli("--strict", str(path))[0], 1)

    def test_unknown_key_dispatch_bodies_are_flagged(self) -> None:
        cases = (
            ('POST /api/runners {"evil":1}', "operator", ("evil",)),
            ("POST /api/runners {evil: 1}", "operator", ("evil",)),
            ("POST /api/runners -d '{\"evil\": 1}'", "operator", ("evil",)),
            (
                'POST /api/runners -H "Authorization: Bearer SECRET_VAL" '
                "-d '{\"evil\": 1}'",
                "operator",
                ("evil",),
            ),
            ("POST /api/runners --json '{\"evil\": 1}'", "operator", ("evil",)),
            ('POST /api/runners\n{"evil": 1}\n', "operator", ("evil",)),
            ('`POST /api/runners` with `{"evil": 1}`', "operator", ("evil",)),
            (r'x: "POST /api/runners {\"evil\": 1}"', "operator", ("evil",)),
            ('runners_create({"evil": 1})', "runners_create", ("evil",)),
            (
                'runners_create with arguments {"evil": 1}',
                "runners_create",
                ("evil",),
            ),
            ('POST /api/runners sending {"evil": 1}', "operator", ("evil",)),
            ("POST /api/runners <<< '{\"evil\": 1}'", "operator", ("evil",)),
            (
                "POST /api/runners -d @- <<'EOF'\n{\"evil\": 1}\nEOF",
                "operator",
                ("evil",),
            ),
            ('POST /api/runners -body={"evil": 1}', "operator", ("evil",)),
            ('POST /api/runners for {"evil": 1}', "operator", ("evil",)),
            (
                '{"tool": "runners_create", "arguments": {"evil": 1}}',
                "runners_create",
                ("evil",),
            ),
            (
                '{"request": "POST /api/runners", "body": {"evil": 1}}',
                "operator",
                ("evil",),
            ),
            (
                '{"name": "runners_create", "parameters": {"evil": 1}}',
                "runners_create",
                ("evil",),
            ),
            (
                'POST /api/runners returns 201. Body: {"evil": 1}',
                "operator",
                ("evil",),
            ),
            ("POST /api/runners {evil}", "operator", ("evil",)),
            ("POST /api/runners -d '{project}'", "operator", ("project",)),
            ('POST /api/runners -H "a: b {"evil": 1}', "operator", ("evil",)),
            (
                '{"name": "POST /api/runners", "body": {"description": "x", "items": 1}}',
                "operator",
                ("description", "items"),
            ),
        )
        for text, route, extras in cases:
            with self.subTest(text=text):
                self.assertEqual(classify(text), [(route, "non-card-body", extras)])

        path = self.write("evil.md", 'POST /api/runners {"evil":1}\n')
        code, output = run_cli(str(path))
        self.assertEqual(code, 0)
        self.assertIn("non-card-body", output)
        self.assertEqual(run_cli("--strict", str(path))[0], 1)

        dash_body = self.write("dash_body.md", 'POST /api/runners -body={"evil": 1}\n')
        for out in (run_cli(str(dash_body))[1], run_cli("--json", str(dash_body))[1]):
            self.assertIn("-body=", out)
            self.assertNotIn("<redacted>", out)

    def test_multiline_curl_fence_blank_yaml_and_quoted_urls(self) -> None:
        cases = (
            (
                "curl -X POST https://hub.example.com/api/runners \\\n"
                '  -H "Content-Type: application/json" \\\n'
                '  -d \'{"repo": "a/b", "task": "x"}\'\n',
                "operator",
                "obsolete-inline",
                ("repo", "task"),
                1,
            ),
            (
                "curl -X POST https://hub.example.com/api/runners \\\n"
                '  -H "X-Meta: {\\"a\\": 1}" \\\n'
                "  -d '{\"evil\": 1}'\n",
                "operator",
                "non-card-body",
                ("evil",),
                1,
            ),
            (
                "curl -X POST https://hub.example.com/api/runners \\\n"
                "  -d '{\n"
                '    "cardId": "<id>"\n'
                "  }'\n",
                "operator",
                "card-only",
                (),
                0,
            ),
            (
                'POST /api/runners\n\n```json\n{"evil": 1}\n```\n',
                "operator",
                "non-card-body",
                ("evil",),
                1,
            ),
            (
                'POST /api/runners\nbody:\n  {"evil": 1}\n',
                "operator",
                "non-card-body",
                ("evil",),
                1,
            ),
            (
                'POST "$HUB/api/tenants/$SLUG/runners" {"cardId": "<id>"}\n',
                "tenant",
                "card-only",
                (),
                0,
            ),
            (
                "```sh\nPOST /api/runners\n```\n{repo, title}\n",
                "operator",
                "no-body",
                (),
                0,
            ),
        )
        for text, route, verdict, extras, exit_code in cases:
            with self.subTest(text=text):
                self.assertEqual(classify(text), [(route, verdict, extras)])
                path = self.write("multiline.md", text)
                self.assertEqual(run_cli("--strict", str(path))[0], exit_code)

    def test_prose_schema_header_and_response_braces_stay_no_body(self) -> None:
        for text, expected_route in (
            (
                '{"name": "runners_create", "parameters": {"type": "object"}}',
                "runners_create",
            ),
            ('POST /api/runners returns {"id": "run_1"}', "operator"),
            ('POST /api/runners -> {"id": "run_1"}', "operator"),
            ('POST /api/runners responds with {"id": "run_1"}', "operator"),
            (
                "responses: { '201': { description: '{ref, sha, push: POST /api/runners}' }, "
                "'403': { description: no scope } }",
                "operator",
            ),
            ("POST /api/runners for {project}", "operator"),
        ):
            with self.subTest(text=text):
                ((route, verdict, _),) = classify(text)
                self.assertEqual((route, verdict), (expected_route, "no-body"))
        self.assertEqual(
            classify(
                'POST /api/runners -H "X-Meta: {\\"a\\": 1}" -d \'{"cardId": "<id>"}\''
            ),
            [("operator", "card-only", ())],
        )
        self.assertEqual(
            classify("POST /api/runners -H 'X-Meta: {\"a\": 1}' -d '{\"evil\": 1}'"),
            [("operator", "non-card-body", ("evil",))],
        )

    def test_doubled_backslash_and_trailing_garbage_are_invalid_card_refs(self) -> None:
        for body in (
            r'{"cardId": "12ab"\\n}',
            '{"cardId": "12ab" junk}',
            "{\"cardId\": '42' '43'}",
            "{cardId: 42 43}",
            "{cardId: <id> junk}",
        ):
            with self.subTest(body=body):
                self.assertEqual(
                    classify(f"POST /api/runners {body}"),
                    [("operator", "invalid-card-ref", ())],
                )


class ExcerptRedactionTest(TempDirCase):
    def _assert_redacted(
        self, text: str, secrets: tuple[str, ...], *, mentions: bool = False
    ) -> tuple[str, str]:
        path = self.write("redact.md", text + "\n")
        extra = ("--report-mentions",) if mentions else ()
        _, text_out = run_cli(*extra, str(path))
        _, json_out = run_cli("--json", *extra, str(path))
        for secret in secrets:
            self.assertNotIn(secret, text_out, f"leaked in text: {text_out}")
            self.assertNotIn(secret, json_out, f"leaked in json: {json_out}")
        self.assertIn("<redacted>", text_out)
        self.assertIn("<redacted>", json_out)
        return text_out, json_out

    def test_headers_and_curl_auth_are_redacted(self) -> None:
        text = 'POST /api/runners -H "Authorization: Bearer SECRET_VAL" -d \'{"cardId":"<id>"}\''
        text_out, json_out = self._assert_redacted(text, ("SECRET_VAL",), mentions=True)
        self.assertIn("Authorization: Bearer <redacted>", text_out)
        self.assertIn("Authorization: Bearer <redacted>", json_out)

        cases = (
            (
                "POST /api/runners -H 'Authorization: Bearer SECRET_SQ' -d '{\"cardId\":\"<id>\"}'",
                ("SECRET_SQ",),
            ),
            (
                r'x: "POST /api/runners -H \"Authorization: Bearer SECRET_ESC\" -d \'{\"cardId\":\"<id>\"}\'"',
                ("SECRET_ESC",),
            ),
            (
                'POST /api/runners -H "X-API-Key: SECRET_KEY" -d \'{"cardId":"<id>"}\'',
                ("SECRET_KEY",),
            ),
            (
                'POST /api/runners -H "Cookie: session=SECRET_COOKIE" -d \'{"cardId":"<id>"}\'',
                ("SECRET_COOKIE",),
            ),
            (
                'POST /api/runners -u alice:SECRET_PASS -d \'{"cardId":"<id>"}\'',
                ("SECRET_PASS",),
            ),
            (
                'POST /api/runners --proxy-user=a:SECRET_PROXY -d \'{"cardId":"<id>"}\'',
                ("SECRET_PROXY",),
            ),
            (
                'POST /api/runners -b "session=SECRET_COOKIE_B" -d \'{"cardId":"<id>"}\'',
                ("SECRET_COOKIE_B",),
            ),
            (
                'POST /api/runners --cookie=sid=SECRET_SID -d \'{"cardId":"<id>"}\'',
                ("SECRET_SID",),
            ),
            (
                'POST /api/runners Authorization: Custom SECRET_CUSTOM {"cardId":"<id>"}',
                ("Custom", "SECRET_CUSTOM"),
            ),
            (
                'POST /api/runners -H "Authorization: Bearer SECRET_UNCLOSED',
                ("SECRET_UNCLOSED",),
            ),
        )
        for line, secrets in cases:
            with self.subTest(line=line):
                self._assert_redacted(line, secrets, mentions=True)

        custom_path = self.write(
            "hdr.md",
            'POST /api/runners Authorization: Custom SECRET_VAL {"cardId": "<id>"}\n',
        )
        _, custom_out = run_cli("--report-mentions", str(custom_path))
        self.assertIn('Authorization: <redacted> {"cardId": "<id>"}', custom_out)

    def test_body_fields_query_params_and_tokens_are_redacted(self) -> None:
        text = (
            'POST /api/runners {"cardId": "<id>", "token": "SECRET_TOK", '
            '"password": "SECRET_PW"}'
        )
        _, json_out = self._assert_redacted(text, ("SECRET_TOK", "SECRET_PW"))
        self.assertEqual(
            json.loads(json_out)["findings"][0]["extra_keys"], ["token", "password"]
        )

        gh_tok = "ghp_" + "a" * 24
        jwt_tok = ".".join(
            (
                base64.urlsafe_b64encode(b'{"alg":"HS256"}')
                .decode("ascii")
                .rstrip("="),
                base64.urlsafe_b64encode(b'{"sub":"1234567890"}')
                .decode("ascii")
                .rstrip("="),
                "a" * 24,
            )
        )
        userinfo_sample = "user:SEKRET_USERINFO" + chr(64) + "host-marker"
        cases = (
            (
                'POST /api/runners {"api_key": "SECRET_API", "client_secret": "SECRET_CS"}',
                ("SECRET_API", "SECRET_CS"),
            ),
            (
                "POST /api/runners {token: SECRET_LOOSE, password: 'SECRET_SQ'}",
                ("SECRET_LOOSE", "SECRET_SQ"),
            ),
            (
                'POST /api/runners {"auth": {"token": "SECRET_NESTED"}}',
                ("SECRET_NESTED",),
            ),
            (
                'POST /api/runners {"tokens": ["a", ["b", "SECRET_DEEP_ARR"]]}',
                ("SECRET_DEEP_ARR",),
            ),
            (
                'POST /api/runners {"password": {"value": "SECRET_UNCLOSED_OBJ',
                ("SECRET_UNCLOSED_OBJ",),
            ),
            (
                'POST /api/runners {"apikey":"SEKRET1","AccountKey":"SEKRET2"}',
                ("SEKRET1", "SEKRET2"),
            ),
            (
                'POST /api/runners?token=SECRET_QS&code=SECRET_CODE {"cardId": "<id>"}',
                ("SECRET_QS", "SECRET_CODE"),
            ),
            (
                f'POST /api/runners -H "X-Custom: {gh_tok}" -d \'{{"cardId": "<id>"}}\'',
                (gh_tok,),
            ),
            (
                f'POST /api/runners -H "X-Custom: {jwt_tok}" -d \'{{"cardId": "<id>"}}\'',
                (jwt_tok,),
            ),
            (
                f'POST /api/runners "{userinfo_sample}"',
                ("SEKRET_USERINFO", "host-marker"),
            ),
        )
        for line, secrets in cases:
            with self.subTest(line=line):
                self._assert_redacted(line, secrets, mentions=True)

        bad_key = 'POST /api/runners {"cardId": "<id>", "Bearer SECRET_KEY_VAL": 1}'
        _, bad_key_json = self._assert_redacted(bad_key, ("SECRET_KEY_VAL",))
        self.assertNotIn(
            "SECRET_KEY_VAL",
            json.dumps(json.loads(bad_key_json)["findings"][0]["extra_keys"]),
        )

    def test_cli_credential_flags_and_benign_prose(self) -> None:
        for line, secrets in (
            (
                'POST /api/runners --token SEKRET1 -d \'{"cardId":"<id>"}\'',
                ("SEKRET1",),
            ),
            (
                'POST /api/runners --cert "c.pem:SEKRET1" -d \'{"cardId":"<id>"}\'',
                ("SEKRET1",),
            ),
            (
                'POST /api/runners -sSu u:SEKRET1 -d \'{"cardId":"<id>"}\'',
                ("SEKRET1",),
            ),
            (
                "curl --token SEKRET1 -X POST https://hub.example.com/api/runners \\\n"
                "  -d '{\"evil\": 1}'",
                ("SEKRET1",),
            ),
        ):
            with self.subTest(line=line):
                text_out, _ = self._assert_redacted(line, secrets, mentions=True)
                if "--cert " in line:
                    self.assertIn("c.pem:<redacted>", text_out)

        mailto_sample = "mail" + "to:userinfo-marker" + chr(64) + "host-marker"
        benign = self.write(
            "benign.md",
            "token on the first line -> POST /api/runners\n"
            'POST /api/runners {"author": "alice", "design": "v1", "bypass": false, '
            '"keyboard": "us", "keyword": "alpha", "email": "userinfo-marker"}\n'
            "curl --user-agent curl/8.0 --cert c.pem -sS -X POST "
            "https://hub.example.com/api/runners \\\n"
            '  -d \'{"cardId": "<id>"}\'\n'
            f"POST /api/runners {mailto_sample}\n",
        )
        _, benign_out = run_cli("--report-mentions", str(benign))
        for expected in (
            "token on the first line -> POST /api/runners",
            '"author": "alice"',
            '"bypass": false',
            "--user-agent curl/8.0",
            "--cert c.pem",
            mailto_sample,
        ):
            self.assertIn(expected, benign_out)
        self.assertNotIn("<redacted>", benign_out)


class ContinuationEdgeCaseTest(TempDirCase):
    def test_continuation_body_mentioning_route_is_not_dropped(self) -> None:
        cases = (
            (
                'POST /api/runners\n{"repo": "a/b", "task": "curl -X POST \\"$HUB/api/runners\\""}\n',
                "operator",
                "obsolete-inline",
                ("repo", "task"),
            ),
            (
                'POST /api/runners\n{"repo": "a/b", "task": "then call runners_create"}\n',
                "operator",
                "obsolete-inline",
                ("repo", "task"),
            ),
            (
                "curl -X POST https://hub.example.com/api/runners \\\n"
                '  -d \'{"evil": "runners_create"}\'\n',
                "operator",
                "non-card-body",
                ("evil",),
            ),
        )
        for text, route, verdict, extras in cases:
            with self.subTest(text=text):
                findings = audit_text(text)
                first = findings[0]
                self.assertEqual(
                    (first.line, first.route, first.verdict, first.extra_keys),
                    (1, route, verdict, extras),
                )
                for trailing in findings[1:]:
                    self.assertEqual(trailing.verdict, "no-body")

        self.assertEqual(
            classify('POST /api/runners\nPOST /api/hub/runners {"cardId": "<id>"}\n'),
            [("operator", "no-body", ()), ("hub", "card-only", ())],
        )

    def test_prose_leadins_http_yaml_calls_and_commented_fences_continue(self) -> None:
        cases = (
            (
                'Send `POST /api/runners` with this body:\n```json\n{"evil": 1}\n```\n',
                "operator",
                "non-card-body",
                ("evil",),
            ),
            (
                'POST /api/runners HTTP/1.1\nContent-Type: application/json\n\n{"evil": 1}\n',
                "operator",
                "non-card-body",
                ("evil",),
            ),
            (
                'request: POST /api/runners\nheaders: {a: b}\nbody: {"evil": 1}\n',
                "operator",
                "non-card-body",
                ("evil",),
            ),
            (
                'request: POST /api/runners\nbody:\n  repo: "a/b"\n  task: "x"\n',
                "operator",
                "obsolete-inline",
                ("repo", "task"),
            ),
            (
                'request: POST /api/runners\nbody:\n  cardId: "42"\n',
                "operator",
                "card-only",
                (),
            ),
            (
                'runners_create(\n  "hub",\n  {"evil": 1}\n)\n',
                "runners_create",
                "non-card-body",
                ("evil",),
            ),
            (
                'POST /api/runners\n```json\n// comment\n{"evil": 1}\n```\n',
                "operator",
                "non-card-body",
                ("evil",),
            ),
        )
        for text, route, verdict, extras in cases:
            with self.subTest(text=text):
                self.assertEqual(classify(text), [(route, verdict, extras)])

    def test_unrelated_prose_and_openapi_responses_stay_no_body(self) -> None:
        self.assertEqual(
            classify(
                "We dispatch using POST /api/runners.\n\n"
                "Unrelated paragraph:\n\n"
                '```json\n{"evil": 1}\n```\n'
            ),
            [("operator", "no-body", ())],
        )
        self.assertEqual(
            classify(
                "      description: Does not push file contents. Push stays on POST /api/runners.\n"
                "      requestBody: { required: true, content: { application/json: { schema: { type: object } } } }\n"
                "      responses: { '201': { description: '{ref, sha, push: POST /api/runners}' } }\n"
            ),
            [("operator", "no-body", ()), ("operator", "no-body", ())],
        )
        openapi_path = REPO_ROOT / "services" / "control-api" / "openapi.yaml"
        mentions = audit.audit_paths([openapi_path], report_mentions=True)
        for line_no in (5265, 5267):
            line_mentions = [item for item in mentions if item.line == line_no]
            self.assertTrue(line_mentions)
            self.assertEqual({item.verdict for item in line_mentions}, {"no-body"})

    def test_doc_yaml_generic_keys_are_never_exempted(self) -> None:
        cases = (
            (
                'description: call runners_create\nbody: {"content": {"repo": "a/b", "task": "x"}}\n',
                [("runners_create", "non-card-body", ("content",))],
            ),
            (
                'description: call runners_create\nbody: {"schema": {"task": "x"}}\n',
                [("runners_create", "non-card-body", ("schema",))],
            ),
            (
                'description: call runners_create\ninput: {"type": "object", "properties": {"task": {"type": "string"}}}\n',
                [("runners_create", "non-card-body", ("type", "properties"))],
            ),
            (
                'notes: use runners_create\nargs: {"task": "x"}\n',
                [("runners_create", "obsolete-inline", ("task",))],
            ),
            (
                "description: call runners_create\nrequestBody: { required: true, content: {\n",
                [("runners_create", "unbalanced-body", ("required", "content"))],
            ),
        )
        for text, expected in cases:
            with self.subTest(text=text):
                self.assertEqual(classify(text), expected)

        mixed = (
            'request: POST /api/runners\nnote: see runners_create\nbody: {"evil": 1}\n'
        )
        self.assertEqual(
            classify(mixed),
            [
                ("operator", "no-body", ()),
                ("runners_create", "non-card-body", ("evil",)),
            ],
        )
        path = self.write("doc_yaml_note.yaml", mixed)
        self.assertEqual(run_cli("--strict", str(path))[0], 1)

    def test_doc_yaml_openapi_and_schema_keys_stay_no_body(self) -> None:
        cases = (
            (
                "description: Wrapper for runners_create\n"
                "parameters:\n"
                "  type: object\n"
                "  title: Args\n"
                "  properties:\n"
                "    task:\n"
                "      type: string\n",
                [("runners_create", "no-body", ())],
            ),
            (
                '"description": "Wrapper for runners_create",\n'
                '"parameters": {"type": "object", "title": "Args", "properties": {"task": {"type": "string"}}}\n',
                [("runners_create", "no-body", ())],
            ),
            (
                "description: Push via POST /api/runners.\n"
                "requestBody:\n"
                "  required: true\n"
                "  x-codegen: true\n"
                "  content:\n"
                "    application/json:\n"
                "      schema:\n"
                "        type: object\n",
                [("operator", "no-body", ())],
            ),
            (
                "description: Push via POST /api/runners.\n"
                "parameters:\n"
                "  - { name: id, in: path }\n",
                [("operator", "no-body", ())],
            ),
            (
                "description: call runners_create\nrequestBody:\n  { required: true, content: {\n",
                [("runners_create", "unbalanced-body", ("required", "content"))],
            ),
        )
        for text, expected in cases:
            with self.subTest(text=text):
                self.assertEqual(classify(text), expected)


if __name__ == "__main__":
    unittest.main()
