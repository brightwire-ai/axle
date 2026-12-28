#!/usr/bin/env python3
"""Fake Planka 2.1 API + Secret Manager REST + GKE metadata server for the identities hook test.

State lives in the process; the test starts one server per scenario and reads counters at
GET /__state. Environment knobs: FAKE_TERMS=1 (login returns a pendingToken first),
FAKE_FAIL_USERS=a,b (user creation of these usernames fails with 500),
FAKE_SECRETS=name1,name2 (existing secret containers; anything else is 404),
FAKE_USERS=username:email:role[:sso],... (pre-seeded users; `sso` marks an SSO user),
FAKE_PROJECTS=Name[:kind[:boards]],... (pre-seeded projects; kind private (default, owned by the local
admin) | hidden (private and hidden) | shared (no owner, local admin not a manager) | foreign (private,
owned by another user, invisible to the local admin); boards = number of boards, default 0),
FAKE_SSO_ROLES=1 (roles come from the OIDC groups claim: role writes on SSO users are refused),
FAKE_API_KEYS=username:key,... (user API keys, sent as X-Api-Key; the caller is then that user; Planka
2.1.1 holds one key per user, so POST /api/users/:id/api-key replaces that user's key: the old one then
gets 401; GET /api/users/me returns the caller),
FAKE_SECRET_VALUES=secret:key,... (seeds one enabled version of that secret container with the key;
GET .../versions/latest:access returns it), FAKE_SM_DENY=secret,... (access to these is 403).
Azure (plan unit A1c): POST /<tenant>/oauth2/v2.0/token is Entra (client_credentials, access_token FAKE-AZ-TOKEN for
the scope asked), /kv/secrets/<name> is Key Vault (GET latest, PUT a new version with tags; names outside
[0-9a-zA-Z-] are 400). FAKE_KV_VALUES=name:value,... seeds secrets, FAKE_KV_DENY=name,... answers 403.
Project kind owner=<username> (in FAKE_PROJECTS): private, owned by that user, invisible to the admin.
Planka 2.1.1 rules mirrored (server/api/controllers/{projects,project-managers,boards,board-memberships}
at tag 2.1.1): GET /projects lists what the caller manages, every shared project for an admin, and
projects where the caller is a member of a board (with only those boards); project managers only on
shared projects and only for admins or project owners; a project is created by admins and project
owners only, its creator becomes its manager and, when private, its owner; boards and board
memberships only by a manager of the project, and only admins or project owners add another user.
"""

import base64
import json
import os
import sys
import threading
from http.server import BaseHTTPRequestHandler, HTTPServer
from urllib.parse import parse_qs, urlparse

S = {
    "users": [
        {
            "id": "1",
            "username": "axle-admin",
            "email": "axle-admin@boards.example",
            "name": "Axle admin",
            "role": "admin",
        }
    ],
    "projects": {},
    "boards": {},
    "lists": {},
    "labels": {},
    "secrets": {
        n: [] for n in filter(None, os.environ.get("FAKE_SECRETS", "").split(","))
    },
    "managers": {},
    "memberships": [],
    "issued_keys": [],
    "counters": {},
    "pending": {},
    "next": 100,
}
for _spec in filter(None, os.environ.get("FAKE_USERS", "").split(",")):
    _u, _e, _r, _sso = (_spec.split(":") + ["", "boardUser", ""])[:4]
    S["users"].append(
        {
            "id": str(S["next"] + 1),
            "username": _u,
            "email": _e,
            "name": _u,
            "role": _r or "boardUser",
            "isSsoUser": _sso == "sso",
        }
    )
    S["next"] += 1
S["apikeys"] = {}
for _spec in filter(None, os.environ.get("FAKE_API_KEYS", "").split(",")):
    _u, _k = _spec.split(":", 1)
    S["apikeys"][_k] = next(u["id"] for u in S["users"] if u["username"] == _u)
for _spec in filter(None, os.environ.get("FAKE_SECRET_VALUES", "").split(",")):
    _n, _k = _spec.split(":", 1)
    S["secrets"].setdefault(_n, []).append(base64.b64encode(_k.encode()).decode())
SM_DENY = set(filter(None, os.environ.get("FAKE_SM_DENY", "").split(",")))
S["kv"] = {}
for _spec in filter(None, os.environ.get("FAKE_KV_VALUES", "").split(",")):
    _n, _v = _spec.split(":", 1)
    S["kv"].setdefault(_n, []).append({"value": _v, "tags": {}})
KV_DENY = set(filter(None, os.environ.get("FAKE_KV_DENY", "").split(",")))
KV_NAME = __import__("re").compile(r"^[0-9a-zA-Z-]{1,127}$")


def _uid_of(username):
    return next(u["id"] for u in S["users"] if u["username"] == username)


for _spec in filter(None, os.environ.get("FAKE_PROJECTS", "").split(",")):
    _parts = _spec.split(
        ":"
    )  # pad per field so Name:kind keeps the default board count
    _name, _kind, _nb = (
        _parts[0],
        (_parts[1:2] or ["private"])[0] or "private",
        (_parts[2:3] or ["0"])[0] or "0",
    )
    S["next"] += 1
    _pid = str(S["next"])
    _mgr = (
        [_uid_of(_kind[6:])]
        if _kind.startswith("owner=")
        else {"shared": [], "foreign": ["2"]}.get(_kind, ["1"])
    )
    S["projects"][_pid] = {
        "id": _pid,
        "name": _name,
        "type": "shared" if _kind == "shared" else "private",
        "isHidden": _kind == "hidden",
        "description": None,
        "ownerProjectManagerId": None if _kind == "shared" else f"pm-{_pid}-{_mgr[0]}",
    }
    S["managers"][_pid] = list(_mgr)
    for _i in range(int(_nb or 0)):
        S["next"] += 1
        S["boards"][str(S["next"])] = {
            "id": str(S["next"]),
            "projectId": _pid,
            "name": f"{_name} {_i + 1}",
            "position": _i + 1,
        }
FAIL_USERS = set(filter(None, os.environ.get("FAKE_FAIL_USERS", "").split(",")))
LOCK = threading.Lock()


def nid():
    S["next"] += 1
    return str(S["next"])


def member_boards(pid, uid):
    return [
        b
        for b in S["boards"].values()
        if b["projectId"] == pid
        and any(
            m["boardId"] == b["id"] and m["userId"] == uid for m in S["memberships"]
        )
    ]


def full(
    pid, uid
):  # the caller sees the whole project: manager, or admin on a shared project
    pr = S["projects"][pid]
    return uid in S["managers"].get(pid, []) or (
        role_of(uid) == "admin" and pr.get("ownerProjectManagerId") is None
    )


def visible(pid, uid="1"):  # Planka 2.1.1 projects/index + show
    return full(pid, uid) or bool(member_boards(pid, uid))


def boards_for(pid, uid):
    return (
        [b for b in S["boards"].values() if b["projectId"] == pid]
        if full(pid, uid)
        else member_boards(pid, uid)
    )


def can_add_others(uid):
    return role_of(uid) in ("admin", "projectOwner")


def role_of(uid):
    return next((u["role"] for u in S["users"] if u["id"] == uid), None)


def bump(k):
    S["counters"][k] = S["counters"].get(k, 0) + 1


class H(BaseHTTPRequestHandler):
    def log_message(self, *a):  # quiet
        pass

    def _send(self, code, body=None):
        data = json.dumps(body if body is not None else {}).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def _body(self):
        n = int(self.headers.get("Content-Length") or 0)
        return json.loads(self.rfile.read(n) or b"{}") if n else {}

    def _auth(self):
        self.uid = self._caller()
        return self.uid is not None

    def _caller(self):
        if self.headers.get("Authorization") == "Bearer FAKE-ACCESS-TOKEN":
            return "1"
        k = self.headers.get("X-Api-Key")
        if k and k in S["apikeys"]:
            bump("apiKey.calls")
            return S["apikeys"][k]
        return None

    def do_GET(self):
        with LOCK:
            u = urlparse(self.path)
            p = u.path
            if p == "/__state":
                return self._send(
                    200,
                    {
                        "counters": S["counters"],
                        "issued_keys": S["issued_keys"],
                        "users": S["users"],
                        "projects": list(S["projects"].values()),
                        "boards": list(S["boards"].values()),
                        "lists": list(S["lists"].values()),
                        "labels": list(S["labels"].values()),
                        "secrets": S["secrets"],
                        "managers": S["managers"],
                        "memberships": S["memberships"],
                        "kv": S["kv"],
                        "scopes": S.get("scopes", []),
                    },
                )
            if p.startswith("/kv/secrets/"):
                return self._kv(p, None)
            if p.startswith("/computeMetadata/"):
                return self._send(
                    200, {"access_token": "FAKE-GCP-TOKEN", "expires_in": 3600}
                )
            if p.startswith("/v1/projects/"):
                if self.headers.get("Authorization") != "Bearer FAKE-GCP-TOKEN":
                    return self._send(401, {"error": {"message": "unauthenticated"}})
                name = p.split("/secrets/")[1].split("/")[0]
                if name in SM_DENY:
                    return self._send(
                        403, {"error": {"code": 403, "message": "Permission denied"}}
                    )
                if name not in S["secrets"]:
                    return self._send(
                        404,
                        {
                            "error": {
                                "code": 404,
                                "message": f"Secret [{name}] not found",
                            }
                        },
                    )
                if p.endswith("/versions/latest:access"):
                    bump("sm.access")
                    if not S["secrets"][name]:
                        return self._send(
                            404, {"error": {"code": 404, "message": "no version"}}
                        )
                    return self._send(
                        200,
                        {
                            "name": f"{p.rsplit(':', 1)[0]}",
                            "payload": {"data": S["secrets"][name][-1]},
                        },
                    )
                bump("sm.versions.list")
                vers = [
                    {
                        "name": f"{p.rsplit('/versions', 1)[0]}/versions/{i + 1}",
                        "state": "ENABLED",
                    }
                    for i, _ in enumerate(S["secrets"][name])
                ]
                return self._send(200, {"versions": vers} if vers else {})
            if p == "/api/bootstrap":
                return self._send(200, {"item": {"version": "2.1.1-fake"}})
            if p == "/api/terms":
                return self._send(
                    200, {"item": {"signature": "s" * 64, "content": "terms"}}
                )
            if not self._auth():
                return self._send(401, {"code": "E_UNAUTHORIZED"})
            if p == "/api/users":
                bump("users.list")
                return self._send(200, {"items": S["users"]})
            if (
                p == "/api/users/me"
            ):  # Planka 2.1.1 users/show: 'me' is the caller (any role)
                bump("users.me")
                return self._send(
                    200,
                    {
                        "item": next(u for u in S["users"] if u["id"] == self.uid),
                        "included": {"notificationServices": []},
                    },
                )
            if p == "/api/projects":
                uid = self.uid
                items = [pr for pid, pr in S["projects"].items() if visible(pid, uid)]
                ids = [pr["id"] for pr in items]
                return self._send(
                    200,
                    {
                        "items": items,
                        "included": {
                            "boards": [b for pid in ids for b in boards_for(pid, uid)],
                            "projectManagers": [
                                {"id": f"pm-{pid}-{u}", "projectId": pid, "userId": u}
                                for pid in ids
                                for u in S["managers"].get(pid, [])
                            ],
                        },
                    },
                )
            if p.startswith("/api/projects/"):
                pid = p.split("/")[3]
                if pid not in S["projects"] or not visible(pid, self.uid):
                    return self._send(404, {"code": "E_NOT_FOUND"})
                return self._send(
                    200,
                    {
                        "item": S["projects"][pid],
                        "included": {
                            "boards": boards_for(pid, self.uid),
                            "projectManagers": [
                                {"id": f"pm-{pid}-{u}", "projectId": pid, "userId": u}
                                for u in S["managers"].get(pid, [])
                            ],
                        },
                    },
                )
            if p.startswith("/api/boards/"):
                bid = p.split("/")[3]
                if bid not in S["boards"] or S["boards"][bid] not in boards_for(
                    S["boards"][bid]["projectId"], self.uid
                ):
                    return self._send(404, {"code": "E_NOT_FOUND"})
                return self._send(
                    200,
                    {
                        "item": S["boards"][bid],
                        "included": {
                            "lists": [
                                item
                                for item in S["lists"].values()
                                if item["boardId"] == bid
                            ],
                            "labels": [
                                item
                                for item in S["labels"].values()
                                if item["boardId"] == bid
                            ],
                            "boardMemberships": [
                                m for m in S["memberships"] if m["boardId"] == bid
                            ],
                        },
                    },
                )
            return self._send(404, {"code": "E_NOT_FOUND", "path": p})

    def _kv(
        self, p, body
    ):  # Key Vault data plane: GET (latest version) or PUT (new version)
        if self.headers.get("Authorization") != "Bearer FAKE-AZ-TOKEN":
            return self._send(401, {"error": {"code": "Unauthorized"}})
        name = p[len("/kv/secrets/") :].strip("/")
        if not KV_NAME.match(name):
            return self._send(
                400,
                {
                    "error": {
                        "code": "BadParameter",
                        "message": f"invalid secret name {name}",
                    }
                },
            )
        if name in KV_DENY:
            return self._send(403, {"error": {"code": "Forbidden"}})
        if body is None:
            bump("kv.get")
            if not S["kv"].get(name):
                return self._send(404, {"error": {"code": "SecretNotFound"}})
            v = S["kv"][name][-1]
            return self._send(
                200,
                {
                    "value": v["value"],
                    "id": f"https://vault.example/secrets/{name}/{len(S['kv'][name])}",
                    "tags": v["tags"],
                },
            )
        bump("kv.set")
        S["kv"].setdefault(name, []).append(
            {
                "value": body.get("value"),
                "tags": body.get("tags") or {},
                "contentType": body.get("contentType"),
            }
        )
        return self._send(
            200,
            {
                "id": f"https://vault.example/secrets/{name}/v{len(S['kv'][name])}",
                "tags": body.get("tags") or {},
            },
        )

    def do_PUT(self):
        with LOCK:
            p = urlparse(self.path).path
            if p.startswith("/kv/secrets/"):
                return self._kv(p, self._body())
            return self._send(404, {"code": "E_NOT_FOUND", "path": p})

    def do_PATCH(self):
        with LOCK:
            p = urlparse(self.path).path
            b = self._body()
            if not self._auth():
                return self._send(401, {"code": "E_UNAUTHORIZED"})
            if p.startswith("/api/projects/"):
                pid = p.split("/")[3]
                pr = S["projects"][pid]
                if not visible(pid, self.uid):
                    return self._send(404, {"code": "E_NOT_FOUND"})
                if (
                    "ownerProjectManagerId" in b
                ):  # private -> shared: only the owner, only to null
                    if (
                        b["ownerProjectManagerId"] is not None
                        or pr.get("ownerProjectManagerId") is None
                        or self.uid not in S["managers"].get(pid, [])
                    ):
                        return self._send(403, {"code": "E_FORBIDDEN"})
                    pr["ownerProjectManagerId"] = None
                    pr["type"] = "shared"
                    bump("projects.share")
                    return self._send(200, {"item": pr})
                if self.uid not in S["managers"].get(pid, []):
                    return self._send(403, {"code": "E_FORBIDDEN"})
                pr.update(b)
                bump("projects.update")
                return self._send(200, {"item": S["projects"][pid]})
            if p.startswith("/api/users/"):
                uid = p.split("/")[3]
                u = next((x for x in S["users"] if x["id"] == uid), None)
                if not u:
                    return self._send(404, {"code": "E_NOT_FOUND"})
                if "role" in b and b["role"] not in (
                    "admin",
                    "projectOwner",
                    "boardUser",
                ):
                    return self._send(400, {"code": "E_BAD_REQUEST"})
                if (
                    "role" in b
                    and u.get("isSsoUser")
                    and os.environ.get("FAKE_SSO_ROLES") == "1"
                ):
                    return self._send(
                        403, {"code": "E_FORBIDDEN", "message": "Not enough rights"}
                    )
                u.update({k: v for k, v in b.items() if k in ("role", "name")})
                bump("users.update")
                return self._send(200, {"item": u})
            return self._send(404, {"code": "E_NOT_FOUND"})

    def do_POST(self):
        with LOCK:
            p = urlparse(self.path).path
            if p.endswith("/oauth2/v2.0/token"):
                n = int(self.headers.get("Content-Length") or 0)
                form = parse_qs(self.rfile.read(n).decode()) if n else {}
                # A form post, not JSON: read before _body().
                if form.get("grant_type") != ["client_credentials"] or not form.get(
                    "client_assertion"
                ):
                    return self._send(400, {"error": "invalid_request"})
                bump("entra.token")
                S.setdefault("scopes", []).append(form.get("scope", [""])[0])
                return self._send(
                    200,
                    {
                        "access_token": "FAKE-AZ-TOKEN",
                        "token_type": "Bearer",
                        "expires_in": 3600,
                    },
                )
            b = self._body()
            if (
                p == "/__seed_membership"
            ):  # test fixture: a board membership that predates the hooks
                q = parse_qs(urlparse(self.path).query)
                m = {
                    "id": nid(),
                    "boardId": q["board"][0],
                    "userId": q["user"][0],
                    "role": "editor",
                }
                S["memberships"].append(m)
                return self._send(200, {"item": m})
            if p.startswith("/v1/projects/") and p.endswith(":addVersion"):
                if self.headers.get("Authorization") != "Bearer FAKE-GCP-TOKEN":
                    return self._send(401, {"error": {"message": "unauthenticated"}})
                name = p.split("/secrets/")[1].split(":")[0]
                if name not in S["secrets"]:
                    return self._send(
                        404, {"error": {"code": 404, "message": "not found"}}
                    )
                S["secrets"][name].append(b.get("payload", {}).get("data"))
                bump("sm.addVersion")
                return self._send(
                    200,
                    {
                        "name": f"projects/p/secrets/{name}/versions/{len(S['secrets'][name])}",
                        "state": "ENABLED",
                    },
                )
            if p == "/api/access-tokens":
                bump("login")
                if (
                    b.get("emailOrUsername") != "axle-admin@boards.example"
                    or b.get("password") != "admin-secret"
                ):
                    return self._send(
                        400, {"code": "E_BAD_REQUEST", "message": "Invalid credentials"}
                    )
                if os.environ.get("FAKE_TERMS") == "1" and not S["pending"].get(
                    "accepted"
                ):
                    S["pending"]["token"] = "PENDING-1"
                    # Planka 2.1.1 (access-tokens/create, termsAcceptanceRequired): 403 with the pending token at the top level.
                    return self._send(
                        403,
                        {
                            "code": "E_FORBIDDEN",
                            "message": "Terms acceptance required",
                            "pendingToken": "PENDING-1",
                            "step": "accept-terms",
                        },
                    )
                return self._send(200, {"item": "FAKE-ACCESS-TOKEN"})
            if p == "/api/access-tokens/accept-terms":
                if (
                    b.get("pendingToken") != S["pending"].get("token")
                    or len(b.get("signature", "")) != 64
                ):
                    return self._send(400, {"code": "E_BAD_REQUEST"})
                S["pending"]["accepted"] = True
                bump("acceptTerms")
                return self._send(200, {"item": "FAKE-ACCESS-TOKEN"})
            if not self._auth():
                return self._send(401, {"code": "E_UNAUTHORIZED"})
            if p == "/api/users":
                bump("users.create")
                un = b.get("username")
                if un in FAIL_USERS:
                    return self._send(500, {"code": "E_INTERNAL"})
                for f in ("email", "password", "role", "name"):
                    if not b.get(f):
                        return self._send(400, {"code": "E_BAD_REQUEST", "missing": f})
                if any(u["username"] == un for u in S["users"]):
                    return self._send(
                        409,
                        {"code": "E_CONFLICT", "message": "Username already in use"},
                    )
                if len(b["password"]) < 6:
                    return self._send(
                        400, {"code": "E_BAD_REQUEST", "message": "password"}
                    )
                u = {
                    "id": nid(),
                    "username": un,
                    "email": b["email"],
                    "name": b["name"],
                    "role": b["role"],
                }
                S["users"].append(u)
                return self._send(200, {"item": u})
            if p.startswith("/api/users/") and p.endswith("/api-key"):
                uid = p.split("/")[3]
                if not any(u["id"] == uid for u in S["users"]):
                    return self._send(404, {"code": "E_NOT_FOUND"})
                bump("apiKey.create")
                key = f"FAKEKEY-{uid}-{len(S['issued_keys']) + 1}-" + "x" * 20
                S["issued_keys"].append(key)
                # Planka 2.1.1 users/create-api-key: one apiKeyHash per user, so a new key replaces the old one.
                for k in [k for k, v in S["apikeys"].items() if v == uid]:
                    del S["apikeys"][k]
                    bump("apiKey.replaced")
                S["apikeys"][key] = uid
                return self._send(
                    200,
                    {
                        "item": next(u for u in S["users"] if u["id"] == uid),
                        "included": {"apiKey": key},
                    },
                )
            if p == "/api/projects":
                if not can_add_others(self.uid):
                    return self._send(
                        404, {"code": "E_NOT_FOUND"}
                    )  # is-admin-or-project-owner policy
                bump("projects.create")
                bump(f"projects.create.by.{self.uid}")
                if b.get("type") not in ("private", "shared") or not b.get("name"):
                    return self._send(400, {"code": "E_BAD_REQUEST"})
                pr = {
                    "id": nid(),
                    "name": b["name"],
                    "type": b["type"],
                    "isHidden": False,
                    "description": b.get("description"),
                }
                pr["ownerProjectManagerId"] = (
                    f"pm-{pr['id']}-{self.uid}" if b["type"] == "private" else None
                )
                S["projects"][pr["id"]] = pr
                S["managers"][pr["id"]] = [self.uid]
                return self._send(
                    200,
                    {
                        "item": pr,
                        "included": {
                            "projectManagers": [
                                {"id": f"pm-{pr['id']}-{self.uid}", "userId": self.uid}
                            ]
                        },
                    },
                )
            if p.startswith("/api/projects/") and p.endswith("/project-managers"):
                pid = p.split("/")[3]
                bump("projectManagers.create")
                if pid not in S["projects"]:
                    return self._send(404, {"code": "E_NOT_FOUND"})
                if role_of(self.uid) != "admin" and self.uid not in S["managers"].get(
                    pid, []
                ):
                    return self._send(404, {"code": "E_NOT_FOUND"})
                if S["projects"][pid].get("ownerProjectManagerId"):
                    return self._send(
                        403, {"code": "E_FORBIDDEN", "message": "Not enough rights"}
                    )
                uid = b.get("userId")
                if not any(u["id"] == uid for u in S["users"]):
                    return self._send(400, {"code": "E_BAD_REQUEST", "message": "user"})
                if uid in S["managers"].setdefault(pid, []):
                    return self._send(409, {"code": "E_CONFLICT"})
                if role_of(uid) not in ("admin", "projectOwner"):
                    return self._send(
                        422,
                        {
                            "code": "E_UNPROCESSABLE_ENTITY",
                            "message": "User must be admin or project owner",
                        },
                    )
                S["managers"][pid].append(uid)
                return self._send(
                    200,
                    {
                        "item": {
                            "id": f"pm-{pid}-{uid}",
                            "projectId": pid,
                            "userId": uid,
                        }
                    },
                )
            if p.startswith("/api/boards/") and p.endswith("/board-memberships"):
                bid = p.split("/")[3]
                bump("boardMemberships.create")
                if bid not in S["boards"] or self.uid not in S["managers"].get(
                    S["boards"][bid]["projectId"], []
                ):
                    return self._send(404, {"code": "E_NOT_FOUND"})
                uid = b.get("userId")
                if uid != self.uid and not can_add_others(self.uid):
                    return self._send(
                        403, {"code": "E_FORBIDDEN", "message": "Not enough rights"}
                    )
                if not any(u["id"] == uid for u in S["users"]) or b.get("role") not in (
                    "editor",
                    "viewer",
                ):
                    return self._send(400, {"code": "E_BAD_REQUEST"})
                if any(
                    m["boardId"] == bid and m["userId"] == uid for m in S["memberships"]
                ):
                    return self._send(409, {"code": "E_CONFLICT"})
                m = {"id": nid(), "boardId": bid, "userId": uid, "role": b["role"]}
                S["memberships"].append(m)
                return self._send(200, {"item": m})
            # Planka 2.1.1 has only POST /api/projects/:projectId/boards (boards/create); POST /api/boards falls through to 404.
            if p.startswith("/api/projects/") and p.endswith("/boards"):
                pid = p.split("/")[3]
                bump("boards.create")
                if pid not in S["projects"] or self.uid not in S["managers"].get(
                    pid, []
                ):
                    return self._send(
                        404, {"code": "E_NOT_FOUND"}
                    )  # projectNotFound, also when the caller is not a manager
                pos = b.get("position")
                if (
                    not isinstance(pos, (int, float))
                    or isinstance(pos, bool)
                    or pos < 0
                    or not isinstance(b.get("name"), str)
                    or not b["name"]
                    or len(b["name"]) > 128
                ):
                    return self._send(
                        400, {"code": "E_MISSING_OR_INVALID_PARAMS", "got": b}
                    )
                bd = {"id": nid(), "projectId": pid, "name": b["name"], "position": pos}
                S["boards"][bd["id"]] = bd
                for t in (
                    "closed",
                    "archive",
                    "trash",
                ):  # Planka creates the system lists itself
                    item = {
                        "id": nid(),
                        "boardId": bd["id"],
                        "type": t,
                        "name": None,
                        "position": None,
                    }
                    S["lists"][item["id"]] = item
                return self._send(
                    200,
                    {
                        "item": bd,
                        "included": {
                            "lists": [
                                item
                                for item in S["lists"].values()
                                if item["boardId"] == bd["id"]
                            ]
                        },
                    },
                )
            if p.startswith("/api/boards/") and p.endswith("/lists"):
                bid = p.split("/")[3]
                bump("lists.create")
                if (
                    bid not in S["boards"]
                    or b.get("type") not in ("active", "closed")
                    or "position" not in b
                    or not b.get("name")
                ):
                    return self._send(400, {"code": "E_BAD_REQUEST"})
                item = {
                    "id": nid(),
                    "boardId": bid,
                    "type": b["type"],
                    "name": b["name"],
                    "position": b["position"],
                }
                S["lists"][item["id"]] = item
                return self._send(200, {"item": item})
            if p.startswith("/api/boards/") and p.endswith("/labels"):
                bid = p.split("/")[3]
                bump("labels.create")
                colors = [
                    "muddy-grey",
                    "autumn-leafs",
                    "morning-sky",
                    "antique-blue",
                    "egg-yellow",
                    "desert-sand",
                    "dark-granite",
                    "fresh-salad",
                    "lagoon-blue",
                    "midnight-blue",
                    "light-orange",
                    "pumpkin-orange",
                    "light-concrete",
                    "sunny-grass",
                    "navy-blue",
                    "lilac-eyes",
                    "apricot-red",
                    "orange-peel",
                    "silver-glint",
                    "bright-moss",
                    "deep-ocean",
                    "summer-sky",
                    "berry-red",
                    "light-cocoa",
                    "grey-stone",
                    "tank-green",
                    "coral-green",
                    "sugar-plum",
                    "pink-tulip",
                    "shady-rust",
                    "wet-rock",
                    "wet-moss",
                    "turquoise-sea",
                    "lavender-fields",
                    "piggy-red",
                    "light-mud",
                    "gun-metal",
                    "modern-green",
                    "french-coast",
                    "sweet-lilac",
                ]
                if (
                    bid not in S["boards"]
                    or b.get("color") not in colors
                    or "position" not in b
                ):
                    return self._send(400, {"code": "E_BAD_REQUEST", "got": b})
                item = {
                    "id": nid(),
                    "boardId": bid,
                    "name": b.get("name"),
                    "color": b["color"],
                    "position": b["position"],
                }
                S["labels"][item["id"]] = item
                return self._send(200, {"item": item})
            return self._send(404, {"code": "E_NOT_FOUND", "path": p})


if __name__ == "__main__":
    port = int(sys.argv[1])
    srv = HTTPServer(("127.0.0.1", port), H)
    print(f"listening {srv.server_port}", flush=True)
    srv.serve_forever()
