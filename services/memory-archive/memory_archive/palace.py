"""Palace access for the filer: one writer, the pod's `mempalace serve` hub.

PRD decision D14 (docs/prd/mempalace-memory-prd.md): a file-backed palace
allows exactly one writer process. In the hub gateway pod that writer is the
`mempalace-hub` container — `mempalace serve`, loopback, bearer from
gateway-tokens. This module never opens the palace files:

- `MineForward` runs `mempalace mine <dir> --mode convos` *without* `--direct`,
  so the CLI finds the served palace through the registry `serve` keeps under
  the pod HOME (`~/.mempalace/server/`) and forwards the mine to it
  (`cmd_mine._forward_mine_to_hub`, P0 spike note
  docs/status/2026-10-20-mempalace-p0-spike.md). The filer's HOME is a
  read-only mount of the palace tree (the chart renders it that way), so a
  mine that cannot find the registry fails on the read-only filesystem instead
  of falling back to a direct write: the single writer holds.
- `PalaceHub` calls `mempalace_search` on the same served palace over
  streamable-http MCP (the protocol the sidecar's memory reader uses,
  services/sidecar/src/memorysearch.js), read-only.

The bearer is never printed and never appears on a command line.
"""

import json
import os
import shutil
import subprocess
import urllib.error
import urllib.request

DEFAULT_WING = "hub-chat"
DEFAULT_AGENT = "hub-chat-archive"
SEARCH_LIMIT = 10
PROTOCOL_VERSION = "2025-06-18"


class _NoRedirectHandler(urllib.request.HTTPRedirectHandler):
    """Refuse redirects so a Location hop cannot receive the bearer token."""

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        raise urllib.error.HTTPError(newurl, code, msg, headers, fp)


_HUB_OPENER = urllib.request.build_opener(_NoRedirectHandler)


class PalaceHubError(RuntimeError):
    pass


class MineError(RuntimeError):
    pass


def _message_from_reply(text, content_type):
    """The JSON-RPC message from a streamable-http reply: plain JSON, or the
    `data:` lines of an SSE stream (the last message carrying a result)."""
    if "text/event-stream" in (content_type or ""):
        last = None
        for block in text.split("\r\n\r\n") if "\r\n\r\n" in text else [text]:
            data = "\n".join(
                line[5:].lstrip()
                for line in block.splitlines()
                if line.startswith("data:")
            )
            if not data:
                continue
            try:
                msg = json.loads(data)
            except ValueError:
                continue
            if msg and ("result" in msg or "error" in msg):
                last = msg
        return last
    try:
        return json.loads(text) if text else None
    except ValueError:
        return None


def hits_from_tool_result(result):
    """The hit list inside a tools/call result: structuredContent, or the JSON
    text of the first text content block, then a results/hits/drawers/matches
    array (memorysearch.js parity)."""
    body = (result or {}).get("structuredContent")
    if body is None:
        content = (result or {}).get("content") or []
        for block in content:
            if isinstance(block, dict) and block.get("type") == "text":
                try:
                    body = json.loads(block.get("text", ""))
                except ValueError:
                    body = None
                break
    if isinstance(body, list):
        return body
    if isinstance(body, dict):
        for key in ("results", "hits", "drawers", "matches"):
            if isinstance(body.get(key), list):
                return body[key]
    return []


def hit_names_root(hit, root_id):
    """True when any field of the hit (text, metadata, source ids — a drawer
    carries its source file, whose name is <rootId>.jsonl) names the rootId."""
    try:
        return root_id in json.dumps(hit, ensure_ascii=False)
    except (TypeError, ValueError):
        return False


def object_from_tool_result(result):
    """The object inside a tools/call result: structuredContent, or the JSON
    object in the first text content block."""
    body = (result or {}).get("structuredContent")
    if body is None:
        content = (result or {}).get("content") or []
        for block in content:
            if isinstance(block, dict) and block.get("type") == "text":
                try:
                    body = json.loads(block.get("text") or "")
                except ValueError:
                    body = None
                break
    return body if isinstance(body, dict) else {}


def hit_room(hit):
    """The room a search hit names, or '' when the payload has none."""
    if not isinstance(hit, dict):
        return ""
    room = hit.get("room")
    if isinstance(room, str) and room:
        return room
    meta = hit.get("metadata")
    if isinstance(meta, dict) and isinstance(meta.get("room"), str):
        return meta["room"]
    return ""


class PalaceHub:
    """Calls on the pod's served palace: the single writer (PRD D14).

    `search` is read-only. `add_drawer` is the mutating call the notes filer
    uses (`mempalace_add_drawer`). `mempalace mine` has no room flag in 3.11
    — the convo miner picks a room from keywords — so a note cannot be pinned
    to room `notes` by mining. Both calls go to the same loopback hub. This
    class never opens the palace files and never logs arguments.
    """

    def __init__(self, hub_url, token, timeout_s=180.0):
        if not hub_url or not token:
            raise PalaceHubError(
                "the palace hub URL and bearer are required "
                "(MEMPALACE_HUB_URL, MEMPALACE_HUB_TOKEN); values are never printed"
            )
        self.hub_url = hub_url
        self.token = token
        self.timeout_s = timeout_s
        self._session = None
        self._initialized = False

    def _post(self, payload):
        headers = {
            "content-type": "application/json",
            "accept": "application/json, text/event-stream",
            "authorization": f"Bearer {self.token}",
        }
        if self._session:
            headers["mcp-session-id"] = self._session
        request = urllib.request.Request(
            self.hub_url, data=json.dumps(payload).encode("utf-8"), headers=headers
        )
        with _HUB_OPENER.open(request, timeout=self.timeout_s) as reply:
            return (
                reply.read().decode("utf-8"),
                reply.headers.get("content-type", ""),
                reply.headers.get("mcp-session-id"),
            )

    def _reset_session(self):
        self._session = None
        self._initialized = False

    def _ensure_session(self):
        if self._initialized:
            return
        try:
            text, ctype, session = self._post(
                {
                    "jsonrpc": "2.0",
                    "id": 1,
                    "method": "initialize",
                    "params": {
                        "protocolVersion": PROTOCOL_VERSION,
                        "capabilities": {},
                        "clientInfo": {
                            "name": "axle-memory-archive-filer",
                            "version": "1",
                        },
                    },
                }
            )
            msg = _message_from_reply(text, ctype)
            if msg is None or msg.get("error"):
                raise PalaceHubError("palace hub initialize failed")
            if session:
                self._session = session
                self._post(
                    {
                        "jsonrpc": "2.0",
                        "method": "notifications/initialized",
                        "params": {},
                    }
                )
            self._initialized = True
        except PalaceHubError:
            self._reset_session()
            raise
        except Exception:
            self._reset_session()
            raise PalaceHubError("palace hub initialize transport error") from None

    def call_tool(self, name, arguments):
        """Call one MCP tool on the loopback hub. If a cached session fails
        (e.g. mempalace-hub restarted inside the pod), reset and retry once."""
        was_initialized = self._initialized
        for attempt in range(2):
            self._ensure_session()
            try:
                text, ctype, _session = self._post(
                    {
                        "jsonrpc": "2.0",
                        "id": 2,
                        "method": "tools/call",
                        "params": {"name": name, "arguments": arguments},
                    }
                )
            except Exception:
                self._reset_session()
                if attempt == 0 and was_initialized:
                    was_initialized = False
                    continue
                raise PalaceHubError(
                    f"{name} transport error on the palace hub"
                ) from None
            msg = _message_from_reply(text, ctype)
            if msg is None or msg.get("error"):
                self._reset_session()
                if attempt == 0 and was_initialized:
                    was_initialized = False
                    continue
                raise PalaceHubError(f"{name} failed on the palace hub")
            result = msg.get("result")
            if isinstance(result, dict) and result.get("isError"):
                raise PalaceHubError(f"{name} returned an error")
            return result
        raise PalaceHubError(f"{name} failed on the palace hub")

    def search(self, query, wing, limit=SEARCH_LIMIT):
        """`mempalace_search` on one wing; returns the raw hit list."""
        result = self.call_tool(
            "mempalace_search", {"query": query, "wing": wing, "limit": limit}
        )
        return hits_from_tool_result(result)

    def get_drawer(self, drawer_id):
        """`mempalace_get_drawer` by id for deterministic write confirmation."""
        result = self.call_tool("mempalace_get_drawer", {"drawer_id": str(drawer_id)})
        return object_from_tool_result(result)

    def add_drawer(self, wing, room, content, source_file, added_by):
        """File one drawer through the hub. A repeat of the same wing, room
        and content returns already_exists and does not write a second drawer
        (the id is a hash of those three). The content is never logged."""
        result = self.call_tool(
            "mempalace_add_drawer",
            {
                "wing": wing,
                "room": room,
                "content": content,
                "source_file": source_file,
                "added_by": added_by,
            },
        )
        body = object_from_tool_result(result)
        if not body.get("success"):
            raise PalaceHubError("mempalace_add_drawer failed")
        return body


class MineForward:
    """`mempalace mine` against the pod's served palace — never `--direct`.

    The CLI is the gateway image's `/opt/mempalace/bin/mempalace`. With HOME on
    the palace tree it resolves the served palace from the registry and
    forwards the mine over HTTP to the single writer. A registry miss falls
    back to a direct write, which the chart makes fail (read-only mount).
    """

    def __init__(
        self,
        palace_home,
        wing=DEFAULT_WING,
        agent=DEFAULT_AGENT,
        mempalace_bin=None,
        env=None,
    ):
        self.palace_home = str(palace_home)
        self.wing = wing
        self.agent = agent
        self.bin = (
            mempalace_bin
            or os.environ.get("MEMORY_ARCHIVE_MEMPALACE_BIN")
            or shutil.which("mempalace")
            or "mempalace"
        )
        self.env = dict(env) if env is not None else None

    def command(self, directory):
        return [
            self.bin,
            "--palace",
            os.path.join(self.palace_home, "palace"),
            "mine",
            str(directory),
            "--mode",
            "convos",
            "--wing",
            self.wing,
            "--agent",
            self.agent,
        ]

    def _child_env(self):
        env = dict(self.env if self.env is not None else os.environ)
        env["HOME"] = self.palace_home
        config_dir = os.path.join(self.palace_home, "config")
        if os.path.isdir(config_dir):
            env["MEMPALACE_CONFIG_DIR"] = config_dir
        env.setdefault("HF_HUB_OFFLINE", "1")
        env.setdefault("ANONYMIZED_TELEMETRY", "False")
        return env

    def mine(self, directory):
        proc = subprocess.run(
            self.command(directory),
            capture_output=True,
            text=True,
            env=self._child_env(),
        )
        if proc.returncode != 0:
            raise MineError(
                f"mempalace mine {directory} failed: {proc.stderr.strip()[-500:]}"
            )
        return proc.stdout
