"""urllib opener that drops Authorization when a redirect changes origin."""

from urllib.parse import urljoin, urlparse
from urllib.request import HTTPRedirectHandler, build_opener


def _origin(url):
    parsed = urlparse(url)
    scheme = (parsed.scheme or "").lower()
    host = (parsed.hostname or "").lower()
    if parsed.port is not None:
        port = parsed.port
    elif scheme == "https":
        port = 443
    elif scheme == "http":
        port = 80
    else:
        port = parsed.port
    return scheme, host, port


def _strip_authorization(req):
    for attr in ("headers", "unredirected_hdrs"):
        store = getattr(req, attr, None)
        if not store:
            continue
        for key in list(store):
            if key.lower() == "authorization":
                del store[key]


class StripAuthRedirectHandler(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        new_req = super().redirect_request(req, fp, code, msg, headers, newurl)
        if new_req is None:
            return None
        dest = new_req.full_url or urljoin(req.full_url, newurl)
        if _origin(req.full_url) != _origin(dest):
            _strip_authorization(new_req)
        return new_req


def opener(*handlers):
    return build_opener(StripAuthRedirectHandler, *handlers)


def urlopen(req, timeout=30):
    return opener().open(req, timeout=timeout)
