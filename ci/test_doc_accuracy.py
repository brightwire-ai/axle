#!/usr/bin/env python3
"""Verify CI workflow docs and root Makefile test target references.

Checks that contributor and maintainer docs match `.github/workflows/ci.yml`
and that root `Makefile` test targets reference only defined prerequisites
and existing literal paths passed to known test/command runners.

Run: python3 -m unittest discover -s ci -p 'test_doc_accuracy.py'
"""

from __future__ import annotations

import os
import re
import shlex
import unittest
from collections.abc import Iterator
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]

_MAKE_ASSIGN_RE = re.compile(
    r"^(?:(?:export|override|private)\s+)*[A-Za-z0-9_.-]+\s*(?:\?=|::=|:=|\+=|!=|=)"
)
_MAKE_CONDITIONAL_KEYWORDS = frozenset("ifeq ifneq ifdef ifndef else endif".split())
_MAKE_DIRECTIVE_KEYWORDS = frozenset(
    "define endef undefine include -include sinclude unexport vpath".split()
)
_MAKE_SELF_RE = re.compile(r"(?<!\$)\$[({]MAKE[)}]")
_INNER_MAKE_VAR_RE = re.compile(r"\$\([^()]*\)|\$\{[^{}]*\}")
_ENV_ASSIGN_RE = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*=")
_PYTHON_EXE_RE = re.compile(r"python(?:\d+(?:\.\d+)*)?")
_SHELL_KEYWORDS = frozenset("if then elif else fi do done while until { } !".split())
_SHELL_SEPARATORS = frozenset("; && || | &".split())
_REDIRECT_OPS = frozenset("> >> < << <<< <> >& <& >| &> &>>".split())
_NON_LITERAL_CHARS = set("$*?[]{}`")
_SHELL_RUNNERS = frozenset("bash sh dash zsh ksh".split())
_SHELL_VALUE_FLAGS = frozenset("-o +o -O +O --rcfile --init-file".split())
_NODE_INLINE_FLAGS = frozenset("-e --eval -p --print".split())
_NODE_VALUE_FLAGS = frozenset(
    (
        "-C -r --conditions --diagnostic-dir --env-file --env-file-if-exists"
        " --experimental-loader --import --input-type --loader"
        " --max-old-space-size --redirect-warnings --require"
        " --test-concurrency --test-coverage-branches --test-coverage-exclude"
        " --test-coverage-functions --test-coverage-include"
        " --test-coverage-lines --test-name-pattern --test-reporter"
        " --test-reporter-destination --test-rerun-failures --test-shard"
        " --test-skip-pattern --test-timeout --title --watch-path"
    ).split()
)
_PYTHON_VALUE_FLAGS = frozenset("-W -X --check-hash-based-pycs".split())
_PYTEST_VALUE_FLAGS = frozenset(
    (
        "-W -c -k -m -n -o -p -r --asyncio-mode --basetemp --capture"
        " --code-highlight --color --confcutdir --cov --cov-config --cov-report"
        " --deselect --dist --durations --durations-min --filterwarnings --html"
        " --ignore --ignore-glob --import-mode --junit-prefix --junitxml"
        " --log-cli-level --log-date-format --log-file --log-format --log-level"
        " --maxfail --override-ini --rootdir --show-capture --tb --timeout --tx"
    ).split()
)
_MAKE_VALUE_FLAGS = frozenset(
    (
        "-E -I -W -o --assume-new --assume-old --eval --include-dir"
        " --new-file --old-file --what-if"
    ).split()
)


def _iter_top_level(text: str) -> Iterator[tuple[int, str]]:
    """Yield (index, char) for characters outside $(...) and ${...} expansions."""
    closers: list[str] = []
    i = 0
    n = len(text)
    while i < n:
        ch = text[i]
        if ch == "$" and i + 1 < n and text[i + 1] in ("(", "{"):
            closers.append(")" if text[i + 1] == "(" else "}")
            i += 2
            continue
        if closers:
            if ch == "(" and closers[-1] == ")":
                closers.append(")")
            elif ch == "{" and closers[-1] == "}":
                closers.append("}")
            elif ch == closers[-1]:
                closers.pop()
            i += 1
            continue
        yield i, ch
        i += 1


def _split_make_words(text: str) -> list[str]:
    """Split Makefile text on whitespace outside $(...) and ${...} expansions."""
    words: list[str] = []
    start: int | None = None
    for i, ch in _iter_top_level(text):
        if ch.isspace():
            if start is not None:
                words.append(text[start:i])
                start = None
        elif start is None:
            start = i
    if start is not None:
        words.append(text[start:])
    return words


def _split_rule_colon(line: str) -> tuple[str, str] | None:
    """Split a Makefile line at its first rule colon outside $(...) / ${...}."""
    for i, ch in _iter_top_level(line):
        if ch in ("#", "="):
            return None
        if ch == ":":
            if line[i : i + 2] == ":=" or line[i : i + 3] == "::=":
                return None
            if line[i : i + 2] == "::":
                return line[:i], line[i + 2 :]
            return line[:i], line[i + 1 :]
    return None


def _strip_make_comment(text: str) -> str:
    """Strip an unescaped # comment outside $(...) / ${...}."""
    for i, ch in _iter_top_level(text):
        if ch == "#" and (i == 0 or text[i - 1] != "\\"):
            return text[:i]
    return text


def _split_inline_recipe(text: str) -> tuple[str, str]:
    """Split rule RHS into (prerequisites, inline_recipe) at first ; outside $(...)."""
    for i, ch in _iter_top_level(text):
        if ch == ";":
            return text[:i], text[i + 1 :]
    return text, ""


def parse_makefile(
    text: str,
) -> tuple[dict[str, list[str]], dict[str, list[str]], list[str]]:
    """Parse Makefile rules into (targets -> prereqs, targets -> recipes, pattern_targets)."""
    targets: dict[str, list[str]] = {}
    recipes: dict[str, list[str]] = {}
    pattern_targets: list[str] = []
    current_targets: list[str] = []
    in_define = False
    lines = text.splitlines()
    i = 0
    while i < len(lines):
        raw = lines[i]
        stripped = raw.strip()

        if in_define:
            if stripped == "endef":
                in_define = False
            i += 1
            continue

        if raw.startswith("\t"):
            buf = [raw[1:]]
            while buf[-1].endswith("\\") and i + 1 < len(lines):
                buf[-1] = buf[-1][:-1]
                i += 1
                nxt = lines[i]
                buf.append(nxt[1:] if nxt.startswith("\t") else nxt)
            logical = " ".join(buf)
            for t in current_targets:
                recipes.setdefault(t, []).append(logical)
            i += 1
            continue

        if not stripped or stripped.startswith("#"):
            i += 1
            continue

        joined = raw
        while joined.endswith("\\") and i + 1 < len(lines):
            joined = joined[:-1] + " " + lines[i + 1].lstrip()
            i += 1
        i += 1

        joined_stripped = joined.lstrip()
        first_word = re.split(r"[\s(]", joined_stripped, maxsplit=1)[0]
        if first_word in _MAKE_CONDITIONAL_KEYWORDS:
            continue
        if first_word == "define" or (
            first_word in ("export", "override", "private")
            and len(joined_stripped.split()) >= 2
            and joined_stripped.split()[1] == "define"
        ):
            in_define = True
            current_targets = []
            continue
        if first_word in _MAKE_DIRECTIVE_KEYWORDS:
            current_targets = []
            continue
        if _MAKE_ASSIGN_RE.match(joined_stripped):
            current_targets = []
            continue

        rule_split = _split_rule_colon(joined)
        if rule_split is None:
            current_targets = []
            continue

        lhs_raw, rhs_raw = rule_split
        rhs_clean = _strip_make_comment(rhs_raw)
        prereq_part, inline_recipe = _split_inline_recipe(rhs_clean)

        if _MAKE_ASSIGN_RE.match(prereq_part.lstrip()):
            current_targets = []
            continue

        static_split = _split_rule_colon(prereq_part)
        if static_split is not None and "%" in static_split[0]:
            prereq_part = static_split[1]

        lhs_tokens = _split_make_words(lhs_raw)
        rule_targets = [
            tok
            for tok in lhs_tokens
            if not tok.startswith(".") and "$" not in tok and "%" not in tok
        ]
        pattern_targets.extend(
            tok
            for tok in lhs_tokens
            if not tok.startswith(".") and "$" not in tok and "%" in tok
        )

        prereqs = [tok for tok in _split_make_words(prereq_part) if tok != "|"]
        current_targets = rule_targets
        for t in rule_targets:
            targets.setdefault(t, []).extend(prereqs)
            recipes.setdefault(t, [])
            if inline_recipe.strip():
                recipes[t].append(inline_recipe.strip())

    return targets, recipes, pattern_targets


def _matches_pattern_rule(name: str, pattern_targets: list[str]) -> bool:
    """Return True if name matches any GNU Make pattern rule target (with non-empty %)."""
    for pat in pattern_targets:
        if pat.count("%") != 1:
            continue
        prefix, suffix = pat.split("%", 1)
        min_len = len(prefix) + len(suffix) + 1
        candidates = [name] if "/" in pat else [name, name.rsplit("/", 1)[-1]]
        for candidate in candidates:
            if (
                len(candidate) >= min_len
                and candidate.startswith(prefix)
                and candidate.endswith(suffix)
            ):
                return True
    return False


def _is_literal_rel_path(token: str) -> bool:
    if not token or token.startswith(("/", "-", "~")) or "://" in token:
        return False
    return not any(ch in token for ch in _NON_LITERAL_CHARS)


def _normalize_rel(cwd: Path, rel: str) -> str | None:
    norm = Path(os.path.normpath((cwd / rel).as_posix())).as_posix()
    if norm == ".." or norm.startswith("../"):
        return None
    return norm


def _record_path(cwd: Path, rel: str, found: list[str]) -> None:
    if not _is_literal_rel_path(rel):
        return
    norm = _normalize_rel(cwd, rel)
    if norm is not None:
        found.append(norm)


def _step_cwd(cwd: Path | None, rel: str, found: list[str]) -> Path | None:
    if cwd is None or not _is_literal_rel_path(rel):
        return None
    norm = _normalize_rel(cwd, rel)
    if norm is None:
        return None
    found.append(norm)
    return Path(norm)


def _replace_make_vars(line: str) -> str:
    replaced = _MAKE_SELF_RE.sub("make", line)
    while True:
        nxt = _INNER_MAKE_VAR_RE.sub("$MAKEVAR", replaced)
        if nxt == replaced:
            return nxt
        replaced = nxt


def _split_shell_tokens(line: str) -> list[str]:
    cleaned = _replace_make_vars(line.lstrip().lstrip("@-+"))
    lex = shlex.shlex(cleaned, posix=True, punctuation_chars=True)
    lex.whitespace_split = True
    try:
        raw_tokens = list(lex)
    except ValueError:
        return []
    out: list[str] = []
    for tok in raw_tokens:
        if len(tok) > 1 and set(tok) <= set("();<>|&") and ("(" in tok or ")" in tok):
            buf = ""
            for ch in tok:
                if ch in ("(", ")"):
                    if buf:
                        out.append(buf)
                        buf = ""
                    out.append(ch)
                else:
                    buf += ch
            if buf:
                out.append(buf)
        else:
            out.append(tok)
    return out


def _strip_redirections(cmd: list[str]) -> list[str]:
    args: list[str] = []
    idx = 0
    while idx < len(cmd):
        tok = cmd[idx]
        if tok in _REDIRECT_OPS:
            idx += 2
        elif tok.isdigit() and idx + 1 < len(cmd) and cmd[idx + 1] in _REDIRECT_OPS:
            idx += 3
        elif len(tok) >= 2 and tok[0].isdigit() and tok[1:] in _REDIRECT_OPS:
            idx += 2
        else:
            args.append(tok)
            idx += 1
    return args


def _extract_cd_target(args: list[str]) -> str | None:
    i = 1
    while i < len(args):
        tok = args[i]
        if tok == "--":
            i += 1
            break
        if tok.startswith("-") and tok != "-":
            i += 1
            continue
        break
    return args[i] if i < len(args) else None


def _unwrap_command(
    args: list[str], cwd: Path | None, found: list[str]
) -> tuple[list[str], Path | None]:
    """Strip leading VAR=VAL assignments and exec/command/env wrappers."""
    cmd_cwd = cwd
    i = 0
    while i < len(args):
        tok = args[i]
        if _ENV_ASSIGN_RE.match(tok):
            i += 1
            continue
        if tok == "exec":
            i += 1
            while i < len(args) and args[i].startswith("-"):
                flag = args[i]
                i += 1
                if flag == "--":
                    break
                if flag == "-a" and i < len(args):
                    i += 1
            continue
        if tok == "command":
            i += 1
            while i < len(args) and args[i].startswith("-"):
                flag = args[i]
                i += 1
                if flag == "--":
                    break
                if flag in ("-v", "-V") or (
                    not flag.startswith("--") and ("v" in flag[1:] or "V" in flag[1:])
                ):
                    return [], cmd_cwd
            continue
        if tok == "env":
            i += 1
            while i < len(args) and args[i].startswith("-"):
                flag = args[i]
                i += 1
                if flag == "--":
                    break
                if flag in ("-S", "--split-string") or flag.startswith(
                    "--split-string="
                ):
                    return [], cmd_cwd
                if flag in ("-u", "--unset") and i < len(args):
                    i += 1
                elif flag in ("-C", "--chdir") and i < len(args):
                    cmd_cwd = _step_cwd(cmd_cwd, args[i], found)
                    i += 1
                elif flag.startswith("--chdir="):
                    cmd_cwd = _step_cwd(cmd_cwd, flag.split("=", 1)[1], found)
            continue
        break
    return args[i:], cmd_cwd


def _extract_shell_script_path(args: list[str], cwd: Path, found: list[str]) -> None:
    i = 1
    while i < len(args):
        tok = args[i]
        if tok == "--":
            i += 1
            break
        if tok in _SHELL_VALUE_FLAGS:
            i += 2
            continue
        if tok.startswith(("-", "+")) and tok != "-":
            if not tok.startswith("--"):
                flags = tok[1:]
                if "c" in flags or "s" in flags:
                    return
                if flags.endswith(("o", "O")):
                    i += 2
                    continue
            i += 1
            continue
        break
    if i < len(args):
        _record_path(cwd, args[i], found)


def _extract_node_paths(args: list[str], cwd: Path, found: list[str]) -> None:
    is_test_runner = False
    positionals: list[str] = []
    i = 1
    after_ddash = False
    while i < len(args):
        tok = args[i]
        if not after_ddash:
            if tok == "--":
                after_ddash = True
                i += 1
                continue
            if tok in _NODE_INLINE_FLAGS or tok.startswith(("--eval=", "--print=")):
                return
            if tok == "--test":
                is_test_runner = True
                i += 1
                continue
            if tok in _NODE_VALUE_FLAGS:
                i += 2
                continue
            if tok.startswith("-"):
                if not tok.startswith("--") and ("e" in tok[1:] or "p" in tok[1:]):
                    return
                i += 1
                continue
        positionals.append(tok)
        if not is_test_runner:
            break
        i += 1

    for pos in positionals:
        _record_path(cwd, pos, found)


def _extract_pytest_paths(mod_args: list[str], cwd: Path, found: list[str]) -> None:
    i = 0
    after_ddash = False
    while i < len(mod_args):
        tok = mod_args[i]
        if not after_ddash:
            if tok == "--":
                after_ddash = True
                i += 1
                continue
            if tok in _PYTEST_VALUE_FLAGS:
                i += 2
                continue
            if tok.startswith("-"):
                i += 1
                continue
        _record_path(cwd, tok.split("::", 1)[0], found)
        i += 1


def _extract_unittest_paths(mod_args: list[str], cwd: Path, found: list[str]) -> None:
    if not mod_args:
        return
    if mod_args[0] == "discover":
        start_dir: str | None = None
        top_dir: str | None = None
        positionals: list[str] = []
        i = 1
        while i < len(mod_args):
            tok = mod_args[i]
            if tok in ("-s", "--start-directory") and i + 1 < len(mod_args):
                start_dir = mod_args[i + 1]
                i += 2
            elif tok.startswith("-s") and len(tok) > 2:
                start_dir = tok[2:]
                i += 1
            elif tok.startswith("--start-directory="):
                start_dir = tok.split("=", 1)[1]
                i += 1
            elif tok in ("-t", "--top-level-directory") and i + 1 < len(mod_args):
                top_dir = mod_args[i + 1]
                i += 2
            elif tok.startswith("-t") and len(tok) > 2:
                top_dir = tok[2:]
                i += 1
            elif tok.startswith("--top-level-directory="):
                top_dir = tok.split("=", 1)[1]
                i += 1
            elif tok in ("-p", "--pattern", "-k") and i + 1 < len(mod_args):
                i += 2
            elif tok.startswith("-"):
                i += 1
            else:
                positionals.append(tok)
                i += 1
        if start_dir is None and positionals:
            start_dir = positionals[0]
        if top_dir is None and len(positionals) >= 3:
            top_dir = positionals[2]
        if start_dir:
            _record_path(cwd, start_dir, found)
        if top_dir:
            _record_path(cwd, top_dir, found)
        return

    i = 0
    while i < len(mod_args):
        tok = mod_args[i]
        if tok == "-k" and i + 1 < len(mod_args):
            i += 2
        elif tok.startswith("-"):
            i += 1
        else:
            if "/" in tok or tok.endswith(".py"):
                _record_path(cwd, tok, found)
            i += 1


def _extract_python_paths(args: list[str], cwd: Path, found: list[str]) -> None:
    i = 1
    while i < len(args):
        tok = args[i]
        if tok == "--":
            if i + 1 < len(args):
                _record_path(cwd, args[i + 1], found)
            return
        if tok == "-":
            return
        if tok in _PYTHON_VALUE_FLAGS:
            i += 2
            continue
        if tok.startswith("-") and not tok.startswith("--"):
            flags = tok[1:]
            for idx, ch in enumerate(flags):
                if ch == "c":
                    return
                if ch == "m":
                    rest = flags[idx + 1 :]
                    if rest:
                        mod_name, mod_args = rest, args[i + 1 :]
                    elif i + 1 < len(args):
                        mod_name, mod_args = args[i + 1], args[i + 2 :]
                    else:
                        return
                    if mod_name == "pytest":
                        _extract_pytest_paths(mod_args, cwd, found)
                    elif mod_name == "unittest":
                        _extract_unittest_paths(mod_args, cwd, found)
                    return
                if ch in ("W", "X"):
                    if idx + 1 == len(flags):
                        i += 1
                    break
            i += 1
            continue
        if tok.startswith("--"):
            i += 1
            continue
        _record_path(cwd, tok, found)
        return


def _extract_make_paths(args: list[str], cwd: Path, found: list[str]) -> None:
    dirs: list[str] = []
    files: list[str] = []
    i = 1
    while i < len(args):
        tok = args[i]
        if tok == "--":
            break
        if tok in ("-C", "--directory") and i + 1 < len(args):
            dirs.append(args[i + 1])
            i += 2
        elif tok.startswith("-C") and len(tok) > 2:
            dirs.append(tok[2:])
            i += 1
        elif tok.startswith("--directory="):
            dirs.append(tok.split("=", 1)[1])
            i += 1
        elif tok in ("-f", "--file", "--makefile") and i + 1 < len(args):
            files.append(args[i + 1])
            i += 2
        elif tok.startswith("-f") and len(tok) > 2:
            files.append(tok[2:])
            i += 1
        elif tok.startswith(("--file=", "--makefile=")):
            files.append(tok.split("=", 1)[1])
            i += 1
        elif tok in _MAKE_VALUE_FLAGS:
            i += 2
        else:
            i += 1

    make_cwd: Path | None = cwd
    for d in dirs:
        make_cwd = _step_cwd(make_cwd, d, found)
        if make_cwd is None:
            break

    if make_cwd is not None:
        for f in files:
            if f != "-":
                _record_path(make_cwd, f, found)


def _extract_pkg_manager_dir_paths(
    name: str, args: list[str], cwd: Path, found: list[str]
) -> None:
    dir_flags = {"npm": ("--prefix",), "pnpm": ("-C", "--dir"), "yarn": ("--cwd",)}[
        name
    ]
    i = 1
    while i < len(args):
        tok = args[i]
        if tok == "--":
            break
        if tok in dir_flags and i + 1 < len(args):
            _record_path(cwd, args[i + 1], found)
            i += 2
            continue
        if name == "pnpm" and tok.startswith("-C") and len(tok) > 2:
            _record_path(cwd, tok[2:], found)
            i += 1
            continue
        for flag in dir_flags:
            if flag.startswith("--") and tok.startswith(f"{flag}="):
                _record_path(cwd, tok.split("=", 1)[1], found)
                break
        i += 1


def _extract_cmd_paths(
    cmd: list[str], cwd_stack: list[Path | None], found: list[str]
) -> None:
    if not cmd:
        return
    args = _strip_redirections(cmd)
    if not args:
        return

    cd_idx = 0
    while cd_idx < len(args) and _ENV_ASSIGN_RE.match(args[cd_idx]):
        cd_idx += 1
    if cd_idx < len(args) and args[cd_idx] == "cd":
        target = _extract_cd_target(args[cd_idx:])
        cwd_stack[-1] = (
            _step_cwd(cwd_stack[-1], target, found) if target is not None else None
        )
        return

    args, cmd_cwd = _unwrap_command(args, cwd_stack[-1], found)
    if not args or cmd_cwd is None:
        return

    exe = args[0]
    if "/" in exe and _is_literal_rel_path(exe):
        _record_path(cmd_cwd, exe, found)
        return

    name = Path(exe).name
    if name in _SHELL_RUNNERS:
        _extract_shell_script_path(args, cmd_cwd, found)
    elif name in ("source", ".") and len(args) >= 2:
        _record_path(cmd_cwd, args[1], found)
    elif name == "node":
        _extract_node_paths(args, cmd_cwd, found)
    elif _PYTHON_EXE_RE.fullmatch(name):
        _extract_python_paths(args, cmd_cwd, found)
    elif name == "pytest" or name.startswith("pytest-"):
        _extract_pytest_paths(args[1:], cmd_cwd, found)
    elif name in ("make", "gmake"):
        _extract_make_paths(args, cmd_cwd, found)
    elif name in ("npm", "pnpm", "yarn"):
        _extract_pkg_manager_dir_paths(name, args, cmd_cwd, found)


def extract_recipe_paths(recipe_lines: list[str]) -> list[str]:
    """Extract literal repository-relative paths passed to known runners in recipes."""
    found: list[str] = []
    for line in recipe_lines:
        tokens = _split_shell_tokens(line)
        cwd_stack: list[Path | None] = [Path(".")]
        cmd: list[str] = []

        for tok in tokens:
            if tok == "(":
                _extract_cmd_paths(cmd, cwd_stack, found)
                cmd = []
                cwd_stack.append(cwd_stack[-1])
            elif tok == ")":
                _extract_cmd_paths(cmd, cwd_stack, found)
                cmd = []
                if len(cwd_stack) > 1:
                    cwd_stack.pop()
            elif tok in _SHELL_SEPARATORS or (not cmd and tok in _SHELL_KEYWORDS):
                _extract_cmd_paths(cmd, cwd_stack, found)
                cmd = []
            else:
                cmd.append(tok)
        _extract_cmd_paths(cmd, cwd_stack, found)

    return found


def _prereq_is_satisfied(
    prereq: str,
    targets: dict[str, list[str]],
    pattern_targets: list[str],
    root: Path,
) -> bool:
    if "$" in prereq or "%" in prereq:
        return True
    if prereq in targets or _matches_pattern_rule(prereq, pattern_targets):
        return True
    return (root / prereq).exists()


def check_makefile_test_targets(
    makefile_text: str, root: Path
) -> tuple[list[str], list[tuple[str, str]]]:
    """Return (missing_test_prereqs, missing_recipe_paths) for Makefile test targets."""
    targets, recipes, pattern_targets = parse_makefile(makefile_text)
    if "test" not in targets:
        return ["test (target not defined)"], []

    test_targets = {t for t in targets if t == "test" or t.startswith("test-")}
    queue = list(test_targets)
    while queue:
        current = queue.pop()
        for dep in targets.get(current, []):
            if dep in targets and dep not in test_targets:
                test_targets.add(dep)
                queue.append(dep)

    missing_prereqs: list[str] = []
    seen_missing: set[str] = set()
    ordered_targets = ["test", *sorted(t for t in test_targets if t != "test")]
    for target in ordered_targets:
        for prereq in targets.get(target, []):
            if prereq in seen_missing:
                continue
            if not _prereq_is_satisfied(prereq, targets, pattern_targets, root):
                seen_missing.add(prereq)
                missing_prereqs.append(prereq)

    missing_paths: list[tuple[str, str]] = []
    for target in sorted(test_targets):
        for rel in extract_recipe_paths(recipes.get(target, [])):
            if not (root / rel).exists():
                missing_paths.append((target, rel))

    return missing_prereqs, missing_paths


def read(rel: str) -> str:
    return (ROOT / rel).read_text(encoding="utf-8")


def job_blocks(ci: str) -> list[tuple[str, str]]:
    """Top-level jobs in ci.yml, each as (job id, block text)."""
    body = ci.split("\njobs:\n", 1)[1]
    blocks: list[tuple[str, str]] = []
    name = ""
    buf: list[str] = []
    for line in body.splitlines():
        if line.startswith("  ") and not line.startswith("   ") and line.endswith(":"):
            if name:
                blocks.append((name, "\n".join(buf)))
            name = line.strip()[:-1]
            buf = [line]
        elif name:
            buf.append(line)
    if name:
        blocks.append((name, "\n".join(buf)))
    return blocks


class CiWorkflowFactsTest(unittest.TestCase):
    """The claims the docs make are the workflow's own behavior."""

    def test_ci_runs_on_pull_requests_main_pushes_and_the_merge_queue(self):
        header = read(".github/workflows/ci.yml").split("\njobs:\n", 1)[0]
        self.assertIn("pull_request:", header)
        self.assertIn("branches: [main]", header)
        self.assertIn("merge_group:", header)
        self.assertIn("does not publish or deploy", header)

    def test_lint_is_the_only_job_without_a_draft_skip(self):
        ci = read(".github/workflows/ci.yml")
        always = [
            name for name, block in job_blocks(ci) if "pull_request.draft" not in block
        ]
        self.assertEqual(always, ["lint"])
        lint = dict(job_blocks(ci))["lint"]
        self.assertIn("run: make lint", lint)
        self.assertNotIn("continue-on-error", lint)
        self.assertIn("Branch protection is unchanged", lint)

    def test_ci_required_aggregator_covers_all_ci_jobs(self):
        ci = read(".github/workflows/ci.yml")
        jobs = dict(job_blocks(ci))
        self.assertIn("ci-required", jobs)
        agg = jobs["ci-required"]
        self.assertIn("name: ci required", agg)
        self.assertIn("pull_request.draft", agg)
        for job_id in jobs:
            if job_id == "ci-required":
                continue
            self.assertIn(f"- {job_id}", agg, f"ci-required must depend on {job_id}")


class DocAccuracyTest(unittest.TestCase):
    def test_readme_lint_job_is_blocking_and_not_required(self):
        checks = read("README.md").split("## Checks\n", 1)[1].split("\n## ", 1)[0]
        guide = read("ci/README.md")
        self.assertIn("fails when it exits non-zero", guide)
        self.assertIn("Branch protection is unchanged", guide)
        self.assertNotIn("report-only", checks)
        self.assertIn("fails the workflow", checks)
        self.assertIn("not yet a required check", checks)

    def test_maintainer_matches_draft_skip_and_main_pushes(self):
        text = read("MAINTAINER.md")
        self.assertNotIn("Pull-request checks only", text)
        self.assertNotIn(
            "Draft pull requests skip `.github/workflows/ci.yml`.",
            text,
        )
        self.assertNotIn(
            "Draft pull requests skip `.github/workflows/ci.yml` on purpose",
            text,
        )
        self.assertNotIn("merge-queue commits", text)
        self.assertNotIn("except `lint`", text)
        rows = [
            line
            for line in text.splitlines()
            if line.startswith("| `.github/workflows/ci.yml`")
        ]
        self.assertEqual(
            rows,
            [
                "| `.github/workflows/ci.yml` | Runs on pull requests, merge groups, "
                "and nightly/manual runs on `main`. It does not publish or deploy. "
                "Draft pull requests skip the non-lint check jobs |",
            ],
        )
        self.assertIn(
            "Draft pull requests skip the non-lint check jobs in "
            "`.github/workflows/ci.yml`, and `lint` still runs. "
            "Ready for review is what runs the skipped jobs.",
            text,
        )
        self.assertIn(
            "Draft pull requests skip the non-lint check jobs in "
            "`.github/workflows/ci.yml`; ready-for-review runs the rest.",
            text,
        )

    def test_cursor_rule_keeps_identifiers_in_fleet_repos(self):
        rule = read(".cursor/rules/axle.mdc")
        self.assertNotIn("belong in the fleet repositories and in `docs/`", rule)
        self.assertIn("live only in the fleet repositories", rule)
        self.assertIn("`example.com`", rule)


class RootMakefileTestTargetsTest(unittest.TestCase):
    """Root Makefile test targets only name existing paths and defined prerequisites."""

    def test_root_makefile_test_prereqs_are_defined(self):
        text = read("Makefile")
        targets, _, _ = parse_makefile(text)
        self.assertIn("test", targets)
        self.assertTrue(targets["test"], "test target must list prerequisites")
        missing_prereqs, _ = check_makefile_test_targets(text, ROOT)
        self.assertEqual(missing_prereqs, [])

    def test_root_makefile_test_recipe_paths_exist(self):
        text = read("Makefile")
        targets, recipes, _ = parse_makefile(text)
        checked = [
            rel
            for t in targets
            if t == "test" or t.startswith("test-")
            for rel in extract_recipe_paths(recipes.get(t, []))
        ]
        self.assertTrue(checked, "expected literal repository paths in test recipes")
        self.assertIn("tools/oss/test_export.sh", checked)
        self.assertIn("services/llm-proxy-hooks/tests", checked)
        self.assertIn("tools/modeleval", checked)
        self.assertIn("ci", checked)
        _, missing_paths = check_makefile_test_targets(text, ROOT)
        self.assertEqual(missing_paths, [])

    def test_checker_rejects_missing_prereqs_and_missing_runner_paths(self):
        broken = (
            ".PHONY: test test-missing-prereq test-broken test-runners\n"
            "test-broken:\n"
            "\tnode --test tools/nonexistent-suite/sample.test.mjs\n"
            '\t@if [ "$$(uname -s)" = "Linux" ]; then \\\n'
            "\t\tbash tools/nonexistent-suite/run.sh; \\\n"
            "\telse \\\n"
            '\t\techo "Skipping tools/nonexistent-suite/run.sh on $$(uname -s) (Linux/GNU)."; \\\n'
            "\tfi\n"
            "test-runners:\n"
            "\tsh -eu tools/nonexistent-sh/check.sh --out tmp/not-checked.txt\n"
            "\tpython3 tools/nonexistent-py/script.py arg/not-checked\n"
            "\tpython3 -m pytest -q -k 'a/b' tools/nonexistent-pytest/test_a.py::TestA::test_1\n"
            "\tpython3 -m unittest discover -s tools/nonexistent-unittest -p 'test_*.py'\n"
            "\t(cd tools/nonexistent-cd && npm test)\n"
            "\t$(MAKE) -j -C tools/nonexistent-make test\n"
            "\tnpm --prefix tools/nonexistent-npm test\n"
            "test: test-broken test-runners test-missing-prereq\n"
        )
        missing_prereqs, missing_paths = check_makefile_test_targets(broken, ROOT)
        self.assertEqual(missing_prereqs, ["test-missing-prereq"])
        self.assertEqual(
            missing_paths,
            [
                ("test-broken", "tools/nonexistent-suite/sample.test.mjs"),
                ("test-broken", "tools/nonexistent-suite/run.sh"),
                ("test-runners", "tools/nonexistent-sh/check.sh"),
                ("test-runners", "tools/nonexistent-py/script.py"),
                ("test-runners", "tools/nonexistent-pytest/test_a.py"),
                ("test-runners", "tools/nonexistent-unittest"),
                ("test-runners", "tools/nonexistent-cd"),
                ("test-runners", "tools/nonexistent-make"),
                ("test-runners", "tools/nonexistent-npm"),
            ],
        )

    def test_checker_ignores_non_runner_args_inline_code_and_redirections(self):
        makefile = (
            "test-safe:\n"
            "\t@echo 'missing/path/in/echo'\n"
            "\t@grep -q 'missing/pattern' README.md >/dev/null 2>&1\n"
            "\t@sed 's/foo/bar/' README.md >tmp/ignored-output.txt 2>/dev/null\n"
            "\t@bash -euo pipefail -c 'echo missing/inline/path'\n"
            "\t@sh -s < README.md\n"
            "\t@python3 -c 'print(\"missing/inline/path\")'\n"
            "\t@node -e 'console.log(\"missing/inline/path\")'\n"
            "\t@bash tools/oss/test_export.sh --report tmp/nonexistent-out.json 2>/dev/null\n"
            "\t@python3 -m pytest -q -k 'a/b' --junitxml tmp/junit.xml services/llm-proxy-hooks/tests 2>&1\n"
            "\t@python3 -m unittest discover -s ci -p 'nonexistent-pattern*.py'\n"
            "\t@python3 -m unittest ci.test_doc_accuracy\n"
            "\t@for d in $(notdir $(wildcard charts/*)); do (cd charts/$$d && bash tests/run.sh); done\n"
            "\t@(cd ../outside-repo && bash run.sh)\n"
            "test: test-safe\n"
        )
        missing_prereqs, missing_paths = check_makefile_test_targets(makefile, ROOT)
        self.assertEqual(missing_prereqs, [])
        self.assertEqual(missing_paths, [])

    def test_checker_ignores_var_file_pattern_prereqs_and_target_var_assignments(self):
        makefile = (
            "EXTRA_TESTS ?=\n"
            "export CI_MODE := 1\n"
            "test: PYTHONPATH := ci:tools\n"
            "test-ok: export PYTEST_ADDOPTS += -q\n"
            "test-ok: override MODE = fast\n"
            "test-%:\n"
            "\t@bash tools/oss/test_export.sh\n"
            "test-static: test-%: Makefile\n"
            "\t@bash tools/oss/test_export.sh\n"
            "test-ok: Makefile README.md $(EXTRA_TESTS) $(filter-out skip, $(EXTRA_TESTS))\n"
            "\t@bash tools/oss/test_export.sh\n"
            "test: test-ok test-static test-dynamic $(EXTRA_TESTS) Makefile\n"
        )
        missing_prereqs, missing_paths = check_makefile_test_targets(makefile, ROOT)
        self.assertEqual(missing_prereqs, [])
        self.assertEqual(missing_paths, [])
