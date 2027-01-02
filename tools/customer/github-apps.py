#!/usr/bin/env python3
"""Create or drift-check the deployment's two GitHub Apps using the canonical contract.

    tools/customer/github-apps.py <org>/<fleet> --inputs fleet-inputs.json
        [--content-repo <org>/<repo> ...] [--only argocd|control-api]
        [--port 8791] [--name-prefix "<org> Axle"] [--webhook-url https://...]
        [--overwrite] [--public-url https://...]

    tools/customer/github-apps.py <org>/<fleet> --inputs fleet-inputs.json --check
        [--content-repo <org>/<repo> ...] [--only argocd|control-api] [--json]

Runbook docs/runbooks/azure-hub-install.md section 4.4. The contract lives in
schemas/github-deployment-apps.v1.json:

  argocd       contents: read, metadata: read             Argo CD reads the fleet repository only
                                                          (admin vault, admin--*)
  control-api  contents: write, pull_requests: write,     the Control API manages fleet pull requests,
               metadata: read, checks: read,              reads check runs/statuses/issues, and
               statuses: read, issues: read,              dispatches adopt-release workflows on the
               actions: write                             fleet repository plus optional same-org
                                                          content repo(s) (platform vault,
                                                          platform--control-api--*). `issues: write`
                                                          is allowed as an optional upgrade when
                                                          local issue creation is enabled.

The tool serves a page on 127.0.0.1 only; when the owner's browser is on another machine, put an https proxy in
front (`tailscale serve --bg --https=8791 http://127.0.0.1:8791`) and pass its address as --public-url so GitHub's
redirect comes back through it. For each App the org owner clicks one button there, then "Create GitHub App"
on github.com, then "Install" for the expected repositories only. GitHub hands the tool a one-time code, which it
exchanges (POST /app-manifests/<code>/conversions) for the App id and private key; it then reads the installation id
with the App's own JWT. It does not write vault secrets until repository_selection is "selected" and the paginated
installation repository set matches the expected repositories exactly. While the selection is "all" or any wider,
the page shows the Configure link and keeps polling. It then writes the coherent credential set of each App into the
vault with `az keyvault secret set --file` (values never in argv or output) and deletes its working files.

When `--webhook-url` is passed, the Control API App manifest activates the `/api/github/webhooks` hook (subscribing
to `issues`, `issue_comment`, and `pull_request`) and stores `GITHUB-WEBHOOK-SECRET` and `GITHUB-APP-CLIENT-ID`
alongside the App id, installation id, and private key; the client secret is never kept. If any secret for an App
already exists in Key Vault, the tool refuses partial updates so stale App credentials are never paired with a new
webhook secret; pass `--overwrite` to replace the full coherent set.

With `--check`, the tool runs drift checks against Key Vault and the GitHub API: it starts no HTTP server,
creates no Apps, writes no secrets, verifies the App id from `GET /app`, briefly mints and immediately revokes
(`DELETE /installation/token`) an ephemeral installation token solely to paginate `/installation/repositories`,
never prints PEMs or tokens, and exits 0 only when every checked App matches the contract and exact paginated
repository set (1 otherwise).
"""

from __future__ import annotations

import argparse
import base64
import html
import json
import os
import re
import secrets
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

API = os.environ.get("GITHUB_API_URL", "https://api.github.com")
WEB = os.environ.get("GITHUB_SERVER_URL", "https://github.com")
AZ = os.environ.get("AZ", "az")
CONTRACT_PATH = (
    Path(__file__).resolve().parents[2] / "schemas" / "github-deployment-apps.v1.json"
)
MAX_REPO_PAGES = 50
REPO_PAGE_SIZE = 100
REPO_RE = re.compile(r"^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?/[A-Za-z0-9_.-]+$")
SLUG_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9-]{0,62}$")
NUMERIC_ID_RE = re.compile(r"^[1-9][0-9]{0,19}$")
PERMISSION_RANK = {"read": 1, "write": 2, "admin": 3}
SECRET_TOKEN_RE = re.compile(r"\b(?:gh[a-z]_|github_pat_)[A-Za-z0-9_]{8,}")
PEM_BLOCK_RE = re.compile(
    r"-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----.*?-----END [A-Z0-9 ]*PRIVATE KEY-----",
    re.DOTALL,
)


def load_contract(path: Path = CONTRACT_PATH) -> dict:
    with open(path, encoding="utf-8") as f:
        data = json.load(f)
    if not isinstance(data, dict) or not isinstance(data.get("apps"), dict):
        raise RuntimeError(f"invalid GitHub App contract at {path}")
    if data.get("schemaVersion") != "1":
        raise RuntimeError(
            f"unsupported GitHub App contract schemaVersion {data.get('schemaVersion')!r} at {path}"
        )
    for app_key, app_spec in data["apps"].items():
        if not isinstance(app_spec, dict):
            raise RuntimeError(f"invalid contract entry for {app_key}")
        if app_spec.get("scope") not in ("fleet-only", "fleet-and-content"):
            raise RuntimeError(
                f"unsupported scope {app_spec.get('scope')!r} for {app_key}"
            )
        if (
            not isinstance(app_spec.get("repositorySelection"), str)
            or not app_spec["repositorySelection"].strip()
        ):
            raise RuntimeError(f"missing repositorySelection for {app_key}")
    return data


CONTRACT = load_contract()


def _build_app_secrets(
    kind: str, contract_app: dict
) -> dict[str, tuple[str, str | None]]:
    prefix = contract_app.get("secretPrefix")
    if not isinstance(prefix, str) or not prefix.strip():
        raise RuntimeError(f"missing secretPrefix for {kind}")
    p = prefix.strip()
    if not p.startswith("platform--"):
        return {
            "id": (f"{p}-ID", None),
            "install": (f"{p}-INSTALL-ID", None),
            "pem": (f"{p}-PRIVATE-KEY", None),
        }
    head, sep, tail = p.rpartition("--")
    logical_prefix = (
        f"{head}{sep}{tail.replace('-', '_')}" if sep else p.replace("-", "_")
    )
    wh_base = p.removesuffix("-APP")
    wh_logical_base = logical_prefix.removesuffix("_APP")
    return {
        "id": (f"{p}-ID", f"{logical_prefix}_ID"),
        "install": (f"{p}-INSTALL-ID", f"{logical_prefix}_INSTALL_ID"),
        "pem": (f"{p}-PRIVATE-KEY", f"{logical_prefix}_PRIVATE_KEY"),
        "client": (f"{p}-CLIENT-ID", f"{logical_prefix}_CLIENT_ID"),
        "webhook": (
            f"{wh_base}-WEBHOOK-SECRET",
            f"{wh_logical_base}_WEBHOOK_SECRET",
        ),
    }


APPS = {
    "argocd": {
        "title": "Argo CD (reads the fleet repository)",
        "suffix": "Argo CD",
        "permissions": dict(CONTRACT["apps"]["argocd"]["requiredPermissions"]),
        "vault": CONTRACT["apps"]["argocd"]["vault"],
        "secrets": _build_app_secrets("argocd", CONTRACT["apps"]["argocd"]),
    },
    "control-api": {
        "title": "Control API (manages fleet PRs and release dispatches)",
        "suffix": "Control API",
        "permissions": dict(CONTRACT["apps"]["control-api"]["requiredPermissions"]),
        "vault": CONTRACT["apps"]["control-api"]["vault"],
        "secrets": _build_app_secrets("control-api", CONTRACT["apps"]["control-api"]),
    },
}


def log(msg: str) -> None:
    print(f"github-apps: {msg}", file=sys.stderr, flush=True)


def redact_secrets(text: str, extra: tuple[str, ...] = ()) -> str:
    out = PEM_BLOCK_RE.sub("[redacted-pem]", str(text or ""))
    out = SECRET_TOKEN_RE.sub("[redacted]", out)
    for item in extra:
        if item:
            out = out.replace(item, "[redacted]")
    return out


def validate_repo(repo: str, label: str = "repository") -> str:
    cleaned = (repo or "").strip()
    if not REPO_RE.match(cleaned):
        raise ValueError(f"{label} must be <org>/<repo> (got {cleaned!r})")
    org, name = cleaned.split("/", 1)
    if name in (".", ".."):
        raise ValueError(f"{label} must be <org>/<repo> (got {cleaned!r})")
    return f"{org}/{name}"


def normalize_content_repos(
    fleet_repo: str, raw_content_repos: list[str] | None
) -> list[str]:
    fleet = validate_repo(fleet_repo, "repository")
    fleet_org = fleet.split("/", 1)[0].lower()
    fleet_lower = fleet.lower()
    seen = {fleet_lower}
    out: list[str] = []
    for raw in raw_content_repos or []:
        repo = validate_repo(raw, "--content-repo")
        org = repo.split("/", 1)[0].lower()
        if org != fleet_org:
            raise ValueError(
                f"--content-repo {repo} must belong to the same org as {fleet}"
            )
        lower = repo.lower()
        if lower in seen:
            continue
        seen.add(lower)
        out.append(repo)
    return out


def expected_repos_for(
    kind: str,
    fleet_repo: str,
    content_repos: list[str] | None = None,
    contract: dict | None = None,
) -> list[str]:
    active_contract = contract if contract is not None else CONTRACT
    scope = active_contract["apps"][kind]["scope"]
    if scope == "fleet-only":
        return [fleet_repo]
    if scope == "fleet-and-content":
        extra = normalize_content_repos(fleet_repo, content_repos)
        return [fleet_repo, *extra]
    raise ValueError(f"unsupported contract scope {scope!r} for {kind}")


def selected_kinds(only: str | None) -> list[str]:
    if only is None:
        return ["argocd", "control-api"]
    if only not in APPS:
        raise ValueError(f"--only must be one of {', '.join(APPS)}")
    return [only]


def _account_login(inst_obj: object) -> str | None:
    if not isinstance(inst_obj, dict):
        return None
    account = inst_obj.get("account")
    if not isinstance(account, dict):
        return None
    login = account.get("login")
    if not isinstance(login, str):
        return None
    cleaned = login.strip()
    return cleaned or None


def evaluate_permissions(granted: dict | None, contract_app: dict) -> dict:
    actual = granted if isinstance(granted, dict) else {}
    required = contract_app.get("requiredPermissions") or {}
    optional = contract_app.get("optionalPermissions") or {}
    forbidden = set(contract_app.get("forbiddenPermissions") or [])

    missing: dict[str, str] = {}
    insufficient: dict[str, dict[str, str]] = {}
    forbidden_found: dict[str, str] = {}
    excess: dict[str, str] = {}

    for perm, req_level in required.items():
        if perm not in actual or not isinstance(actual.get(perm), str):
            missing[perm] = req_level
            continue
        got_level = actual[perm]
        req_rank = PERMISSION_RANK.get(req_level, 99)
        got_rank = PERMISSION_RANK.get(got_level, 0)
        if got_rank < req_rank:
            insufficient[perm] = {"required": req_level, "granted": got_level}
        else:
            max_allowed = optional.get(perm, req_level)
            max_rank = PERMISSION_RANK.get(max_allowed, req_rank)
            if got_rank > max_rank:
                excess[perm] = got_level

    for perm, got_level in actual.items():
        if not isinstance(got_level, str):
            invalid_label = f"invalid({type(got_level).__name__})"
            if perm in forbidden:
                forbidden_found[perm] = invalid_label
            elif perm in required:
                if perm not in missing:
                    missing[perm] = required[perm]
            else:
                excess[perm] = invalid_label
            continue
        if perm in forbidden:
            forbidden_found[perm] = got_level
            continue
        if perm in required:
            continue
        if perm in optional:
            max_rank = PERMISSION_RANK.get(optional[perm], 0)
            if PERMISSION_RANK.get(got_level, 99) > max_rank:
                excess[perm] = got_level
            continue
        excess[perm] = got_level

    return {
        "missing_permissions": missing,
        "insufficient_permissions": insufficient,
        "forbidden_permissions": forbidden_found,
        "excess_permissions": excess,
    }


WEBHOOK_PATHS = ("/api/github/webhooks", "/api/hooks/github")


def normalize_webhook_url(url: str) -> str:
    """https URL of the Control API webhook route. Empty stays empty."""
    text = (url or "").strip()
    if not text:
        return ""
    parsed = urllib.parse.urlparse(text)
    if (
        parsed.scheme != "https"
        or not parsed.hostname
        or parsed.username
        or parsed.password
        or parsed.query
        or parsed.fragment
    ):
        raise ValueError(
            "webhook url must be https with a host and no user, query, or fragment"
        )
    path = parsed.path.rstrip("/")
    if not any(path.endswith(suffix) for suffix in WEBHOOK_PATHS):
        path = f"{path}{WEBHOOK_PATHS[0]}"
    return urllib.parse.urlunparse((parsed.scheme, parsed.netloc, path, "", "", ""))


class _NoRedirectHandler(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        raise urllib.error.HTTPError(
            req.full_url, code, f"unexpected redirect refused ({code})", headers, fp
        )


_OPENER = urllib.request.build_opener(_NoRedirectHandler)


def http(
    method: str,
    url: str,
    token: str | None = None,
    body: dict | None = None,
    bearer: bool = True,
):
    req = urllib.request.Request(
        url, method=method, data=json.dumps(body).encode() if body is not None else None
    )
    req.add_header("Accept", "application/vnd.github+json")
    req.add_header("X-GitHub-Api-Version", "2022-11-28")
    if body is not None:
        req.add_header("Content-Type", "application/json")
    if token:
        req.add_header("Authorization", f"{'Bearer' if bearer else 'token'} {token}")
    try:
        with _OPENER.open(req, timeout=30) as r:
            raw = r.read() or b"null"
            try:
                return r.status, json.loads(raw)
            except (json.JSONDecodeError, UnicodeDecodeError) as err:
                raise RuntimeError(
                    f"invalid JSON response from {method} {urllib.parse.urlparse(url).path} "
                    f"(HTTP {r.status}): {redact_secrets(str(err), (token,) if token else ())}"
                ) from err
    except urllib.error.HTTPError as e:
        raw = e.read() or b"null"
        try:
            payload = json.loads(raw)
        except (json.JSONDecodeError, UnicodeDecodeError):
            payload = {
                "message": redact_secrets(
                    raw.decode("utf-8", "replace")[:200], (token,) if token else ()
                )
            }
        return e.code, payload
    except (urllib.error.URLError, TimeoutError, OSError) as err:
        raise RuntimeError(
            f"request failed for {method} {urllib.parse.urlparse(url).path}: "
            f"{redact_secrets(str(err), (token,) if token else ())}"
        ) from err


def revoke_installation_token(token: str) -> str | None:
    """Revoke an ephemeral installation token via DELETE /installation/token.

    Returns None on HTTP 204, or a redacted error message string on failure.
    """
    if not token:
        return None
    try:
        status, _body = http("DELETE", f"{API}/installation/token", token)
    except Exception as err:
        return f"failed to revoke ephemeral installation token: {redact_secrets(str(err), (token,))}"
    if status != 204:
        return f"failed to revoke ephemeral installation token (HTTP {status})"
    return None


def list_installation_repos(
    token: str, max_pages: int = MAX_REPO_PAGES, per_page: int = REPO_PAGE_SIZE
) -> tuple[list[str], int]:
    """Fetch every repository on the installation across all pages, failing closed on truncation."""
    repos_lower: list[str] = []
    seen: set[str] = set()
    total_count: int | None = None
    for page_num in range(1, max_pages + 1):
        status, body = http(
            "GET",
            f"{API}/installation/repositories?per_page={per_page}&page={page_num}",
            token,
        )
        if status != 200 or not isinstance(body, dict):
            raise RuntimeError(
                f"installation repositories page {page_num} failed (HTTP {status})"
            )
        batch = body.get("repositories")
        if not isinstance(batch, list):
            raise RuntimeError(
                f"installation repositories page {page_num} returned invalid payload"
            )
        if "total_count" in body:
            raw_total = body.get("total_count")
            if (
                not isinstance(raw_total, int)
                or isinstance(raw_total, bool)
                or raw_total < 0
            ):
                raise RuntimeError(
                    f"installation repositories page {page_num} returned invalid total_count"
                )
            total_count = raw_total
        for item in batch:
            if not isinstance(item, dict) or not isinstance(item.get("full_name"), str):
                raise RuntimeError(
                    f"installation repositories page {page_num} had invalid repo entry"
                )
            raw_name = item["full_name"].strip()
            if not raw_name or not REPO_RE.match(raw_name):
                raise RuntimeError(
                    f"installation repositories page {page_num} had invalid repo name"
                )
            _org_part, repo_part = raw_name.split("/", 1)
            if repo_part in (".", ".."):
                raise RuntimeError(
                    f"installation repositories page {page_num} had invalid repo name"
                )
            full_name = raw_name.lower()
            if full_name not in seen:
                seen.add(full_name)
                repos_lower.append(full_name)
        if not batch:
            break
        if total_count is not None and len(repos_lower) >= total_count:
            break
        if len(batch) < per_page:
            if total_count is not None and len(repos_lower) < total_count:
                raise RuntimeError(
                    f"installation repository listing incomplete ({len(repos_lower)} of {total_count})"
                )
            break
        if page_num == max_pages:
            raise RuntimeError(
                f"installation repository listing exceeded {max_pages} pages (truncated)"
            )
    if total_count is not None and len(repos_lower) < total_count:
        raise RuntimeError(
            f"installation repository listing incomplete ({len(repos_lower)} of {total_count})"
        )
    final_total = max(total_count or 0, len(repos_lower))
    return sorted(repos_lower), final_total


def b64url(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode()


def app_jwt(app_id: int, pem_path: str) -> str:
    now = int(time.time())
    head = b64url(json.dumps({"alg": "RS256", "typ": "JWT"}).encode())
    claims = b64url(
        json.dumps({"iat": now - 60, "exp": now + 540, "iss": str(app_id)}).encode()
    )
    signing = f"{head}.{claims}".encode()
    sig = subprocess.run(
        ["openssl", "dgst", "-sha256", "-sign", pem_path],
        input=signing,
        capture_output=True,
        check=True,
    ).stdout
    return f"{head}.{claims}.{b64url(sig)}"


def read_secret_value(vault: str, name: str) -> str | None:
    """Read a Key Vault secret value without ever logging or echoing its content."""
    r = subprocess.run(
        [
            AZ,
            "keyvault",
            "secret",
            "show",
            "--vault-name",
            vault,
            "--name",
            name,
            "--query",
            "value",
            "-o",
            "tsv",
        ],
        capture_output=True,
        text=True,
    )
    if r.returncode != 0:
        return None
    val = r.stdout
    return val if val.strip() else None


def check_app(
    kind: str,
    fleet_repo: str,
    content_repos: list[str] | None,
    vaults: dict[str, str],
) -> dict:
    """Read-only drift check for one deployment GitHub App. Never prints secrets or tokens."""
    spec = APPS[kind]
    contract_app = CONTRACT["apps"][kind]
    org = fleet_repo.split("/", 1)[0]
    expected_repos = expected_repos_for(kind, fleet_repo, content_repos)
    expected_lower = {r.lower() for r in expected_repos}
    vault = vaults[spec["vault"]]

    result = {
        "kind": kind,
        "vault": vault,
        "ok": False,
        "app_id": None,
        "app_slug": None,
        "installation_id": None,
        "repository_selection": None,
        "suspended": False,
        "expected_repos": expected_repos,
        "actual_repos": [],
        "missing_repos": [],
        "extra_repos": [],
        "missing_permissions": {},
        "insufficient_permissions": {},
        "forbidden_permissions": {},
        "excess_permissions": {},
        "fix_urls": {},
        "errors": [],
    }
    secrets_seen: list[str] = []

    app_id_raw = read_secret_value(vault, spec["secrets"]["id"][0])
    install_id_raw = read_secret_value(vault, spec["secrets"]["install"][0])
    pem_raw = read_secret_value(vault, spec["secrets"]["pem"][0])
    if pem_raw:
        secrets_seen.append(pem_raw)

    missing_secrets = []
    if not app_id_raw:
        missing_secrets.append(spec["secrets"]["id"][0])
    if not install_id_raw:
        missing_secrets.append(spec["secrets"]["install"][0])
    if not pem_raw:
        missing_secrets.append(spec["secrets"]["pem"][0])
    if missing_secrets:
        result["errors"].append(
            f"missing secret(s) in vault {vault}: {', '.join(missing_secrets)}"
        )
        return result

    app_id = app_id_raw.strip()
    install_id = install_id_raw.strip()
    if not NUMERIC_ID_RE.match(app_id):
        result["errors"].append(f"invalid numeric App ID in {spec['secrets']['id'][0]}")
        return result
    if not NUMERIC_ID_RE.match(install_id):
        result["errors"].append(
            f"invalid numeric Installation ID in {spec['secrets']['install'][0]}"
        )
        return result

    result["app_id"] = app_id
    result["installation_id"] = install_id
    result["fix_urls"]["installation_settings"] = (
        f"{WEB}/organizations/{org}/settings/installations/{install_id}"
    )

    work = tempfile.mkdtemp(prefix="axle-ghcheck-")
    os.chmod(work, 0o700)
    try:
        pem_path = os.path.join(work, f"{kind}.pem")
        fd = os.open(pem_path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            f.write(pem_raw)

        try:
            jwt = app_jwt(int(app_id), pem_path)
        except Exception as err:
            result["errors"].append(
                f"failed to sign App JWT: {redact_secrets(str(err), tuple(secrets_seen))}"
            )
            return result
        secrets_seen.append(jwt)

        try:
            status, app_body = http("GET", f"{API}/app", jwt)
        except Exception as err:
            result["errors"].append(
                f"GET /app failed: {redact_secrets(str(err), tuple(secrets_seen))}"
            )
            return result
        if status != 200 or not isinstance(app_body, dict):
            result["errors"].append(f"GET /app failed (HTTP {status})")
            return result
        returned_app_id = app_body.get("id")
        if (
            not isinstance(returned_app_id, int)
            or isinstance(returned_app_id, bool)
            or str(returned_app_id) != app_id
        ):
            result["errors"].append(
                f"GET /app returned id '{returned_app_id}', expected '{app_id}' from vault"
            )
            return result
        slug = app_body.get("slug")
        if isinstance(slug, str) and SLUG_RE.match(slug):
            result["app_slug"] = slug
            result["fix_urls"]["permissions_settings"] = (
                f"{WEB}/organizations/{org}/settings/apps/{slug}/permissions"
            )

        try:
            status, inst_body = http(
                "GET", f"{API}/app/installations/{install_id}", jwt
            )
        except Exception as err:
            result["errors"].append(
                f"GET /app/installations/{install_id} failed: "
                f"{redact_secrets(str(err), tuple(secrets_seen))}"
            )
            return result
        if status != 200 or not isinstance(inst_body, dict):
            result["errors"].append(
                f"GET /app/installations/{install_id} failed (HTTP {status})"
            )
            return result

        account_login = _account_login(inst_body)
        if account_login is None or account_login.lower() != org.lower():
            result["fix_urls"].pop("installation_settings", None)
            result["errors"].append(
                f"installation {install_id} belongs to org '{account_login or 'unknown'}', expected '{org}'"
            )
            result["errors"] = [
                redact_secrets(e, tuple(secrets_seen)) for e in result["errors"]
            ]
            return result

        if inst_body.get("suspended_at"):
            result["suspended"] = True
            result["errors"].append(f"installation {install_id} is suspended")

        selection = inst_body.get("repository_selection")
        result["repository_selection"] = selection
        want_selection = contract_app["repositorySelection"]
        if selection != want_selection:
            result["errors"].append(
                f"repository_selection is '{selection or 'unknown'}', expected '{want_selection}'"
            )

        raw_permissions = inst_body.get("permissions")
        if not isinstance(raw_permissions, dict):
            result["errors"].append(
                f"installation {install_id} permissions payload is not an object"
            )
            raw_permissions = {}
        perm_drift = evaluate_permissions(raw_permissions, contract_app)
        result.update(perm_drift)

        try:
            status, tok_body = http(
                "POST", f"{API}/app/installations/{install_id}/access_tokens", jwt, {}
            )
        except Exception as err:
            result["errors"].append(
                f"POST /app/installations/{install_id}/access_tokens failed: "
                f"{redact_secrets(str(err), tuple(secrets_seen))}"
            )
            return result
        if (
            status != 201
            or not isinstance(tok_body, dict)
            or not isinstance(tok_body.get("token"), str)
        ):
            result["errors"].append(
                f"POST /app/installations/{install_id}/access_tokens failed (HTTP {status})"
            )
            return result
        inst_token = tok_body["token"]
        secrets_seen.append(inst_token)

        try:
            actual_lower, _total = list_installation_repos(inst_token)
        except RuntimeError as err:
            result["errors"].append(redact_secrets(str(err), tuple(secrets_seen)))
            return result
        finally:
            revoke_err = revoke_installation_token(inst_token)
            if revoke_err:
                result["errors"].append(redact_secrets(revoke_err, tuple(secrets_seen)))

        result["actual_repos"] = actual_lower
        actual_set = set(actual_lower)
        result["missing_repos"] = sorted(expected_lower - actual_set)
        result["extra_repos"] = sorted(actual_set - expected_lower)
    finally:
        shutil.rmtree(work, ignore_errors=True)

    result["errors"] = [
        redact_secrets(e, tuple(secrets_seen)) for e in result["errors"]
    ]
    result["ok"] = (
        not result["errors"]
        and not result["suspended"]
        and result["repository_selection"] == contract_app["repositorySelection"]
        and not result["missing_permissions"]
        and not result["insufficient_permissions"]
        and not result["forbidden_permissions"]
        and not result["excess_permissions"]
        and not result["missing_repos"]
        and not result["extra_repos"]
    )
    return result


def format_check_report(results: list[dict]) -> str:
    lines: list[str] = []
    for r in results:
        status_label = "OK" if r["ok"] else "DRIFT"
        slug_part = f" ({r['app_slug']})" if r.get("app_slug") else ""
        lines.append(f"[{status_label}] {r['kind']}{slug_part} (vault: {r['vault']})")
        for err in r["errors"]:
            lines.append(f"  - error: {err}")
        if r["missing_permissions"]:
            lines.append(
                "  - missing permissions: "
                + ", ".join(
                    f"{k}: {v}" for k, v in sorted(r["missing_permissions"].items())
                )
            )
        if r["insufficient_permissions"]:
            lines.append(
                "  - insufficient permissions: "
                + ", ".join(
                    f"{k}: {v['granted']} (need {v['required']})"
                    for k, v in sorted(r["insufficient_permissions"].items())
                )
            )
        if r["forbidden_permissions"]:
            lines.append(
                "  - forbidden permissions: "
                + ", ".join(
                    f"{k}: {v}" for k, v in sorted(r["forbidden_permissions"].items())
                )
            )
        if r["excess_permissions"]:
            lines.append(
                "  - excess permissions: "
                + ", ".join(
                    f"{k}: {v}" for k, v in sorted(r["excess_permissions"].items())
                )
            )
        if r["missing_repos"]:
            lines.append("  - missing repos: " + ", ".join(r["missing_repos"]))
        if r["extra_repos"]:
            lines.append("  - extra repos: " + ", ".join(r["extra_repos"]))
        if not r["ok"]:
            if r["fix_urls"].get("permissions_settings"):
                lines.append(
                    f"  - fix permissions: {r['fix_urls']['permissions_settings']}"
                )
            if r["fix_urls"].get("installation_settings"):
                lines.append(
                    f"  - fix installation: {r['fix_urls']['installation_settings']}"
                )
    return "\n".join(lines)


class Flow:
    def __init__(
        self,
        a,
        vaults: dict,
        repo_ids: tuple[int | None, int | None],
        extra_repo_ids: dict[str, int] | None = None,
    ):
        self.a, self.vaults = a, vaults
        self.org, self.repo = a.repository.split("/", 1)
        self.content_repos = normalize_content_repos(
            a.repository, getattr(a, "content_repo", None)
        )
        self.kinds = selected_kinds(getattr(a, "only", None))
        self.owner_id, self.repo_id = repo_ids
        self.repo_ids_by_name: dict[str, int] = {}
        if self.repo_id:
            self.repo_ids_by_name[a.repository.lower()] = self.repo_id
        for repo_name, rid in (extra_repo_ids or {}).items():
            if rid:
                self.repo_ids_by_name[repo_name.lower()] = rid
        self.webhook_url = normalize_webhook_url(getattr(a, "webhook_url", "") or "")
        self.work = tempfile.mkdtemp(prefix="axle-ghapps-")
        os.chmod(self.work, 0o700)
        self.state = {k: secrets.token_urlsafe(24) for k in self.kinds}
        self.apps: dict[str, dict] = {}  # kind -> {"id", "slug", "pem"}
        self.status: dict[str, str] = {k: "not created" for k in self.kinds}
        self.configure: dict[str, str] = {}
        self.lock = threading.Lock()

    def expected_repos(self, kind: str) -> list[str]:
        return expected_repos_for(kind, self.a.repository, self.content_repos)

    # --- the manifest GitHub receives ---------------------------------------------------------------------------
    def manifest(self, kind: str) -> dict:
        spec = APPS[kind]
        contract_app = CONTRACT["apps"][kind]
        hook_url = self.webhook_url if kind == "control-api" else ""
        if hook_url:
            hook = {"url": hook_url, "active": True}
        else:
            hook = {"url": f"{WEB}/{self.a.repository}", "active": False}
        events = (
            list(contract_app.get("webhookEvents") or [])
            if kind == "control-api"
            else list(contract_app.get("defaultEvents") or [])
        )
        return {
            "name": f"{self.a.name_prefix} {spec['suffix']}"[:34],
            "url": f"{WEB}/{self.a.repository}",
            "redirect_url": f"{self.a.public_url}/callback/{kind}",
            "public": False,
            "default_permissions": dict(spec["permissions"]),
            "default_events": events,
            "hook_attributes": hook,
        }

    def install_url(self, slug: str, kind: str = "argocd") -> str:
        # target_id plus repository_ids[] preselects the contract repositories for this App.
        # GitHub still defaults the radio button to All repositories; the selection check refuses that.
        if self.owner_id:
            rids = [
                self.repo_ids_by_name[r.lower()]
                for r in self.expected_repos(kind)
                if r.lower() in self.repo_ids_by_name
            ]
            if rids:
                repo_params = "&".join(f"repository_ids[]={rid}" for rid in rids)
                return (
                    f"{WEB}/apps/{slug}/installations/new/permissions"
                    f"?target_id={self.owner_id}&{repo_params}"
                )
        return f"{WEB}/apps/{slug}/installations/new"

    # --- steps --------------------------------------------------------------------------------------------------
    def convert(self, kind: str, code: str) -> None:
        status, body = http(
            "POST", f"{API}/app-manifests/{urllib.parse.quote(code)}/conversions"
        )
        if (
            status != 201
            or not isinstance(body, dict)
            or not isinstance(body.get("pem"), str)
        ):
            message = ""
            if isinstance(body, dict) and isinstance(body.get("message"), str):
                message = redact_secrets(body["message"][:200])
            raise RuntimeError(
                f"manifest conversion for {kind} failed: HTTP {status} {message}"
            )
        pem_text = body.get("pem") or ""
        webhook_secret = body.get("webhook_secret")
        client_id = body.get("client_id")
        webhook_secret = webhook_secret if isinstance(webhook_secret, str) else ""
        client_id = client_id if isinstance(client_id, str) else ""
        for key in ("pem", "webhook_secret", "client_secret"):
            body[key] = ""
        pem = os.path.join(self.work, f"{kind}.pem")
        fd = os.open(pem, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            f.write(pem_text)
        with self.lock:
            self.apps[kind] = {
                "id": body["id"],
                "slug": body["slug"],
                "pem": pem,
                "webhook_secret": webhook_secret,
                "client_id": client_id,
            }
            self.status[kind] = (
                f"created as {body['slug']} (id {body['id']}); install it next"
            )
        log(
            f"{kind}: App {body['slug']} (id {body['id']}) created; waiting for its installation"
        )
        if kind == "control-api" and not webhook_secret:
            log("control-api: conversion response had no webhook secret")

    def find_installation(self, kind: str) -> int | None:
        app = self.apps[kind]
        jwt = app_jwt(app["id"], app["pem"])
        status, inst = http("GET", f"{API}/app/installations", jwt)
        if status != 200 or not isinstance(inst, list):
            return None
        mine = [
            i for i in inst if (_account_login(i) or "").lower() == self.org.lower()
        ]
        if not mine:
            return None
        iid = mine[0]["id"]
        status, tok = http(
            "POST", f"{API}/app/installations/{iid}/access_tokens", jwt, {}
        )
        if (
            status != 201
            or not isinstance(tok, dict)
            or not isinstance(tok.get("token"), str)
        ):
            raise RuntimeError(
                f"{kind}: installation {iid} gives no token (HTTP {status})"
            )
        list_err: RuntimeError | None = None
        try:
            names, total = list_installation_repos(tok["token"])
        except RuntimeError as err:
            list_err = err
        finally:
            revoke_err = revoke_installation_token(tok["token"])
        if list_err is not None:
            if revoke_err:
                raise RuntimeError(f"{kind}: {list_err}; {revoke_err}") from list_err
            raise list_err
        if revoke_err:
            raise RuntimeError(f"{kind}: {revoke_err}")
        expected = self.expected_repos(kind)
        expected_lower = {r.lower() for r in expected}
        selection = mine[0].get("repository_selection")
        want_selection = CONTRACT["apps"][kind]["repositorySelection"]
        if mine[0].get("suspended_at") is not None:
            raise RuntimeError(f"{kind}: installation {iid} is suspended")
        if selection != want_selection or set(names) != expected_lower:
            link = f"{WEB}/organizations/{self.org}/settings/installations/{iid}"
            with self.lock:
                self.configure[kind] = link
            want_text = ", ".join(expected)
            raise RuntimeError(
                f"{kind}: installation {iid} is {selection or 'unknown'} "
                f"({total} {'repository' if total == 1 else 'repositories'}), not exactly {want_text}. "
                f"Open Configure, choose Only select repositories, and pick {want_text} only. Configure: {link}"
            )
        raw_permissions = mine[0].get("permissions")
        if not isinstance(raw_permissions, dict):
            raise RuntimeError(
                f"{kind}: installation {iid} permissions payload is not an object"
            )
        perm_drift = evaluate_permissions(raw_permissions, CONTRACT["apps"][kind])
        if any(perm_drift.values()):
            perm_link = f"{WEB}/organizations/{self.org}/settings/apps/{app['slug']}/permissions"
            with self.lock:
                self.configure[kind] = (
                    f"{WEB}/organizations/{self.org}/settings/installations/{iid}"
                )
            parts = []
            if perm_drift["missing_permissions"]:
                parts.append(
                    "missing "
                    + ", ".join(
                        f"{k}: {v}"
                        for k, v in sorted(perm_drift["missing_permissions"].items())
                    )
                )
            if perm_drift["insufficient_permissions"]:
                parts.append(
                    "insufficient "
                    + ", ".join(
                        f"{k}: {v['granted']} (need {v['required']})"
                        for k, v in sorted(
                            perm_drift["insufficient_permissions"].items()
                        )
                    )
                )
            if perm_drift["forbidden_permissions"]:
                parts.append(
                    "forbidden "
                    + ", ".join(
                        f"{k}: {v}"
                        for k, v in sorted(perm_drift["forbidden_permissions"].items())
                    )
                )
            if perm_drift["excess_permissions"]:
                parts.append(
                    "excess "
                    + ", ".join(
                        f"{k}: {v}"
                        for k, v in sorted(perm_drift["excess_permissions"].items())
                    )
                )
            raise RuntimeError(
                f"{kind}: installation {iid} permissions do not match contract "
                f"({'; '.join(parts)}). Permissions: {perm_link}"
            )
        with self.lock:
            self.configure.pop(kind, None)
        return iid

    def secret_exists(self, vault: str, name: str) -> bool:
        # --query id so the command output is the resource id, not the secret value.
        r = subprocess.run(
            [
                AZ,
                "keyvault",
                "secret",
                "show",
                "--vault-name",
                vault,
                "--name",
                name,
                "--query",
                "id",
                "-o",
                "tsv",
            ],
            capture_output=True,
            text=True,
        )
        return r.returncode == 0 and bool(r.stdout.strip())

    def write_secret(self, vault: str, name: str, path: str, tag: str | None) -> bool:
        cmd = [
            AZ,
            "keyvault",
            "secret",
            "set",
            "--vault-name",
            vault,
            "--name",
            name,
            "--file",
            path,
            "-o",
            "none",
        ]
        if tag:
            cmd += ["--tags", f"axle-name={tag}"]
        r = subprocess.run(cmd, capture_output=True, text=True)
        if r.returncode != 0:
            detail = redact_secrets((r.stderr or "").strip()[:300])
            raise RuntimeError(
                f"az keyvault secret set {vault}/{name} failed: {detail}"
            )
        log(f"{vault}/{name} written")
        return True

    def store(self, kind: str, iid: int) -> None:
        spec, app = APPS[kind], self.apps[kind]
        vault = self.vaults[spec["vault"]]
        values = {"id": str(app["id"]), "install": str(iid)}
        if app.get("client_id"):
            values["client"] = app["client_id"]
        if app.get("webhook_secret"):
            values["webhook"] = app["webhook_secret"]
        elif kind == "control-api":
            log("control-api: webhook secret was not stored")
        to_write = [
            (key, name, tag)
            for key, (name, tag) in spec["secrets"].items()
            if key == "pem" or key in values
        ]
        existing = [name for _, name, _ in to_write if self.secret_exists(vault, name)]
        if existing and not getattr(self.a, "overwrite", False):
            raise RuntimeError(
                f"{kind}: vault {vault} already has {', '.join(existing)}; "
                "refusing partial update to avoid pairing stale App credentials with a new webhook secret "
                "(re-run with --overwrite to replace the full set)"
            )
        for key, name, tag in to_write:
            if key == "pem":
                path = app["pem"]
            else:
                path = os.path.join(self.work, f"{kind}-{key}.txt")
                fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
                with os.fdopen(fd, "w", encoding="utf-8") as f:
                    f.write(values[key])
            self.write_secret(vault, name, path, tag)
        with self.lock:
            self.status[kind] = (
                f"done: {app['slug']} (id {app['id']}, installation {iid}) in vault {vault}"
            )

    def watch(self, kind: str) -> None:
        deadline = time.time() + 3600
        while time.time() < deadline:
            try:
                iid = self.find_installation(kind)
                if iid:
                    self.store(kind, iid)
                    return
            except RuntimeError as e:
                with self.lock:
                    self.status[kind] = f"error: {e}"
                log(str(e))
                time.sleep(15)
                continue
            time.sleep(5)
        with self.lock:
            self.status[kind] = "error: no installation within an hour"

    def done(self) -> bool:
        return all(self.status[k].startswith("done") for k in self.kinds)

    def cleanup(self) -> None:
        shutil.rmtree(self.work, ignore_errors=True)


def page(flow: Flow) -> str:
    rows = []
    for kind in flow.kinds:
        spec = APPS[kind]
        expected = ", ".join(flow.expected_repos(kind))
        st = flow.status[kind]
        if kind in flow.configure and not st.startswith("done"):
            action = (
                f'<a class="b" href="{html.escape(flow.configure[kind])}" target="_blank">'
                f"Configure: only {html.escape(expected)}</a>"
            )
        elif kind in flow.apps and not st.startswith("done"):
            action = (
                f'<a class="b" href="{html.escape(flow.install_url(flow.apps[kind]["slug"], kind))}" target="_blank">'
                f"Install on {html.escape(expected)}</a>"
            )
        elif kind in flow.apps:
            action = "&#10003;"
        else:
            url = f"{WEB}/organizations/{flow.org}/settings/apps/new?state={flow.state[kind]}"
            action = (
                f'<form method="post" action="{html.escape(url)}" target="_blank">'
                f'<input type="hidden" name="manifest" value="{html.escape(json.dumps(flow.manifest(kind)))}">'
                f'<button class="b">Create the {html.escape(spec["suffix"])} App</button></form>'
            )
        rows.append(
            f"<tr><td><b>{html.escape(spec['title'])}</b><br><small>{html.escape(', '.join(f'{k}: {v}' for k, v in spec['permissions'].items()))}"
            f"<br>Repos: {html.escape(expected)}</small></td><td>{action}</td><td>{html.escape(st)}</td></tr>"
        )
    finished = (
        "<p><b>Selected Apps are stored. You can close this page.</b></p>"
        if flow.done()
        else ""
    )
    return f"""<!doctype html><meta charset="utf-8"><meta http-equiv="refresh" content="5"><title>Axle GitHub Apps</title>
<style>body{{font:15px system-ui;margin:2em;max-width:60em}}td{{padding:.6em;border-bottom:1px solid #ccc;vertical-align:top}}
.b{{font:inherit;padding:.4em .9em;background:#1f6feb;color:#fff;border:0;border-radius:6px;text-decoration:none;cursor:pointer}}</style>
<h1>GitHub Apps for {html.escape(flow.a.repository)}</h1>
<p>For each row: click the button, then <b>Create GitHub App</b> on GitHub. Then click <b>Install</b> here and select
only the repositories listed under each App. This page refreshes itself.</p>
<table>{"".join(rows)}</table>{finished}"""


def expected_setup_hosts(port: int, public_url: str) -> set[str]:
    hosts = {
        f"127.0.0.1:{port}",
        f"localhost:{port}",
        f"[::1]:{port}",
    }
    if port == 80:
        hosts.update({"127.0.0.1", "localhost", "[::1]"})
    parsed = urllib.parse.urlparse(public_url or "")
    if parsed.netloc:
        hosts.add(parsed.netloc.lower())
    return hosts


def request_host_allowed(host_header: str | None, port: int, public_url: str) -> bool:
    if not host_header:
        return False
    return host_header.strip().lower() in expected_setup_hosts(port, public_url)


def make_setup_handler(flow: Flow):
    class H(BaseHTTPRequestHandler):
        def log_message(self, *_):
            pass

        def send(self, code: int, text: str):
            data = text.encode()
            self.send_response(code)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.send_header("Content-Length", str(len(data)))
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            self.wfile.write(data)

        def do_GET(self):
            port = int(self.server.server_address[1])
            if not request_host_allowed(
                self.headers.get("Host"), port, getattr(flow.a, "public_url", "")
            ):
                return self.send(400, "<p>Bad Host.</p>")
            u = urllib.parse.urlparse(self.path)
            q = urllib.parse.parse_qs(u.query)
            if u.path == "/":
                return self.send(200, page(flow))
            if u.path.startswith("/callback/"):
                kind = u.path.rsplit("/", 1)[1]
                if (
                    kind not in flow.kinds
                    or q.get("state", [""])[0] != flow.state[kind]
                    or not q.get("code")
                ):
                    return self.send(400, "<p>Unknown or stale callback.</p>")
                if kind not in flow.apps:
                    try:
                        flow.convert(kind, q["code"][0])
                    except RuntimeError as e:
                        flow.status[kind] = f"error: {e}"
                        return self.send(502, f"<p>{html.escape(str(e))}</p>")
                    threading.Thread(
                        target=flow.watch, args=(kind,), daemon=True
                    ).start()
                self.send_response(303)
                self.send_header("Location", "/")
                self.end_headers()
                return None
            return self.send(404, "<p>Not found.</p>")

    return H


def serve(flow: Flow) -> None:
    handler = make_setup_handler(flow)
    try:
        srv = ThreadingHTTPServer(("127.0.0.1", flow.a.port), handler)
    except OSError as e:
        flow.cleanup()
        sys.exit(
            f"github-apps: cannot listen on 127.0.0.1:{flow.a.port} ({e.strerror}); pick another --port"
        )
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    log(
        f"open {flow.a.public_url}/ in a browser signed in to GitHub as an owner of {flow.org}"
    )
    try:
        while not flow.done():
            time.sleep(2)
        log("selected Apps stored in Key Vault; working files deleted")
    finally:
        srv.shutdown()
        flow.cleanup()


def run_check(a, vaults: dict[str, str]) -> int:
    kinds = selected_kinds(getattr(a, "only", None))
    content_repos = normalize_content_repos(
        a.repository, getattr(a, "content_repo", None)
    )
    results = [check_app(kind, a.repository, content_repos, vaults) for kind in kinds]
    if getattr(a, "json", False):
        print(
            json.dumps({"ok": all(r["ok"] for r in results), "apps": results}, indent=2)
        )
    else:
        print(format_check_report(results))
    return 0 if all(r["ok"] for r in results) else 1


def main() -> int:
    p = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    p.add_argument("repository", help="<org>/<fleet repository>")
    p.add_argument(
        "--inputs",
        required=True,
        help="fleet-inputs.json (terraform output -json): the vault names",
    )
    p.add_argument(
        "--content-repo",
        action="append",
        default=[],
        help="optional same-org content repo (<org>/<repo>) granted to control-api only; repeatable",
    )
    p.add_argument(
        "--only",
        choices=tuple(APPS.keys()),
        help="create or check only one App (argocd or control-api) without touching the other",
    )
    p.add_argument(
        "--check",
        action="store_true",
        help="read-only drift check against Key Vault and GitHub; exits 0 when clean, 1 on drift",
    )
    p.add_argument(
        "--json",
        action="store_true",
        help="emit structured JSON output (used with --check)",
    )
    p.add_argument("--port", type=int, default=8791)
    p.add_argument(
        "--name-prefix",
        help='App name prefix (default "<org> Axle"); GitHub App names are global',
    )
    p.add_argument(
        "--webhook-url",
        default="",
        help="https origin or full Control API webhook URL. The Control API App manifest "
        "sets the hook to /api/github/webhooks and subscribes to issues, issue_comment, and "
        "pull_request. Omit it and that hook stays inactive",
    )
    p.add_argument(
        "--overwrite",
        action="store_true",
        help="replace an App's entire Key Vault secret set when any of its secrets already exist "
        "(without this flag, existing secrets abort before any write so credentials never drift)",
    )
    p.add_argument(
        "--public-url",
        help="the address the owner's browser reaches this tool at, when it is not this "
        "machine's localhost (an https proxy such as `tailscale serve`); GitHub redirects there "
        "(default http://127.0.0.1:<port>)",
    )
    a = p.parse_args()
    if a.json and not a.check:
        p.error("--json requires --check")
    try:
        a.repository = validate_repo(a.repository, "repository")
        a.content_repo = normalize_content_repos(a.repository, a.content_repo)
    except ValueError as err:
        p.error(str(err))

    with open(a.inputs, encoding="utf-8") as f:
        o = {
            k: (v["value"] if isinstance(v, dict) and "value" in v else v)
            for k, v in json.load(f).items()
        }
    vaults = {
        "admin": o.get("admin_key_vault_name"),
        "platform": o.get("platform_key_vault_name"),
    }
    needed_vaults = {APPS[k]["vault"] for k in selected_kinds(a.only)}
    missing_vaults = sorted(v for v in needed_vaults if not vaults.get(v))
    if missing_vaults:
        p.error(
            f"{a.inputs} missing vault output(s): "
            + ", ".join(f"{v}_key_vault_name" for v in missing_vaults)
        )

    for tool in ("openssl", AZ):
        if not shutil.which(tool):
            p.error(f"{tool} is required")

    if a.check:
        return run_check(a, vaults)

    a.public_url = (a.public_url or f"http://127.0.0.1:{a.port}").rstrip("/")
    try:
        a.webhook_url = normalize_webhook_url(a.webhook_url)
    except ValueError as err:
        p.error(str(err))
    if not re.match(
        r"^https://|^http://(127\.0\.0\.1|localhost)(:\d+)?$", a.public_url
    ):
        p.error(
            "--public-url must be https://..., or http://127.0.0.1[:port] / http://localhost[:port]"
        )
    a.name_prefix = a.name_prefix or f"{a.repository.split('/')[0]} Axle"
    ids: tuple[int | None, int | None] = (None, None)
    extra_repo_ids: dict[str, int] = {}
    if shutil.which("gh"):
        r = subprocess.run(
            ["gh", "api", f"repos/{a.repository}", "--jq", "[.owner.id, .id] | @tsv"],
            capture_output=True,
            text=True,
        )
        if r.returncode == 0 and r.stdout.strip():
            ow, rid = r.stdout.split()
            ids = (int(ow), int(rid))
        for content_repo in a.content_repo:
            rc = subprocess.run(
                ["gh", "api", f"repos/{content_repo}", "--jq", ".id"],
                capture_output=True,
                text=True,
            )
            if rc.returncode == 0 and rc.stdout.strip().isdigit():
                extra_repo_ids[content_repo.lower()] = int(rc.stdout.strip())
    serve(Flow(a, vaults, ids, extra_repo_ids=extra_repo_ids))
    return 0


if __name__ == "__main__":
    sys.exit(main())
