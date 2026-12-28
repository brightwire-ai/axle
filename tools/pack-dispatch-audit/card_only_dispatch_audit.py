#!/usr/bin/env python3
"""Read-only audit of runner dispatch examples in pack text.

A runner dispatch carries a card reference and nothing else: ``card`` and/or
``cardId``. The control API refuses any other key. The one cardless dispatch is
the spoke site preview push, and only on the tenant route.

This tool scans pack Markdown, YAML fixtures and plugin manifests, finds every
runner dispatch route mention, reads the brace shape that follows it, and
reports the shapes that are not card-only. It never writes to a scanned file
and it opens no network connection.

Usage:
    python3 tools/pack-dispatch-audit/card_only_dispatch_audit.py \
        [--json] [--strict] [--report-mentions] PATH...
"""

from __future__ import annotations

import argparse
import bisect
import json
import re
import sys
from collections.abc import Iterable, Sequence
from dataclasses import asdict, dataclass, replace
from pathlib import Path

# Mirrors CARD_DISPATCH_BRIEF_KEYS in services/control-api/src/card-dispatch.js.
INLINE_BRIEF_KEYS = (
    "repo",
    "title",
    "body",
    "reason",
    "task",
    "budget_usd",
    "timeout_seconds",
    "tier",
    "owns",
    "base",
    "branch",
    "review",
    "pull",
    "pullRequest",
    "ticket",
)
CARD_KEYS = ("card", "cardId")
# Mirrors SitePreviewPush properties in services/control-api/openapi.yaml.
PREVIEW_ALLOWED_KEYS = frozenset(
    {
        "repo",
        "title",
        "body",
        "base",
        "branch",
        "reason",
        "pullRequest",
        "review",
        "owns",
        "task",
    }
)

SCAN_SUFFIXES = (".md", ".yaml", ".yml", ".json", ".json5")
DEFAULT_PATHS = ("packs/hub", "packs/hub-customer")
FLAGGED_VERDICTS = (
    "obsolete-inline",
    "card-with-extras",
    "preview-on-wrong-route",
    "invalid-card-ref",
    "unbalanced-body",
    "malformed-body",
    "non-card-body",
    "unreadable",
)
EXCERPT_MAX = 160
KEY_LABEL_MAX = 40
SHAPE_MAX_LINES = 5
_REDACT_INPUT_MAX = 2048
PREVIEW_BRANCH_PREFIX = "site-preview/"

# POST on the operator, hub or tenant runners collection, or the runners_create
# tool. The trailing lookahead refuses a sub-path such as /api/runners/<id>/ready.
# Both names stand on a word boundary; runners_create may also follow the "__"
# of a server-prefixed tool name.
DISPATCH_ROUTE_RE = re.compile(
    r"""
    (?<![A-Za-z0-9_])POST(?:\\?["'`])?[\s`]+(?:\\?["'`])?[^\s`'"]*?/api/
    (?:
        (?P<hub>hub/)
      | tenants/(?P<slug><[^>\s]+>|\{[^}\s]+\}|\$\{?[A-Za-z_][A-Za-z0-9_]*\}?|[A-Za-z0-9][A-Za-z0-9._-]*)/
    )?
    runners(?![A-Za-z0-9_/%~+@=-]|\.[A-Za-z0-9_./~%-]|:[A-Za-z0-9_/-])
    |
    (?:(?<![A-Za-z0-9_])|(?<=__))(?P<tool>runners_create)(?![A-Za-z0-9_])
    """,
    re.VERBOSE,
)

_HOST_RE = re.compile(
    r"(?<![A-Za-z0-9+.-])([A-Za-z][A-Za-z0-9+.-]*)://[^\s/\"'`<>)\]},|]+"
)
_SCHEMELESS_USERINFO_RE = re.compile(
    r"(?<![^\s\"'`(\[=,;/\\])(?!mailto:)"
    r"[^\s\"'`<>()\[\]{},;:@\\]+:[^\s\"'`<>()\[\]{},;@\\]+@"
    r"[A-Za-z0-9][A-Za-z0-9._-]*(?::\d{1,5})?"
)
_CREDENTIAL_HEADER_NAMES = (
    r"(?:Proxy-)?Authorization"
    r"|X-[A-Za-z0-9-]{0,48}(?:Token|Key|Secret|Auth|Signature|Credential|Cookie)[A-Za-z0-9-]{0,48}"
    r"|[A-Za-z0-9-]{1,48}Keys?|Access-?Token|Auth-?Token|(?:Set-)?Cookie"
)
_AUTH_SCHEMES = r"(?:Bearer|Basic|Token|ApiKey|Api-Key|Digest|OAuth)"
_SENSITIVE_LONG_STEMS = (
    r"password|passwd|passphrase|passcode|pwd|token|secret|"
    r"oauth|credentials?|authorization|authz|authn|"
    r"bearer|cookie|session|jwt|signature|totp|hotp"
)
_SENSITIVE_SHORT_STEMS = r"keys?|auth|pass(?:es)?|sigs?|creds?|pat|pin|otp|pw|psk"
_SENSITIVE_CAMEL_STEMS = r"Keys?|Auth|Pass(?:es)?|Sigs?|Creds?|Pat|Pin|Otp|Pw|Psk"
_SENSITIVE_CI_STEMS = (
    rf"[A-Za-z0-9_-]{{0,48}}(?:{_SENSITIVE_LONG_STEMS})[A-Za-z0-9_-]{{0,48}}"
    rf"|[A-Za-z0-9_-]{{0,48}}keys?(?:[_-][A-Za-z0-9_-]{{0,48}})?"
    rf"|(?:[A-Za-z0-9_-]{{0,48}}[_-])?(?:{_SENSITIVE_SHORT_STEMS})(?:[_-][A-Za-z0-9_-]{{0,48}})?"
)
_CLI_CRED_LONG_NAME = rf"(?:{_SENSITIVE_CI_STEMS}|(?:[A-Za-z0-9_-]{{0,48}}[_-])?user)"
_CLI_VALUE_ATOM = (
    r'(?:\\"(?:[^"\\]|\\(?!"))*(?:\\"|$)'
    r'|(?<!\\)"(?:[^"\\]|\\.)*(?:"|$)'
    r"|(?<!\\)'(?:[^'\\]|\\.)*(?:'|$)"
    r"|[^\s\"'`]+)"
)
_CLI_CRED_FLAG_RE = re.compile(
    rf"(?<![^\s`])(?P<prefix>(?:"
    rf"(?i:--{_CLI_CRED_LONG_NAME})(?:\s*=\s*|\s+)"
    rf"|-[A-Za-z]{{0,12}}?[uU](?:\s*=\s*|\s+|(?=(?:\\?[\"']|[^\s\"'`:=]*:)))"
    rf"|-b(?:\s*=\s*|\s+|(?=(?:\\?[\"']|(?!ody=)[^\s\"'`=]+=(?![{{\[]))))"
    rf")){_CLI_VALUE_ATOM}"
)
_CLI_CERT_PASS_RE = re.compile(
    r"(?<![^\s`])(?P<prefix>(?:"
    r"(?i:--(?:[A-Za-z0-9_-]{0,32}-)?cert)(?:\s*=\s*|\s+)"
    r"|-[A-Za-z]{0,12}?E(?:\s*=\s*|\s+|(?=(?:\\?[\"']|[^\s\"'`:=]+:)))"
    r"))"
    r"(?:"
    r'(?P<eq>\\")(?P<epath>[^"\\:]+:)(?:[^"\\]|\\(?!"))*(?P<eclose>\\"|$)'
    r'|(?P<dq>(?<!\\)")(?P<dpath>[^"\\:]+:)(?:[^"\\]|\\.)*(?P<dclose>"|$)'
    r"|(?P<sq>(?<!\\)')(?P<spath>[^'\\:]+:)(?:[^'\\]|\\.)*(?P<sclose>'|$)"
    r"|(?P<upath>[^\s\"'`:]+:)[^\s\"'`]+"
    r")"
)
_QUERY_CODE_RE = re.compile(
    r"(?P<prefix>[?&]code=)(?!<redacted>)[^\s\"'`,}\])&;]+",
    re.IGNORECASE,
)
_QUOTED_HEADER_ESCAPED_RE = re.compile(
    rf'(?P<open>\\")(?P<header>(?:{_CREDENTIAL_HEADER_NAMES})\s*:\s*)'
    rf'(?P<scheme>{_AUTH_SCHEMES}\s+)?(?:[^"\\]|\\(?!"))*(?P<close>\\"|$)',
    re.IGNORECASE,
)
_QUOTED_HEADER_DOUBLE_RE = re.compile(
    rf'(?P<open>(?<!\\)")(?P<header>(?:{_CREDENTIAL_HEADER_NAMES})\s*:\s*)'
    rf'(?P<scheme>{_AUTH_SCHEMES}\s+)?(?:[^"\\]|\\.)*(?P<close>"|$)',
    re.IGNORECASE,
)
_QUOTED_HEADER_SINGLE_RE = re.compile(
    rf"(?P<open>(?<!\\)')(?P<header>(?:{_CREDENTIAL_HEADER_NAMES})\s*:\s*)"
    rf"(?P<scheme>{_AUTH_SCHEMES}\s+)?(?:[^'\\]|\\.)*(?P<close>'|$)",
    re.IGNORECASE,
)
_UNQUOTED_HEADER_RE = re.compile(
    rf"(?<![A-Za-z0-9_-])(?P<header>(?:{_CREDENTIAL_HEADER_NAMES})\s*:\s*)"
    rf"(?P<scheme>{_AUTH_SCHEMES}\s+)?"
    rf"(?!<redacted>|{_AUTH_SCHEMES}\s+<redacted>)"
    r"[^\s\"'`,}\]){\[]+"
    r"(?:\s+(?!-[A-Za-z-]|(?:POST|GET|PUT|PATCH|DELETE)\b|runners_create\b)[^\s\"'`,}\]){\[]+)*",
    re.IGNORECASE,
)
_BEARER_RE = re.compile(
    r"(?<![A-Za-z0-9_-])(?P<scheme>Bearer\s+)(?!<redacted>)[^\s\"'`,}\])]+",
    re.IGNORECASE,
)
_SENSITIVE_NAME_BODY = (
    rf"(?i:{_SENSITIVE_CI_STEMS}"
    rf"|(?-i:[A-Za-z0-9_-]{{0,47}}[a-z0-9_-](?:{_SENSITIVE_CAMEL_STEMS})(?:[A-Z0-9_-][A-Za-z0-9_-]{{0,48}})?)"
    rf"|(?-i:(?:{_SENSITIVE_SHORT_STEMS}|{_SENSITIVE_CAMEL_STEMS})[A-Z][A-Za-z0-9_-]{{0,48}}))"
)
_SENSITIVE_FIELD_PREFIX_RE = re.compile(
    rf'(?:\\"{_SENSITIVE_NAME_BODY}\\"|(?<!\\)"{_SENSITIVE_NAME_BODY}"'
    rf"|(?<!\\)'{_SENSITIVE_NAME_BODY}'|(?<![A-Za-z0-9_-]){_SENSITIVE_NAME_BODY})"
    r"\s*[:=]\s*"
)
_REDACTED_VALUE_RE = re.compile(
    rf"(?:<redacted>|{_AUTH_SCHEMES}\s+<redacted>)",
    re.IGNORECASE,
)
_UNQUOTED_SCALAR_RE = re.compile(r"[^\s,}\]&;)'\"]+")
_SECRET_TOKEN_RE = re.compile(
    r"(?<![A-Za-z0-9_-])(?:"
    r"eyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}"
    r"|gh[pousr]_[A-Za-z0-9_]{16,}"
    r"|github_pat_[A-Za-z0-9_]{16,}"
    r"|glpat-[A-Za-z0-9_-]{8,}"
    r"|AIza[0-9A-Za-z_-]{16,}"
    r"|(?:AKIA|ASIA)[0-9A-Z]{16}"
    r"|xox[baprs]-[A-Za-z0-9-]{10,}"
    r"|sk-(?:proj-|live-|test-)?[A-Za-z0-9_-]{16,}"
    r")(?![A-Za-z0-9_-])"
)
_KEY_RE = re.compile(r"^[A-Za-z_$][A-Za-z0-9_$-]*$")
_CARD_ID_RE = re.compile(r"^\d{1,32}$")
# Mirrors CARD_URL_LOOSE_RE in services/control-api/src/card-dispatch.js.
_CARD_URL_RE = re.compile(
    r"^https://[a-z0-9][a-z0-9.-]{0,120}(?::\d{2,5})?/(?:[A-Za-z0-9._~-]+/)*"
    r"cards/(\d{1,32})/?(?:\?[A-Za-z0-9._~%=&:+-]*)?$"
)
_PLACEHOLDER_RE = re.compile(r"<[^<>]*>|\.\.\.|\$|\{|\[")
# What may sit between a route at the end of a line and a shape on the next one.
_CONTINUATION_MAX_LINES = 12
_CONTINUATION_MAX_BLANKS = 2
_BETWEEN_TAIL_MAX = 512
_ROUTE_TAIL_RE = re.compile(r"^[\s`'\":;,.()\\|-]*$")
_HTTP_VERSION_TAIL_RE = re.compile(r"^\s*HTTP/\d(?:\.\d)?\s*$", re.IGNORECASE)
_PROSE_LEADIN_TAIL_RE = re.compile(
    r"""^[\s`'"]*"""
    r"(?:"
    r"[A-Za-z0-9_*'\s-]{1,80}:\s*"
    r"|(?:[A-Za-z0-9_'-]+\s+){0,6}(?:with|using|sending|body|payload|params|parameters|args|arguments|input|data|json)\s*"
    r")$",
    re.IGNORECASE,
)
_HEREDOC_TAIL_RE = re.compile(r"<<-?\s*['\"]?[A-Za-z_][A-Za-z0-9_]*['\"]?\s*$")
_CONTINUATION_LEAD_RE = re.compile(r"^[\s`'\">|*-]*\{")
_CONTINUATION_PREFIX_RE = re.compile(r"^[\s`'\">|*-]*$")
_CLI_FLAG_LINE_RE = re.compile(r"^\s*(?:-[A-Za-z]|--[A-Za-z])")
_YAML_BODY_LINE_RE = re.compile(
    r"""^(?P<indent>\s*)(?:[-*+]\s+)?["']?(?P<key>(?:(?:(?:request|json)[\s_-]*)?(?:body|payload|data|json|params|parameters|args|arguments|input)|with))["']?\s*:\s*(?P<rest>.*)$""",
    re.IGNORECASE,
)
_YAML_SIBLING_KEY_RE = re.compile(
    r"""^(?P<indent>\s*)(?:["']?[A-Za-z_][A-Za-z0-9_.-]*["']?)\s*:"""
)
_YAML_MAPPING_ENTRY_RE = re.compile(
    r"""^(?P<indent>\s*)(?P<key>"[^"\n]+"|'[^'\n]+'|[A-Za-z_$][A-Za-z0-9_$-]*)\s*:(?:\s+(?P<val>.*)|\s*)$"""
)
_HTTP_HEADER_LINE_RE = re.compile(r"^\s*[A-Za-z][A-Za-z0-9-]{0,63}:\s*\S")
_FENCE_COMMENT_RE = re.compile(r"^\s*(?://|#|/\*|\*)")
_YAML_ROUTE_PREFIX_RE = re.compile(
    r"""^\s*(?:[-*+]\s+)?["']?(?P<key>[A-Za-z_][A-Za-z0-9_.-]*)["']?\s*:\s*["']?$"""
)
_DOC_YAML_LINE_RE = re.compile(
    r"""^\s*(?:[-*+]\s+)?["']?(?:description|summary|comments?|notes?|responses?)["']?\s*:""",
    re.IGNORECASE,
)
_YAML_BLOCK_SCALAR_RE = re.compile(r"^[|>][+-]?\d*\s*$")
_FENCE_OPEN_RE = re.compile(
    r"^\s*(?:(?P<bt>`{3,})(?P<bt_info>[^`]*)|(?P<tl>~{3,})(?P<tl_info>.*))$"
)
_DATA_FLAG_RE = re.compile(
    r"(?:(?:^|\s)(?:-d(?:\s*=\s*|\s*)|(?:--data(?:-(?:raw|binary|ascii|urlencode))?|--json)(?:\s*=\s*|\s+|(?=['\"`{\[\(])))|<<<\s*)[\s`'\"\\\[(]*$"
)
_DATA_FLAG_TOKEN_RE = re.compile(
    r"(?:^|(?<=\s))(?:-d|--data(?:-(?:raw|binary|ascii|urlencode))?|--json)|<<<+"
)
_DATA_FLAG_TAIL_D_RE = re.compile(r"\s*(?:=\s*)?[^\s]*")
_DATA_FLAG_TAIL_LONG_RE = re.compile(r"(?:\s+(?:=\s*)?|=\s*)[^\s]*")
_DATA_FLAG_TAIL_HERESTR_RE = re.compile(r"\s*[^\s]*")
_CLOSING_QUOTE_COMMA_RE = re.compile(r"""^\\?["']\s*,""")
_TRAILING_PROP_RE = re.compile(
    r"""(?:\\?["'](?P<qprop>[A-Za-z0-9_$-]{1,48})\\?["']"""
    r"""|(?<![A-Za-z0-9_$-])(?P<uprop>[A-Za-z0-9_$-]{1,48}))\s*:\s*$"""
)
_SCHEMA_PROP_NAMES = frozenset(
    {
        "parameters",
        "inputschema",
        "input_schema",
        "schema",
        "requestbody",
        "request_body",
        "body",
        "properties",
        "items",
        "responses",
        "outputschema",
        "output_schema",
    }
)
_JSON_SCHEMA_TYPES = frozenset(
    {"object", "array", "string", "number", "integer", "boolean", "null"}
)
_JSON_SCHEMA_ANCHOR_KEYS = frozenset(
    {"type", "$ref", "$schema", "properties", "oneOf", "anyOf", "allOf"}
)
_JSON_SCHEMA_STRUCTURAL_KEYS = frozenset(
    {
        "properties",
        "$ref",
        "$schema",
        "additionalProperties",
        "items",
        "oneOf",
        "anyOf",
        "allOf",
    }
)
_JSON_SCHEMA_KEYS = _JSON_SCHEMA_STRUCTURAL_KEYS | frozenset(
    {
        "type",
        "required",
        "description",
        "enum",
        "const",
        "default",
        "examples",
        "format",
        "minProperties",
        "maxProperties",
    }
)
_DOC_YAML_SCHEMA_KEYS = frozenset({"requestbody", "request_body", "parameters"})
_SCHEMA_BALANCE_MAX_LINES = 512
_DIRECT_RESPONSE_RE = re.compile(
    r"(?:(?i:\b(?:returns?|responds?|response)\b)|->)"
    r"(?:\s+(?i:with))?"
    r"(?:\s+[1-5]\d\d)?"
    r"[\s`'\":(\[]*$"
)
_STATUS_ENTRY_RE = re.compile(r"\}\s*,\s*[\"']?[1-5]\d\d[\"']?\s*:\s*$")
_NON_BODY_FLAG_QUOTED_RE = re.compile(
    r"(?:^|\s)(?:(?i:--header|--user|--proxy-user|--cookie|--oauth2-bearer|--pass|--key|--proxy-pass)(?:\s*=\s*|\s+)"
    r"|(?:-H|-u|-U|-b)(?:\s*=\s*|\s+|(?=\\?[\"'])))"
    r'(?:(?P<esc>\\")(?:[^"\\]|\\(?!"))*$'
    r'|(?P<dq>(?<!\\)")(?:[^"\\]|\\.)*$'
    r"|(?P<sq>(?<!\\)')(?:[^'\\]|\\.)*$)"
)
_UNESCAPED_DQ_RE = re.compile(r'(?<!\\)(?:\\\\)*"')
_ESCAPED_DQ_RE = re.compile(r'(?<!\\)\\"')
_PLACEHOLDER_PREPOSITION_RE = re.compile(
    r"(?:(?:\b(?:for|in|from|under|per)\s+)|/)[\s`'\"(\[]*$",
    re.IGNORECASE,
)
_PLACEHOLDER_BRACE_RE = re.compile(r"^\{\s*[A-Za-z_][A-Za-z0-9_.-]*\s*\}$")
_LIST_ITEM_RE = re.compile(r"^(\s*)[-*+]\s")
_INDENT_RE = re.compile(r"^\s*")
_LOOSE_PLACEHOLDER_RE = re.compile(
    r"^(?:"
    r"<[^<>]+>"
    r"|\[\s*(?:\.\.\.|\u2026)\s*\]"
    r"|\{\s*(?:\.\.\.|\u2026)\s*\}"
    r"|\{\{[^{}]*\}\}"
    r"|\.\.\.|\u2026"
    r"|\$\{[A-Za-z_][A-Za-z0-9_.-]*\}"
    r"|\$?[A-Za-z_][A-Za-z0-9_.-]*"
    r")$"
)
_JSON_TEMPLATE_PLACEHOLDER_RE = re.compile(
    r"^(?:"
    r"<[^<>]+>"
    r"|\[\s*(?:\.\.\.|\u2026)\s*\]"
    r"|\{\s*(?:\.\.\.|\u2026)\s*\}"
    r"|\{\{[^{}]*\}\}"
    r"|\.\.\.|\u2026"
    r"|\$\{[A-Za-z_][A-Za-z0-9_.-]*\}"
    r"|\$[A-Za-z_][A-Za-z0-9_.-]*"
    r")$"
)
# One JSON string escape. A surrogate \uXXXX is left as written.
_ESCAPE_RE = re.compile(r'\\(?:(["\\/bfnrt])|u((?![dD][89a-fA-F])[0-9a-fA-F]{4}))')
_ESCAPE_CHARS = {"b": "\b", "f": "\f", "n": "\n", "r": "\r", "t": "\t"}
# A run of literal \n, \r or \t in a shape quoted on one line. It stands for
# whitespace only next to the structure of the shape, never inside a token.
_LITERAL_SPACE_RE = re.compile(r"\s*(?:\\[nrt]\s*)+")
_LITERAL_SPACE_ESCAPE_RE = re.compile(r"\\[nrt]")
_STRUCTURE_BEFORE = frozenset("{[,:")
_STRUCTURE_AFTER = frozenset("}],:")
_NOT_LETTER_RE = re.compile(r"[^A-Za-z]")
_OPENERS = {"{": "}", "[": "]", "(": ")"}
_CLOSERS = frozenset(_OPENERS.values())


@dataclass(frozen=True)
class Shape:
    """A dispatch route mention and the brace shape that follows it, if any."""

    line: int
    route: str
    text: str
    keys: tuple[str, ...]
    values: tuple[tuple[str, str], ...]
    is_json: bool
    has_body: bool
    excerpt: str
    is_balanced: bool = True
    is_malformed: bool = False
    in_body_position: bool = False

    @property
    def kind(self) -> str:
        if not self.has_body:
            return "none"
        return "json" if self.is_json else "loose"

    def value(self, key: str) -> str | None:
        for name, value in self.values:
            if name == key:
                return value
        return None


@dataclass(frozen=True)
class Finding:
    path: str
    line: int
    route: str
    shape: str
    verdict: str
    extra_keys: tuple[str, ...]
    excerpt: str


def _route_name(match: re.Match[str]) -> str:
    if match.group("tool"):
        return "runners_create"
    if match.group("hub"):
        return "hub"
    if match.group("slug"):
        return "tenant"
    return "operator"


def _redact_quoted_header(match: re.Match[str]) -> str:
    scheme = match.group("scheme") or ""
    return (
        f"{match.group('open')}{match.group('header')}{scheme}"
        f"<redacted>{match.group('close')}"
    )


def _redact_unquoted_header(match: re.Match[str]) -> str:
    scheme = match.group("scheme") or ""
    return f"{match.group('header')}{scheme}<redacted>"


def _consume_quoted_value(text: str, start: int) -> tuple[int, str, str]:
    """Return ``(end, open_quote, close_quote)`` for a quoted value at ``start``."""
    if text.startswith('\\"', start):
        index = start + 2
        while index < len(text):
            if text[index] == "\\" and index + 1 < len(text) and text[index + 1] == '"':
                return index + 2, '\\"', '\\"'
            index += 1
        return len(text), '\\"', ""
    quote = text[start]
    index = start + 1
    while index < len(text):
        char = text[index]
        if char == "\\":
            index += 2
            continue
        if char == quote:
            return index + 1, quote, quote
        index += 1
    return len(text), quote, ""


def _consume_balanced_value(text: str, start: int) -> tuple[int, bool]:
    """Return ``(end, balanced)`` for a nested ``{...}`` or ``[...]`` value."""
    stack = [_OPENERS[text[start]]]
    index = start + 1
    while index < len(text):
        if text.startswith('\\"', index):
            index, _, _ = _consume_quoted_value(text, index)
            continue
        char = text[index]
        if char in ('"', "'"):
            index, _, _ = _consume_quoted_value(text, index)
            continue
        if char in ("{", "["):
            stack.append(_OPENERS[char])
        elif char in ("}", "]"):
            if char == stack[-1]:
                stack.pop()
                if not stack:
                    return index + 1, True
            else:
                return index, False
        index += 1
    return len(text), False


def _redact_sensitive_fields(text: str) -> str:
    """Redact scalar, quoted, and nested object/array values of sensitive fields."""
    out: list[str] = []
    cursor = 0
    while cursor < len(text):
        match = _SENSITIVE_FIELD_PREFIX_RE.search(text, cursor)
        if not match:
            out.append(text[cursor:])
            break
        value_start = match.end()
        if _REDACTED_VALUE_RE.match(text, value_start):
            out.append(text[cursor:value_start])
            cursor = value_start
            continue
        if value_start >= len(text):
            out.append(text[cursor:])
            break
        if text[value_start] in ("{", "["):
            opener = text[value_start]
            closer = _OPENERS[opener]
            end, balanced = _consume_balanced_value(text, value_start)
            out.append(text[cursor:value_start])
            out.append(f"{opener}<redacted>{closer if balanced else ''}")
            cursor = end
            continue
        if text.startswith('\\"', value_start) or text[value_start] in ('"', "'"):
            end, open_quote, close_quote = _consume_quoted_value(text, value_start)
            out.append(text[cursor:value_start])
            out.append(f"{open_quote}<redacted>{close_quote}")
            cursor = end
            continue
        scalar = _UNQUOTED_SCALAR_RE.match(text, value_start)
        if scalar:
            out.append(text[cursor:value_start])
            out.append("<redacted>")
            cursor = scalar.end()
            continue
        out.append(text[cursor:value_start])
        cursor = value_start
    return "".join(out)


def _redact_cert_pass(match: re.Match[str]) -> str:
    prefix = match.group("prefix")
    if match.group("eq"):
        return f"{prefix}{match.group('eq')}{match.group('epath')}<redacted>{match.group('eclose')}"
    if match.group("dq"):
        return f"{prefix}{match.group('dq')}{match.group('dpath')}<redacted>{match.group('dclose')}"
    if match.group("sq"):
        return f"{prefix}{match.group('sq')}{match.group('spath')}<redacted>{match.group('sclose')}"
    return f"{prefix}{match.group('upath')}<redacted>"


def _redact(text: str) -> str:
    """Redact URI hosts/userinfo, credential headers, cookies, fields, and tokens."""
    if len(text) > _REDACT_INPUT_MAX:
        text = text[:_REDACT_INPUT_MAX]
    text = _HOST_RE.sub(r"\1://<host>", text)
    if "@" in text:
        text = _SCHEMELESS_USERINFO_RE.sub("<redacted>@<host>", text)
    text = _CLI_CRED_FLAG_RE.sub(r"\g<prefix><redacted>", text)
    text = _CLI_CERT_PASS_RE.sub(_redact_cert_pass, text)
    text = _QUERY_CODE_RE.sub(r"\g<prefix><redacted>", text)
    for pattern in (
        _QUOTED_HEADER_ESCAPED_RE,
        _QUOTED_HEADER_DOUBLE_RE,
        _QUOTED_HEADER_SINGLE_RE,
    ):
        text = pattern.sub(_redact_quoted_header, text)
    text = _UNQUOTED_HEADER_RE.sub(_redact_unquoted_header, text)
    text = _BEARER_RE.sub(r"\g<scheme><redacted>", text)
    text = _redact_sensitive_fields(text)
    text = _SECRET_TOKEN_RE.sub("<redacted>", text)
    return text


def _collapse_and_redact(text: str, limit: int) -> str:
    """Collapse to one line, redact hosts and credentials, and bound to ``limit``."""
    collapsed = " ".join(text.lstrip()[: _REDACT_INPUT_MAX * 2].split())
    return _redact(collapsed)[:limit]


def _sanitize(text: str) -> str:
    """One line, hosts and credentials redacted, at most EXCERPT_MAX characters."""
    return _collapse_and_redact(text, EXCERPT_MAX)


def _balanced(text: str, start: int) -> tuple[str, bool]:
    """(slice, balanced) for the brace shape opening at ``start``.

    Returns the rest of ``text`` with ``balanced=False`` when unclosed.
    """
    depth = 0
    in_string = False
    index = start
    while index < len(text):
        char = text[index]
        if in_string:
            if char == "\\":
                index += 1
            elif char == '"':
                in_string = False
        elif char == '"':
            in_string = True
        elif char == "{":
            depth += 1
        elif char == "}":
            depth -= 1
            if depth == 0:
                return text[start : index + 1], True
        index += 1
    return text[start:], False


def _split_top_level(inner: str, separator: str) -> list[str]:
    """Split on ``separator`` outside nested brackets and double-quoted strings."""
    parts: list[str] = []
    stack: list[str] = []
    in_string = False
    current: list[str] = []
    index = 0
    while index < len(inner):
        char = inner[index]
        if in_string:
            current.append(char)
            if char == "\\" and index + 1 < len(inner):
                index += 1
                current.append(inner[index])
            elif char == '"':
                in_string = False
        elif char == '"':
            in_string = True
            current.append(char)
        elif char in _OPENERS:
            stack.append(_OPENERS[char])
            current.append(char)
        elif char in _CLOSERS:
            if stack and stack[-1] == char:
                stack.pop()
            current.append(char)
        elif char == separator and not stack:
            parts.append("".join(current))
            current = []
        else:
            current.append(char)
        index += 1
    parts.append("".join(current))
    return parts


def _balanced_escaped(text: str, start: int) -> tuple[str, int, bool]:
    """Decode one level of JSON escapes while balancing braces from ``start``.

    Returns ``(decoded_body, raw_end, is_balanced)`` in a single pass.
    """
    decoded: list[str] = []
    depth = 0
    in_string = False
    escaped = False
    index = start
    length = len(text)
    while index < length:
        match = _ESCAPE_RE.match(text, index) if text[index] == "\\" else None
        if match:
            if match.group(2):
                piece = chr(int(match.group(2), 16))
            else:
                piece = _ESCAPE_CHARS.get(match.group(1), match.group(1))
            index = match.end()
        else:
            piece = text[index]
            index += 1
        decoded.append(piece)
        for char in piece:
            if in_string:
                if escaped:
                    escaped = False
                elif char == "\\":
                    escaped = True
                elif char == '"':
                    in_string = False
            elif char == '"':
                in_string = True
            elif char == "{":
                depth += 1
            elif char == "}":
                depth -= 1
                if depth == 0:
                    return _decode_literal_whitespace("".join(decoded)), index, True
    return _decode_literal_whitespace("".join(decoded)), length, False


def _decode_literal_whitespace(text: str) -> str:
    """Turn literal ``\\n``, ``\\r`` and ``\\t`` separators into spaces.

    A shape quoted on one line (a single-quoted YAML string, or a JSON string
    once its escapes are decoded) writes its line breaks as two characters. A
    run of them that touches ``{ [ , :`` on the left or ``} ] , :`` on the
    right separates tokens, so it is read as whitespace. A sequence inside a
    double-quoted string or in the middle of a loose token stays as written.
    Each sequence becomes two spaces: the length of the text does not change.
    """
    out: list[str] = []
    in_string = False
    previous = ""
    index = 0
    while index < len(text):
        char = text[index]
        if in_string:
            if char == "\\" and index + 1 < len(text):
                out.append(text[index : index + 2])
                index += 2
                continue
            if char == '"':
                in_string = False
        elif char == '"':
            in_string = True
        elif char == "\\" and index + 1 < len(text) and text[index + 1] == "\\":
            out.append("\\\\")
            previous = "\\"
            index += 2
            continue
        else:
            run = _LITERAL_SPACE_RE.match(text, index)
            if run:
                following = text[run.end() : run.end() + 1]
                chunk = run.group()
                if (
                    previous in _STRUCTURE_BEFORE
                    or following in _STRUCTURE_AFTER
                    or not following
                ):
                    chunk = _LITERAL_SPACE_ESCAPE_RE.sub("  ", chunk)
                else:
                    previous = chunk.rstrip()[-1:]
                out.append(chunk)
                index = run.end()
                continue
        out.append(char)
        if not char.isspace():
            previous = char
        index += 1
    return "".join(out)


def _brace_groups(
    text: str, begin: int, end: int
) -> Iterable[tuple[int, int, str, bool]]:
    """(start, raw_end, shape, is_balanced) for each ``{...}`` opening in ``text[begin:end]``.

    Groups are read one after another, never nested. A ``${...}`` shell or
    template placeholder is skipped. A shape may run past ``end``.
    """
    position = begin
    next_quote = text.find('"', position)
    while True:
        start = text.find("{", position, end)
        if start < 0:
            return
        if start > 0 and text[start - 1] == "$":
            skipped, _ = _balanced(text, start)
            position = start + len(skipped)
            continue
        if 0 <= next_quote < start:
            next_quote = text.find('"', start)
        if next_quote > start and text[next_quote - 1] == "\\":
            # A shape quoted inside a YAML or JSON string carries escaped quotes.
            body, raw_end, is_balanced = _balanced_escaped(text, start)
            position = raw_end
        else:
            raw_body, is_balanced = _balanced(text, start)
            raw_end = start + len(raw_body)
            body = _decode_literal_whitespace(raw_body)
            position = raw_end
        yield start, raw_end, body, is_balanced


def _reject_json_constant(constant: str) -> None:
    """Reject non-RFC-8259 constants (NaN, Infinity, -Infinity)."""
    raise ValueError(f"invalid JSON constant: {constant}")


def _is_valid_json_value(text: str) -> bool:
    """True when ``text`` parses strictly as a single RFC 8259 JSON value."""
    try:
        json.loads(text, parse_constant=_reject_json_constant)
    except ValueError:
        return False
    return True


def _is_valid_json_object(text: str) -> bool:
    """True when ``text`` parses strictly as an RFC 8259 JSON object."""
    try:
        value = json.loads(text, parse_constant=_reject_json_constant)
    except ValueError:
        return False
    return isinstance(value, dict)


def _json_string(token: str) -> str | None:
    """The string a double-quoted JSON token decodes to; None when it is not one."""
    try:
        value = json.loads(token)
    except ValueError:
        return None
    if not isinstance(value, str):
        return None
    try:
        value.encode("utf-8")
    except UnicodeEncodeError:
        return None
    return value


def _is_double_quoted(token: str) -> bool:
    return len(token) >= 2 and token[0] == '"' and token[-1] == '"'


def _clean_key(raw: str) -> tuple[str, bool]:
    """(key, was double-quoted) for a key token.

    A double-quoted key is a JSON string and is read exactly: nothing inside
    the quotes is stripped. A key that does not decode, or that would only read
    as a plain name once its whitespace is collapsed, keeps its quotes so it is
    never taken for that name. A loose key drops backslashes, quotes and the
    trailing ``?`` optional marker.
    """
    token = raw.strip().strip("`*").strip()
    if _is_double_quoted(token):
        decoded = _json_string(token)
        if decoded is None:
            return token, True
        if not _KEY_RE.match(decoded) and _KEY_RE.match(_key_label(decoded)):
            return token, True
        return decoded, True
    token = token.replace("\\", "").strip()
    # The optional marker may sit inside or outside the quotes of a loose key.
    token = token.rstrip("? ").strip("\"'").strip().rstrip("? ")
    return token, False


def _key_label(raw: str) -> str:
    """A stable one-line label for a segment that is not a recognizable key."""
    return _collapse_and_redact(raw, KEY_LABEL_MAX)


def _parse_keys(
    text: str, *, is_balanced: bool = True
) -> tuple[tuple[str, ...], tuple[tuple[str, str], ...], bool, bool]:
    """Top-level keys, raw values, strict-JSON flag, and malformed flag.

    A balanced shape is marked ``is_json=True`` only when it parses strictly as
    an RFC 8259 JSON object (rejecting trailing commas, NaN/Infinity, bad
    escapes, single-quoted values, and missing commas). In loose/pseudocode
    mode (unquoted keys, shorthand ``{card}`` / ``{card | cardId}``, or
    explicit template placeholders such as ``<id>`` / ``[...]``), valid
    shorthand stays ``is_json=False`` with ``is_malformed=False``.

    Syntax defects such as empty comma segments (trailing, leading, or double
    commas), missing values after ``:``, empty ``|`` alternatives, or broken
    double-quoted JSON objects (invalid escapes, non-JSON values that are not
    template placeholders) set ``is_malformed=True``.

    A non-empty segment whose key is not a plain name (``...``, ``"a.b": 1``)
    is kept under a label, so it counts as a key the control API would refuse.
    """
    inner = text[1:-1] if is_balanced and text.endswith("}") else text[1:]
    if is_balanced and not inner.strip():
        return (), (), False, False
    valid_json = is_balanced and _is_valid_json_object(text)
    # JSON.parse keeps the first position and the last value of a repeated key.
    values: dict[str, str] = {}
    is_malformed = False
    all_double_quoted_kv = True
    all_valid_loose_values = True
    for segment in _split_top_level(inner, ","):
        if not segment.strip():
            if is_balanced:
                is_malformed = True
            continue
        pieces = _split_top_level(segment, ":")
        if len(pieces) > 1:
            raw_key = pieces[0]
            names = [raw_key]
            value = segment[len(raw_key) + 1 :].strip()
            if not raw_key.strip() or not value:
                is_malformed = True
            stripped_key = raw_key.strip().strip("`*").strip()
            key_is_dq = _is_double_quoted(stripped_key)
            all_double_quoted_kv = all_double_quoted_kv and key_is_dq
            if key_is_dq and not valid_json:
                if _json_string(stripped_key) is None:
                    all_valid_loose_values = False
                elif (
                    value
                    and not _is_valid_json_value(value)
                    and not _JSON_TEMPLATE_PLACEHOLDER_RE.match(value)
                ):
                    all_valid_loose_values = False
        else:
            # Loose shorthand: {card}, or {card | cardId} for alternatives.
            all_double_quoted_kv = False
            names = segment.split("|")
            if len(names) > 1:
                if any(not part.strip() for part in names):
                    is_malformed = True
                names = [part for part in names if part.strip()]
            value = ""
        for name in names:
            key, _ = _clean_key(name)
            if not _KEY_RE.match(key):
                key = _key_label(key or segment)
            values[key] = value
    is_json = bool(values) and valid_json
    if (
        is_balanced
        and not valid_json
        and all_double_quoted_kv
        and values
        and not all_valid_loose_values
    ):
        is_malformed = True
    return tuple(values), tuple(values.items()), is_json, is_malformed


def _breaks_continuation(route_line: str, next_line: str) -> bool:
    """True when ``next_line`` opens a list entry that is not under the route.

    A list item continues the route line only when it is nested below it; a
    sibling or outer entry (a YAML sequence of separate markers) is its own.
    """
    following = _LIST_ITEM_RE.match(next_line)
    if not following:
        return False
    current = _LIST_ITEM_RE.match(route_line)
    if current:
        return len(following.group(1)) <= len(current.group(1))
    return len(following.group(1)) < len(_INDENT_RE.match(route_line).group())


def _is_fence_close(line: str, fence: tuple[str, int]) -> bool:
    """True when ``line`` closes an open Markdown code fence."""
    char, length = fence
    stripped = line.strip()
    return len(stripped) >= length and all(c == char for c in stripped)


def _fence_states(lines: Sequence[str]) -> list[tuple[str, int] | None]:
    """Per-line open fence state ``(char, length)`` or None before each line."""
    states: list[tuple[str, int] | None] = []
    fence: tuple[str, int] | None = None
    for line in lines:
        states.append(fence)
        if fence is not None:
            if _is_fence_close(line, fence):
                fence = None
        else:
            opened = _FENCE_OPEN_RE.match(line)
            if opened:
                marker = opened.group("bt") or opened.group("tl")
                fence = (marker[0], len(marker))
    return states


def _pos_in_spans(
    spans: Sequence[tuple[int, int]], starts: Sequence[int], pos: int
) -> bool:
    """True when ``pos`` lies inside any half-open ``[start, end)`` interval."""
    index = bisect.bisect_right(starts, pos) - 1
    return index >= 0 and pos < spans[index][1]


def _quoted_spans(text: str) -> list[tuple[int, int]]:
    """Half-open ``[start, end)`` offsets inside single- or double-quoted spans."""
    spans: list[tuple[int, int]] = []
    in_dq = False
    in_sq = False
    span_start = 0
    index = 0
    length = len(text)
    while index < length:
        char = text[index]
        if char == "\\":
            index += 2
            continue
        if char == '"' and not in_sq:
            if in_dq:
                spans.append((span_start, index + 1))
                in_dq = False
            else:
                span_start = index + 1
                in_dq = True
        elif char == "'" and not in_dq:
            if in_sq:
                spans.append((span_start, index + 1))
                in_sq = False
            else:
                span_start = index + 1
                in_sq = True
        index += 1
    if in_dq or in_sq:
        spans.append((span_start, length + 1))
    return spans


def _data_flag_spans(text: str) -> list[tuple[int, int]]:
    """Half-open ``[start, end)`` offsets following CLI data flags or here-strings."""
    spans: list[tuple[int, int]] = []
    for match in _DATA_FLAG_TOKEN_RE.finditer(text):
        token = match.group()
        after = match.end()
        if token.startswith("<"):
            start = match.start() + 3
            tail = _DATA_FLAG_TAIL_HERESTR_RE.match(text, after)
            end = tail.end() + 1
        elif token == "-d":
            start = after
            tail = _DATA_FLAG_TAIL_D_RE.match(text, after)
            end = tail.end() + 1
        else:
            tail = _DATA_FLAG_TAIL_LONG_RE.match(text, after)
            if tail is None:
                continue
            start = after + 1
            end = tail.end() + 1
        if spans and start <= spans[-1][1]:
            if end > spans[-1][1]:
                spans[-1] = (spans[-1][0], end)
        else:
            spans.append((start, end))
    return spans


def _line_starts_new_dispatch(
    candidate: str,
    *,
    opened_fence: tuple[str, int] | None,
    in_call: bool,
    shell_cont: bool,
) -> bool:
    """True when ``candidate`` mentions a new dispatch outside any body content."""
    matches = list(DISPATCH_ROUTE_RE.finditer(candidate))
    if not matches:
        return False
    if opened_fence is not None and _FENCE_COMMENT_RE.match(candidate):
        return False
    group_spans = [
        (start + 1, raw_end)
        for start, raw_end, _, _ in _brace_groups(candidate, 0, len(candidate))
        if start + 1 < raw_end
    ]
    group_starts = [start for start, _ in group_spans]
    is_cli_line = shell_cont or bool(_CLI_FLAG_LINE_RE.match(candidate))
    quoted_spans: list[tuple[int, int]] | None = None
    quoted_starts: list[int] = []
    if is_cli_line or in_call:
        quoted_spans = _quoted_spans(candidate)
        quoted_starts = [start for start, _ in quoted_spans]
    data_flag_spans: list[tuple[int, int]] | None = None
    data_flag_starts: list[int] = []
    for match in matches:
        pos = match.start()
        if group_spans and _pos_in_spans(group_spans, group_starts, pos):
            continue
        if is_cli_line:
            if quoted_spans and _pos_in_spans(quoted_spans, quoted_starts, pos):
                continue
            if data_flag_spans is None:
                data_flag_spans = _data_flag_spans(candidate)
                data_flag_starts = [start for start, _ in data_flag_spans]
            if data_flag_spans and _pos_in_spans(
                data_flag_spans, data_flag_starts, pos
            ):
                continue
        elif in_call:
            if quoted_spans and _pos_in_spans(quoted_spans, quoted_starts, pos):
                continue
        return True
    return False


def _update_call_paren_depth(text: str, depth: int) -> int:
    """Update parenthesis nesting depth over ``text``, ignoring quoted spans."""
    in_dq = False
    in_sq = False
    index = 0
    length = len(text)
    while index < length:
        char = text[index]
        if char == "\\":
            index += 2
            continue
        if char == '"' and not in_sq:
            in_dq = not in_dq
        elif char == "'" and not in_dq:
            in_sq = not in_sq
        elif not in_dq and not in_sq:
            if char == "(":
                depth += 1
            elif char == ")":
                depth -= 1
        index += 1
    return depth


def _has_unclosed_call_paren(route_tail: str) -> int:
    """Return unclosed paren depth when ``route_tail`` opens a multi-line call."""
    if not route_tail.lstrip().startswith("("):
        return 0
    return max(0, _update_call_paren_depth(route_tail, 0))


def _prefer_fallback(fallback: Shape | None, chosen: Shape | None) -> Shape | None:
    if fallback is None or (chosen is not None and not fallback.keys and chosen.keys):
        return chosen
    return fallback


def _choose_inline_continuation(
    lines: Sequence[str],
    cur: int,
    index: int,
    route: str,
    route_line: str,
    candidate: str,
) -> Shape | None:
    source = "\n".join(lines[cur : cur + SHAPE_MAX_LINES])
    groups = _brace_groups(source, 0, len(candidate))
    return _choose_shape(
        groups,
        index,
        route,
        route_line,
        None,
        0,
        candidate,
        source,
        excerpt_prefix=route_line.strip(),
    )


def _extract_yaml_block_mapping(
    lines: Sequence[str],
    start_cur: int,
    stop: int,
    min_indent: int,
    index: int,
    route: str,
    header_prefix: str,
    route_fence: tuple[str, int] | None,
    opened_fence: tuple[str, int] | None,
) -> Shape | None:
    """Extract top-level keys from a YAML block mapping starting at ``start_cur``."""
    blanks = 0
    first_indent: int | None = None
    values: dict[str, str] = {}
    raw_pairs: list[str] = []
    for cur in range(start_cur, stop):
        line = lines[cur]
        if route_fence is not None and _is_fence_close(line, route_fence):
            break
        if opened_fence is not None and _is_fence_close(line, opened_fence):
            break
        stripped = line.strip()
        if not stripped:
            blanks += 1
            if blanks > _CONTINUATION_MAX_BLANKS:
                break
            continue
        blanks = 0
        indent = len(_INDENT_RE.match(line).group())
        if stripped.startswith("#") and indent >= min_indent:
            continue
        if first_indent is None:
            if indent < min_indent:
                return None
            if stripped.startswith("{") or _FENCE_OPEN_RE.match(line):
                return None
            entry = _YAML_MAPPING_ENTRY_RE.match(line)
            if not entry:
                return None
            first_indent = indent
        else:
            if indent < first_indent:
                break
            if indent > first_indent:
                continue
            entry = _YAML_MAPPING_ENTRY_RE.match(line)
            if not entry:
                break
        raw_key = entry.group("key")
        key, _ = _clean_key(raw_key)
        if not _KEY_RE.match(key):
            key = _key_label(key or raw_key)
        val = (entry.group("val") or "").strip()
        values[key] = val
        raw_pairs.append(f"{raw_key}: {val}" if val else f"{raw_key}:")
    if not values:
        return None
    body_text = "{" + ", ".join(raw_pairs) + "}"
    return Shape(
        line=index + 1,
        route=route,
        text=body_text,
        keys=tuple(values),
        values=tuple(values.items()),
        is_json=False,
        has_body=True,
        excerpt=_sanitize(f"{header_prefix} {body_text}"),
        is_balanced=True,
        in_body_position=True,
    )


def _normalize_yaml_body_key(raw: str) -> str:
    """Normalize a YAML body key by stripping surrounding quotes and lowercasing."""
    return raw.strip().strip("\"'").lower()


def _braces_close_in_lines(
    lines: Sequence[str],
    start_line: int,
    start_col: int,
    *,
    route_fence: tuple[str, int] | None = None,
    opened_fence: tuple[str, int] | None = None,
) -> bool:
    """True when the ``{`` at ``(start_line, start_col)`` closes within the document."""
    if (
        start_line >= len(lines)
        or start_col >= len(lines[start_line])
        or lines[start_line][start_col] != "{"
    ):
        return False
    depth = 0
    in_string = False
    stop = min(len(lines), start_line + _SCHEMA_BALANCE_MAX_LINES)
    for line_idx in range(start_line, stop):
        line = lines[line_idx]
        if line_idx > start_line:
            if route_fence is not None and _is_fence_close(line, route_fence):
                return False
            if opened_fence is not None and _is_fence_close(line, opened_fence):
                return False
        index = start_col if line_idx == start_line else 0
        length = len(line)
        while index < length:
            char = line[index]
            if in_string:
                if char == "\\":
                    index += 2
                    continue
                if char == '"':
                    in_string = False
            elif char == '"':
                in_string = True
            elif char == "{":
                depth += 1
            elif char == "}":
                depth -= 1
                if depth == 0:
                    return True
            index += 1
    return False


def _is_balanced_schema_value(
    chosen: Shape,
    groups: Sequence[tuple[int, int, str, bool]],
    lines: Sequence[str],
    cur: int,
    *,
    route_fence: tuple[str, int] | None,
    opened_fence: tuple[str, int] | None,
) -> bool:
    """True when a continuation schema brace value closes in ``lines``."""
    if chosen.is_balanced:
        return True
    if groups and not groups[-1][3]:
        return _braces_close_in_lines(
            lines,
            cur,
            groups[-1][0],
            route_fence=route_fence,
            opened_fence=opened_fence,
        )
    return False


def _extract_continuation(
    lines: Sequence[str],
    index: int,
    route: str,
    route_line: str,
    match_start: int,
    route_tail: str,
    route_fence: tuple[str, int] | None,
) -> Shape | None:
    """Search subsequent lines for a continuation body attached to ``route_line``."""
    shell_cont = route_tail.rstrip().endswith("\\")
    heredoc = bool(_HEREDOC_TAIL_RE.search(route_tail))
    route_head = route_line[:match_start]
    is_doc_yaml_line = bool(_DOC_YAML_LINE_RE.match(route_line))
    is_http_request_line = bool(_CONTINUATION_PREFIX_RE.match(route_head)) or bool(
        _HTTP_VERSION_TAIL_RE.match(route_tail)
    )
    is_yaml_entry_line = (
        bool(_YAML_ROUTE_PREFIX_RE.match(route_head)) or is_http_request_line
    ) and not is_doc_yaml_line
    call_paren_depth = _has_unclosed_call_paren(route_tail)
    opened_fence: tuple[str, int] | None = None
    opened_fence_lang = ""
    saw_http_header = False
    saw_yaml_sibling = False
    yaml_body_key: str | None = None
    yaml_body_indent: int | None = None
    yaml_sibling_indent: int | None = None
    blanks = 0
    fallback: Shape | None = None
    route_indent = len(_INDENT_RE.match(route_line).group())
    stop = min(len(lines), index + 1 + _CONTINUATION_MAX_LINES)

    for cur in range(index + 1, stop):
        candidate = lines[cur]
        if _line_starts_new_dispatch(
            candidate,
            opened_fence=opened_fence,
            in_call=call_paren_depth > 0,
            shell_cont=shell_cont,
        ):
            break
        if route_fence is not None and _is_fence_close(candidate, route_fence):
            break
        if opened_fence is not None and _is_fence_close(candidate, opened_fence):
            break
        if not candidate.strip():
            if shell_cont:
                break
            blanks += 1
            if blanks > _CONTINUATION_MAX_BLANKS:
                break
            continue
        if opened_fence is None and _breaks_continuation(route_line, candidate):
            break
        if opened_fence is not None and _FENCE_COMMENT_RE.match(candidate):
            blanks = 0
            continue
        if (
            route_fence is None
            and opened_fence is None
            and not shell_cont
            and not heredoc
            and call_paren_depth == 0
        ):
            fence_match = _FENCE_OPEN_RE.match(candidate)
            if fence_match:
                marker = fence_match.group("bt") or fence_match.group("tl")
                info = (
                    fence_match.group("bt_info") or fence_match.group("tl_info") or ""
                ).strip()
                opened_fence = (marker[0], len(marker))
                opened_fence_lang = info.split(None, 1)[0].lower() if info else ""
                blanks = 0
                continue
        if (
            opened_fence is not None
            and opened_fence_lang in ("yaml", "yml")
            and not _CONTINUATION_LEAD_RE.match(candidate)
        ):
            mapped = _extract_yaml_block_mapping(
                lines,
                cur,
                stop,
                0,
                index,
                route,
                route_line.strip(),
                route_fence,
                opened_fence,
            )
            if mapped is not None and classify_shape(mapped, route)[0] != "no-body":
                return mapped
        if _CONTINUATION_LEAD_RE.match(candidate) and not (
            saw_yaml_sibling and not saw_http_header and opened_fence is None
        ):
            source = "\n".join(lines[cur : cur + SHAPE_MAX_LINES])
            groups = list(_brace_groups(source, 0, len(candidate)))
            chosen = _choose_shape(
                groups,
                index,
                route,
                route_line,
                None,
                None,
                candidate,
                source,
            )
            if (
                is_doc_yaml_line
                and yaml_body_key in _DOC_YAML_SCHEMA_KEYS
                and chosen is not None
                and _is_balanced_schema_value(
                    chosen,
                    groups,
                    lines,
                    cur,
                    route_fence=route_fence,
                    opened_fence=opened_fence,
                )
            ):
                break
            if chosen is not None and classify_shape(chosen, route)[0] != "no-body":
                return chosen
            fallback = _prefer_fallback(fallback, chosen)
            if not (shell_cont and candidate.rstrip().endswith("\\")):
                break
            continue
        if call_paren_depth > 0:
            if "{" in candidate:
                chosen = _choose_inline_continuation(
                    lines, cur, index, route, route_line, candidate
                )
                if chosen is not None and classify_shape(chosen, route)[0] != "no-body":
                    return chosen
                fallback = _prefer_fallback(fallback, chosen)
            call_paren_depth = _update_call_paren_depth(candidate, call_paren_depth)
            if call_paren_depth <= 0:
                break
            blanks = 0
            continue
        if shell_cont or _CLI_FLAG_LINE_RE.match(candidate):
            if _HEREDOC_TAIL_RE.search(candidate):
                heredoc = True
                shell_cont = False
                continue
            if "{" in candidate:
                chosen = _choose_inline_continuation(
                    lines, cur, index, route, route_line, candidate
                )
                if chosen is not None and classify_shape(chosen, route)[0] != "no-body":
                    return chosen
                fallback = _prefer_fallback(fallback, chosen)
            if candidate.rstrip().endswith("\\"):
                shell_cont = True
                continue
            if not shell_cont and _CLI_FLAG_LINE_RE.match(candidate):
                continue
            break
        if opened_fence is None and not shell_cont:
            yaml_match = _YAML_BODY_LINE_RE.match(candidate)
            if yaml_match:
                body_indent = len(yaml_match.group("indent"))
                if body_indent < route_indent:
                    break
                if (
                    is_doc_yaml_line
                    and yaml_body_key in _DOC_YAML_SCHEMA_KEYS
                    and yaml_body_indent is not None
                    and body_indent > yaml_body_indent
                ):
                    break
                yaml_key = _normalize_yaml_body_key(yaml_match.group("key"))
                rest = yaml_match.group("rest")
                if not rest.strip() or _YAML_BLOCK_SCALAR_RE.match(rest.strip()):
                    mapped = _extract_yaml_block_mapping(
                        lines,
                        cur + 1,
                        stop,
                        body_indent + 1,
                        index,
                        route,
                        f"{route_line.strip()} {candidate.strip()}",
                        route_fence,
                        opened_fence,
                    )
                    if (
                        is_doc_yaml_line
                        and mapped is not None
                        and yaml_key in _DOC_YAML_SCHEMA_KEYS
                    ):
                        break
                    if (
                        mapped is not None
                        and classify_shape(mapped, route)[0] != "no-body"
                    ):
                        return mapped
                    yaml_body_key = yaml_key
                    yaml_body_indent = body_indent
                    blanks = 0
                    continue
                if "{" in rest:
                    rest_start = yaml_match.start("rest")
                    source = "\n".join(lines[cur : cur + SHAPE_MAX_LINES])
                    groups = list(_brace_groups(source, rest_start, len(candidate)))
                    chosen = _choose_shape(
                        groups,
                        index,
                        route,
                        route_line,
                        None,
                        None,
                        candidate,
                        source,
                        prefix_start=rest_start,
                        excerpt_prefix=route_line.strip(),
                    )
                    if (
                        is_doc_yaml_line
                        and yaml_key in _DOC_YAML_SCHEMA_KEYS
                        and chosen is not None
                        and _is_balanced_schema_value(
                            chosen,
                            groups,
                            lines,
                            cur,
                            route_fence=route_fence,
                            opened_fence=opened_fence,
                        )
                    ):
                        break
                    if (
                        chosen is not None
                        and classify_shape(chosen, route)[0] != "no-body"
                    ):
                        return chosen
                    fallback = _prefer_fallback(fallback, chosen)
                break
            if saw_yaml_sibling and yaml_sibling_indent is not None:
                if len(_INDENT_RE.match(candidate).group()) > yaml_sibling_indent:
                    blanks = 0
                    continue
                yaml_sibling_indent = None
            if (
                is_http_request_line
                and not saw_yaml_sibling
                and _HTTP_HEADER_LINE_RE.match(candidate)
            ):
                saw_http_header = True
                yaml_body_key = None
                yaml_body_indent = None
                blanks = 0
                continue
            if is_yaml_entry_line and _YAML_SIBLING_KEY_RE.match(candidate):
                sib_indent = len(_INDENT_RE.match(candidate).group())
                if sib_indent >= route_indent:
                    saw_yaml_sibling = True
                    yaml_sibling_indent = sib_indent
                    yaml_body_key = None
                    yaml_body_indent = None
                    blanks = 0
                    continue
        break
    return fallback


def extract_shapes(text: str) -> list[Shape]:
    """Every dispatch route mention in ``text`` with the shape that follows it.

    The shape is the first ``{...}`` after the route on the same line (and
    before the next route on that line) that reads as a dispatch body; braces
    that classify as no body are passed over. When the route ends its own line
    (or continues via backslash, heredoc, fence, blank lines, or a YAML body
    field), the shape may open on a following line. A shape may span up to
    five lines.
    """
    lines = text.splitlines()
    fences = _fence_states(lines)
    shapes: list[Shape] = []
    for index, line in enumerate(lines):
        matches = list(DISPATCH_ROUTE_RE.finditer(line))
        for position, match in enumerate(matches):
            route = _route_name(match)
            limit = (
                matches[position + 1].start()
                if position + 1 < len(matches)
                else len(line)
            )
            if limit < len(line):
                # The next route on the line owns everything from its start.
                source = line[:limit]
            else:
                source = "\n".join(lines[index : index + SHAPE_MAX_LINES])
            groups = _brace_groups(source, match.end(), limit)
            chosen = _choose_shape(
                groups, index, route, line, match.start(), match.end(), line, source
            )
            route_tail = line[match.end() :]
            shell_cont = route_tail.rstrip().endswith("\\")
            can_continue = (
                limit == len(line)
                and index + 1 < len(lines)
                and (
                    shell_cont
                    or bool(_ROUTE_TAIL_RE.match(route_tail))
                    or bool(_HEREDOC_TAIL_RE.search(route_tail))
                    or bool(_HTTP_VERSION_TAIL_RE.match(route_tail))
                    or bool(_PROSE_LEADIN_TAIL_RE.match(route_tail))
                    or _has_unclosed_call_paren(route_tail) > 0
                )
            )
            if can_continue and (
                chosen is None
                or (shell_cont and classify_shape(chosen, route)[0] == "no-body")
            ):
                cont = _extract_continuation(
                    lines, index, route, line, match.start(), route_tail, fences[index]
                )
                if cont is not None and (
                    chosen is None
                    or classify_shape(cont, route)[0] != "no-body"
                    or (not chosen.keys and cont.keys)
                ):
                    chosen = cont
            if chosen is None:
                chosen = Shape(
                    line=index + 1,
                    route=route,
                    text="",
                    keys=(),
                    values=(),
                    is_json=False,
                    has_body=False,
                    excerpt=_sanitize(line),
                )
            shapes.append(chosen)
    return shapes


def _is_json_schema_shape(
    keys: tuple[str, ...],
    values: tuple[tuple[str, str], ...],
    *,
    is_json: bool,
    is_balanced: bool,
) -> bool:
    """True when a balanced JSON object has valid JSON Schema keys and an anchor."""
    if not (is_balanced and is_json and keys):
        return False
    if not all(key in _JSON_SCHEMA_KEYS for key in keys):
        return False
    for name, raw in values:
        raw_s = raw.strip()
        if name == "type":
            literal, quoted = _unquote(raw_s)
            if not quoted or literal not in _JSON_SCHEMA_TYPES:
                return False
        elif name in ("$ref", "$schema"):
            literal, quoted = _unquote(raw_s)
            if not quoted or not literal:
                return False
        elif name in ("properties", "items"):
            if len(raw_s) < 2 or raw_s[0] != "{" or raw_s[-1] != "}":
                return False
        elif name in ("oneOf", "anyOf", "allOf", "required", "enum"):
            if len(raw_s) < 2 or raw_s[0] != "[" or raw_s[-1] != "]":
                return False
        elif name == "additionalProperties":
            if raw_s not in ("true", "false") and (
                len(raw_s) < 2 or raw_s[0] != "{" or raw_s[-1] != "}"
            ):
                return False
        elif name in ("description", "format"):
            literal, quoted = _unquote(raw_s)
            if not quoted or literal is None:
                return False
        elif name in ("minProperties", "maxProperties"):
            if not raw_s.isdigit():
                return False
    return any(key in _JSON_SCHEMA_ANCHOR_KEYS for key in keys)


def _is_quoted_non_body_flag(
    between_tail: str, raw_body: str, after: str, *, is_balanced: bool
) -> bool:
    """True when balanced braces sit inside a properly closed quoted non-body flag."""
    if not is_balanced:
        return False
    match = _NON_BODY_FLAG_QUOTED_RE.search(between_tail)
    if not match:
        return False
    if match.group("dq"):
        return not _UNESCAPED_DQ_RE.search(raw_body) and bool(
            _UNESCAPED_DQ_RE.search(after)
        )
    if match.group("sq"):
        return "'" not in raw_body and "'" in after
    if match.group("esc"):
        return not _ESCAPED_DQ_RE.search(raw_body) and bool(
            _ESCAPED_DQ_RE.search(after)
        )
    return False


def _in_body_position(
    between_tail: str,
    *,
    continuation: bool,
    body: str = "",
    raw_body: str = "",
    after: str = "",
    schema_candidate: bool = False,
    keys: tuple[str, ...] = (),
    values: tuple[tuple[str, str], ...] = (),
    is_json: bool = False,
    is_balanced: bool = True,
) -> bool:
    """True unless the context places the following braces outside a body."""
    if continuation:
        return bool(_CONTINUATION_PREFIX_RE.match(between_tail))
    if _DATA_FLAG_RE.search(between_tail):
        return True
    if _is_quoted_non_body_flag(between_tail, raw_body, after, is_balanced=is_balanced):
        return False
    if _STATUS_ENTRY_RE.search(between_tail):
        return False
    if _DIRECT_RESPONSE_RE.search(between_tail):
        return False
    if schema_candidate and _is_json_schema_shape(
        keys, values, is_json=is_json, is_balanced=is_balanced
    ):
        return False
    if (
        is_balanced
        and _PLACEHOLDER_BRACE_RE.match(body)
        and _PLACEHOLDER_PREPOSITION_RE.search(between_tail)
    ):
        return False
    return True


def _choose_shape(
    groups: Iterable[tuple[int, int, str, bool]],
    index: int,
    route: str,
    line: str,
    head_start: int | None,
    match_end: int | None,
    source_line: str,
    source: str,
    *,
    prefix_start: int = 0,
    excerpt_prefix: str = "",
) -> Shape | None:
    """The first group that is a dispatch body, else the first with keys.

    ``head_start`` and ``match_end`` are the route columns when the groups open
    on the route line (or ``match_end=0`` for a CLI continuation line);
    ``match_end=None`` means the groups open in continuation/YAML-body position
    relative to ``prefix_start``.
    """
    fallback: Shape | None = None
    fallback_head = ""
    is_continuation = match_end is None
    schema_prefix_ok = False
    schema_depth = 0
    schema_cursor = 0
    if not is_continuation:
        schema_cursor = match_end
        schema_prefix_ok = bool(_CLOSING_QUOTE_COMMA_RE.match(source_line[match_end:]))
    for column, raw_end, body, is_balanced in groups:
        if schema_prefix_ok and schema_depth >= 0:
            for char in source_line[schema_cursor:column]:
                if char == "{":
                    schema_depth += 1
                elif char == "}":
                    schema_depth -= 1
                    if schema_depth < 0:
                        break
            schema_cursor = column
        if is_balanced and body == "{}":
            keys: tuple[str, ...] = ()
            values: tuple[tuple[str, str], ...] = ()
            is_json = False
            is_malformed = False
            in_body_position = False
        else:
            keys, values, is_json, is_malformed = _parse_keys(
                body, is_balanced=is_balanced
            )
            if is_continuation:
                between_tail = source_line[prefix_start:column]
                schema_candidate = False
            else:
                tail_start = max(match_end, column - _BETWEEN_TAIL_MAX)
                between_tail = source_line[tail_start:column]
                schema_candidate = False
                if schema_prefix_ok and schema_depth >= 0:
                    prop_match = _TRAILING_PROP_RE.search(between_tail)
                    if prop_match:
                        prop = prop_match.group("qprop") or prop_match.group("uprop")
                        schema_candidate = prop.lower() in _SCHEMA_PROP_NAMES
            raw_body = source[column:raw_end]
            after = source_line[raw_end:] if raw_end <= len(source_line) else ""
            in_body_position = _in_body_position(
                between_tail,
                continuation=is_continuation,
                body=body,
                raw_body=raw_body,
                after=after,
                schema_candidate=schema_candidate,
                keys=keys,
                values=values,
                is_json=is_json,
                is_balanced=is_balanced,
            )
        if head_start is None:
            if excerpt_prefix:
                head = f"{excerpt_prefix} {source_line[:column].strip()}"
            else:
                head = line
        else:
            head = line[head_start:column]
        shape = Shape(
            line=index + 1,
            route=route,
            text=body,
            keys=keys,
            values=values,
            is_json=is_json,
            has_body=True,
            excerpt="",
            is_balanced=is_balanced,
            is_malformed=is_malformed,
            in_body_position=in_body_position,
        )
        if classify_shape(shape, route)[0] != "no-body":
            return replace(shape, excerpt=_sanitize(f"{head.strip()} {body}"))
        if fallback is None or (not fallback.keys and keys):
            fallback = shape
            fallback_head = head
    if fallback is None:
        return None
    return replace(
        fallback, excerpt=_sanitize(f"{fallback_head.strip()} {fallback.text}")
    )


def _unquote(raw: str) -> tuple[str | None, bool]:
    """(literal, was quoted) for a raw value token.

    A double-quoted token is decoded as a JSON string, so a backslash stays
    part of the value. The literal is None when the token is not a valid JSON
    string: a raw line break or tab between the quotes, a bad escape, or
    trailing characters after the closing quote. A placeholder such as "<id>"
    is a valid JSON string. Loose tokens drop backslashes.
    """
    token = raw.strip().strip("`").strip()
    if token.startswith('"') or token.endswith('"'):
        if _is_double_quoted(token):
            return _json_string(token), True
        return None, True
    token = token.replace("\\", "").strip()
    if token.startswith("'") or token.endswith("'"):
        if len(token) >= 2 and token[0] == token[-1] == "'" and "'" not in token[1:-1]:
            return token[1:-1], True
        return None, True
    return token, False


def _card_ref_problem(shape: Shape) -> bool:
    """True when a literal card reference is one the control API refuses.

    Mirrors assertCardOnlyDispatch: ``null`` and ``""`` mean the key is absent,
    and a dispatch whose every card key is absent has no card. Any other
    non-string literal is refused, an array or an object included. A
    placeholder (``<id>``, ``[...]``, a bare name, the ``{card}`` shorthand)
    stands for a valid reference.
    """
    literal_ids: list[str] = []
    stated = 0
    absent = 0
    for key in CARD_KEYS:
        raw = shape.value(key)
        if raw is None:
            continue
        stated += 1
        if not raw.strip():
            continue
        literal, quoted = _unquote(raw)
        if literal is None:
            return True
        if not quoted:
            if literal == "null":
                absent += 1
            elif literal in ("true", "false") or not _LOOSE_PLACEHOLDER_RE.match(
                literal
            ):
                return True
            continue
        if literal == "":
            absent += 1
            continue
        if _PLACEHOLDER_RE.search(literal):
            continue
        reference = literal.strip()
        if key == "cardId":
            if not _CARD_ID_RE.match(reference):
                return True
            literal_ids.append(reference)
        else:
            url = _CARD_URL_RE.match(reference)
            if url:
                literal_ids.append(url.group(1))
            elif _CARD_ID_RE.match(reference):
                literal_ids.append(reference)
            else:
                return True
    return absent == stated or len(set(literal_ids)) > 1


def _is_preview_shape(shape: Shape) -> bool:
    if not shape.keys or not all(key in PREVIEW_ALLOWED_KEYS for key in shape.keys):
        return False
    pull_request = shape.value("pullRequest")
    branch = shape.value("branch")
    if pull_request is None or branch is None:
        return False
    # assertSitePreviewPushBody requires the boolean, not the string "false".
    literal, quoted = _unquote(pull_request)
    if quoted or literal != "false":
        return False
    if not (_unquote(branch)[0] or "").startswith(PREVIEW_BRANCH_PREFIX):
        return False
    review = shape.value("review")
    if review is not None and review.strip():
        rev_lit, rev_quoted = _unquote(review)
        if rev_quoted or rev_lit != "false":
            return False
    base = shape.value("base")
    if base is not None and base.strip():
        base_lit, base_quoted = _unquote(base)
        if base_lit is None:
            return False
        if not base_quoted and base_lit == "null":
            pass
        elif (
            base_lit != ""
            and base_lit != "main"
            and not _PLACEHOLDER_RE.search(base_lit)
        ):
            return False
    return True


def classify_shape(shape: Shape, route: str) -> tuple[str, tuple[str, ...]]:
    """(verdict, extra keys) for a shape on a route.

    ``card-only`` is returned only when every key is ``card`` or ``cardId``,
    at least one is present, the shape is balanced, and syntax is valid (not
    ``malformed-body``). The preview exception applies only to ``tenant``;
    ``runners_create`` is held to the hub rule, so a card is required.
    """
    if not shape.has_body:
        return "no-body", ()
    extras = tuple(key for key in shape.keys if key not in CARD_KEYS)
    names_card = any(key in CARD_KEYS for key in shape.keys)
    if names_card:
        if extras:
            return "card-with-extras", extras
        if not shape.is_balanced:
            return "unbalanced-body", ()
        if _card_ref_problem(shape):
            return "invalid-card-ref", ()
        if shape.is_malformed:
            return "malformed-body", ()
        return "card-only", ()
    if _is_preview_shape(shape):
        if route == "tenant":
            if not shape.is_balanced:
                return "unbalanced-body", ()
            if shape.is_malformed:
                return "malformed-body", ()
            return "site-preview-push", ()
        return "preview-on-wrong-route", extras
    if any(key in INLINE_BRIEF_KEYS for key in extras):
        return "obsolete-inline", extras
    if shape.is_json and any(
        _NOT_LETTER_RE.sub("", key) in CARD_KEYS for key in extras
    ):
        # A quoted key that only resembles a card key ("cardId?", "card\\Id")
        # is a dispatch body the control API refuses for having no card.
        return "invalid-card-ref", extras
    if not shape.is_balanced and shape.in_body_position:
        return "unbalanced-body", extras
    if shape.is_malformed and shape.in_body_position:
        return "malformed-body", extras
    if extras and shape.in_body_position:
        return "non-card-body", extras
    # Braces that carry neither a card nor a brief key (a parameter schema, a
    # path placeholder) are not a dispatch body: the mention has no body.
    return "no-body", extras


def _iter_files(paths: Iterable[str | Path]) -> list[Path]:
    files: dict[str, Path] = {}
    for raw in paths:
        root = Path(raw)
        if root.is_dir():
            for candidate in root.rglob("*"):
                if candidate.suffix.lower() in SCAN_SUFFIXES and not candidate.is_dir():
                    files[candidate.as_posix()] = candidate
        else:
            # A named file is scanned whatever its suffix; a missing path is
            # reported as unreadable when it is opened.
            files[root.as_posix()] = root
    return [files[key] for key in sorted(files)]


def audit_paths(
    paths: Iterable[str | Path], *, report_mentions: bool = False
) -> list[Finding]:
    """Audit files or directories. Findings are sorted by path, then line."""
    findings: list[Finding] = []
    for file_path in _iter_files(paths):
        name = file_path.as_posix()
        try:
            text = file_path.read_bytes().decode("utf-8")
        except (OSError, UnicodeDecodeError) as error:
            findings.append(
                Finding(
                    path=name,
                    line=0,
                    route="",
                    shape="none",
                    verdict="unreadable",
                    extra_keys=(),
                    excerpt=type(error).__name__,
                )
            )
            continue
        for shape in extract_shapes(text):
            verdict, extra_keys = classify_shape(shape, shape.route)
            if verdict == "no-body" and not report_mentions:
                continue
            findings.append(
                Finding(
                    path=name,
                    line=shape.line,
                    route=shape.route,
                    shape=shape.kind,
                    verdict=verdict,
                    extra_keys=extra_keys,
                    excerpt=shape.excerpt,
                )
            )
    findings.sort(key=lambda item: (item.path, item.line))
    return findings


def _pack_dir(path: str) -> str:
    # The nearest "packs" directory that still leaves a pack and a file name.
    parts = Path(path).parts
    for index in range(len(parts) - 3, -1, -1):
        if parts[index] == "packs":
            return f"packs/{parts[index + 1]}"
    return "(other)"


def summarize(findings: Sequence[Finding]) -> dict:
    """Counts by verdict and by top-level pack directory."""
    by_verdict: dict[str, int] = {}
    by_pack: dict[str, int] = {}
    for finding in findings:
        by_verdict[finding.verdict] = by_verdict.get(finding.verdict, 0) + 1
        pack = _pack_dir(finding.path)
        by_pack[pack] = by_pack.get(pack, 0) + 1
    return {
        "total": len(findings),
        "flagged": sum(1 for item in findings if item.verdict in FLAGGED_VERDICTS),
        "by_verdict": dict(sorted(by_verdict.items())),
        "by_pack": dict(sorted(by_pack.items())),
    }


def _render_text(findings: Sequence[Finding], summary: dict) -> str:
    lines = []
    for item in findings:
        keys = f" [{', '.join(item.extra_keys)}]" if item.extra_keys else ""
        route = item.route or "-"
        lines.append(
            f"{item.path}:{item.line}: {item.verdict} ({route}){keys} {item.excerpt}"
        )
    counts = ", ".join(f"{k}={v}" for k, v in summary["by_verdict"].items())
    lines.append(
        f"{summary['total']} finding(s), {summary['flagged']} flagged"
        + (f": {counts}" if counts else "")
    )
    return "\n".join(lines)


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="Report runner dispatch examples in pack text that are not "
        "card-only. Read-only."
    )
    parser.add_argument("paths", nargs="*", metavar="PATH")
    parser.add_argument("--json", action="store_true", help="print JSON")
    parser.add_argument(
        "--strict",
        action="store_true",
        help="exit 1 when a finding is " + ", ".join(FLAGGED_VERDICTS),
    )
    parser.add_argument(
        "--report-mentions",
        action="store_true",
        help="also report a dispatch route mention that has no body shape",
    )
    args = parser.parse_args(argv)

    findings = audit_paths(
        args.paths or DEFAULT_PATHS, report_mentions=args.report_mentions
    )
    summary = summarize(findings)
    if args.json:
        payload = {"findings": [asdict(item) for item in findings], "summary": summary}
        print(json.dumps(payload, indent=2, sort_keys=True))
    else:
        print(_render_text(findings, summary))
    if args.strict and summary["flagged"]:
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
