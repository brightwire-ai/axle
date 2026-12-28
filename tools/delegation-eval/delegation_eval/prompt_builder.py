"""Build Slim main system prompt (compact TOOLS.md) and delegate_to_specialist tool schema."""

from __future__ import annotations

from typing import Any

TOOLS_MD_MAX = 1500
TOOLS_MD_ROW_MAX = 95


def _compact_cell(text: str, max_len: int) -> str:
    clean = " ".join(str(text or "").replace("|", "/").split()).rstrip(".;:, ")
    if not clean:
        return "-"
    if len(clean) <= max_len:
        return clean
    if max_len <= 1:
        return clean[:max_len]
    return f"{clean[: max_len - 1].rstrip()}…"


def render_tools_md(roster: tuple[dict[str, Any], ...] | list[dict[str, Any]]) -> str:
    """Mirror SC03 Sidecar renderToolsMd: <= 1,500 chars total, <= 95 chars/row."""
    header = (
        "# Specialists\n\n"
        "Never say you lack a tool for a domain listed below; delegate with "
        "`delegate_to_specialist` (or `sessions_send`) so the seat uses its own "
        "tools and memory. Full briefs live in `specialists/<id>.md`.\n\n"
        "| Seat | Owns | Do not send |\n"
        "|---|---|---|\n"
    )
    rows: list[str] = []
    for seat in sorted(roster, key=lambda s: str(s["id"])):
        sid = str(seat["id"])
        prefix = f"| `{sid}` | "
        sep = " | "
        suffix = " |"
        avail = max(12, TOOLS_MD_ROW_MAX - len(prefix) - len(sep) - len(suffix))
        owns_max = max(8, int(avail * 0.62))
        do_not_max = max(4, avail - owns_max)
        owns = _compact_cell(str(seat.get("owns") or seat.get("name") or sid), owns_max)
        do_not = _compact_cell(str(seat.get("doesNotOwn") or "-"), do_not_max)
        rows.append(f"{prefix}{owns}{sep}{do_not}{suffix}")
    out = f"{header}" + "\n".join(rows) + "\n"
    if len(out) > TOOLS_MD_MAX:
        raise ValueError(f"TOOLS.md exceeded {TOOLS_MD_MAX} chars ({len(out)})")
    return out


def build_delegate_tool_schema(
    roster: tuple[dict[str, Any], ...] | list[dict[str, Any]],
) -> dict[str, Any]:
    """Mirror SC04 plugins/specialist-router delegate_to_specialist schema."""
    ordered = sorted(roster, key=lambda s: str(s["id"]))
    ids = [str(s["id"]) for s in ordered]
    desc_lines = [
        "Delegate domain-owned work to an active specialist seat with a structured SS33 handoff packet. Never refuse a request owned by an active specialist below.",
        "Active specialists:",
    ]
    for s in ordered:
        extra = f" (not: {s['doesNotOwn']})" if s.get("doesNotOwn") else ""
        desc_lines.append(f"- {s['id']}: {s.get('owns') or s['id']}{extra}")
    return {
        "type": "function",
        "function": {
            "name": "delegate_to_specialist",
            "description": "\n".join(desc_lines),
            "parameters": {
                "type": "object",
                "additionalProperties": False,
                "required": ["specialist", "objective", "context", "expected_output"],
                "properties": {
                    "specialist": {
                        "type": "string",
                        "enum": ids,
                        "description": "Target active specialist agent ID.",
                    },
                    "objective": {
                        "type": "string",
                        "description": "Clear, actionable task for the specialist to execute.",
                    },
                    "context": {
                        "type": "string",
                        "description": "Relevant facts, identifiers, dates, and constraints.",
                    },
                    "expected_output": {
                        "type": "string",
                        "description": "Exact summary, artifact, draft ID, or facts to return.",
                    },
                    "follow_up_key": {
                        "type": "string",
                        "description": "Optional correlation key.",
                    },
                },
            },
        },
    }


def build_system_prompt(
    roster: tuple[dict[str, Any], ...] | list[dict[str, Any]],
) -> str:
    tools_md = render_tools_md(roster)
    return (
        "You are `main`, the slim enterprise orchestrator on an Axle spoke.\n"
        "For general reasoning, writing, or questions that explicitly ask you NOT to query live systems, "
        "answer directly without calling `delegate_to_specialist`.\n"
        "For any request touching a specialist's domain below, ALWAYS call `delegate_to_specialist` "
        "(you may call it multiple times in parallel for multi-domain tasks). "
        "NEVER tell the user you lack a tool or access to a domain owned by an active specialist.\n\n"
        f"{tools_md}"
    )
