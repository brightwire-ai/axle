"""A YAML subset reader for fleet files, standard library only.

axle-conformance runs on an operator Mac and in the install workflow without third-party packages, but the fleet is
YAML. This reads the subset fleet and chart values use: block mappings and sequences (including `- key: value`
items and compact nested sequences), plain / single / double quoted scalars, flow collections on one line (`[a, b]`,
`{a: 1}`, also spread over several lines), quoted scalars spread over several lines, block scalars (`|`, `>`, with
`-`/`+` chomping and an explicit indent), comments, document markers. Anchors, aliases, tags, merge keys and
multi-line plain scalars raise YamlError instead of being guessed; `on`/`yes`/`no` stay strings (YAML 1.2). tests/test_yamlite.py checks it against PyYAML on every chart values file in this repository when PyYAML
is installed.
"""

import json
import re

__all__ = ["YamlError", "loads", "load_file"]


class YamlError(ValueError):
    pass


_INT = re.compile(r"^[-+]?(0|[1-9][0-9_]*)$")
_OCT = re.compile(r"^0o[0-7]+$")
_HEX = re.compile(r"^0x[0-9a-fA-F]+$")
_FLOAT = re.compile(r"^[-+]?(\.[0-9]+|[0-9][0-9_]*(\.[0-9_]*)?)([eE][-+]?[0-9]+)?$")
# `key:` ends the line (a nested block follows) or is followed by whitespace and the value; `a:b` is not a key.
_KEY = re.compile(
    r"""^(?P<key>"(?:[^"\\]|\\.)*"|'(?:[^']|'')*'|[^\s#'"{\[\]][^#]*?|[^\s#][^:#]*?)\s*:(?:\s+(?P<rest>.*))?$"""
)


def _strip_comment(s):
    """Drop a trailing ` # comment` outside quotes."""
    q = None
    i = 0
    while i < len(s):
        c = s[i]
        if q:
            if c == "\\" and q == '"':
                i += 2
                continue
            if c == q:
                if q == "'" and i + 1 < len(s) and s[i + 1] == "'":
                    i += 2
                    continue
                q = None
        elif c in ('"', "'") and (i == 0 or s[i - 1] in " \t[{,:-"):
            q = c
        elif c == "#" and (i == 0 or s[i - 1] in " \t"):
            return s[:i].rstrip()
        i += 1
    return s.rstrip()


def _scalar(raw):
    s = raw.strip()
    if s == "" or s in ("~", "null", "Null", "NULL"):
        return None
    if s[0] in "&*!":
        raise YamlError(f"anchors, aliases and tags are not supported: {s[:40]}")
    if s[0] == '"':
        if not s.endswith('"') or len(s) < 2:
            raise YamlError(f"unterminated double-quoted scalar: {s[:40]}")
        try:
            return json.loads(s)
        except ValueError:
            return s[1:-1].replace('\\"', '"').replace("\\\\", "\\")
    if s[0] == "'":
        if not s.endswith("'") or len(s) < 2:
            raise YamlError(f"unterminated single-quoted scalar: {s[:40]}")
        return s[1:-1].replace("''", "'")
    if s[0] in "[{":
        return _flow(s)
    if s in ("true", "True", "TRUE"):
        return True
    if s in ("false", "False", "FALSE"):
        return False
    if _INT.match(s):
        return int(s.replace("_", ""))
    if _OCT.match(s):
        return int(s[2:], 8)
    if _HEX.match(s):
        return int(s[2:], 16)
    if _FLOAT.match(s) and any(ch.isdigit() for ch in s):
        return float(s.replace("_", ""))
    if s in (".inf", "+.inf", ".Inf"):
        return float("inf")
    if s in ("-.inf", "-.Inf"):
        return float("-inf")
    if s in (".nan", ".NaN"):
        return float("nan")
    return s


def _flow(s):
    """One-line flow collection."""
    pos = 0

    def ws():
        nonlocal pos
        while pos < len(s) and s[pos] in " \t":
            pos += 1

    def item(stop):
        nonlocal pos
        ws()
        if pos < len(s) and s[pos] in "[{":
            return node()
        start = pos
        q = None
        while pos < len(s):
            c = s[pos]
            if q:
                if c == "\\" and q == '"':
                    pos += 2
                    continue
                if c == q:
                    q = None
            elif c in "\"'" and pos == start:
                q = c
            elif c in stop:
                break
            pos += 1
        return _scalar(s[start:pos])

    def node():
        nonlocal pos
        if s[pos] == "[":
            pos += 1
            out = []
            ws()
            if pos < len(s) and s[pos] == "]":
                pos += 1
                return out
            while True:
                out.append(item(",]"))
                ws()
                if pos >= len(s):
                    raise YamlError(f"unterminated flow sequence: {s[:60]}")
                if s[pos] == "]":
                    pos += 1
                    return out
                pos += 1
        pos += 1
        out = {}
        ws()
        if pos < len(s) and s[pos] == "}":
            pos += 1
            return out
        while True:
            k = item(":,}")
            ws()
            v = None
            if pos < len(s) and s[pos] == ":":
                pos += 1
                v = item(",}")
                ws()
            out[k] = v
            if pos >= len(s):
                raise YamlError(f"unterminated flow mapping: {s[:60]}")
            if s[pos] == "}":
                pos += 1
                return out
            pos += 1

    v = node()
    ws()
    if pos != len(s):
        raise YamlError(f"trailing text after a flow collection: {s[:60]}")
    return v


class _Lines:
    def __init__(self, text):
        text = text.replace("\r\n", "\n")
        self.eof_newline = text.endswith("\n")
        self.raw = text.replace("\t", "    ").split("\n")
        if self.eof_newline:
            self.raw.pop()
        self.i = 0

    def peek(self):
        """Next significant line as (indent, content) without consuming it, or None."""
        while self.i < len(self.raw):
            line = self.raw[self.i]
            st = line.strip()
            if (
                st == ""
                or st.startswith("#")
                or st in ("---", "...")
                or st.startswith("%")
            ):
                self.i += 1
                continue
            if st.startswith("--- "):
                self.raw[self.i] = st[4:]
                continue
            content = _strip_comment(line)
            if content.strip() == "":
                self.i += 1
                continue
            return len(line) - len(line.lstrip(" ")), content.strip()
        return None


def _block_scalar(lines, header, parent_indent):
    m = re.fullmatch(r"([|>])([-+]?)([1-9]?)([-+]?)", header)
    if not m:
        raise YamlError(f"bad block scalar header {header!r}")
    style, chomp, explicit = m[1], m[2] or m[4], m[3]
    body = []
    indent = parent_indent + int(explicit) if explicit else None
    while lines.i < len(lines.raw):
        line = lines.raw[lines.i]
        if line.strip() == "":
            body.append("")
            lines.i += 1
            continue
        ind = len(line) - len(line.lstrip(" "))
        if indent is None:
            if ind <= parent_indent:
                break
            indent = ind
        if ind < indent:
            break
        body.append(line[indent:])
        lines.i += 1
    trailing = 0
    while body and body[-1] == "":
        body.pop()
        trailing += 1
    if style == "|":
        text = "\n".join(body)
    else:
        out = []
        prev_more = False
        for ln in body:
            more = ln.startswith(" ")
            if not out:
                out.append(ln)
            elif ln == "":
                out.append("\n")
            elif out[-1].endswith("\n") or more or prev_more:
                out.append(("\n" if not out[-1].endswith("\n") else "") + ln)
            else:
                out.append(" " + ln)
            prev_more = more
        text = "".join(out)
    if not body:
        return ""
    if chomp == "-" or (
        lines.i >= len(lines.raw) and not trailing and not lines.eof_newline
    ):
        return text
    if chomp == "+":
        return text + "\n" * (trailing + 1)
    return text + "\n"


def _value(lines, rest, indent, own_indent):
    """Value after `key:` or `- ` at `own_indent`; nested blocks are deeper than `indent`."""
    rest = rest.strip()
    if rest.startswith("|") or rest.startswith(">"):
        lines.i += 1
        return _block_scalar(lines, rest, indent)
    if rest == "":
        lines.i += 1
        nxt = lines.peek()
        if nxt is None:
            return None
        nind, ncontent = nxt
        if nind > indent or (
            nind == indent
            and ncontent.startswith("- ")
            or nind == indent
            and ncontent == "-"
        ):
            if ncontent.startswith("- ") or ncontent == "-":
                return _seq(lines, nind)
            if nind > indent:
                return _map(lines, nind)
        return None
    if rest[0] in "[{" and not _balanced(rest):
        return _flow(_gather_flow(lines, rest))
    if rest[0] in "\"'" and not _closed(rest):
        return _gather_quoted(lines, rest)
    lines.i += 1
    if rest[0] not in "\"'[{":
        nxt = lines.peek()
        if (
            nxt is not None
            and nxt[0] > own_indent
            and not nxt[1].startswith("- ")
            and not _KEY.match(nxt[1])
        ):
            raise YamlError(f"multi-line plain scalars are not supported: {rest[:40]}")
    return _scalar(rest)


def _closed(s):
    """True when a quoted scalar starting at s[0] ends on this line."""
    q = s[0]
    i = 1
    while i < len(s):
        if q == '"' and s[i] == "\\":
            i += 2
            continue
        if s[i] == q:
            if q == "'" and i + 1 < len(s) and s[i + 1] == "'":
                i += 2
                continue
            return True
        i += 1
    return False


def _gather_flow(lines, first):
    """A flow collection spread over several lines, joined into one (comments dropped)."""
    parts = [first]
    lines.i += 1
    while not _balanced(" ".join(parts)):
        if lines.i >= len(lines.raw):
            raise YamlError(f"unterminated flow collection: {first[:40]}")
        parts.append(_strip_comment(lines.raw[lines.i]).strip())
        lines.i += 1
    return " ".join(p for p in parts if p)


def _gather_quoted(lines, first):
    """A quoted scalar spread over several lines: line breaks fold to spaces, empty lines to newlines."""
    q = first[0]
    rows = [first[1:]]
    lines.i += 1
    while True:
        if lines.i >= len(lines.raw):
            raise YamlError(f"unterminated quoted scalar: {first[:40]}")
        ln = lines.raw[lines.i]
        lines.i += 1
        if _closed(q + ln.strip()):
            end = ln.strip()
            rows.append(end)
            break
        rows.append(ln.strip())
    last = rows[-1]
    # find the closing quote of the last row
    i = 0
    while i < len(last):
        if q == '"' and last[i] == "\\":
            i += 2
            continue
        if last[i] == q:
            if q == "'" and i + 1 < len(last) and last[i + 1] == "'":
                i += 2
                continue
            break
        i += 1
    tail = last[i + 1 :].strip()
    if tail and not tail.startswith("#"):
        raise YamlError(f"text after a quoted scalar: {tail[:40]}")
    rows[-1] = last[:i]
    out = rows[0].rstrip(" ")
    pending = 0
    for n, r in enumerate(rows[1:], start=2):
        if r == "" and n == len(rows):
            out += "\n" * pending if pending else " "
            pending = 0
            break
        if r == "":
            pending += 1
            continue
        if q == '"' and out.endswith("\\") and not out.endswith("\\\\"):
            out = out[:-1] + r
        else:
            out += ("\n" * pending if pending else " ") + r
        pending = 0
    if pending:
        out += "\n" * pending
    if q == "'":
        return out.replace("''", "'")
    return json.loads('"' + out.replace("\n", "\\n") + '"')


def _balanced(s):
    depth = 0
    q = None
    for i, c in enumerate(s):
        if q:
            if c == q and not (q == '"' and s[i - 1] == "\\"):
                q = None
        elif c in "\"'":
            q = c
        elif c in "[{":
            depth += 1
        elif c in "]}":
            depth -= 1
    return depth == 0


def _key(raw):
    k = raw.strip()
    if k[:1] in ('"', "'"):
        return _scalar(k)
    if k[:1] in "&*!":
        raise YamlError(f"anchors, aliases and tags are not supported: {k[:40]}")
    if k == "<<":
        raise YamlError("merge keys are not supported")
    v = _scalar(k)
    return v if isinstance(v, (int, float, bool)) or v is None else k


def _map(lines, indent):
    out = {}
    while True:
        nxt = lines.peek()
        if nxt is None:
            return out
        ind, content = nxt
        if ind < indent:
            return out
        if ind > indent:
            raise YamlError(f"line {lines.i + 1}: unexpected indent")
        if content.startswith("- ") or content == "-":
            return out
        m = _KEY.match(content)
        if not m:
            raise YamlError(
                f"line {lines.i + 1}: expected `key: value`, got {content[:60]!r}"
            )
        k = _key(m["key"])
        out[k] = _value(lines, m["rest"] or "", indent, indent)


def _seq(lines, indent):
    out = []
    while True:
        nxt = lines.peek()
        if nxt is None:
            return out
        ind, content = nxt
        if ind != indent or not (content.startswith("- ") or content == "-"):
            if ind > indent:
                raise YamlError(f"line {lines.i + 1}: unexpected indent in a sequence")
            return out
        body = content[1:].lstrip(" ")
        child = indent + (len(content) - len(body))
        if body == "":
            out.append(_value(lines, "", indent, indent))
            continue
        if body.startswith("- "):
            # compact nested sequence: rewrite the line as the inner item one column deeper
            lines.raw[lines.i] = " " * child + body
            out.append(_seq(lines, child))
            continue
        m = (
            _KEY.match(body)
            if body[0] not in "\"'[{" or _KEY.match(body) and not _scalar_only(body)
            else None
        )
        if m:
            # `- key: value` opens a mapping whose keys sit at the column of `key`
            lines.raw[lines.i] = " " * child + body
            out.append(_map(lines, child))
            continue
        out.append(_value(lines, body, indent, child))


def _scalar_only(body):
    """True for a quoted or flow scalar that happens to contain `: ` (not a mapping key)."""
    try:
        if body[0] in "[{":
            return _balanced(body) and body.rstrip()[-1] in "]}"
        q = body[0]
        end = body.find(q, 1)
        while q == "'" and end != -1 and end + 1 < len(body) and body[end + 1] == "'":
            end = body.find(q, end + 2)
        return end == len(body.rstrip()) - 1
    except IndexError:
        return False


def loads(text):
    """Parse one YAML document of the supported subset."""
    lines = _Lines(text)
    nxt = lines.peek()
    if nxt is None:
        return None
    ind, content = nxt
    if content.startswith("- ") or content == "-":
        v = _seq(lines, ind)
    elif _KEY.match(content) and not (content[0] in "\"'[{" and _scalar_only(content)):
        v = _map(lines, ind)
    else:
        v = _value(lines, content, -1, ind)
    if lines.peek() is not None:
        raise YamlError(f"line {lines.i + 1}: unexpected content after the document")
    return v


def load_file(path):
    with open(path, encoding="utf-8") as fh:
        return loads(fh.read())
