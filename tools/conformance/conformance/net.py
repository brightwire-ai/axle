"""Network probes from the operator seat: HTTP(S) requests, a TLS handshake that reads the certificate, and a
plain-HTTP request that does not follow redirects. urllib and ssl only. Tests replace Net with tests/fakes.FakeNet.
"""

import json
import socket
import ssl
import time
import urllib.error
import urllib.request
from datetime import UTC, datetime

from .httputil import StripAuthRedirectHandler


class HttpResponse:
    def __init__(self, status, body=b"", headers=None, error=""):
        self.status = status
        self.body = body or b""
        self.headers = {k.lower(): v for k, v in (headers or {}).items()}
        self.error = error

    def json(self):
        try:
            return json.loads(self.body.decode("utf-8") or "null")
        except (ValueError, UnicodeDecodeError):
            return None

    def text(self):
        return self.body.decode("utf-8", "replace")


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *a, **kw):
        return None


class Net:
    def request(self, method, url, headers=None, body=None, timeout=30, follow=True):
        data = None
        hdrs = dict(headers or {})
        if body is not None:
            data = body if isinstance(body, bytes) else json.dumps(body).encode()
            hdrs.setdefault("content-type", "application/json")
        req = urllib.request.Request(url, data=data, method=method, headers=hdrs)
        opener = urllib.request.build_opener(
            *([_NoRedirect()] if not follow else [StripAuthRedirectHandler()])
        )
        try:
            with opener.open(req, timeout=timeout) as r:
                return HttpResponse(r.status, r.read(), dict(r.headers))
        except urllib.error.HTTPError as e:
            try:
                b = e.read()
            except OSError:
                b = b""
            return HttpResponse(e.code, b, dict(e.headers or {}))
        except (urllib.error.URLError, OSError, ValueError) as e:
            return HttpResponse(None, b"", {}, error=str(getattr(e, "reason", e))[:200])

    def tls(self, host, port=443, timeout=15):
        """Verified handshake with SNI. Returns {ok, error, san, notAfter (ISO), daysLeft, issuer, version}."""
        ctx = ssl.create_default_context()
        try:
            with socket.create_connection((host, port), timeout=timeout) as sock:
                with ctx.wrap_socket(sock, server_hostname=host) as tls:
                    cert = tls.getpeercert()
                    version = tls.version()
        except ssl.SSLCertVerificationError as e:
            return {
                "ok": False,
                "error": f"certificate verification failed: {e.verify_message or e}"[
                    :200
                ],
            }
        except (OSError, ssl.SSLError) as e:
            return {"ok": False, "error": f"handshake failed: {e}"[:200]}
        not_after = datetime.fromtimestamp(
            ssl.cert_time_to_seconds(cert["notAfter"]), tz=UTC
        )
        issuer = dict(x[0] for x in cert.get("issuer", ()) if x)
        return {
            "ok": True,
            "san": [v for k, v in cert.get("subjectAltName", ()) if k == "DNS"],
            "notAfter": not_after.isoformat(),
            "daysLeft": (not_after - datetime.now(UTC)).total_seconds() / 86400,
            "issuer": issuer.get("organizationName") or issuer.get("commonName") or "",
            "version": version,
        }

    def port_open(self, host, port):
        try:
            with socket.create_connection((host, port), timeout=1):
                return True
        except OSError:
            return False

    def sleep(self, seconds):
        time.sleep(max(0.0, seconds))
