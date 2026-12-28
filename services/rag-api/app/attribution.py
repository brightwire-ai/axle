"""Request tags for every rag-api call to the LiteLLM proxy.

`agent:rag` is the service seat when the caller did not name one. `X-Axle-Agent` is a
seat id. `X-Axle-Human` is `kc:` / `mm:` / `msteams:` / `email:`; a bare Teams object id
on `X-Axle-Actor` is `msteams:<uuid>`. `job:` is `rag-query`, `rag-index`, `rag-rerank`
or `rag-eval`. `tenant:` is `RAG_TENANT_SLUG` when it is a slug.

Missing headers still send `agent:rag`. `require_agent_attribution` is for tests; live
calls are not rejected for a missing tag.
"""

import contextvars
import re

from . import config

_agent: contextvars.ContextVar[str] = contextvars.ContextVar("axle_agent", default="")
_human: contextvars.ContextVar[str] = contextvars.ContextVar("axle_human", default="")

_SEAT = re.compile(r"^[A-Za-z][A-Za-z0-9_-]{0,63}$")
_NON_SEAT = re.compile(r"^(?:unknown|cron|heartbeat|subagent)(?:\b|[:\-]|$)")
_HUMAN = re.compile(
    r"^(?:mm|kc|msteams):[A-Za-z0-9@._:+-]{1,180}$|^email:[^\s]{1,180}$"
)
_UUID = re.compile(
    r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$", re.I
)
_SLUG = re.compile(r"^[a-z][a-z0-9-]{0,40}$")
_AGENT_TAG = re.compile(
    r"^agent:(?!unknown(?:\b|[:\-])|cron(?:\b|[:\-])|heartbeat(?:\b|[:\-])|subagent(?:\b|[:\-]))[A-Za-z][A-Za-z0-9_-]{0,63}$"
)


def _seat(raw: str) -> str:
    s = (raw or "").strip()
    if s.startswith("agent:"):
        s = s[6:]
    if not s or _NON_SEAT.match(s) or not _SEAT.match(s):
        return ""
    return s


def _human_id(raw: str) -> str:
    s = (raw or "").strip()
    if s.startswith("human:"):
        s = s[6:]
    if _UUID.match(s):
        s = f"msteams:{s.lower()}"
    return s if _HUMAN.match(s) else ""


def bind(agent: str = "", human: str = ""):
    return _agent.set(_seat(agent)), _human.set(_human_id(human))


def reset(tokens) -> None:
    agent_token, human_token = tokens
    _agent.reset(agent_token)
    _human.reset(human_token)


def embed_job(task: str | None) -> str:
    if task == "RETRIEVAL_DOCUMENT":
        return "rag-index"
    if task == "RETRIEVAL_QUERY":
        return "rag-query"
    return "rag-embed"


def tags_for(
    job: str, *, agent: str | None = None, human: str | None = None
) -> list[str]:
    seat = _seat(agent) if agent is not None else _seat(_agent.get())
    if not seat:
        seat = "rag"
    tags = [f"agent:{seat}", f"job:{job}"]
    slug = (getattr(config, "TENANT_SLUG", "") or "").strip()
    if _SLUG.match(slug):
        tags.append(f"tenant:{slug}")
    hid = _human_id(human) if human is not None else _human_id(_human.get())
    if hid:
        tags.append(f"human:{hid}")
    return tags


def proxy_extra(job: str) -> dict:
    tags = tags_for(job)
    seat = next(t for t in tags if t.startswith("agent:"))
    return {
        "user": seat,
        "metadata": {"tags": list(tags)},
        "litellm_metadata": {"tags": list(tags), "end_user": seat},
    }


def _tag_list(body) -> list[str]:
    if not isinstance(body, dict):
        return []
    out: list[str] = []
    for key in ("litellm_metadata", "metadata"):
        md = body.get(key)
        if isinstance(md, dict) and isinstance(md.get("tags"), list):
            out.extend(t.strip() for t in md["tags"] if isinstance(t, str))
    extra = body.get("extra_body")
    if isinstance(extra, dict):
        out.extend(_tag_list(extra))
    return out


def call_has_agent(body) -> bool:
    return any(_AGENT_TAG.match(t) for t in _tag_list(body))


def require_agent_attribution(body) -> None:
    if not call_has_agent(body):
        raise AssertionError("proxy call missing agent attribution")
