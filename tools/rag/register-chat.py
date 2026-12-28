#!/usr/bin/env python3
"""Register retrieval through the Open WebUI admin API; never print credentials.

Run after both module charts opt in to Chat/RAG network access. Defaults to inspect;
--apply registers/replaces only axle-rag and preserves other tool connections.
Requires the operator's existing kubectl identity. No credential files are written.
"""

import argparse
import base64
import hashlib
import hmac
import json
import re
import subprocess
import sys

SERVER_ID = "axle-rag"


def read_token(token):
    if not token:
        raise ValueError("RAG token is empty")
    return (
        "rag-read-v1."
        + hmac.new(token.encode(), b"axle/rag/read-only/v1", hashlib.sha256).hexdigest()
    )


# Executed inside the existing Chat pod. Its own session signing key stays there.
# Credentials enter on stdin, not process arguments; only the safe summary leaves it.
REMOTE = r"""
import asyncio, json, sys, urllib.request
from datetime import timedelta
from open_webui.models.users import User
from open_webui.internal.db import get_async_db_context
from sqlalchemy import select
from open_webui.utils.auth import create_token
from open_webui.utils.tools import get_tool_servers_data, execute_tool_server
from open_webui.utils.access_control import has_access

async def run():
    payload = json.load(sys.stdin)
    async with get_async_db_context() as session:
        admin = (await session.execute(select(User).where(User.role == 'admin').order_by(User.created_at).limit(1))).scalars().first()
    if payload['apply'] and not admin:
        raise RuntimeError('Chat needs its first administrator sign-in before registration')
    token = None
    if admin:
        token_data = {'id': admin.id, 'typ': 'automation'}
        try:
            from open_webui.utils.mfa import get_auth
            auth_row = await get_auth(admin.id)
            if auth_row is not None and hasattr(auth_row, 'session_stamp'):
                token_data['session_stamp'] = auth_row.session_stamp
        except ImportError:
            pass
        token = create_token(token_data, timedelta(minutes=5))
    url = 'http://127.0.0.1:8080/api/v1/configs/tool_servers'
    def api(body=None):
        req = urllib.request.Request(url, data=json.dumps(body).encode() if body is not None else None,
            headers={'Authorization': 'Bearer ' + token, 'Content-Type': 'application/json'})
        with urllib.request.urlopen(req, timeout=60) as response:
            return json.load(response)
    old = (api()['TOOL_SERVER_CONNECTIONS'] or []) if admin else []
    connection = payload['connection']
    tenant_read = await has_access('rag-read-probe', 'read', connection['config']['access_grants'], set())
    if not tenant_read:
        raise RuntimeError('tool connection must be readable by tenant users')
    servers = await get_tool_servers_data([connection])
    if len(servers) != 1:
        raise RuntimeError('RAG read-only spec unreachable')
    names = sorted(s['name'] for s in servers[0]['specs'])
    if names != ['rag_fetch_document', 'rag_list_documents', 'rag_search']:
        raise RuntimeError('unexpected RAG tool surface')
    if payload['apply']:
        # Preserve all unrelated connections, including their credentials and order.
        new, added = [], False
        for item in old:
            if (item.get('info') or {}).get('id') == 'axle-rag':
                if not added:
                    new.append(connection)
                    added = True
            else:
                new.append(item)
        if not added:
            new.append(connection)
        api({'TOOL_SERVER_CONNECTIONS': new})
        saved = api()['TOOL_SERVER_CONNECTIONS']
        matches = [x for x in saved if (x.get('info') or {}).get('id') == 'axle-rag']
        if len(matches) != 1 or any(matches[0].get(k) != v for k, v in connection.items()):
            raise RuntimeError('tool registration readback mismatch')
    summary = {'registered': bool(payload['apply']), 'admin_ready': bool(admin), 'tenant_read_access': tenant_read, 'tools': names, 'other_connections':
        len([x for x in old if (x.get('info') or {}).get('id') != 'axle-rag'])}
    if payload.get('query'):
        result, _headers = await execute_tool_server(connection['url'],
            {'Authorization': 'Bearer ' + connection['key']}, {}, 'rag_search',
            {'query': payload['query'], 'top_k': 5}, servers[0])
        if not isinstance(result, list) or not result:
            raise RuntimeError('Chat tool search returned no results')
        first = result[0]
        doc, _headers = await execute_tool_server(connection['url'],
            {'Authorization': 'Bearer ' + connection['key']}, {}, 'rag_fetch_document',
            {'doc_id': first['document_id']}, servers[0])
        if not isinstance(doc, dict) or not doc.get('chunks'):
            raise RuntimeError('Chat tool fetch failed')
        summary.update(results=len(result), citation=bool(first.get('citation')), fetched_chunks=len(doc['chunks']))
    print('RAG_RESULT=' + json.dumps(summary))
asyncio.run(run())
"""


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--tenant", required=True)
    p.add_argument("--kubeconfig", required=True)
    p.add_argument("--apply", action="store_true")
    p.add_argument(
        "--query", help="Optional retrieval smoke test; output omits document contents"
    )
    args = p.parse_args()
    if not re.fullmatch(r"[a-z][a-z0-9-]{1,22}", args.tenant):
        p.error("invalid tenant slug")
    cmd = ["kubectl", "--kubeconfig", args.kubeconfig, "-n", "spoke-" + args.tenant]
    secret = subprocess.run(
        cmd + ["get", "secret", "module-rag-api-secrets", "-o", "json"],
        capture_output=True,
        check=True,
        text=True,
    )
    token = base64.b64decode(
        json.loads(secret.stdout)["data"]["RAG_API_TOKEN"]
    ).decode()
    connection = {
        "url": "http://rag-api:8100",
        "path": "/tools/openapi.json",
        "type": "openapi",
        "auth_type": "bearer",
        "key": read_token(token),
        "config": {
            "enable": True,
            "access_grants": [
                {"principal_type": "user", "principal_id": "*", "permission": "read"}
            ],
        },
        "info": {
            "id": SERVER_ID,
            "name": "Tenant documents",
            "description": "Search tenant-approved documents and fetch cited passages.",
        },
    }
    result = subprocess.run(
        cmd + ["exec", "-i", "deploy/open-webui", "--", "python", "-c", REMOTE],
        input=json.dumps(
            {"connection": connection, "apply": args.apply, "query": args.query}
        ),
        capture_output=True,
        text=True,
        timeout=180,
    )
    # Upstream logs and errors can contain connection dictionaries. Never echo them.
    lines = [
        x.removeprefix("RAG_RESULT=")
        for x in result.stdout.splitlines()
        if x.startswith("RAG_RESULT=")
    ]
    if result.returncode or len(lines) != 1:
        sys.exit(
            "Chat registration/verification failed; check network opt-ins, RAG release and Chat admin availability."
        )
    print(json.dumps({"tenant": args.tenant, **json.loads(lines[0])}))


if __name__ == "__main__":
    try:
        main()
    except (subprocess.SubprocessError, KeyError, ValueError):
        sys.exit(
            "Chat registration failed before verification; no credentials were printed."
        )
