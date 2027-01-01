"""A small YAML reader and writer (python3 stdlib only, like the fleet ci/ guards' callers).

Reads the subset the generator's inputs use: block mappings and sequences, plain / single / double quoted
scalars, flow sequences and mappings of scalars, `|` and `>` block scalars, comments, `---` at the top.
No anchors, tags or multi-document streams. JSON is a subset, so `install.json` works too.

Writes YAML that yamllint's default rules accept: two-space indentation, sequences indented under their key,
strings quoted only when a plain scalar would read back as something else.
"""

from __future__ import annotations

import json
import re

_INT = re.compile(r"^[-+]?(0|[1-9][0-9]*)$")
_FLOAT = re.compile(r"^[-+]?(\.[0-9]+|[0-9]+(\.[0-9]*)?)([eE][-+]?[0-9]+)?$")
_NULL = {"", "~", "null", "Null", "NULL"}
_TRUE = {"true", "True", "TRUE"}
_FALSE = {"false", "False", "FALSE"}
# Words YAML 1.1 readers (PyYAML, Helm's go-yaml v2 paths) take as booleans.
_YAML11_BOOL = {
    "y",
    "Y",
    "yes",
    "Yes",
    "YES",
    "n",
    "N",
    "no",
    "No",
    "NO",
    "on",
    "On",
    "ON",
    "off",
    "Off",
    "OFF",
}


class YamlError(ValueError):
    pass


# ---------------------------------------------------------------------------------------------------- reader


def _strip_comment(line: str) -> str:
    """Drop a trailing comment that is outside quotes."""
    quote = None
    for i, ch in enumerate(line):
        if quote:
            if ch == quote:
                if quote == "'" and i + 1 < len(line) and line[i + 1] == "'":
                    continue
                quote = None
            elif ch == "\\" and quote == '"':
                continue
        elif ch in "'\"" and (i == 0 or line[i - 1] in " \t[{,:-"):
            quote = ch
        elif ch == "#" and (i == 0 or line[i - 1] in " \t"):
            return line[:i].rstrip()
    return line.rstrip()


def _scalar(text: str):
    t = text.strip()
    if t.startswith('"'):
        if not t.endswith('"') or len(t) < 2:
            raise YamlError(f"unterminated string: {t}")
        return json.loads(t)
    if t.startswith("'"):
        if not t.endswith("'") or len(t) < 2:
            raise YamlError(f"unterminated string: {t}")
        return t[1:-1].replace("''", "'")
    if t.startswith("[") or t.startswith("{"):
        return _flow(t)
    if t in _NULL:
        return None
    if t in _TRUE:
        return True
    if t in _FALSE:
        return False
    if _INT.match(t):
        return int(t)
    if _FLOAT.match(t) and any(c.isdigit() for c in t):
        return float(t)
    return t


def _split_flow(body: str) -> list[str]:
    parts, depth, quote, cur = [], 0, None, ""
    for ch in body:
        if quote:
            cur += ch
            if ch == quote:
                quote = None
            continue
        if ch in "'\"":
            quote = ch
        elif ch in "[{":
            depth += 1
        elif ch in "]}":
            depth -= 1
        elif ch == "," and depth == 0:
            parts.append(cur)
            cur = ""
            continue
        cur += ch
    if cur.strip():
        parts.append(cur)
    return [p.strip() for p in parts]


def _flow(t: str):
    if t.startswith("["):
        if not t.endswith("]"):
            raise YamlError(f"unterminated flow sequence: {t}")
        return [_scalar(p) for p in _split_flow(t[1:-1])]
    if not t.endswith("}"):
        raise YamlError(f"unterminated flow mapping: {t}")
    out = {}
    for p in _split_flow(t[1:-1]):
        k, sep, v = _split_key(p)
        if not sep:
            raise YamlError(f"flow mapping entry without a colon: {p}")
        out[_scalar(k)] = _scalar(v)
    return out


def _split_key(line: str):
    """'key: value' -> (key, ':', value); returns ('', '', line) when the line is not a mapping entry."""
    quote = None
    depth = 0
    for i, ch in enumerate(line):
        if quote:
            if ch == quote:
                quote = None
            continue
        if ch in "'\"" and i == 0:
            quote = ch
        elif ch in "[{":
            depth += 1
        elif ch in "]}":
            depth -= 1
        elif ch == ":" and depth == 0 and (i + 1 == len(line) or line[i + 1] in " \t"):
            return line[:i].strip(), ":", line[i + 1 :].strip()
    return "", "", line


class _Lines:
    def __init__(self, text: str):
        self.raw = text.splitlines()
        self.items = []  # (indent, content, raw index)
        for n, raw in enumerate(self.raw):
            if raw.strip() in ("---", "..."):
                continue
            if "\t" in raw[: len(raw) - len(raw.lstrip())]:
                raise YamlError(f"line {n + 1}: tab indentation")
            content = _strip_comment(raw)
            if not content.strip():
                continue
            self.items.append(
                (len(content) - len(content.lstrip()), content.strip(), n)
            )
        self.i = 0

    def peek(self):
        return self.items[self.i] if self.i < len(self.items) else None


def loads(text: str):
    """Parse one YAML document (the subset in the module docstring)."""
    stripped = text.strip()
    if stripped.startswith("{") or stripped.startswith("["):
        try:
            return json.loads(stripped)
        except json.JSONDecodeError:
            pass
    lines = _Lines(text)
    if lines.peek() is None:
        return None
    value = _block(lines, lines.peek()[0])
    if lines.peek() is not None:
        raise YamlError(
            f"line {lines.peek()[2] + 1}: unexpected content {lines.peek()[1]!r}"
        )
    return value


def _block_scalar(
    lines: _Lines, indicator: str, parent_indent: int, raw_index: int
) -> str:
    folded = indicator.startswith(">")
    keep = indicator.endswith("+")
    strip = indicator.endswith("-")
    body = []
    n = raw_index + 1
    block_indent = None
    while n < len(lines.raw):
        raw = lines.raw[n]
        if raw.strip() == "":
            body.append("")
            n += 1
            continue
        ind = len(raw) - len(raw.lstrip())
        if ind <= parent_indent:
            break
        if block_indent is None:
            block_indent = ind
        if ind < block_indent:
            break
        body.append(raw[block_indent:])
        n += 1
    while lines.peek() is not None and lines.peek()[2] < n:
        lines.i += 1
    while body and body[-1] == "" and not keep:
        body.pop()
    if folded:
        paragraphs, cur = [], []
        for ln in body:
            if ln:
                cur.append(ln)
            else:
                paragraphs.append(" ".join(cur))
                cur = []
        paragraphs.append(" ".join(cur))
        text = "\n".join(paragraphs)
    else:
        text = "\n".join(body)
    return text if strip else text + "\n"


def _block(lines: _Lines, indent: int):
    first = lines.peek()
    if first[1].startswith("- ") or first[1] == "-":
        return _seq(lines, indent)
    return _map(lines, indent)


def _value_after(lines: _Lines, rest: str, indent: int, raw_index: int):
    if rest in ("|", "|-", "|+", ">", ">-", ">+"):
        return _block_scalar(lines, rest, indent, raw_index)
    if rest:
        return _scalar(rest)
    nxt = lines.peek()
    if (
        nxt is None
        or nxt[0] < indent
        or (nxt[0] == indent and not nxt[1].startswith("-"))
    ):
        return None
    if nxt[0] == indent:  # a sequence at the key's own indentation
        return _seq(lines, indent)
    return _block(lines, nxt[0])


def _map(lines: _Lines, indent: int):
    out = {}
    while True:
        cur = lines.peek()
        if cur is None or cur[0] < indent:
            return out
        if cur[0] > indent:
            raise YamlError(f"line {cur[2] + 1}: bad indentation")
        if cur[1].startswith("- "):
            return out
        key, sep, rest = _split_key(cur[1])
        if not sep:
            raise YamlError(f"line {cur[2] + 1}: expected 'key: value', got {cur[1]!r}")
        lines.i += 1
        k = _scalar(key)
        if k in out:
            raise YamlError(f"line {cur[2] + 1}: duplicate key {k!r}")
        out[k] = _value_after(lines, rest, indent, cur[2])


def _seq(lines: _Lines, indent: int):
    out = []
    while True:
        cur = lines.peek()
        if (
            cur is None
            or cur[0] < indent
            or not (cur[1].startswith("- ") or cur[1] == "-")
        ):
            return out
        if cur[0] > indent:
            raise YamlError(f"line {cur[2] + 1}: bad indentation")
        item = cur[1][1:].strip()
        if not item:
            lines.i += 1
            nxt = lines.peek()
            out.append(
                None if nxt is None or nxt[0] <= indent else _block(lines, nxt[0])
            )
            continue
        key, sep, rest = _split_key(item)
        if sep:
            # "- key: value" opens a mapping whose further keys sit at indent + 2.
            child = indent + 2
            lines.items[lines.i] = (child, item, cur[2])
            out.append(_map(lines, child))
        else:
            lines.i += 1
            out.append(
                _value_after(lines, item, indent, cur[2])
                if item in ("|", "|-", ">", ">-")
                else _scalar(item)
            )


def load_file(path: str):
    with open(path, encoding="utf-8") as f:
        return loads(f.read())


# ---------------------------------------------------------------------------------------------------- writer

_PLAIN_OK = re.compile(
    r"^[A-Za-z0-9_./$][A-Za-z0-9_./@%+=$()~:-]*( [A-Za-z0-9_./@%+=$()~,:-]+)*$"
)


def quote(s: str) -> str:
    """A scalar string as YAML text, quoted only when needed."""
    if "\n" in s or "\r" in s:
        return json.dumps(s, ensure_ascii=False)
    if (
        s == ""
        or s in _NULL | _TRUE | _FALSE | _YAML11_BOOL
        or _INT.match(s)
        or (_FLOAT.match(s) and any(c.isdigit() for c in s))
        or not _PLAIN_OK.match(s)
        or s.startswith(("-", "?", ":", "@", "%"))
        or ": " in s
        or " #" in s
        or s.endswith(":")
        or re.match(r"^0[0-9]", s)
    ):
        return json.dumps(s, ensure_ascii=False)
    return s


def _scalar_text(v) -> str:
    if v is None:
        return "null"
    if v is True:
        return "true"
    if v is False:
        return "false"
    if isinstance(v, (int, float)):
        return json.dumps(v)
    return quote(str(v))


def _key(k) -> str:
    return _scalar_text(k) if not isinstance(k, str) else quote(k)


def dumps(value, indent: int = 0) -> str:
    """YAML text for a dict / list / scalar, ending in a newline (an empty dict or list renders {} / [])."""
    return (
        "".join(_emit(value, indent))
        if isinstance(value, (dict, list)) and value
        else _scalar_or_empty(value) + "\n"
    )


def _scalar_or_empty(v) -> str:
    if isinstance(v, dict):
        return "{}"
    if isinstance(v, list):
        return "[]"
    return _scalar_text(v)


def _multiline(v) -> bool:
    return isinstance(v, str) and "\n" in v.rstrip("\n")


def _block_text(v: str, pad: str) -> list[str]:
    body = v[:-1] if v.endswith("\n") else v
    head = "|" if v.endswith("\n") else "|-"
    return [head + "\n"] + [(pad + ln if ln else "") + "\n" for ln in body.split("\n")]


def _emit(value, indent: int) -> list[str]:
    pad = " " * indent
    out: list[str] = []
    if isinstance(value, dict):
        for k, v in value.items():
            if isinstance(v, (dict, list)) and v:
                out.append(f"{pad}{_key(k)}:\n")
                out.extend(_emit(v, indent + 2))
            elif _multiline(v):
                out.append(f"{pad}{_key(k)}: ")
                out.extend(_block_text(v, " " * (indent + 2)))
            else:
                out.append(f"{pad}{_key(k)}: {_scalar_or_empty(v)}\n")
        return out
    for v in value:
        if isinstance(v, dict) and v:
            inner = _emit(v, indent + 2)
            inner[0] = f"{pad}- " + inner[0][indent + 2 :]
            out.extend(inner)
        elif isinstance(v, list) and v:
            out.append(f"{pad}-\n")
            out.extend(_emit(v, indent + 2))
        elif _multiline(v):
            out.append(f"{pad}- ")
            out.extend(_block_text(v, " " * (indent + 2)))
        else:
            out.append(f"{pad}- {_scalar_or_empty(v)}\n")
    return out
