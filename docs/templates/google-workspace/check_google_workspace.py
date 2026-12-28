#!/usr/bin/env python3
"""Compare or grant one spoke's Google Workspace baseline from its merged manifest.

Draft for ADR-014 and docs/runbooks/google-workspace-spoke-baseline.md.
Not wired to CI. This file does not target a tenant.

The file it reads is manifest.json from the Pulse zip, or a local merge a hub
admin wrote and did not commit. The fleet YAML alone has no tenant identifiers.
This script does not read Secret Manager.

--check reads Directory and Drive and writes a report. It does not POST, PATCH, or DELETE.
--apply creates a missing Drive permission at the manifest role, or raises a
permission whose role is exactly reader or commenter to writer. It does not
delete, downgrade, authorize domain-wide delegation, or change Drive while the
delegation paste is missing or shows an unexpected scope.

The success stream is a summary: spoke, secret name, secret version, and status
counts. It does not include the domain, customer id, service-account emails,
client ids, Drive ids, or mailbox addresses. --report writes the full JSON on
this machine. That file contains identifiers and must not be committed or pasted
into a log.

Domain-wide delegation has no public list or update API. The administrator
pastes the Admin console scope list with --delegation. This script compares
that paste. It never writes those scopes.

The admin token's scopes (Desktop OAuth client, not the spoke service account):
  https://www.googleapis.com/auth/admin.directory.customer.readonly
  https://www.googleapis.com/auth/admin.directory.user.readonly
  https://www.googleapis.com/auth/apps.licensing
  https://www.googleapis.com/auth/drive
"""

from __future__ import annotations

import argparse
import json
import os
import re
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

ADMIN_SCOPES = (
    "https://www.googleapis.com/auth/admin.directory.customer.readonly",
    "https://www.googleapis.com/auth/admin.directory.user.readonly",
    "https://www.googleapis.com/auth/apps.licensing",
    "https://www.googleapis.com/auth/drive",
)
SCOPE_COMPOSE = "https://www.googleapis.com/auth/gmail.compose"
SCOPE_READ = "https://www.googleapis.com/auth/gmail.readonly"
SCOPE_CALENDAR = "https://www.googleapis.com/auth/calendar.readonly"
DRIVE_SELF_SCOPE = "https://www.googleapis.com/auth/drive"

BANNED_KEYS = (
    "clientsecret",
    "client_secret",
    "private_key",
    "privatekey",
    "refresh_token",
    "refreshtoken",
    "access_token",
    "accesstoken",
    "password",
    "service_account_json",
    "serviceaccountjson",
)
EMAIL_RE = re.compile(r"^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}$")
SA_RE = re.compile(
    r"^[a-z][a-z0-9-]{4,28}[a-z0-9]@[a-z0-9-]+\.iam\.gserviceaccount\.com$"
)
HOST_RE = re.compile(
    r"^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$"
)
CUSTOMER_RE = re.compile(r"^C[0-9a-z]{4,30}$")
CLIENT_RE = re.compile(r"^[0-9]{12,30}$")
DRIVE_ID_RE = re.compile(r"^[A-Za-z0-9_-]{8,128}$")
PERM_ID_RE = re.compile(r"^[A-Za-z0-9_-]{1,200}$")
PAGE_TOKEN_RE = re.compile(r"^[A-Za-z0-9_\-~=+/]{1,512}$")
SLUG_RE = re.compile(r"^[a-z][a-z0-9-]{0,62}$")
SECRET_RE = re.compile(r"^int--workspace-grant--([a-z][a-z0-9-]{0,62})--CONFIG$")
VERSION_RE = re.compile(r"^[0-9]{1,12}$")
EX_ID_RE = re.compile(r"^[A-Z0-9][A-Z0-9-]{0,63}$")
UNKNOWN_RE = re.compile(r"^[A-Za-z][A-Za-z0-9.]{0,80}$")
NARROWER = {"reader", "commenter"}
BROADER = {"fileOrganizer", "organizer"}
FLEET_KEYS = {"version", "spoke", "baseline", "secret", "capabilities"}
GRANT_KEYS = {
    "domain",
    "customerId",
    "mailbox",
    "drive",
    "gmail",
    "driveTargets",
    "mailboxes",
    "exceptions",
    "unknowns",
}
TOP_KEYS = FLEET_KEYS | GRANT_KEYS | {"secretVersion"}
CAPABILITY_KEYS = ("driveWrite", "gmailCompose", "gmailRead", "calendarRead")


def fail(message: str, code: int = 2) -> None:
    print(f"error: {message}", file=sys.stderr)
    raise SystemExit(code)


def load_doc(path: Path) -> tuple[str, dict]:
    raw = path.read_text(encoding="utf-8")
    banned = re.compile(
        r"(?i)[\"']?(" + "|".join(re.escape(k) for k in BANNED_KEYS) + r")[\"']?\s*:"
    )
    found = banned.search(raw)
    if found:
        fail(f"Manifest contains '{found.group(1)}'. This file must not hold secrets.")
    text = raw.lstrip()
    if text.startswith("{") or text.startswith("["):
        try:
            doc = json.loads(raw)
        except json.JSONDecodeError as exc:
            fail(f"Manifest is not valid JSON: {exc.msg}")
    else:
        try:
            import yaml
        except ImportError:
            fail(
                "A YAML manifest needs PyYAML: python3 -m pip install --user -r requirements.txt"
            )
        doc = yaml.safe_load(raw)
    if not isinstance(doc, dict):
        fail("Manifest must be an object.")
    return raw, doc


def _is_todo(value: object) -> bool:
    return value == "TODO"


def collect_todos(value: object, path: str, out: list[str]) -> list[str]:
    if _is_todo(value):
        out.append(path or "$")
    elif isinstance(value, dict):
        for key, item in value.items():
            collect_todos(item, f"{path}.{key}" if path else str(key), out)
    elif isinstance(value, list):
        for index, item in enumerate(value):
            collect_todos(item, f"{path}[{index}]", out)
    return out


def _email_ok(value: object) -> bool:
    return isinstance(value, str) and (
        value == "TODO" or EMAIL_RE.match(value) is not None
    )


def _sa_ok(value: object) -> bool:
    return isinstance(value, str) and (
        value == "TODO" or SA_RE.match(value) is not None
    )


def _client_ok(value: object) -> bool:
    return isinstance(value, str) and (
        value == "TODO" or CLIENT_RE.match(value) is not None
    )


def fleet_only(doc: dict) -> bool:
    return isinstance(doc, dict) and not any(key in doc for key in GRANT_KEYS)


def _check_fleet(doc: dict, errors: list[str]) -> dict:
    if doc.get("version") != 1:
        errors.append("version must be 1")
    spoke = doc.get("spoke")
    if not isinstance(spoke, str) or not SLUG_RE.match(spoke):
        errors.append("spoke must be a fleet slug")
        spoke = ""
    if doc.get("baseline") != 1:
        errors.append("baseline must be 1")
    secret = doc.get("secret")
    match = SECRET_RE.match(secret) if isinstance(secret, str) else None
    if match is None or match.group(1) != spoke:
        errors.append("secret must be int--workspace-grant--<spoke>--CONFIG")
    caps = doc.get("capabilities")
    if not isinstance(caps, dict):
        errors.append("capabilities must be an object")
        caps = {}
    else:
        for key in CAPABILITY_KEYS:
            if not isinstance(caps.get(key), bool):
                errors.append(f"capabilities.{key} must be true or false")
        for key in set(caps) - set(CAPABILITY_KEYS):
            errors.append(f"unknown capability '{key}'")
    version = doc.get("secretVersion", None)
    if version is not None and (
        not isinstance(version, str) or not VERSION_RE.match(version)
    ):
        errors.append("secretVersion must be a version number")
    return caps


def validate(doc: dict) -> tuple[list[str], list[str]]:
    errors: list[str] = []
    if not isinstance(doc, dict):
        return ["manifest must be an object"], []
    for key in doc:
        if key not in TOP_KEYS:
            errors.append(f"unknown field '{key}'")
    caps = _check_fleet(doc, errors)
    if fleet_only(doc):
        if "secretVersion" in doc:
            errors.append(
                "secretVersion belongs on the merged manifest, not the fleet file"
            )
        return errors, []
    domain = doc.get("domain")
    if domain != "TODO" and (not isinstance(domain, str) or not HOST_RE.match(domain)):
        errors.append("domain must be a lowercase hostname or TODO")
    customer = doc.get("customerId")
    if customer != "TODO" and (
        not isinstance(customer, str) or not CUSTOMER_RE.match(customer)
    ):
        errors.append("customerId must look like C01234567 or be TODO")

    mailbox = doc.get("mailbox", "missing")
    if mailbox is None:
        pass
    elif isinstance(mailbox, dict):
        extra = set(mailbox) - {"address", "displayName"}
        for key in extra:
            errors.append(f"unknown mailbox field '{key}'")
        if "address" not in mailbox:
            errors.append("mailbox.address is required")
        elif not _email_ok(mailbox.get("address")):
            errors.append("mailbox.address must be an email or TODO")
        if "displayName" in mailbox:
            shown = mailbox["displayName"]
            if shown != "TODO" and (
                not isinstance(shown, str) or not shown or len(shown) > 120
            ):
                errors.append("mailbox.displayName must be 1-120 characters or TODO")
    else:
        errors.append("mailbox must be an object or null")

    drive = doc.get("drive")
    if not isinstance(drive, dict):
        errors.append("drive must be an object")
        drive = {}
    else:
        for key in set(drive) - {
            "serviceAccountEmail",
            "oauthClientId",
            "delegation",
            "subject",
        }:
            errors.append(f"unknown drive field '{key}'")
        if not _sa_ok(drive.get("serviceAccountEmail")):
            errors.append(
                "drive.serviceAccountEmail must be a service account email or TODO"
            )
        if not _client_ok(drive.get("oauthClientId")):
            errors.append("drive.oauthClientId must be a numeric client id or TODO")
        if drive.get("delegation") not in ("none", "subject"):
            errors.append("drive.delegation must be none or subject")
        if drive.get("delegation") == "subject" and not _email_ok(drive.get("subject")):
            errors.append(
                "drive.subject must be an email or TODO when delegation is subject"
            )
        if drive.get("delegation") == "none" and "subject" in drive:
            errors.append("drive.subject is only set when delegation is subject")

    gmail = doc.get("gmail")
    if not isinstance(gmail, dict):
        errors.append("gmail must be an object")
        gmail = {}
    else:
        for key in set(gmail) - {
            "serviceAccountEmail",
            "oauthClientId",
            "delegatedSubject",
        }:
            errors.append(f"unknown gmail field '{key}'")
        for field in ("serviceAccountEmail", "oauthClientId", "delegatedSubject"):
            if field not in gmail:
                errors.append(f"gmail.{field} is required")
        if gmail.get("serviceAccountEmail") is not None and not _sa_ok(
            gmail.get("serviceAccountEmail")
        ):
            errors.append(
                "gmail.serviceAccountEmail must be a service account email, null, or TODO"
            )
        if gmail.get("oauthClientId") is not None and not _client_ok(
            gmail.get("oauthClientId")
        ):
            errors.append(
                "gmail.oauthClientId must be a numeric client id, null, or TODO"
            )
        if gmail.get("delegatedSubject") is not None and not _email_ok(
            gmail.get("delegatedSubject")
        ):
            errors.append("gmail.delegatedSubject must be an email, null, or TODO")

    targets = doc.get("driveTargets")
    names: dict[str, str] = {}
    if not isinstance(targets, list):
        errors.append("driveTargets must be a list")
        targets = []
    else:
        seen: set[str] = set()
        for target in targets:
            if not isinstance(target, dict):
                errors.append("a drive target must be an object")
                continue
            for key in set(target) - {"name", "kind", "id", "role"}:
                errors.append(f"unknown drive target field '{key}'")
            name = target.get("name")
            if not isinstance(name, str) or not name or len(name) > 128:
                errors.append("a drive target needs a name")
                name = ""
            elif name in seen:
                errors.append(f"duplicate drive target '{name}'")
            seen.add(name)
            if target.get("kind") not in ("shared-drive", "folder"):
                errors.append(
                    f"drive target '{name}' kind must be shared-drive or folder"
                )
            ident = target.get("id")
            if ident != "TODO" and (
                not isinstance(ident, str) or not DRIVE_ID_RE.match(ident)
            ):
                errors.append(f"drive target '{name}' id must be a Drive id or TODO")
            if target.get("role") not in ("reader", "commenter", "writer"):
                errors.append(
                    f"drive target '{name}' role must be reader, commenter, or writer"
                )
            if name:
                names[name] = str(target.get("role"))

    boxes = doc.get("mailboxes")
    if not isinstance(boxes, list):
        errors.append("mailboxes must be a list")
        boxes = []
    else:
        for item in boxes:
            if not _email_ok(item):
                errors.append("each mailbox must be an email or TODO")

    exceptions = doc.get("exceptions")
    if not isinstance(exceptions, list):
        errors.append("exceptions must be a list")
        exceptions = []
    else:
        for item in exceptions:
            if not isinstance(item, dict):
                errors.append("an exception must be an object")
                continue
            for key in set(item) - {
                "id",
                "card",
                "kind",
                "client",
                "scope",
                "target",
                "role",
                "reason",
            }:
                errors.append(f"unknown exception field '{key}'")
            ident = item.get("id")
            if not isinstance(ident, str) or not EX_ID_RE.match(ident):
                errors.append(
                    "exception id must be uppercase letters, digits, and dashes"
                )
                ident = "?"
            card = item.get("card")
            if not isinstance(card, str) or len(card) < 3:
                errors.append(f"exception '{ident}' needs a card")
            kind = item.get("kind")
            if kind not in ("dwd-scope", "drive-role", "drive-delegation"):
                errors.append(
                    f"exception '{ident}' kind is not dwd-scope, drive-role, or drive-delegation"
                )
            reason = item.get("reason")
            if not isinstance(reason, str) or not reason:
                errors.append(f"exception '{ident}' needs a reason")
            if kind == "dwd-scope":
                if item.get("client") not in ("drive", "gmail"):
                    errors.append(f"exception '{ident}' needs client drive or gmail")
                scope = item.get("scope")
                if not isinstance(scope, str) or not scope.startswith("https://"):
                    errors.append(f"exception '{ident}' needs an https scope URL")
            if kind == "drive-role":
                if item.get("target") not in names:
                    errors.append(f"exception '{ident}' names an unknown target")
                if item.get("role") not in (
                    "reader",
                    "commenter",
                    "writer",
                    "fileOrganizer",
                    "organizer",
                ):
                    errors.append(f"exception '{ident}' role is not a Drive role")

    unknowns = doc.get("unknowns")
    if not isinstance(unknowns, list) or not all(
        isinstance(item, str) and UNKNOWN_RE.match(item) for item in unknowns
    ):
        errors.append("unknowns must be a list of dotted names")

    gmail_on = bool(
        caps.get("gmailCompose") or caps.get("gmailRead") or caps.get("calendarRead")
    )
    if caps.get("driveWrite") and len(targets) < 1:
        errors.append("driveWrite needs at least one drive target")
    if gmail_on:
        if not isinstance(mailbox, dict):
            errors.append("a Gmail or Calendar capability needs a mailbox")
        if (
            gmail.get("serviceAccountEmail") is None
            or gmail.get("oauthClientId") is None
            or gmail.get("delegatedSubject") is None
        ):
            errors.append(
                "a Gmail or Calendar capability needs the gmail service account, client id, and delegated subject"
            )
        subject = gmail.get("delegatedSubject")
        address = mailbox.get("address") if isinstance(mailbox, dict) else None
        if (
            isinstance(subject, str)
            and isinstance(address, str)
            and subject != "TODO"
            and address != "TODO"
            and subject.lower() != address.lower()
        ):
            errors.append("gmail.delegatedSubject must be the agent mailbox address")
        if isinstance(subject, str) and subject != "TODO":
            lowered = {
                item.lower()
                for item in boxes
                if isinstance(item, str) and item != "TODO"
            }
            if subject.lower() not in lowered:
                errors.append("mailboxes must include gmail.delegatedSubject")
    else:
        if mailbox is not None:
            errors.append("mailbox is null when Gmail and Calendar are off")
        if boxes:
            errors.append("mailboxes is empty when Gmail and Calendar are off")
        if any(
            gmail.get(field) is not None
            for field in ("serviceAccountEmail", "oauthClientId", "delegatedSubject")
        ):
            errors.append("gmail fields are null when Gmail and Calendar are off")

    if drive.get("delegation") == "subject":
        covered = any(
            isinstance(item, dict)
            and item.get("kind") == "drive-delegation"
            and item.get("card")
            for item in exceptions
        )
        if not covered:
            errors.append(
                "drive.delegation subject needs a drive-delegation exception with a card"
            )
    for target in targets:
        if isinstance(target, dict) and target.get("role") in NARROWER:
            covered = any(
                isinstance(item, dict)
                and item.get("kind") == "drive-role"
                and item.get("target") == target.get("name")
                and item.get("role") == target.get("role")
                and item.get("card")
                for item in exceptions
            )
            if not covered:
                errors.append(
                    f"drive target '{target.get('name')}' is {target.get('role')} and needs a drive-role exception with a card"
                )

    return errors, collect_todos(doc, "", [])


def expected_scopes(doc: dict) -> dict[str, set[str]]:
    caps = doc["capabilities"]
    gmail: set[str] = set()
    if caps["gmailCompose"]:
        gmail.add(SCOPE_COMPOSE)
    if caps["gmailRead"]:
        gmail.add(SCOPE_READ)
    if caps["calendarRead"]:
        gmail.add(SCOPE_CALENDAR)
    return {"drive": set(), "gmail": gmail}


def excepted_scopes(doc: dict, client: str) -> set[str]:
    found = set()
    for item in doc["exceptions"]:
        if (
            item.get("kind") == "dwd-scope"
            and item.get("client") == client
            and isinstance(item.get("scope"), str)
        ):
            found.add(item["scope"])
    return found


def role_exception(doc: dict, target: str, role: str) -> bool:
    return any(
        item.get("kind") == "drive-role"
        and item.get("target") == target
        and item.get("role") == role
        and item.get("card")
        for item in doc["exceptions"]
    )


def parse_delegation(text: str) -> dict[str, set[str] | None]:
    clients: dict[str, set[str] | None] = {}
    current: str | None = None
    for line_no, raw in enumerate(text.splitlines(), 1):
        line = raw.strip()
        if not line or line.startswith("#"):
            continue
        if line.startswith("client "):
            current = line.split(None, 1)[1].strip()
            if not CLIENT_RE.match(current):
                fail(
                    f"delegation line {line_no}: client id must be the numeric OAuth client id"
                )
            clients.setdefault(current, set())
            continue
        if current is None:
            fail(f"delegation line {line_no}: expected a 'client <id>' line first")
        if line == "absent":
            clients[current] = None
            continue
        if clients[current] is None:
            fail(
                f"delegation line {line_no}: client {current} is marked absent and also has a scope"
            )
        if not line.startswith("https://") or " " in line:
            fail(f"delegation line {line_no}: expected a scope URL or 'absent'")
        clients[current].add(line)
    return clients


def scrub(text: str, token: str) -> str:
    if token:
        text = text.replace(token, "[redacted]")
    text = re.sub(r"Bearer\s+\S+", "Bearer [redacted]", text)
    return text[:400]


def error_code(status: int, payload: object) -> str:
    if isinstance(payload, dict):
        err = payload.get("error")
        if isinstance(err, dict):
            for key in ("status", "reason"):
                if isinstance(err.get(key), str):
                    return err[key]
            errors = err.get("errors")
            if (
                isinstance(errors, list)
                and errors
                and isinstance(errors[0], dict)
                and isinstance(errors[0].get("reason"), str)
            ):
                return errors[0]["reason"]
        if isinstance(err, str):
            return err[:80]
    return f"http-{status}"


def real_transport(
    method: str, url: str, token: str, body: dict | None = None
) -> tuple[int, object]:
    data = None if body is None else json.dumps(body).encode("utf-8")
    req = urllib.request.Request(url, data=data, method=method)
    req.add_header("Authorization", "Bearer " + token)
    if body is not None:
        req.add_header("Content-Type", "application/json")
    try:
        with urllib.request.urlopen(req, timeout=30) as resp:
            raw = resp.read(1_000_000)
            status = resp.status
    except urllib.error.HTTPError as exc:
        raw = exc.read(1_000_000)
        status = exc.code
    text = raw.decode("utf-8", errors="replace")
    if not text:
        return status, {}
    try:
        return status, json.loads(text)
    except json.JSONDecodeError:
        return status, {"error": {"status": f"http-{status}"}}


def api_get(transport, url: str, token: str) -> tuple[int, object]:
    return transport("GET", url, token, None)


def customer_report(transport, doc: dict, token: str) -> dict:
    status, payload = api_get(
        transport,
        "https://admin.googleapis.com/admin/directory/v1/customers/my_customer",
        token,
    )
    if status != 200 or not isinstance(payload, dict):
        return {"status": "error", "error": error_code(status, payload)}
    live_id = str(payload.get("id") or "")
    live_domain = str(payload.get("customerDomain") or "").lower()
    if live_id != doc["customerId"] or live_domain != doc["domain"]:
        return {"status": "mismatch", "id": live_id, "domain": live_domain}
    return {"status": "match", "id": live_id, "domain": live_domain}


def mailbox_report(transport, doc: dict, token: str) -> tuple[dict, dict]:
    if doc["mailbox"] is None:
        return {"status": "skipped"}, {"status": "skipped"}
    address = doc["mailbox"]["address"]
    url = "https://admin.googleapis.com/admin/directory/v1/users/" + urllib.parse.quote(
        address, safe=""
    )
    status, payload = api_get(transport, url + "?projection=full", token)
    if status == 404:
        return {"status": "missing", "address": address}, {"status": "skipped"}
    if status != 200 or not isinstance(payload, dict):
        return {"status": "error", "error": error_code(status, payload)}, {
            "status": "skipped"
        }
    problems = []
    if str(payload.get("primaryEmail") or "").lower() != address.lower():
        problems.append("primary-email")
    if payload.get("suspended") is True:
        problems.append("suspended")
    if payload.get("archived") is True:
        problems.append("archived")
    if payload.get("isAdmin") is True or payload.get("isDelegatedAdmin") is True:
        problems.append("admin")
    if str(payload.get("recoveryEmail") or "").strip():
        problems.append("recovery-email")
    if str(payload.get("recoveryPhone") or "").strip():
        problems.append("recovery-phone")
    user = {
        "status": "in-sync" if not problems else "drift",
        "address": address,
        "problems": problems,
        "orgUnitPath": payload.get("orgUnitPath")
        if isinstance(payload.get("orgUnitPath"), str)
        else "",
        "suspended": payload.get("suspended") is True,
    }
    lic_url = (
        "https://licensing.googleapis.com/apps/licensing/v1/product/Google-Apps/users/"
        + urllib.parse.quote(address, safe="")
        + "/licenseAssignments"
    )
    lstatus, lpayload = api_get(transport, lic_url, token)
    if lstatus != 200 or not isinstance(lpayload, dict):
        license_row = {"status": "unreadable", "error": error_code(lstatus, lpayload)}
    else:
        items = lpayload.get("items")
        license_row = {
            "status": "licensed" if isinstance(items, list) and items else "unlicensed"
        }
    return user, license_row


def list_permissions(
    transport, file_id: str, token: str
) -> tuple[list[dict] | None, str | None]:
    perms: list[dict] = []
    page = ""
    for _ in range(10):
        query = "supportsAllDrives=true&fields=nextPageToken,permissions(id,type,emailAddress,role,deleted)"
        if page:
            query += "&pageToken=" + urllib.parse.quote(page, safe="")
        url = f"https://www.googleapis.com/drive/v3/files/{urllib.parse.quote(file_id, safe='')}/permissions?{query}"
        status, payload = api_get(transport, url, token)
        if status != 200 or not isinstance(payload, dict):
            return None, error_code(status, payload)
        batch = payload.get("permissions") or []
        if not isinstance(batch, list):
            return None, "permissions-shape"
        for item in batch:
            if isinstance(item, dict):
                perms.append(item)
        nxt = payload.get("nextPageToken")
        if not nxt:
            return perms, None
        if not isinstance(nxt, str) or not PAGE_TOKEN_RE.match(nxt):
            return None, "page-token"
        page = nxt
    return None, "page-cap"


def target_report(transport, doc: dict, target: dict, token: str) -> dict:
    file_id = target["id"]
    name = target["name"]
    row = {"name": name, "kind": target["kind"], "id": file_id, "role": target["role"]}
    if target["kind"] == "shared-drive":
        url = (
            "https://www.googleapis.com/drive/v3/drives/"
            + urllib.parse.quote(file_id, safe="")
            + "?fields=id,name"
        )
    else:
        url = (
            "https://www.googleapis.com/drive/v3/files/"
            + urllib.parse.quote(file_id, safe="")
            + "?supportsAllDrives=true&fields=id,mimeType,trashed"
        )
    status, payload = api_get(transport, url, token)
    if status != 200 or not isinstance(payload, dict):
        row.update(status="error", error=error_code(status, payload), action="none")
        return row
    if target["kind"] == "folder":
        if (
            payload.get("mimeType") != "application/vnd.google-apps.folder"
            or payload.get("trashed") is True
        ):
            row.update(status="error", error="not-a-folder", action="none")
            return row
    perms, err = list_permissions(transport, file_id, token)
    if perms is None:
        row.update(status="error", error=err, action="none")
        return row
    email = doc["drive"]["serviceAccountEmail"].lower()
    matches = []
    for perm in perms:
        if perm.get("deleted") is True:
            continue
        if str(perm.get("emailAddress") or "").lower() == email:
            matches.append(perm)
    if len(matches) > 1:
        row.update(status="ambiguous", action="none")
        return row
    if not matches:
        row.update(status="missing", action="would-create", liveRole=None)
        return row
    perm = matches[0]
    live = str(perm.get("role") or "")
    perm_id = str(perm.get("id") or "")
    row["liveRole"] = live
    row["permissionId"] = perm_id if PERM_ID_RE.match(perm_id) else ""
    if live == target["role"]:
        row.update(status="in-sync", action="none")
    elif target["role"] == "writer" and live in NARROWER:
        row.update(status="narrower", action="would-patch")
    elif role_exception(doc, name, live):
        row.update(status="in-sync", action="none")
    else:
        row.update(status="role-drift", action="none")
    return row


def delegation_report(doc: dict, pasted: dict[str, set[str] | None]) -> list[dict]:
    rows = []
    expected = expected_scopes(doc)
    clients = [("drive", doc["drive"]["oauthClientId"])]
    if doc["gmail"]["oauthClientId"] is not None:
        clients.append(("gmail", doc["gmail"]["oauthClientId"]))
    for name, client_id in clients:
        allowed = expected[name] | excepted_scopes(doc, name)
        if client_id not in pasted:
            rows.append(
                {
                    "client": name,
                    "id": client_id,
                    "status": "unconfirmed",
                    "missing": sorted(expected[name]),
                    "unexpected": [],
                    "action": "console",
                }
            )
            continue
        observed = pasted[client_id]
        if observed is None:
            missing = sorted(expected[name])
            rows.append(
                {
                    "client": name,
                    "id": client_id,
                    "status": "in-sync" if not missing else "missing",
                    "missing": missing,
                    "unexpected": [],
                    "action": "none" if not missing else "console",
                }
            )
            continue
        missing = sorted(expected[name] - observed)
        unexpected = sorted(observed - allowed)
        status = "in-sync" if not missing and not unexpected else "drift"
        rows.append(
            {
                "client": name,
                "id": client_id,
                "status": status,
                "missing": missing,
                "unexpected": unexpected,
                "action": "none" if status == "in-sync" else "console",
            }
        )
    return rows


def delegation_clean(rows: list[dict]) -> bool:
    return all(row["status"] == "in-sync" for row in rows)


def mutate_target(transport, doc: dict, row: dict, token: str) -> dict:
    file_id = row["id"]
    quoted = urllib.parse.quote(file_id, safe="")
    if row["action"] == "would-create":
        url = f"https://www.googleapis.com/drive/v3/files/{quoted}/permissions?supportsAllDrives=true&sendNotificationEmail=false"
        body = {
            "role": row["role"],
            "type": "user",
            "emailAddress": doc["drive"]["serviceAccountEmail"],
        }
        status, payload = transport("POST", url, token, body)
        op = "create"
    elif row["action"] == "would-patch":
        perm_id = row.get("permissionId") or ""
        if not PERM_ID_RE.match(perm_id):
            return {
                "name": row["name"],
                "op": "patch",
                "status": "error",
                "error": "permission-id",
            }
        url = f"https://www.googleapis.com/drive/v3/files/{quoted}/permissions/{urllib.parse.quote(perm_id, safe='')}?supportsAllDrives=true"
        status, payload = transport("PATCH", url, token, {"role": "writer"})
        op = "patch"
    else:
        return {"name": row["name"], "op": "none", "status": "skipped"}
    if status not in (200, 201) or not isinstance(payload, dict):
        return {
            "name": row["name"],
            "op": op,
            "status": "error",
            "error": error_code(status, payload),
        }
    return {"name": row["name"], "op": op, "status": "ok"}


def _status_counts(rows: list[dict]) -> dict[str, int]:
    counts: dict[str, int] = {}
    for row in rows:
        status = str(row.get("status") or "unknown")
        counts[status] = counts.get(status, 0) + 1
    return counts


def public_summary(doc: dict, report: dict) -> dict:
    """Success-stream summary. Status words and counts only, never identifiers."""
    summary = {
        "spoke": doc.get("spoke"),
        "mode": report.get("mode"),
        "secret": doc.get("secret"),
        "secretVersion": doc.get("secretVersion"),
        "customer": (report.get("customer") or {}).get("status"),
        "mailbox": (report.get("mailbox") or {}).get("status"),
        "license": (report.get("license") or {}).get("status"),
        "delegation": _status_counts(report.get("delegation") or []),
        "driveTargets": _status_counts(report.get("driveTargets") or []),
        "mutations": len(report.get("mutations") or []),
    }
    if "apply" in report:
        summary["apply"] = report["apply"]
    return summary


def ready(doc: dict, todos: list[str]) -> str | None:
    if todos:
        return "manifest still has TODO: " + ", ".join(todos)
    if doc.get("unknowns"):
        return "manifest unknowns must be confirmed and removed: " + ", ".join(
            doc["unknowns"]
        )
    return None


def execute(
    doc: dict, mode: str, transport, token: str, pasted: dict[str, set[str] | None]
) -> tuple[int, dict]:
    report: dict = {
        "spoke": doc["spoke"],
        "mode": mode,
        "secret": doc.get("secret"),
        "secretVersion": doc.get("secretVersion"),
        "customer": customer_report(transport, doc, token),
        "mutations": [],
    }
    report["mailbox"], report["license"] = mailbox_report(transport, doc, token)
    report["delegation"] = delegation_report(doc, pasted)
    report["driveTargets"] = [
        target_report(transport, doc, target, token) for target in doc["driveTargets"]
    ]
    report["scopeStrings"] = scope_strings(doc)
    dirty = not delegation_clean(report["delegation"])
    customer_ok = report["customer"].get("status") == "match"
    mailbox_needed = doc["mailbox"] is not None
    mailbox_ok = (not mailbox_needed) or (
        report["mailbox"].get("status") == "in-sync"
        and report["license"].get("status") == "licensed"
    )
    drive_errors = any(row["status"] == "error" for row in report["driveTargets"])
    if mode == "apply":
        if not customer_ok or dirty or not mailbox_ok or drive_errors:
            report["apply"] = "refused"
            return 2, report
        for row in report["driveTargets"]:
            if row["action"] in ("would-create", "would-patch"):
                report["mutations"].append(mutate_target(transport, doc, row, token))
        if any(item.get("status") == "error" for item in report["mutations"]):
            return 1, report
        report["driveTargets"] = [
            target_report(transport, doc, target, token)
            for target in doc["driveTargets"]
        ]
    return (0 if clean_report(report) else 1), report


def clean_report(report: dict) -> bool:
    if report["customer"].get("status") != "match":
        return False
    if report["mailbox"].get("status") not in ("in-sync", "skipped"):
        return False
    if report["license"].get("status") not in ("licensed", "skipped"):
        return False
    if not delegation_clean(report["delegation"]):
        return False
    return all(row["status"] == "in-sync" for row in report["driveTargets"])


def scope_strings(doc: dict) -> dict:
    expected = expected_scopes(doc)
    return {
        "driveServiceAccountToken": [DRIVE_SELF_SCOPE],
        "driveDelegation": sorted(expected["drive"]),
        "gmailDelegation": sorted(expected["gmail"]),
        "administratorScript": list(ADMIN_SCOPES),
    }


def default_token_path() -> Path:
    return Path.home() / ".config" / "axle" / "google-workspace-admin-token.json"


def token_path_allowed(path: Path) -> bool:
    resolved = path.expanduser().resolve()
    root = Path(__file__).resolve()
    for parent in [root, *root.parents]:
        if (parent / ".git").exists():
            try:
                resolved.relative_to(parent.resolve())
            except ValueError:
                return True
            return False
    return True


def read_token(path: Path) -> str:
    if not token_path_allowed(path):
        fail("The admin token file must sit outside this repository.")
    try:
        payload = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        fail(f"Cannot read admin token file {path}. Run --login.")
    token = payload.get("access_token") if isinstance(payload, dict) else None
    expires = payload.get("expires_at") if isinstance(payload, dict) else 0
    if not isinstance(token, str) or not token:
        fail("Admin token file has no access_token. Run --login.")
    if isinstance(expires, (int, float)) and expires < time.time():
        fail("Admin token has expired. Run --login again.")
    return token


def write_token(path: Path, token: str, expires_in: int) -> None:
    if not token_path_allowed(path):
        fail("The admin token file must sit outside this repository.")
    path.parent.mkdir(parents=True, exist_ok=True)
    payload = {
        "access_token": token,
        "expires_at": int(time.time()) + max(0, expires_in) - 30,
    }
    path.write_text(json.dumps(payload), encoding="utf-8")
    os.chmod(path, 0o600)


def login(client_path: Path, token_path: Path) -> None:
    raw = client_path.read_text(encoding="utf-8")
    if "private_key" in raw:
        fail(
            "This file is a service account key. --login uses a Desktop OAuth client JSON."
        )
    data = json.loads(raw)
    installed = data.get("installed") or data.get("web")
    if (
        not isinstance(installed, dict)
        or "client_id" not in installed
        or "client_secret" not in installed
    ):
        fail("Expected a Desktop OAuth client download (the 'installed' object).")
    from http.server import BaseHTTPRequestHandler, HTTPServer

    holder: dict[str, str] = {}

    class Handler(BaseHTTPRequestHandler):
        def do_GET(self) -> None:  # noqa: N802
            parsed = urllib.parse.urlparse(self.path)
            query = urllib.parse.parse_qs(parsed.query)
            if "code" in query:
                holder["code"] = query["code"][0]
                body = b"Signed in. Return to the terminal."
                self.send_response(200)
            else:
                body = b"Sign-in did not return a code."
                self.send_response(400)
            self.send_header("Content-Type", "text/plain")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def log_message(self, fmt: str, *args: object) -> None:
            return

    server = HTTPServer(("127.0.0.1", 0), Handler)
    port = server.server_address[1]
    redirect = f"http://127.0.0.1:{port}/"
    query = urllib.parse.urlencode(
        {
            "client_id": installed["client_id"],
            "redirect_uri": redirect,
            "response_type": "code",
            "scope": " ".join(ADMIN_SCOPES),
            "prompt": "select_account",
            "access_type": "online",
        }
    )
    print("Open this URL as the Workspace super admin, then return here:")
    print("https://accounts.google.com/o/oauth2/v2/auth?" + query)
    server.handle_request()
    code = holder.get("code")
    if not code:
        fail("Sign-in did not return a code.")
    form = urllib.parse.urlencode(
        {
            "code": code,
            "client_id": installed["client_id"],
            "client_secret": installed["client_secret"],
            "redirect_uri": redirect,
            "grant_type": "authorization_code",
        }
    ).encode("utf-8")
    req = urllib.request.Request(
        "https://oauth2.googleapis.com/token", data=form, method="POST"
    )
    try:
        with urllib.request.urlopen(req, timeout=30) as resp:
            payload = json.loads(resp.read().decode("utf-8"))
    except urllib.error.HTTPError as exc:
        fail("Token exchange failed: " + error_code(exc.code, {}))
    token = payload.get("access_token")
    if not isinstance(token, str):
        fail("Token exchange returned no access_token.")
    expires_in = (
        payload.get("expires_in")
        if isinstance(payload.get("expires_in"), int)
        else 3600
    )
    write_token(token_path, token, expires_in)
    print(
        f"Saved an admin access token to {token_path}. It expires in about an hour. It is not a spoke credential."
    )


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description="Check or grant one spoke's Google Workspace baseline."
    )
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--validate", action="store_true")
    mode.add_argument("--check", action="store_true")
    mode.add_argument("--apply", action="store_true")
    mode.add_argument("--login", action="store_true")
    parser.add_argument("--manifest", type=Path)
    parser.add_argument(
        "--delegation",
        type=Path,
        help="Pasted Admin console scope list. Required for --check and --apply.",
    )
    parser.add_argument("--report", type=Path)
    parser.add_argument(
        "--client",
        type=Path,
        help="Desktop OAuth client JSON for --login. Not the spoke service account.",
    )
    parser.add_argument("--token-file", type=Path, default=default_token_path())
    parser.add_argument("--access-token-stdin", action="store_true")
    return parser


def manifest_path(args: argparse.Namespace) -> Path:
    if args.manifest:
        return args.manifest
    beside = Path(__file__).resolve().parent / "manifest.json"
    if beside.exists():
        return beside
    fail(
        "Pass --manifest, or place manifest.json beside this script (the Pulse zip does)."
    )
    raise AssertionError


def main(argv: list[str] | None = None, transport=real_transport) -> None:
    args = build_parser().parse_args(argv)
    if args.login:
        if not args.client:
            fail("--login needs --client pointing at a Desktop OAuth client JSON.")
        login(args.client, args.token_file)
        return
    path = manifest_path(args)
    if not path.is_file():
        fail(f"Manifest not found: {path}")
    _raw, doc = load_doc(path)
    errors, todos = validate(doc)
    if errors:
        for item in errors:
            print(f"error: {item}", file=sys.stderr)
        raise SystemExit(2)
    if args.validate:
        payload = {
            "spoke": doc.get("spoke"),
            "baseline": doc.get("baseline"),
            "secret": doc.get("secret"),
        }
        if fleet_only(doc):
            payload["fleetOnly"] = True
        else:
            payload["todos"] = todos
            payload["unknowns"] = list(doc.get("unknowns") or [])
            if doc.get("secretVersion"):
                payload["secretVersion"] = doc["secretVersion"]
        json.dump(payload, sys.stdout, indent=2)
        print()
        return
    if fleet_only(doc):
        fail(
            "This file is the fleet manifest. It names the secret and holds no tenant identifiers. "
            "Pass the merged manifest from the grant pack. This script does not read Secret Manager."
        )
    blocked = ready(doc, todos)
    if blocked:
        fail(blocked)
    if not args.delegation:
        fail(
            "--check and --apply need --delegation, the pasted Admin console scope list."
        )
    pasted = parse_delegation(args.delegation.read_text(encoding="utf-8"))
    if args.access_token_stdin:
        token = sys.stdin.readline().strip()
        if not token:
            fail("Expected an access token on stdin.")
    else:
        token = read_token(args.token_file)
    mode = "apply" if args.apply else "check"
    try:
        code, report = execute(doc, mode, transport, token, pasted)
    except Exception as exc:  # noqa: BLE001 — keep the token out of the traceback we print
        fail(scrub(str(exc), token))
    if args.report:
        if not token_path_allowed(args.report):
            fail(
                "The report file must sit outside this repository. It contains identifiers."
            )
        args.report.write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
        print(
            "Wrote the report to disk. It contains identifiers. Do not commit it or paste it into a log.",
            file=sys.stderr,
        )
    else:
        print(
            "Pass --report to keep the full JSON on this machine. It is not printed here.",
            file=sys.stderr,
        )
    json.dump(public_summary(doc, report), sys.stdout, indent=2)
    print()
    raise SystemExit(code)


if __name__ == "__main__":
    main()
