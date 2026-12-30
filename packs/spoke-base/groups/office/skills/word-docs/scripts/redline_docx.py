#!/usr/bin/env python3
"""Apply exact tracked-change redlines to an existing Word document. Stdlib only.

    python3 redline_docx.py <in.docx> <edits.json> <out.docx>

edits.json: {"author": "...", "date": "YYYY-MM-DDThh:mm:ssZ", "edits": [
  {"op": "replace"|"delete"|"insert_after"|"insert_before",
   "find": "exact phrase from one paragraph", "text": "new text", "occurrence": 1}
]}

Every textual change is a w:ins or w:del. The file is written only when rejecting
those revisions restores the original body text and accepting them yields the
edited text. Prints a JSON report on stdout. Exit 0 on success.
"""

import copy
import json
import re
import sys
import zipfile
from xml.etree import ElementTree as ET

W = "http://schemas.openxmlformats.org/wordprocessingml/2006/main"
W_STRICT = "http://purl.oclc.org/ooxml/wordprocessingml/main"
W_NAMESPACES = {W, W_STRICT}
W14 = "http://schemas.microsoft.com/office/word/2010/wordml"
REL_NS = "http://schemas.openxmlformats.org/officeDocument/2006/relationships"
PKG_REL_NS = "http://schemas.openxmlformats.org/package/2006/relationships"
STRICT_REL_NS = "http://purl.oclc.org/ooxml/officeDocument/relationships"
MC = "http://schemas.openxmlformats.org/markup-compatibility/2006"
XML_SPACE = "{http://www.w3.org/XML/1998/namespace}space"
SETTINGS_REL = (
    "http://schemas.openxmlformats.org/officeDocument/2006/relationships/settings"
)
SETTINGS_CT = (
    "application/vnd.openxmlformats-officedocument.wordprocessingml.settings+xml"
)

OPS = {"replace", "delete", "insert_after", "insert_before"}
DATE_RE = re.compile(r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$")
MAX_EDITS = 40
MAX_FIND = 2000
MAX_TEXT = 4000
MAX_XML = 8_000_000

KNOWN_NS = {
    "http://schemas.openxmlformats.org/wordprocessingml/2006/main": "w",
    "http://schemas.openxmlformats.org/officeDocument/2006/relationships": "r",
    "http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing": "wp",
    "http://schemas.openxmlformats.org/drawingml/2006/main": "a",
    "http://schemas.openxmlformats.org/drawingml/2006/picture": "pic",
    "http://schemas.openxmlformats.org/markup-compatibility/2006": "mc",
    "http://schemas.microsoft.com/office/word/2010/wordml": "w14",
    "http://schemas.microsoft.com/office/word/2012/wordml": "w15",
    "http://schemas.microsoft.com/office/word/2010/wordprocessingDrawing": "wp14",
    "http://schemas.microsoft.com/office/word/2010/wordprocessingGroup": "wpg",
    "http://schemas.microsoft.com/office/word/2010/wordprocessingShape": "wps",
    "http://schemas.microsoft.com/office/word/2010/wordprocessingCanvas": "wpc",
    "urn:schemas-microsoft-com:vml": "v",
    "urn:schemas-microsoft-com:office:office": "o",
    "http://schemas.openxmlformats.org/officeDocument/2006/math": "m",
}


class RedlineError(Exception):
    pass


def q(local):
    return f"{{{W}}}{local}"


def parent_map(root):
    return {child: parent for parent in root.iter() for child in parent}


def has_ancestor(el, tag, parents):
    node = parents.get(el)
    while node is not None:
        if node.tag == tag:
            return True
        node = parents.get(node)
    return False


def ancestor_with(el, tag, parents):
    node = parents.get(el)
    while node is not None:
        if node.tag == tag:
            return node
        node = parents.get(node)
    return None


def collect_and_register(root, declared):
    uris = set()
    for el in root.iter():
        if el.tag.startswith("{"):
            uris.add(el.tag[1 : el.tag.index("}")])
        for key in el.attrib:
            if key.startswith("{") and not key.startswith(
                "{http://www.w3.org/XML/1998/namespace}"
            ):
                uris.add(key[1 : key.index("}")])
    extra = 0
    for uri in sorted(uris):
        if uri == "http://www.w3.org/XML/1998/namespace":
            continue
        prefix = declared.get(uri) or KNOWN_NS.get(uri)
        if not prefix:
            extra += 1
            prefix = f"ns{extra}"
        ET.register_namespace(prefix, uri)


def mark_space(node):
    text = node.text or ""
    if text[:1].isspace() or (text[-1:].isspace() if text else False):
        node.set(XML_SPACE, "preserve")


def run_atoms(run):
    atoms = []
    for child in list(run):
        if child.tag == q("t"):
            atoms.append(("text", child, child.text or ""))
        elif child.tag == q("delText"):
            atoms.append(("text", child, child.text or ""))
        elif child.tag == q("tab"):
            atoms.append(("tab", child, "\t"))
        elif child.tag in (q("br"), q("cr")):
            atoms.append(("br", child, "\n"))
    return atoms


def run_visible_text(run):
    return "".join(text for _kind, _el, text in run_atoms(run))


class Piece:
    def __init__(self, kind, elem, run, start, end, text):
        self.kind = kind
        self.elem = elem
        self.run = run
        self.start = start
        self.end = end
        self.text = text


def paragraph_runs(p, parents, mode, our_ids):
    """Yield visible runs. mode is 'current', 'accept', or 'reject_ours'."""
    runs = []

    def take_run(run, deleted):
        if deleted:
            if mode != "reject_ours":
                return
            owner = ancestor_with(run, q("del"), parents)
            if owner is None or owner.get(q("id")) not in our_ids:
                return
        else:
            if ancestor_with(run, q("del"), parents) is not None:
                return
            if mode == "reject_ours":
                owner = ancestor_with(run, q("ins"), parents)
                if owner is not None and owner.get(q("id")) in our_ids:
                    return
        runs.append(run)

    def walk(el):
        if el.tag == q("r"):
            take_run(el, ancestor_with(el, q("del"), parents) is not None)
            return
        if el.tag in (q("p"), q("tbl")) and el is not p:
            return
        if el.tag == f"{{{MC}}}Fallback" or (
            el.tag == q("del") and mode != "reject_ours"
        ):
            return
        if (
            el.tag == q("del")
            and mode == "reject_ours"
            and el.get(q("id")) not in our_ids
        ):
            return
        if el.tag == q("sdt"):
            for child in el:
                if child.tag == q("sdtContent"):
                    for grand in child:
                        walk(grand)
            return
        for child in list(el):
            walk(child)

    for child in list(p):
        if child.tag == q("pPr"):
            continue
        walk(child)
    return runs


def pieces_of(p, parents, mode="current", our_ids=()):
    pieces = []
    pos = 0
    for run in paragraph_runs(p, parents, mode, our_ids):
        for kind, elem, text in run_atoms(run):
            # A deleted run's text lives in delText; run_atoms already reads it.
            if not text and kind == "text":
                continue
            pieces.append(Piece(kind, elem, run, pos, pos + len(text), text))
            pos += len(text)
    return pieces, pos


def paragraph_text(p, parents, mode, our_ids):
    return "".join(piece.text for piece in pieces_of(p, parents, mode, our_ids)[0])


def visible_paragraphs(body, parents):
    found = []
    for p in body.iter(q("p")):
        if has_ancestor(p, q("del"), parents) or has_ancestor(
            p, f"{{{MC}}}Fallback", parents
        ):
            continue
        found.append(p)
    return found


def context(text, start, end):
    left = max(0, start - 24)
    right = min(len(text), end + 24)
    snippet = text[left:right].replace("\n", " ").replace("\t", " ")
    if left:
        snippet = "…" + snippet
    if right < len(text):
        snippet = snippet + "…"
    return snippet


def find_hits(texts, needle):
    hits = []
    step = max(len(needle), 1)
    for index, text in enumerate(texts):
        start = 0
        while True:
            at = text.find(needle, start)
            if at < 0:
                break
            hits.append((index, at, at + len(needle)))
            start = at + step
    return hits


def validate_spec(spec):
    if not isinstance(spec, dict):
        raise RedlineError("edits file must be an object")
    author = spec.get("author")
    if (
        not isinstance(author, str)
        or not author.strip()
        or len(author) > 80
        or any(ord(c) < 32 for c in author)
    ):
        raise RedlineError("author must be the person's name")
    date = spec.get("date")
    if not isinstance(date, str) or not DATE_RE.match(date):
        raise RedlineError("date must be a UTC timestamp")
    edits = spec.get("edits")
    if not isinstance(edits, list) or not edits or len(edits) > MAX_EDITS:
        raise RedlineError("edits must contain 1 to 40 changes")
    clean = []
    for edit in edits:
        if not isinstance(edit, dict):
            raise RedlineError("each edit must be an object")
        unknown = set(edit) - {"op", "find", "text", "occurrence"}
        if unknown:
            raise RedlineError("unknown edit field")
        op = edit.get("op")
        if op not in OPS:
            raise RedlineError(
                "edit op must be replace, delete, insert_after, or insert_before"
            )
        find = edit.get("find")
        if (
            not isinstance(find, str)
            or not find
            or len(find) > MAX_FIND
            or "\n" in find
            or "\r" in find
        ):
            raise RedlineError("find must be an exact phrase from one paragraph")
        if any(ord(c) < 32 and c != "\t" for c in find):
            raise RedlineError("find contains a character Word cannot store")
        text = edit.get("text")
        if op == "delete":
            if text is not None:
                raise RedlineError("delete edits do not take text")
            text = ""
        elif (
            not isinstance(text, str)
            or not text
            or len(text) > MAX_TEXT
            or "\n" in text
            or "\r" in text
        ):
            raise RedlineError("text must stay inside one paragraph")
        elif any(ord(c) < 32 and c != "\t" for c in text):
            raise RedlineError("text contains a character Word cannot store")
        if op == "replace" and text == find:
            raise RedlineError("replace text must differ from find")
        occurrence = edit.get("occurrence", 1)
        if (
            not isinstance(occurrence, int)
            or isinstance(occurrence, bool)
            or occurrence < 1
            or occurrence > 50
        ):
            raise RedlineError("occurrence must be a positive integer")
        clean.append({"op": op, "find": find, "text": text, "occurrence": occurrence})
    return author, date, clean


STORY_PART_RE = re.compile(
    r"^word/(?:document|header[^/]*|footer[^/]*|footnotes|endnotes|comments|"
    r"glossary/[^/]+)\.xml$",
    re.IGNORECASE,
)
REVISION_TAGS = (
    "ins",
    "del",
    "moveFrom",
    "moveTo",
    "moveFromRangeStart",
    "moveFromRangeEnd",
    "moveToRangeStart",
    "moveToRangeEnd",
    "rPrChange",
    "pPrChange",
    "sectPrChange",
    "tblPrChange",
    "tblPrExChange",
    "tblGridChange",
    "trPrChange",
    "tcPrChange",
    "numberingChange",
    "cellIns",
    "cellDel",
    "cellMerge",
    "customXmlInsRangeStart",
    "customXmlInsRangeEnd",
    "customXmlDelRangeStart",
    "customXmlDelRangeEnd",
    "customXmlMoveFromRangeStart",
    "customXmlMoveFromRangeEnd",
    "customXmlMoveToRangeStart",
    "customXmlMoveToRangeEnd",
)
REVISION_TAG_SET = set(REVISION_TAGS)
CONFLICT_TAGS = {"conflictIns", "conflictDel"}
STORY_REL_NAMES = (
    "header",
    "footer",
    "footnotes",
    "endnotes",
    "comments",
    "glossaryDocument",
)
STORY_REL_TYPES = {
    f"{ns}/{name}" for ns in (REL_NS, STRICT_REL_NS) for name in STORY_REL_NAMES
}
SETTINGS_REL_TYPES = {f"{ns}/settings" for ns in (REL_NS, STRICT_REL_NS)}
OFF_VALUES = {"0", "false", "off"}
EDIT_VALUES = {"none", "readOnly", "comments", "trackedChanges", "forms"}
PROTECTION_UNREADABLE = (
    "document protection settings could not be parsed; the source was not edited"
)


def _tag_parts(tag):
    if not isinstance(tag, str) or not tag.startswith("{"):
        return "", ""
    ns, _, local = tag[1:].partition("}")
    return ns, local


def _name_parts(name):
    if isinstance(name, str) and name.startswith("{"):
        return _tag_parts(name)
    return "", name or ""


def _document_protection(root):
    found = []
    for child in root:
        ns, local = _name_parts(child.tag)
        if local != "documentProtection":
            continue
        if ns not in W_NAMESPACES:
            raise RedlineError(PROTECTION_UNREADABLE)
        found.append(child)
    if len(found) > 1:
        raise RedlineError(PROTECTION_UNREADABLE)
    return found[0] if found else None


def _protection_attr(element, local):
    matched = None
    seen = False
    for key, value in element.attrib.items():
        ns, name = _name_parts(key)
        if name != local:
            continue
        if ns not in W_NAMESPACES or seen:
            raise RedlineError(PROTECTION_UNREADABLE)
        matched = value
        seen = True
    return matched


def is_revision_element(tag):
    ns, local = _tag_parts(tag)
    if ns == W14 and local in CONFLICT_TAGS:
        return True
    if ns not in W_NAMESPACES or not local:
        return False
    if local in REVISION_TAG_SET:
        return True
    if local.endswith("Change"):
        return True
    return local.startswith("customXml") and "Range" in local


def _normalize_part_target(target, source_part="word/document.xml"):
    raw = str(target or "").replace("\\", "/").strip()
    if not raw:
        return ""
    if raw.startswith("/"):
        parts = []
    else:
        base = source_part.replace("\\", "/").split("/")[:-1]
        parts = list(base)
    for segment in raw.lstrip("/").split("/"):
        if segment in ("", "."):
            continue
        if segment == "..":
            if not parts:
                return ""
            parts.pop()
            continue
        parts.append(segment)
    if not parts:
        return ""
    return "/".join(parts)


def _matching_parts(files, target):
    needle = target.replace("\\", "/").lower()
    return [name for name in files if name.replace("\\", "/").lower() == needle]


def _document_rels_part(files):
    matches = _matching_parts(files, "word/_rels/document.xml.rels")
    if len(matches) > 1:
        raise RedlineError(
            "document relationships are ambiguous; the source was not edited"
        )
    return matches[0] if matches else None


def _unqualified_rel_attr(rel, name):
    matched = None
    seen = False
    for key, value in rel.attrib.items():
        ns, local = _name_parts(key)
        if local != name:
            continue
        if ns or seen:
            raise RedlineError(
                "document relationships could not be parsed; the source was not edited"
            )
        matched = value
        seen = True
    return matched


def _document_relationships(files):
    rels_part = _document_rels_part(files)
    if rels_part is None:
        return []
    root = _xml_root(files[rels_part])
    if root is None or root.tag != f"{{{PKG_REL_NS}}}Relationships":
        raise RedlineError(
            "document relationships could not be parsed; the source was not edited"
        )
    rels = []
    for rel in root:
        if rel.tag != f"{{{PKG_REL_NS}}}Relationship":
            raise RedlineError(
                "document relationships could not be parsed; the source was not edited"
            )
        for name in ("Id", "Type", "Target"):
            value = _unqualified_rel_attr(rel, name)
            if not (value or "").strip():
                raise RedlineError(
                    "document relationships could not be parsed; the source was not edited"
                )
        mode = _unqualified_rel_attr(rel, "TargetMode")
        if mode is not None and mode.strip().lower() not in ("internal", "external"):
            raise RedlineError(
                "document relationships could not be parsed; the source was not edited"
            )
        rels.append(rel)
    return rels


def _resolve_rel_target(files, rel, kind):
    mode = (rel.get("TargetMode") or "").strip().lower()
    if mode not in ("", "internal"):
        raise RedlineError(
            f"a {kind} relationship target is not in the package; the source was not edited"
        )
    path = _normalize_part_target(rel.get("Target") or "")
    if not path:
        raise RedlineError(
            f"a {kind} relationship target is not in the package; the source was not edited"
        )
    matches = _matching_parts(files, path)
    if not matches:
        raise RedlineError(
            f"a {kind} relationship target is not in the package; the source was not edited"
        )
    if len(matches) > 1:
        raise RedlineError(
            f"a {kind} relationship target is ambiguous; the source was not edited"
        )
    return matches[0]


def _related_story_parts(files):
    parts = set()
    for rel in _document_relationships(files):
        if (rel.get("Type") or "").strip() not in STORY_REL_TYPES:
            continue
        parts.add(_resolve_rel_target(files, rel, "story"))
    return parts


def _settings_parts(files):
    parts = []
    seen = set()
    for rel in _document_relationships(files):
        if (rel.get("Type") or "").strip() not in SETTINGS_REL_TYPES:
            continue
        part = _resolve_rel_target(files, rel, "settings")
        if part not in seen:
            seen.add(part)
            parts.append(part)
    default_matches = _matching_parts(files, "word/settings.xml")
    if len(default_matches) > 1:
        raise RedlineError(
            "document protection settings are ambiguous; the source was not edited"
        )
    if default_matches and default_matches[0] not in seen:
        seen.add(default_matches[0])
        parts.append(default_matches[0])
    return parts


def _xml_root(data):
    if not data:
        return None
    payload = data[3:] if data.startswith(b"\xef\xbb\xbf") else data
    try:
        return ET.fromstring(payload)
    except ET.ParseError:
        return None


ON_VALUES = {"1", "true", "on"}


def _settings_protection_enforced(settings, part_name):
    # ECMA-376 / ISO/IEC 29500-1 17.15.1.29: if w:enforcement is omitted,
    # applications shall not enforce the protection settings. Word differs:
    # MS-OI29500 2.1.402 says Word enforces protection when the attribute is
    # missing. Word writes an edit restriction with that omitted attribute, so
    # an absent enforcement plus a w:edit other than none is treated as
    # protected. w:edit="none", or no edit restriction, stays unprotected.
    root = _xml_root(settings)
    ns, local = _tag_parts(root.tag) if root is not None else ("", "")
    if root is None or local != "settings" or ns not in W_NAMESPACES:
        raise RedlineError(
            f"{part_name} could not be parsed; the source was not edited"
        )
    protection = _document_protection(root)
    if protection is None:
        return False
    raw = _protection_attr(protection, "enforcement")
    edit_raw = _protection_attr(protection, "edit")
    edit = None if edit_raw is None else edit_raw.strip()
    if edit is not None and edit not in EDIT_VALUES:
        raise RedlineError(
            "document protection edit restriction is not recognized; the source was not edited"
        )
    if raw is not None:
        value = raw.strip().lower()
        if value in ON_VALUES:
            return True
        if value in OFF_VALUES:
            return False
        raise RedlineError(
            "document protection enforcement is not recognized; the source was not edited"
        )
    return bool(edit) and edit != "none"


def document_protection_enforced(files):
    enforced = False
    for part in _settings_parts(files):
        if _settings_protection_enforced(files[part], part):
            enforced = True
    return enforced


def revision_history(files):
    counts = {}
    related = _related_story_parts(files)
    for part, data in files.items():
        if part not in related and not STORY_PART_RE.match(part.replace("\\", "/")):
            continue
        root = _xml_root(data)
        if root is None:
            raise RedlineError(
                "a story part could not be parsed; the source was not edited"
            )
        for el in root.iter():
            if not is_revision_element(el.tag):
                continue
            ns, local = _tag_parts(el.tag)
            name = local if ns in W_NAMESPACES or ns == W14 else ""
            if not name:
                continue
            counts[name] = counts.get(name, 0) + 1
    return counts


def admit_clean_source(files):
    if document_protection_enforced(files):
        raise RedlineError("document protection is enforced; the source was not edited")
    counts = revision_history(files)
    total = sum(counts.values())
    if total:
        parts = []
        labels = {
            "ins": "insertion",
            "del": "deletion",
            "moveFrom": "move-from",
            "moveTo": "move-to",
            "rPrChange": "run-property change",
            "pPrChange": "paragraph-property change",
            "sectPrChange": "section-property change",
            "tblPrChange": "table-property change",
            "trPrChange": "row-property change",
            "tcPrChange": "cell-property change",
            "tblGridChange": "table-grid change",
            "numberingChange": "numbering change",
            "cellIns": "cell insertion",
            "cellDel": "cell deletion",
            "cellMerge": "cell merge",
        }
        for name in sorted(counts):
            n = counts[name]
            label = labels.get(name, "revision")
            parts.append(f"{n} {label}{'' if n == 1 else 's'}")
        detail = ", ".join(parts)
        raise RedlineError(
            "document has unresolved revision history "
            f"({detail}; {total} total); clean-source mode refused the edit"
        )


def header_footer_has(files, needle):
    for name, data in files.items():
        if not re.match(r"word/(header|footer)\d+\.xml$", name):
            continue
        try:
            root = ET.fromstring(data)
        except ET.ParseError:
            continue
        if needle in "".join((node.text or "") for node in root.iter(q("t"))):
            return True
    return False


def clone_rpr(run):
    for child in run:
        if child.tag == q("rPr"):
            return copy.deepcopy(child)
    return None


def clone_shell(run):
    new = ET.Element(q("r"))
    for key, value in run.attrib.items():
        new.set(key, value)
    rpr = clone_rpr(run)
    if rpr is not None:
        new.append(rpr)
    return new


def explode_run(run, parents):
    """One run per text, tab, or break, so a later split cannot drag unrelated text along."""
    kids = [child for child in list(run) if child.tag != q("rPr")]
    atoms = run_atoms(run)
    if len(kids) <= 1 and len(atoms) <= 1:
        return
    parent = parents[run]
    index = list(parent).index(run)
    parent.remove(run)
    for offset, kid in enumerate(kids):
        new = clone_shell(run)
        new.append(kid)
        parent.insert(index + offset, new)
        parents[new] = parent


def split_text_run(run, local_off, parents):
    """Keep text[:local_off] in run and put the rest in a new run immediately after it."""
    target = None
    for child in run:
        if child.tag == q("t"):
            target = child
            break
    if target is None or local_off <= 0 or local_off >= len(target.text or ""):
        raise RedlineError("internal: could not split a run")
    right_text = target.text[local_off:]
    target.text = target.text[:local_off]
    mark_space(target)
    right = clone_shell(run)
    node = ET.Element(q("t"))
    node.text = right_text
    mark_space(node)
    right.append(node)
    parent = parents[run]
    parent.insert(list(parent).index(run) + 1, right)
    parents[right] = parent
    return right


def rebuild_parents(root, parents):
    parents.clear()
    parents.update(parent_map(root))


def runs_covering(p, root, parents, start, end, needle):
    pieces, length = pieces_of(p, parents)
    if end > length or start < 0 or start >= end:
        raise RedlineError("internal: edit range is outside the paragraph")
    hit = [piece for piece in pieces if not (piece.end <= start or piece.start >= end)]
    if not hit:
        raise RedlineError("internal: phrase run was not found")
    for run in {piece.run for piece in hit}:
        explode_run(run, parents)
    rebuild_parents(root, parents)
    pieces, _length = pieces_of(p, parents)
    hit = [piece for piece in pieces if not (piece.end <= start or piece.start >= end)]

    def piece_at(offset, side):
        for piece in hit:
            if piece.kind != "text":
                continue
            if side == "start" and piece.start < offset < piece.end:
                return piece
            if side == "end" and piece.start < offset < piece.end:
                return piece
        return None

    end_piece = piece_at(end, "end")
    if end_piece is not None:
        split_text_run(end_piece.run, end - end_piece.start, parents)
        rebuild_parents(root, parents)
    start_piece = None
    pieces, _length = pieces_of(p, parents)
    for piece in pieces:
        if piece.kind == "text" and piece.start < start < piece.end:
            start_piece = piece
            break
    if start_piece is not None:
        split_text_run(start_piece.run, start - start_piece.start, parents)
        rebuild_parents(root, parents)

    pieces, _length = pieces_of(p, parents)
    covered = [piece for piece in pieces if piece.start >= start and piece.end <= end]
    if not covered or "".join(piece.text for piece in covered) != needle:
        raise RedlineError(
            "internal: tracked-change boundaries did not match the phrase"
        )
    start_run, end_run = covered[0].run, covered[-1].run
    if parents.get(start_run) is None or parents.get(end_run) is None:
        raise RedlineError("internal: run has no parent")
    if parents[start_run] is not parents[end_run]:
        raise RedlineError(
            "that phrase crosses a link or a content control; use a shorter phrase on one side of it"
        )
    parent = parents[start_run]
    kids = list(parent)
    left, right = kids.index(start_run), kids.index(end_run)
    if left > right:
        left, right = right, left
    runs = []
    for kid in kids[left : right + 1]:
        if kid.tag == q("r"):
            runs.append(kid)
        elif kid.tag == q("proofErr"):
            parent.remove(kid)
        else:
            raise RedlineError(
                "that phrase crosses a bookmark, comment, or field; use a shorter phrase"
            )
    if "".join(run_visible_text(run) for run in runs) != needle:
        raise RedlineError(
            "internal: tracked-change boundaries did not match the phrase"
        )
    return runs


def insertion_point(p, root, parents, offset):
    """Return ('before', run) or ('after', run) or ('start', None) or ('end', None)."""
    pieces, length = pieces_of(p, parents)
    if offset < 0 or offset > length:
        raise RedlineError("internal: insertion point is outside the paragraph")
    if offset == 0:
        return "start", None
    if offset == length:
        return "end", None
    for piece in pieces:
        if piece.start == offset:
            return "before", piece.run
        if piece.kind == "text" and piece.start < offset < piece.end:
            explode_run(piece.run, parents)
            rebuild_parents(root, parents)
            pieces, _length = pieces_of(p, parents)
            for again in pieces:
                if again.kind == "text" and again.start < offset < again.end:
                    right = split_text_run(again.run, offset - again.start, parents)
                    rebuild_parents(root, parents)
                    return "before", right
            break
    raise RedlineError("internal: insertion point was not found")


def place(parent, where, anchor, node):
    kids = list(parent)
    if where == "start":
        index = 1 if kids and kids[0].tag == q("pPr") else 0
        parent.insert(index, node)
        return
    if where == "end":
        parent.append(node)
        return
    index = kids.index(anchor)
    if where == "before":
        parent.insert(index, node)
    else:
        parent.insert(index + 1, node)


def make_revision(tag, rev_id, author, date, run):
    node = ET.Element(q(tag))
    node.set(q("id"), str(rev_id))
    node.set(q("author"), author)
    node.set(q("date"), date)
    node.append(run)
    return node


def make_text_run(template, text):
    run = clone_shell(template) if template is not None else ET.Element(q("r"))
    node = ET.Element(q("t"))
    node.text = text
    mark_space(node)
    run.append(node)
    return run


def wrap_deleted(runs, rev_id, author, date, parents):
    parent = parents[runs[0]]
    index = list(parent).index(runs[0])
    wrapper = ET.Element(q("del"))
    wrapper.set(q("id"), str(rev_id))
    wrapper.set(q("author"), author)
    wrapper.set(q("date"), date)
    for run in runs:
        parent.remove(run)
        for node in list(run.iter(q("t"))):
            node.tag = q("delText")
        wrapper.append(run)
    parent.insert(index, wrapper)
    return wrapper


def mark_paragraph_deleted(p, rev_id, author, date):
    ppr = next((child for child in p if child.tag == q("pPr")), None)
    if ppr is None:
        ppr = ET.Element(q("pPr"))
        p.insert(0, ppr)
    rpr = next((child for child in ppr if child.tag == q("rPr")), None)
    if rpr is None:
        rpr = ET.Element(q("rPr"))
        ppr.insert(0, rpr)
    marker = ET.Element(q("del"))
    marker.set(q("id"), str(rev_id))
    marker.set(q("author"), author)
    marker.set(q("date"), date)
    rpr.insert(0, marker)


def next_id(used):
    value = max(used) + 1 if used else 1
    used.add(value)
    return value


def existing_ids(root):
    found = set()
    for el in root.iter():
        raw = el.get(q("id"))
        if raw and raw.isdigit():
            found.add(int(raw))
    return found


def apply_edit(p, root, parents, edit, author, date, used, our_ids):
    start, end = edit["start"], edit["end"]
    op, text, needle = edit["op"], edit["text"], edit["find"]
    template = None
    if op in ("replace", "delete"):
        runs = runs_covering(p, root, parents, start, end, needle)
        template = runs[0]
        rev = next_id(used)
        our_ids.add(str(rev))
        deleted = wrap_deleted(runs, rev, author, date, parents)
        rebuild_parents(root, parents)
        if op == "delete" and start == 0 and end == edit["para_len"]:
            mark_id = next_id(used)
            our_ids.add(str(mark_id))
            mark_paragraph_deleted(p, mark_id, author, date)
        if op == "replace":
            ins_id = next_id(used)
            our_ids.add(str(ins_id))
            inserted = make_revision(
                "ins", ins_id, author, date, make_text_run(template, text)
            )
            place(parents[deleted], "after", deleted, inserted)
            rebuild_parents(root, parents)
        return rev
    where, anchor = insertion_point(
        p, root, parents, end if op == "insert_after" else start
    )
    if anchor is not None:
        template = anchor
    else:
        pieces, _length = pieces_of(p, parents)
        template = pieces[0].run if pieces else None
    ins_id = next_id(used)
    our_ids.add(str(ins_id))
    inserted = make_revision("ins", ins_id, author, date, make_text_run(template, text))
    parent = parents[anchor] if anchor is not None else p
    place(parent, where, anchor, inserted)
    rebuild_parents(root, parents)
    return ins_id


def expected_texts(texts, edits):
    out = list(texts)
    ordered = sorted(
        edits, key=lambda edit: (edit["para"], edit["start"], edit["end"]), reverse=True
    )
    for edit in ordered:
        text = out[edit["para"]]
        start, end = edit["start"], edit["end"]
        if edit["op"] in ("replace", "delete"):
            mid = "" if edit["op"] == "delete" else edit["text"]
            out[edit["para"]] = text[:start] + mid + text[end:]
        elif edit["op"] == "insert_after":
            out[edit["para"]] = text[:end] + edit["text"] + text[end:]
        else:
            out[edit["para"]] = text[:start] + edit["text"] + text[start:]
    return out


def ranges_overlap(left, right):
    l0, l1, lpoint = left
    r0, r1, rpoint = right
    if lpoint and rpoint:
        return l0 == r0
    if lpoint:
        return r0 < l0 < r1
    if rpoint:
        return l0 < r0 < l1
    return l0 < r1 and r0 < l1


def locate_edits(texts, edits, files):
    located = []
    occupied = []
    for edit in edits:
        hits = find_hits(texts, edit["find"])
        if not hits:
            hint = " Copy it exactly from the document text."
            if header_footer_has(files, edit["find"]):
                hint = " That phrase is in a header or footer, which this tool does not change."
            raise RedlineError(
                f'"{edit["find"]}" was not found in the document body.{hint}'
            )
        if edit["occurrence"] > len(hits):
            raise RedlineError(
                f'"{edit["find"]}" matched {len(hits)} places; occurrence {edit["occurrence"]} is past the last one'
            )
        if len(hits) > 1 and "occurrence" not in edit.get("_set", set()):
            # occurrence defaults to 1; a non-unique phrase is refused unless the caller set occurrence.
            pass
        if len(hits) != 1 and not edit.get("occurrence_set"):
            samples = [context(texts[i], a, b) for i, a, b in hits[:3]]
            shown = "; ".join(samples)
            raise RedlineError(
                f'"{edit["find"]}" matched {len(hits)} places. Pass occurrence or a longer unique phrase. Examples: {shown}'
            )
        para, start, end = hits[edit["occurrence"] - 1]
        point = edit["op"] in ("insert_after", "insert_before")
        spot = (
            (end, end, True)
            if edit["op"] == "insert_after"
            else (start, start, True)
            if point
            else (start, end, False)
        )
        for other in occupied:
            if other[0] == para and ranges_overlap(spot, other[1]):
                raise RedlineError(
                    "two edits cover the same words; combine them into one change"
                )
        occupied.append((para, spot))
        located.append(
            {
                **edit,
                "para": para,
                "start": start,
                "end": end,
                "para_len": len(texts[para]),
            }
        )
    return located


SETTINGS_BEFORE_TRACK_REVISIONS = frozenset(
    {
        "writeProtection",
        "view",
        "zoom",
        "removePersonalInformation",
        "removeDateAndTime",
        "doNotDisplayPageBoundaries",
        "displayBackgroundShape",
        "printPostScriptOverText",
        "printFractionalCharacterWidth",
        "printFormsData",
        "embedTrueTypeFonts",
        "embedSystemFonts",
        "saveSubsetFonts",
        "saveFormsData",
        "mirrorMargins",
        "alignBordersAndEdges",
        "bordersDoNotSurroundHeader",
        "bordersDoNotSurroundFooter",
        "gutterAtTop",
        "hideSpellingErrors",
        "hideGrammaticalErrors",
        "activeWritingStyle",
        "proofState",
        "formsDesign",
        "attachedTemplate",
        "linkStyles",
        "stylePaneFormatFilter",
        "stylePaneSortMethod",
        "documentType",
        "mailMerge",
        "revisionView",
    }
)
FALSE_TRACK_VALS = frozenset({"false", "0", "off"})
XMLNS_DECL_RE = re.compile(
    rb'xmlns:([A-Za-z_][A-Za-z0-9._-]*)=("([^"]+)"|\'([^\']+)\')'
)
SETTINGS_TOKEN_RE = re.compile(
    r"<!--.*?-->|<\?.*?\?>|<!\[CDATA\[.*?\]\]>|</([A-Za-z_][A-Za-z0-9._:-]*)\s*>|"
    r"<([A-Za-z_][A-Za-z0-9._:-]*)(?:(?:\s(?:\"[^\"]*\"|'[^']*'|[^>'\"])*?)?)\s*(/?)>",
    re.S,
)


def _local_name(tag):
    if "}" in tag:
        return tag.rsplit("}", 1)[1]
    if ":" in tag:
        return tag.rsplit(":", 1)[1]
    return tag


def _escape_attr(value):
    return (
        value.replace("&", "&amp;")
        .replace('"', "&quot;")
        .replace("<", "&lt;")
        .replace(">", "&gt;")
    )


def _root_start_tag(xml_bytes):
    text = xml_bytes.decode("utf-8")
    for match in SETTINGS_TOKEN_RE.finditer(text):
        open_tag = match.group(2)
        if open_tag is not None:
            return match.group(0)
    return ""


def _w_prefixes_for_tag(start_tag):
    prefixes = set()
    tag_bytes = start_tag.encode("utf-8")
    for match in XMLNS_DECL_RE.finditer(tag_bytes):
        uri = (match.group(3) or match.group(4)).decode("utf-8")
        if uri == W:
            prefixes.add(match.group(1).decode("utf-8"))
    for match in re.finditer(rb'\bxmlns=("([^"]+)"|\'([^\']+)\')', tag_bytes):
        uri = (match.group(2) or match.group(3)).decode("utf-8")
        if uri == W:
            prefixes.add("")
    return prefixes


def _tag_prefix_and_local(qname):
    if ":" in qname:
        return qname.split(":", 1)
    return "", qname


def enable_tracking(xml):
    try:
        parsed_root = ET.fromstring(xml)
    except ET.ParseError as exc:
        raise RedlineError("word/settings.xml is not a Word settings part") from exc
    if parsed_root.tag != q("settings"):
        raise RedlineError("word/settings.xml is not a Word settings part")
    text = xml.decode("utf-8")
    # Locate the root <w:settings ...> element (including self-closing form).
    root_match = None
    for match in SETTINGS_TOKEN_RE.finditer(text):
        open_tag = match.group(2)
        if open_tag is not None:
            root_match = match
            break
    if root_match is None:
        raise RedlineError("word/settings.xml is not a Word settings part")
    root_name = root_match.group(2)
    root_prefix, root_local = _tag_prefix_and_local(root_name)
    w_prefixes = _w_prefixes_for_tag(root_match.group(0))
    if root_local != "settings" or root_prefix not in w_prefixes:
        raise RedlineError("word/settings.xml is not a Word settings part")
    prefix = f"{root_prefix}:" if root_prefix else ""
    track_tag = f"<{prefix}trackRevisions/>"
    if root_match.group(3) == "/":
        expanded = (
            text[: root_match.end() - 2]
            + ">"
            + track_tag
            + f"</{root_name}>"
            + text[root_match.end() :]
        )
        return expanded.encode("utf-8")
    body_start = root_match.end()
    # Walk direct children of <w:settings> to strip any existing {W}trackRevisions
    # and find the exact schema-valid insertion point after the last preceding {W} child.
    depth = 1
    existing_spans = []
    insert_at = body_start
    child_start = None
    child_is_w = False
    child_local = None
    pos = body_start
    body_end = None
    for match in SETTINGS_TOKEN_RE.finditer(text, pos):
        c_tag = match.group(1)
        o_tag = match.group(2)
        self_close = match.group(3) == "/"
        if c_tag is not None:
            if depth == 1 and c_tag == root_name:
                body_end = match.start()
                break
            depth -= 1
            if depth == 1 and child_start is not None:
                if child_is_w and child_local == "trackRevisions":
                    existing_spans.append((child_start, match.end()))
                elif child_is_w and child_local in SETTINGS_BEFORE_TRACK_REVISIONS:
                    insert_at = match.end()
                child_start = None
                child_is_w = False
                child_local = None
        elif o_tag is not None:
            o_prefix, local = _tag_prefix_and_local(o_tag)
            is_w = o_prefix in w_prefixes
            if depth == 1:
                if self_close:
                    if is_w and local == "trackRevisions":
                        existing_spans.append((match.start(), match.end()))
                    elif is_w and local in SETTINGS_BEFORE_TRACK_REVISIONS:
                        insert_at = match.end()
                else:
                    child_start = match.start()
                    child_is_w = is_w
                    child_local = local
                    depth += 1
            elif not self_close:
                depth += 1
    if body_end is None:
        raise RedlineError("word/settings.xml is not a Word settings part")
    # Rebuild the settings XML with existing {W}trackRevisions removed and a single
    # enabled {W}trackRevisions inserted at the schema-valid position.
    if not existing_spans:
        return (text[:insert_at] + track_tag + text[insert_at:]).encode("utf-8")
    pieces = []
    cursor = 0
    inserted = False
    for span_start, span_end in existing_spans:
        if not inserted and cursor <= insert_at <= span_start:
            pieces.append(text[cursor:insert_at])
            pieces.append(track_tag)
            pieces.append(text[insert_at:span_start])
            inserted = True
        else:
            pieces.append(text[cursor:span_start])
        cursor = span_end
    if not inserted:
        pieces.append(text[cursor:insert_at])
        pieces.append(track_tag)
        pieces.append(text[insert_at:])
    else:
        pieces.append(text[cursor:])
    return "".join(pieces).encode("utf-8")


def verify_serialized_xml(doc_xml, settings_xml):
    try:
        doc_root = ET.fromstring(doc_xml)
    except ET.ParseError as exc:
        raise RedlineError("serialized word/document.xml is invalid XML") from exc
    if doc_root.tag != q("document"):
        raise RedlineError("serialized word/document.xml root is not w:document")
    ignorable = doc_root.get(f"{{{MC}}}Ignorable", "")
    if ignorable.strip():
        start_tag = _root_start_tag(doc_xml)
        declared_prefixes = {
            m.group(1).decode("utf-8")
            for m in XMLNS_DECL_RE.finditer(start_tag.encode("utf-8"))
        }
        missing = [p for p in ignorable.split() if p not in declared_prefixes]
        if missing:
            raise RedlineError(
                "serialized word/document.xml drops mc:Ignorable namespace(s): "
                + ", ".join(missing)
            )
    try:
        settings_root = ET.fromstring(settings_xml)
    except ET.ParseError as exc:
        raise RedlineError("serialized word/settings.xml is invalid XML") from exc
    if settings_root.tag != q("settings"):
        raise RedlineError("serialized word/settings.xml root is not w:settings")
    w_ns_prefix = f"{{{W}}}"
    track_positions = []
    children = list(settings_root)
    for idx, child in enumerate(children):
        if child.tag == q("trackRevisions"):
            val = (child.get(q("val")) or child.get("val") or "").strip().lower()
            if val in FALSE_TRACK_VALS:
                raise RedlineError(
                    "serialized word/settings.xml leaves w:trackRevisions disabled"
                )
            track_positions.append(idx)
    if len(track_positions) != 1:
        raise RedlineError(
            "serialized word/settings.xml must contain exactly one w:trackRevisions"
        )
    tr_idx = track_positions[0]
    for idx, child in enumerate(children):
        if idx == tr_idx or not child.tag.startswith(w_ns_prefix):
            continue
        local = child.tag[len(w_ns_prefix) :]
        if idx < tr_idx and local not in SETTINGS_BEFORE_TRACK_REVISIONS:
            raise RedlineError(
                f"serialized word/settings.xml places w:{local} before w:trackRevisions"
            )
        if idx > tr_idx and local in SETTINGS_BEFORE_TRACK_REVISIONS:
            raise RedlineError(
                f"serialized word/settings.xml places w:{local} after w:trackRevisions"
            )


def ensure_settings(files):
    existing = _settings_parts(files)
    if existing:
        for part in existing:
            files[part] = enable_tracking(files[part])
        return existing
    files["word/settings.xml"] = (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        f'<w:settings xmlns:w="{W}"><w:trackRevisions/></w:settings>'
    ).encode()
    ct_matches = _matching_parts(files, "[Content_Types].xml")
    if len(ct_matches) > 1:
        raise RedlineError("Word package has ambiguous content types parts")
    ct_name = ct_matches[0] if ct_matches else "[Content_Types].xml"
    types = files.get(ct_name, b"").decode("utf-8")
    if "/word/settings.xml" not in types.lower():
        if "</Types>" not in types:
            raise RedlineError("Word package has no content types part")
        types = types.replace(
            "</Types>",
            f'<Override PartName="/word/settings.xml" ContentType="{SETTINGS_CT}"/></Types>',
        )
        files[ct_name] = types.encode("utf-8")
    rels_name = _document_rels_part(files) or "word/_rels/document.xml.rels"
    rels = files.get(rels_name, b"").decode("utf-8")
    if SETTINGS_REL not in rels:
        if "</Relationships>" not in rels:
            raise RedlineError("Word package has no document relationships")
        number = 1
        while f'Id="rId{number}"' in rels:
            number += 1
        rels = rels.replace(
            "</Relationships>",
            f'<Relationship Id="rId{number}" Type="{SETTINGS_REL}" Target="settings.xml"/></Relationships>',
        )
        files[rels_name] = rels.encode("utf-8")
    return ["word/settings.xml"]


def serialize(root, root_ns_by_prefix=None):
    body = ET.tostring(root, encoding="utf-8", xml_declaration=False)
    ignorable = root.get(f"{{{MC}}}Ignorable", "")
    if ignorable.strip() and root_ns_by_prefix:
        body_text = body.decode("utf-8")
        start_match = None
        for match in SETTINGS_TOKEN_RE.finditer(body_text):
            if match.group(2) is not None:
                start_match = match
                break
        if start_match is not None:
            start_tag = start_match.group(0)
            existing = {
                m.group(1).decode("utf-8")
                for m in XMLNS_DECL_RE.finditer(start_tag.encode("utf-8"))
            }
            inject = []
            for prefix in ignorable.split():
                if prefix in existing:
                    continue
                uri = root_ns_by_prefix.get(prefix)
                if uri:
                    inject.append(f' xmlns:{prefix}="{_escape_attr(uri)}"')
            if inject:
                cut = start_match.end() - (2 if start_match.group(3) == "/" else 1)
                body_text = body_text[:cut] + "".join(inject) + body_text[cut:]
                body = body_text.encode("utf-8")
    return b'<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n' + body


def load_package(data):
    if data[:4] != b"PK\x03\x04":
        raise RedlineError("source is not a Word document")
    try:
        zin = zipfile.ZipFile(__import__("io").BytesIO(data))
    except zipfile.BadZipFile as exc:
        raise RedlineError("source is not a Word document") from exc
    names = zin.namelist()
    if any(name.startswith("/") or ".." in name.split("/") for name in names):
        raise RedlineError("Word package has an unsafe path")
    non_dir = [name for name in names if not name.endswith("/")]
    if len(set(non_dir)) != len(non_dir):
        raise RedlineError("Word package contains duplicate entries")
    if "word/vbaProject.bin" in names:
        raise RedlineError("macro-enabled Word files are not supported")
    if "EncryptedPackage" in names:
        raise RedlineError("encrypted Word documents cannot be redlined")
    if "word/document.xml" not in names:
        raise RedlineError("source is not a Word document")
    files = {name: zin.read(name) for name in names}
    infos = {name: zin.getinfo(name) for name in names}
    return files, infos


def store_package(files, infos):
    buf = __import__("io").BytesIO()
    with zipfile.ZipFile(buf, "w") as zout:
        for name, data in files.items():
            info = infos.get(name)
            if info is None:
                info = zipfile.ZipInfo(filename=name)
                info.compress_type = zipfile.ZIP_DEFLATED
            else:
                info = copy.copy(info)
                info.compress_type = info.compress_type or zipfile.ZIP_DEFLATED
            zout.writestr(info, data)
    return buf.getvalue()


def _redline(data, author, date, edits):
    files, infos = load_package(data)
    xml = files["word/document.xml"]
    if len(xml) > MAX_XML:
        raise RedlineError("document body exceeds 8 MiB")
    admit_clean_source(files)
    if xml.startswith(b"\xef\xbb\xbf"):
        xml = xml[3:]
    declared = {}
    root_ns_by_prefix = {}
    start_tag_bytes = _root_start_tag(xml).encode("utf-8")
    for match in XMLNS_DECL_RE.finditer(start_tag_bytes):
        prefix = match.group(1).decode("utf-8")
        uri = (match.group(3) or match.group(4)).decode("utf-8")
        declared[uri] = prefix
        root_ns_by_prefix[prefix] = uri
    for match in XMLNS_DECL_RE.finditer(xml):
        prefix = match.group(1).decode("utf-8")
        uri = (match.group(3) or match.group(4)).decode("utf-8")
        declared.setdefault(uri, prefix)
    try:
        root = ET.fromstring(xml)
    except ET.ParseError as exc:
        raise RedlineError("Word document XML could not be read") from exc
    collect_and_register(root, declared)
    body = root.find(q("body"))
    if body is None:
        raise RedlineError("Word document has no body")
    parents = parent_map(root)
    paragraphs = visible_paragraphs(body, parents)
    texts = [paragraph_text(p, parents, "current", set()) for p in paragraphs]
    located = locate_edits(texts, edits, files)
    expected = expected_texts(texts, located)
    used = existing_ids(root)
    our_ids = set()
    order = sorted(
        range(len(located)),
        key=lambda i: (located[i]["para"], located[i]["start"], located[i]["end"]),
        reverse=True,
    )
    for index in order:
        edit = located[index]
        apply_edit(
            paragraphs[edit["para"]], root, parents, edit, author, date, used, our_ids
        )
        rebuild_parents(root, parents)
    accept = [paragraph_text(p, parents, "accept", our_ids) for p in paragraphs]
    reject = [paragraph_text(p, parents, "reject_ours", our_ids) for p in paragraphs]
    if accept != expected or reject != texts:
        raise RedlineError("redline verification failed; the file was not saved")
    files["word/document.xml"] = serialize(root, root_ns_by_prefix)
    settings_parts = ensure_settings(files)
    for settings_part in settings_parts:
        verify_serialized_xml(files["word/document.xml"], files[settings_part])
    insertions = sum(1 for el in root.iter(q("ins")) if el.get(q("id")) in our_ids)
    deletions = sum(1 for el in root.iter(q("del")) if el.get(q("id")) in our_ids)
    report = {
        "ok": True,
        "author": author,
        "date": date,
        "verification": {
            "rejectRestoresOriginal": True,
            "acceptMatchesEdits": True,
            "insertions": insertions,
            "deletions": deletions,
        },
        "edits": [
            {
                "op": edit["op"],
                "find": edit["find"],
                **({"text": edit["text"]} if edit["op"] != "delete" else {}),
                "occurrence": edit["occurrence"],
                "paragraph": edit["para"] + 1,
            }
            for edit in edits_in_call_order(located, edits)
        ],
    }
    return store_package(files, infos), report


def edits_in_call_order(located, edits):
    """located is in input order because locate_edits appends in input order."""
    return located


def redline_bytes(data, spec):  # noqa: F811 — single public entry
    raw = spec.get("edits") if isinstance(spec, dict) else None
    author, date, edits = validate_spec(spec)
    flags = []
    if isinstance(raw, list):
        flags = [isinstance(item, dict) and "occurrence" in item for item in raw]
    if len(flags) != len(edits):
        flags = [False] * len(edits)
    # zip(strict=) needs Python 3.10; these scripts run on Python 3.9.
    for edit, flag in zip(edits, flags):  # noqa: B905
        edit["occurrence_set"] = bool(flag)
        if not flag:
            edit["occurrence"] = 1
    return _redline(data, author, date, edits)


def main(argv):
    if len(argv) != 4:
        print(
            json.dumps(
                {
                    "ok": False,
                    "error": "usage: redline_docx.py in.docx edits.json out.docx",
                }
            )
        )
        return 2
    try:
        spec = json.loads(open(argv[2], encoding="utf-8").read())
        out, report = redline_bytes(open(argv[1], "rb").read(), spec)
    except RedlineError as exc:
        print(json.dumps({"ok": False, "error": str(exc)}))
        return 1
    except (OSError, json.JSONDecodeError):
        print(json.dumps({"ok": False, "error": "edits could not be read"}))
        return 1
    with open(argv[3], "wb") as handle:
        handle.write(out)
    print(json.dumps(report))
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
