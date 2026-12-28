"""Generated-block drift between a fleet and the generator of the release it is adopting.

adopt-release moves pins. A fleet rendered earlier keeps the generated blocks of that day, so a later
generator (gateway signing, Pulse links, the hub Pulse profile) never shows up. This module compares
each generated block with the body that generator would write, redacts secret-like values in the
diff, and refuses to apply a block when a secret or input the new body assumes is missing.
"""

from __future__ import annotations

import difflib
import json
import os
import re

from . import blocks, yamlio

# A true flag in the new body assumes this vault secret. The chart's ExternalSecret will not sync
# until the secret exists. A public half is what the block names; mint-platform-secrets.sh can
# derive it from the private half, but the block is still not applied until the public half exists.
STORE_FLAGS = {
    "publicKeyFromStore": "platform--governed-gateway--PUBLIC_KEY",
    "jwtPublicKeyFromStore": "platform--control-api--TENANT_JWT_PUBLIC_KEY",
}
DERIVED_FROM = {
    "platform--governed-gateway--PUBLIC_KEY": "platform--governed-gateway--SIGNING_KEY",
    "platform--control-api--TENANT_JWT_PUBLIC_KEY": (
        "platform--control-api--TENANT_JWT_SIGNING_KEY"
    ),
}
SKIP_DIRS = {".git", ".axle-replay", "tools", "__pycache__"}
SKIP_FILES = {".axle-fleet.yaml"}
RELEASE_RE = re.compile(
    r"^(main|0\.0\.0-dev\.[0-9]{14}|v[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?)$"
)
_PEM = re.compile(
    r"-----BEGIN [A-Z0-9 ]+-----.*?-----END [A-Z0-9 ]+-----",
    re.DOTALL,
)
_SK = re.compile(r"sk-[A-Za-z0-9_-]{6,}")
_SENSITIVE_LINE = re.compile(
    r"(?im)^(?P<prefix>\s*(?:-\s*)?[A-Za-z0-9_.\"']*"
    r"(?:password|secret|token|privatekey|api_key|apikey|credential)"
    r"[A-Za-z0-9_.\"']*\s*:\s*)(?P<val>.+?)\s*$"
)
_RELEASE_LINE = re.compile(r"(?m)^(release:\s*)([\"']?)([^\"'\s]+)([\"']?)\s*$")
_RELEASE_JSON = re.compile(r'("release"\s*:\s*")([^"]*)(")')
_SECRET_NAME = re.compile(r"^(platform|admin|tenant|int)--")
MAX_DIFF_LINES = 120
MAX_REPORT = 40000


class DriftError(ValueError):
    pass


_SECRET_KEY = re.compile(
    r"(?i)(?:^|[_\-])(?:password|secret|token|private_?key|api_?key|credential|authorization)s?(?:$|[_\-])"
)
_PRIVATE_PEM = re.compile(
    r"-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----"
    r".*?-----END (?:RSA |EC |OPENSSH )?PRIVATE KEY-----",
    re.DOTALL,
)


def _secret_field(key: str | None) -> bool:
    """A field whose value is a secret, not a path that merely contains the word secret."""
    if not key or "/" in key:
        return False
    return bool(_SECRET_KEY.search(key))


def _secret_string(value: str) -> bool:
    return bool(_PRIVATE_PEM.search(value) or _SK.search(value))


def scrub_replay(value, key: str | None = None):
    """A copy of render inputs safe to commit. Secret values become null. Names stay.

    A Terraform output marked sensitive loses its value. A private key or an sk- token is
    removed wherever it sits. A password, secret, token, or key field keeps a logical secret
    name (platform--, admin--, tenant--, int--) and drops anything else that is not a name.
    """
    if isinstance(value, dict):
        # A sensitive Terraform output drops a secret value and keeps a public one (a CA
        # certificate, a secret name). The output's own name is the field name.
        if value.get("sensitive") is True and "value" in value:
            inner = scrub_replay(value["value"], key)
            return {
                k: (inner if k == "value" else scrub_replay(v, k))
                for k, v in value.items()
            }
        return {k: scrub_replay(v, k) for k, v in value.items()}
    if isinstance(value, list):
        return [scrub_replay(item, key) for item in value]
    if not isinstance(value, str):
        return value
    if _secret_string(value):
        return None
    if (
        _secret_field(key)
        and not _SECRET_NAME.match(value)
        and not value.startswith(("http://", "https://"))
        and "@" not in value
    ):
        return None
    return value


def scrub_json_text(text: str) -> str:
    data = json.loads(text)
    scrubbed = scrub_replay(data)
    if scrubbed == data:
        return text if text.endswith("\n") else text + "\n"
    return json.dumps(scrubbed, indent=2) + "\n"


def scrub_yaml_text(text: str) -> str:
    data = yamlio.loads(text)
    scrubbed = scrub_replay(data)
    if scrubbed == data:
        return text if text.endswith("\n") else text + "\n"
    return yamlio.dumps(scrubbed)


def template_gate(
    manifest: dict | None, observed: str | None, signature_ok: bool
) -> str:
    """use or skip. A manifest digest must match the bytes. A signature allows an unlisted artifact.
    A mismatch never wins, even when some other signature checked out.
    """
    entry = None
    if isinstance(manifest, dict):
        raw = manifest.get("fleetTemplate")
        if isinstance(raw, dict):
            entry = raw
    expected = str(entry.get("digest")) if entry and entry.get("digest") else ""
    if expected:
        return "use" if observed == expected else "skip"
    if signature_ok and observed:
        return "use"
    return "skip"


def redact(text: str) -> str:
    """Replace secret-like values. Secret names, digests and ordinary config stay."""
    text = _PEM.sub("[redacted]", text)

    def repl(match: re.Match[str]) -> str:
        raw = match.group("val").strip().strip("'\"")
        if raw.lower() in {"true", "false", "null", "~", "{}", "[]", ""}:
            return match.group(0)
        if _SECRET_NAME.match(raw):
            return match.group(0)
        return match.group("prefix") + "[redacted]"

    text = _SENSITIVE_LINE.sub(repl, text)
    return _SK.sub("[redacted]", text)


def kv_secret_name(logical: str) -> str:
    """platform--group--SOME_KEY -> platform--group--SOME-KEY (Key Vault name)."""
    parts = logical.split("--")
    if len(parts) != 3:
        return logical.replace("_", "-")
    return f"{parts[0]}--{parts[1]}--{parts[2].replace('_', '-')}"


def rewrite_release(text: str, release: str) -> str:
    """Point the answers' release field at the release being adopted, without dumping the file."""
    if not RELEASE_RE.match(release):
        raise DriftError(f"release {release!r} is not a release name")
    new, n = _RELEASE_LINE.subn(rf"\g<1>\g<2>{release}\g<4>", text, count=1)
    if n == 1 and new != text:
        return new
    if n == 1 and release in text:
        return text
    new, n = _RELEASE_JSON.subn(rf"\g<1>{release}\3", text, count=1)
    if n != 1:
        raise DriftError("answers have no release field to set to the adopted release")
    return new


def _walk(node, found: set[str]) -> None:
    if isinstance(node, dict):
        for key, value in node.items():
            if key in STORE_FLAGS and value is True:
                found.add(STORE_FLAGS[key])
            _walk(value, found)
    elif isinstance(node, list):
        for value in node:
            _walk(value, found)


def assumptions(body: str) -> set[str]:
    """Vault secrets a generated block body assumes (FromStore flags that are true)."""
    if not body.strip():
        return set()
    try:
        data = yamlio.loads(body)
    except yamlio.YamlError:
        return set()
    found: set[str] = set()
    _walk(data, found)
    return found


def same_body(left: str, right: str) -> bool:
    if not left.strip() and not right.strip():
        return True
    try:
        return yamlio.loads(left) == yamlio.loads(right)
    except yamlio.YamlError:
        return left == right


def _terminated(text: str) -> str:
    if not text or text.endswith("\n"):
        return text
    return text + "\n"


def block_diff(rel: str, bid: str, before: str, after: str) -> str:
    """Unified diff of one block. Both sides are redacted before the diff is built."""
    red_before, red_after = _terminated(redact(before)), _terminated(redact(after))
    if red_before == red_after and before != after:
        return "(diff omitted: only secret-like values differ)\n"
    lines = list(
        difflib.unified_diff(
            red_before.splitlines(True),
            red_after.splitlines(True),
            fromfile=f"a/{rel}#{bid}",
            tofile=f"b/{rel}#{bid}",
            n=2,
        )
    )
    if not lines:
        return "(no textual diff)\n"
    if len(lines) > MAX_DIFF_LINES:
        lines = lines[:MAX_DIFF_LINES]
        lines.append("[diff truncated]\n")
    return "".join(lines)


def bodies(root: str) -> dict[tuple[str, str], str]:
    """(relative path, block id) -> body, for every generated block under root."""
    out: dict[tuple[str, str], str] = {}
    for dirpath, dirnames, filenames in os.walk(root):
        dirnames[:] = sorted(d for d in dirnames if d not in SKIP_DIRS)
        for name in sorted(filenames):
            if not name.endswith((".yaml", ".yml")):
                continue
            path = os.path.join(dirpath, name)
            rel = os.path.relpath(path, root)
            if rel in SKIP_FILES or rel.startswith(".axle-replay/"):
                continue
            with open(path, encoding="utf-8") as handle:
                text = handle.read()
            try:
                found = blocks.parse(text, rel)
            except blocks.BlockError:
                continue
            for bid, _begin, _end, _indent in found:
                out[(rel, bid)] = blocks.body_of(text, bid) or ""
    return out


def previously_rendered(fleet: str) -> set[str]:
    path = os.path.join(fleet, ".axle-fleet.yaml")
    try:
        meta = yamlio.load_file(path) or {}
    except (OSError, yamlio.YamlError):
        return set()
    return set((meta.get("generated") or {}).get("blocks") or [])


def platform_vault(fleet: str) -> str:
    path = os.path.join(fleet, ".axle-fleet.yaml")
    try:
        meta = yamlio.load_file(path) or {}
    except (OSError, yamlio.YamlError):
        return ""
    return str(
        (meta.get("generated") or {}).get("install", {}).get("platformVault") or ""
    )


class Item:
    def __init__(
        self,
        rel: str,
        bid: str,
        action: str,
        before: str = "",
        after: str = "",
        missing: list[str] | None = None,
        note: str = "",
    ):
        self.rel, self.bid, self.action = rel, bid, action
        self.before, self.after = before, after
        self.missing = missing or []
        self.note = note

    @property
    def name(self) -> str:
        return f"{self.rel}#{self.bid}"


def secret_delta(fleet: str, desired_root: str) -> set[str]:
    """Secrets the drifted blocks newly assume, plus the private half of each public half."""
    current, desired = bodies(fleet), bodies(desired_root)
    names: set[str] = set()
    for key in set(current) & set(desired):
        if same_body(current[key], desired[key]):
            continue
        names |= assumptions(desired[key]) - assumptions(current[key])
    names |= {DERIVED_FROM[name] for name in names if name in DERIVED_FROM}
    return names


def classify(
    fleet: str,
    desired_root: str,
    present: set[str],
    verified: bool,
) -> list[Item]:
    """Drift items. `present` is the logical secret names that exist. `verified` is false when the
    vault could not be read: a block that needs a secret is then held.
    """
    current = bodies(fleet)
    desired = bodies(desired_root)
    prior = previously_rendered(fleet)
    items: list[Item] = []
    for key in sorted(set(current) | set(desired)):
        rel, bid = key
        ident = f"{rel}#{bid}"
        before = current.get(key)
        after = desired.get(key)
        if before is None:
            if ident in prior:
                items.append(
                    Item(
                        rel, bid, "adopted", note="markers were removed; left as it is"
                    )
                )
            else:
                items.append(
                    Item(
                        rel,
                        bid,
                        "new",
                        after=after or "",
                        note="new in this generator; not inserted",
                    )
                )
            continue
        if after is None or same_body(before, after):
            continue
        needed = sorted(assumptions(after) - assumptions(before))
        if not needed:
            items.append(Item(rel, bid, "apply", before, after))
            continue
        if not verified:
            items.append(
                Item(
                    rel,
                    bid,
                    "hold",
                    before,
                    after,
                    needed,
                    note="the platform vault could not be checked",
                )
            )
            continue
        missing = [name for name in needed if name not in present]
        if missing:
            items.append(Item(rel, bid, "hold", before, after, missing))
        else:
            items.append(Item(rel, bid, "apply", before, after))
    return items


def apply_items(fleet: str, items: list[Item]) -> list[str]:
    """Replace the bodies of items whose action is apply. Returns the files written."""
    by_file: dict[str, dict[str, str]] = {}
    for item in items:
        if item.action == "apply":
            by_file.setdefault(item.rel, {})[item.bid] = item.after
    written = []
    for rel, blk in sorted(by_file.items()):
        path = os.path.join(fleet, rel)
        with open(path, encoding="utf-8") as handle:
            text = handle.read()
        new, filled = blocks.fill(text, blk, rel)
        if filled and new != text:
            with open(path, "w", encoding="utf-8") as handle:
                handle.write(new)
            written.append(rel)
    return written


def _hold_lines(item: Item, vault: str, present: set[str]) -> list[str]:
    lines = [f"- `{item.rel}` block `{item.bid}`"]
    if item.note:
        lines.append(f"  - {item.note}")
    where = f"vault `{vault}`" if vault else "the platform vault"
    for name in item.missing:
        priv = DERIVED_FROM.get(name)
        extra = ""
        if priv:
            if priv in present:
                extra = (
                    f" `mint-platform-secrets.sh` derives this public half from `{priv}`"
                    " when that private key is present."
                )
            else:
                extra = (
                    f" `{priv}` is also absent, so the public half cannot be derived"
                    " until that private key exists."
                )
        lines.append(f"  - `{name}` is missing from {where}.{extra}")
    return lines


def render_report(
    release: str,
    items: list[Item],
    vault: str,
    present: set[str],
    preamble: str = "",
) -> str:
    if preamble:
        return preamble if preamble.endswith("\n") else preamble + "\n"
    lines = [
        "### Generated-block drift",
        "",
        f"Release `{release}`. Secret-like values in the diffs are `[redacted]`.",
        "",
    ]
    if not items:
        lines.append(
            "No generated block differs from what this release's generator would write."
        )
        lines.append("")
        return "\n".join(lines)
    applied = [i for i in items if i.action == "apply"]
    held = [i for i in items if i.action == "hold"]
    other = [i for i in items if i.action in {"adopted", "new"}]

    def section(title: str, group: list[Item], with_diff: bool) -> None:
        if not group:
            return
        lines.append(f"#### {title}")
        lines.append("")
        for item in group:
            if item.action == "hold":
                lines.extend(_hold_lines(item, vault, present))
            else:
                lines.append(f"- `{item.rel}` block `{item.bid}`")
                if item.note:
                    lines.append(f"  - {item.note}")
            if with_diff:
                diff = block_diff(item.rel, item.bid, item.before, item.after)
                lines.append("")
                lines.append("```diff")
                lines.append(diff.rstrip("\n"))
                lines.append("```")
                lines.append("")
            else:
                lines.append("")

    section("Applied", applied, True)
    section("Not applied", held, True)
    section("Left in place", other, False)
    text = "\n".join(lines)
    if len(text) > MAX_REPORT:
        text = text[:MAX_REPORT] + "\n\n[report truncated]\n"
    return text


def replay_paths(fleet: str) -> tuple[str | None, str | None]:
    base = os.path.join(fleet, ".axle-replay")
    inputs = os.path.join(base, "inputs.json")
    answers = None
    for name in ("answers.yaml", "answers.yml", "answers.json"):
        path = os.path.join(base, name)
        if os.path.isfile(path):
            answers = path
            break
    if not os.path.isfile(inputs):
        inputs = None
    return inputs, answers


def missing_inputs_report() -> str:
    return (
        "### Generated-block drift\n\n"
        "Re-render inputs are not in this fleet (`.axle-replay/inputs.json` and "
        "`.axle-replay/answers.yaml`, or `FLEET_INPUTS` and `FLEET_ANSWERS`). "
        "Drift was not computed and no generated block was applied.\n"
    )


def missing_generator_report() -> str:
    return (
        "### Generated-block drift\n\n"
        "The adopted release's generator is not available. Set `ADOPT_GENERATOR` to an "
        "unpacked axle checkout of that release (`fleet-template/` and `tools/fleet/`). "
        "Drift was not computed and no generated block was applied.\n"
    )
