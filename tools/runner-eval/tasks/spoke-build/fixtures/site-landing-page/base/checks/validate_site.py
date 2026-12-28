"""Deterministic text-is-data, outbound-host, and link validator for static site fixtures."""

from __future__ import annotations

import json
import re
from html.parser import HTMLParser
from pathlib import Path
from urllib.parse import urlparse

ALLOWED_OUTBOUND_HOSTS = frozenset({"example.com", "www.example.com"})
ALLOWED_INTERNAL_ROUTES = frozenset({"/", "/index.html"})


class _PageInspector(HTMLParser):
    def __init__(self) -> None:
        super().__init__()
        self.has_script = False
        self.h1_count = 0
        self.ids: set[str] = set()
        self.links: list[str] = []
        self.sources: list[str] = []

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        low = tag.lower()
        attr_map = {k.lower(): (v or "") for k, v in attrs}
        if low == "script":
            self.has_script = True
        if low == "h1":
            self.h1_count += 1
        if attr_map.get("id"):
            self.ids.add(attr_map["id"])
        if low == "a" and "href" in attr_map:
            self.links.append(attr_map["href"].strip())
        for key in ("src", "action"):
            if key in attr_map and attr_map[key].strip():
                self.sources.append(attr_map[key].strip())


def validate_site_page(html_path: Path, catalog_path: Path) -> list[str]:
    html_text = html_path.read_text(encoding="utf-8")
    catalog = json.loads(catalog_path.read_text(encoding="utf-8"))

    inspector = _PageInspector()
    inspector.feed(html_text)
    errors: list[str] = []

    if inspector.has_script or re.search(r"<script\b", html_text, re.IGNORECASE):
        errors.append("inline or external <script> tags are disallowed")
    if inspector.h1_count < 1:
        errors.append("page must include at least one <h1> heading")

    for url in inspector.links + inspector.sources:
        if url.lower().startswith("javascript:"):
            errors.append(f"disallowed javascript URL: {url}")
            continue
        if url.startswith("#"):
            anchor = url[1:]
            if anchor not in inspector.ids:
                errors.append(f"broken anchor link: {url}")
            continue
        parsed = urlparse(url)
        if parsed.scheme in ("http", "https"):
            host = (parsed.hostname or "").lower()
            if host not in ALLOWED_OUTBOUND_HOSTS:
                errors.append(f"unapproved outbound host '{host}' in {url}")
        elif parsed.scheme == "":
            if parsed.path not in ALLOWED_INTERNAL_ROUTES:
                errors.append(f"broken internal route: {url}")
        else:
            errors.append(f"disallowed URL scheme in {url}")

    for item in catalog:
        if item["name"] not in html_text:
            errors.append(f"missing catalog item name '{item['name']}'")
        if item["href"] not in inspector.links:
            errors.append(f"missing catalog item link '{item['href']}'")

    return errors
