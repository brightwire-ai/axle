#!/usr/bin/env python3
"""Accuracy tests for redline_docx.py. Stdlib only."""

import io
import os
import sys
import unittest
import zipfile
from xml.etree import ElementTree as ET

SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, SCRIPT_DIR)

import redline_docx as redline  # noqa: E402
import write_docx  # noqa: E402

W = redline.W
AUTHOR = "Casey Example"
DATE = "2026-09-30T15:40:00Z"


def q(local):
    return f"{{{W}}}{local}"


def package(
    document_xml, settings_xml=None, header_xml=None, extra_parts=None, extra_rels=None
):
    settings_xml = settings_xml or (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        f'<w:settings xmlns:w="{W}"><w:zoom w:percent="100"/></w:settings>'
    )
    types = (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
        '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
        '<Default Extension="xml" ContentType="application/xml"/>'
        '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>'
        '<Override PartName="/word/settings.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.settings+xml"/>'
        + (
            '<Override PartName="/word/header1.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.header+xml"/>'
            if header_xml
            else ""
        )
        + "</Types>"
    )
    rels = (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
        '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>'
        "</Relationships>"
    )
    doc_rels = (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
        f'<Relationship Id="rIdSettings" Type="{redline.SETTINGS_REL}" Target="settings.xml"/>'
        + (
            '<Relationship Id="rIdHeader" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/header" Target="header1.xml"/>'
            if header_xml
            else ""
        )
        + (extra_rels or "")
        + "</Relationships>"
    )
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as zout:
        zout.writestr("[Content_Types].xml", types)
        zout.writestr("_rels/.rels", rels)
        zout.writestr("word/document.xml", document_xml)
        zout.writestr("word/_rels/document.xml.rels", doc_rels)
        zout.writestr("word/settings.xml", settings_xml)
        zout.writestr("word/styles.xml", "<styles>untouched</styles>")
        if header_xml:
            zout.writestr("word/header1.xml", header_xml)
        for name, data in (extra_parts or {}).items():
            zout.writestr(name, data)
    return buf.getvalue()


def document(inner):
    return (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        f'<w:document xmlns:w="{W}" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">'
        f'<w:body>{inner}<w:sectPr><w:pgSz w:w="12240" w:h="15840"/></w:sectPr></w:body></w:document>'
    )


def para(*runs):
    return "<w:p>" + "".join(runs) + "</w:p>"


def run(text, bold=False):
    rpr = "<w:rPr><w:b/></w:rPr>" if bold else ""
    space = ' xml:space="preserve"' if text[:1].isspace() or text[-1:].isspace() else ""
    return f"<w:r>{rpr}<w:t{space}>{text}</w:t></w:r>"


def spec(edits):
    return {"author": AUTHOR, "date": DATE, "edits": edits}


def apply(data, edits):
    return redline.redline_bytes(data, spec(edits))


def xml_of(data, name="word/document.xml"):
    with zipfile.ZipFile(io.BytesIO(data)) as zin:
        root = ET.fromstring(zin.read(name))
    return root


def texts(root):
    return [
        "".join(node.text or "" for node in p.iter(q("t")))
        + "".join(node.text or "" for node in p.iter(q("delText")))
        for p in root.iter(q("p"))
    ]


class RedlineAccuracyTest(unittest.TestCase):
    def test_replace_one_run_is_a_tracked_change_and_leaves_the_rest(self):
        original = package(
            document(para(run("Payment is due within thirty days of invoice.")))
        )
        out, report = apply(
            original, [{"op": "replace", "find": "thirty days", "text": "fifteen days"}]
        )
        root = xml_of(out)
        deleted = list(root.iter(q("del")))
        inserted = list(root.iter(q("ins")))
        self.assertEqual(len(deleted), 1)
        self.assertEqual(len(inserted), 1)
        self.assertEqual(deleted[0].get(q("author")), AUTHOR)
        self.assertEqual(deleted[0].get(q("date")), DATE)
        self.assertEqual(
            "".join(n.text or "" for n in deleted[0].iter(q("delText"))), "thirty days"
        )
        self.assertEqual(
            "".join(n.text or "" for n in inserted[0].iter(q("t"))), "fifteen days"
        )
        self.assertNotIn(q("t"), [n.tag for n in deleted[0].iter()])
        joined = "".join(
            n.text or "" for n in root.iter() if n.tag in (q("t"), q("delText"))
        )
        self.assertIn("Payment is due within ", joined)
        self.assertIn(" of invoice.", joined)
        self.assertTrue(report["verification"]["acceptMatchesEdits"])
        self.assertTrue(report["verification"]["rejectRestoresOriginal"])
        self.assertEqual(report["verification"]["insertions"], 1)
        self.assertEqual(report["verification"]["deletions"], 1)
        with (
            zipfile.ZipFile(io.BytesIO(out)) as zin,
            zipfile.ZipFile(io.BytesIO(original)) as src,
        ):
            self.assertIsNone(zin.testzip())
            self.assertEqual(zin.read("word/styles.xml"), src.read("word/styles.xml"))
            self.assertIn(b"<w:trackRevisions/>", zin.read("word/settings.xml"))

    def test_phrase_split_across_runs_is_deleted_and_inserted_without_touching_neighbors(
        self,
    ):
        original = package(
            document(
                para(
                    run("The term is "),
                    run("thirty", bold=True),
                    run(" days from notice."),
                )
            )
        )
        out, _report = apply(
            original, [{"op": "replace", "find": "thirty days", "text": "ten days"}]
        )
        root = xml_of(out)
        self.assertEqual(
            "".join(n.text or "" for n in root.iter(q("delText"))), "thirty days"
        )
        inserted = "".join(
            n.text or "" for n in list(root.iter(q("ins")))[0].iter(q("t"))
        )
        self.assertEqual(inserted, "ten days")
        plain = "".join(n.text or "" for n in root.iter(q("t")))
        self.assertIn("The term is ", plain)
        self.assertIn(" from notice.", plain)
        self.assertNotIn("thirty", plain)
        # The bold formatting of the deleted word stays on the deletion.
        deleted_run = next(root.iter(q("del"))).find(q("r"))
        self.assertIsNotNone(deleted_run.find(f"{q('rPr')}/{q('b')}"))

    def test_delete_insert_before_and_insert_after(self):
        original = package(document(para(run("Alpha beta gamma."))))
        out, report = apply(
            original,
            [
                {"op": "delete", "find": "beta "},
                {"op": "insert_before", "find": "Alpha", "text": "Note: "},
                {"op": "insert_after", "find": "gamma", "text": " delta"},
            ],
        )
        root = xml_of(out)
        accepted = "".join(n.text or "" for n in root.iter(q("t")))
        rejected = accepted + "".join(n.text or "" for n in root.iter(q("delText")))
        self.assertEqual(accepted, "Note: Alpha gamma delta.")
        self.assertIn("beta ", rejected)
        self.assertEqual(report["verification"]["insertions"], 2)
        self.assertEqual(report["verification"]["deletions"], 1)
        inserted = list(root.iter(q("ins")))
        leading = next(
            n
            for n in inserted
            if "".join(t.text or "" for t in n.iter(q("t"))).startswith("Note")
        )
        self.assertEqual(
            next(leading.iter(q("t"))).get(
                "{http://www.w3.org/XML/1998/namespace}space"
            ),
            "preserve",
        )

    def test_ambiguous_and_missing_phrases_do_not_write_a_change(self):
        original = package(document(para(run("shall")) + para(run("shall not"))))
        with self.assertRaises(redline.RedlineError) as ambiguous:
            apply(original, [{"op": "delete", "find": "shall"}])
        self.assertIn("matched 2", str(ambiguous.exception))
        with self.assertRaises(redline.RedlineError) as missing:
            apply(
                original, [{"op": "replace", "find": "thirty days", "text": "ten days"}]
            )
        self.assertIn("not found", str(missing.exception))
        out, report = apply(
            original, [{"op": "delete", "find": "shall", "occurrence": 2}]
        )
        root = xml_of(out)
        self.assertEqual(
            "".join(n.text or "" for n in root.iter(q("delText"))), "shall"
        )
        self.assertEqual(report["edits"][0]["paragraph"], 2)

    def test_overlapping_edits_are_refused(self):
        original = package(document(para(run("thirty days notice"))))
        with self.assertRaises(redline.RedlineError) as overlap:
            apply(
                original,
                [
                    {"op": "replace", "find": "thirty days", "text": "ten days"},
                    {"op": "delete", "find": "days notice"},
                ],
            )
        self.assertIn("same words", str(overlap.exception))

    def test_table_cell_replace_on_clean_source(self):
        inner = "<w:tbl><w:tr><w:tc>" + para(run("Net 30")) + "</w:tc></w:tr></w:tbl>"
        out, report = apply(
            package(document(inner)),
            [{"op": "replace", "find": "Net 30", "text": "Net 15"}],
        )
        root = xml_of(out)
        self.assertTrue(report["verification"]["acceptMatchesEdits"])
        self.assertTrue(report["verification"]["rejectRestoresOriginal"])
        self.assertIn("Net 15", "".join(n.text or "" for n in root.iter(q("t"))))
        self.assertIn("Net 30", "".join(n.text or "" for n in root.iter(q("delText"))))

    def test_protected_source_is_refused_before_editing(self):
        settings = (
            '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
            f'<w:settings xmlns:w="{W}">'
            '<w:zoom w:percent="100"/>'
            '<w:documentProtection w:edit="readOnly" w:enforcement="1"/>'
            "</w:settings>"
        )
        original = package(
            document(para(run("Payment is due within thirty days."))),
            settings_xml=settings,
        )
        with self.assertRaises(redline.RedlineError) as refused:
            apply(
                original,
                [{"op": "replace", "find": "thirty days", "text": "fifteen days"}],
            )
        self.assertIn("protect", str(refused.exception).lower())
        self.assertNotIn("thirty days", str(refused.exception))

    def test_protection_requires_enforcement_or_an_edit_restriction(self):
        body = document(para(run("Payment is due within thirty days.")))
        edit = [{"op": "replace", "find": "thirty days", "text": "fifteen days"}]

        def settings(attrs):
            return (
                '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
                f'<w:settings xmlns:w="{W}">'
                f"<w:documentProtection {attrs}/>"
                "</w:settings>"
            )

        protected = (
            'w:edit="readOnly" w:enforcement="1"',
            'w:edit="readOnly" w:enforcement="true"',
            'w:edit="comments" w:enforcement="on"',
            'w:edit="readOnly"',
            'w:edit="trackedChanges"',
            'w:edit="forms"',
        )
        unprotected = (
            'w:edit="readOnly" w:enforcement="0"',
            'w:edit="readOnly" w:enforcement="false"',
            'w:edit="comments" w:enforcement="off"',
            'w:edit="none"',
            'w:edit="none" w:enforcement="0"',
            "",
        )
        for attrs in protected:
            with self.subTest(attrs=attrs, protected=True):
                with self.assertRaises(redline.RedlineError) as refused:
                    apply(package(body, settings_xml=settings(attrs)), edit)
                self.assertIn("protect", str(refused.exception).lower())
        for attrs in unprotected:
            with self.subTest(attrs=attrs, protected=False):
                out, _report = apply(package(body, settings_xml=settings(attrs)), edit)
                self.assertIn("fifteen days", "".join(texts(xml_of(out))))

    def test_unresolved_revisions_are_refused_with_history_state_and_count(self):
        inner = para(
            run("Payment is due within ")
            + '<w:del w:id="4" w:author="Prior" w:date="2020-01-01T00:00:00Z">'
            "<w:r><w:delText>thirty</w:delText></w:r></w:del>"
            '<w:ins w:id="5" w:author="Prior" w:date="2020-01-01T00:00:00Z">'
            "<w:r><w:t>fifteen</w:t></w:r></w:ins>" + run(" days.")
        )
        with self.assertRaises(redline.RedlineError) as refused:
            apply(
                package(document(inner)),
                [{"op": "replace", "find": "days", "text": "weeks"}],
            )
        message = str(refused.exception).lower()
        self.assertIn("revision", message)
        self.assertIn("2", str(refused.exception))
        self.assertNotIn("link or a content control", message)

    def test_clean_false_does_not_admit_unresolved_revisions(self):
        inner = (
            '<w:ins w:id="1" w:author="Prior" w:date="2020-01-01T00:00:00Z">'
            + run("thirty days")
            + "</w:ins>"
        )
        original = package(document(para(inner)))
        request = spec(
            [{"op": "replace", "find": "thirty days", "text": "fifteen days"}]
        )
        request["clean"] = False
        with self.assertRaises(redline.RedlineError) as refused:
            redline.redline_bytes(original, request)
        self.assertIn("revision", str(refused.exception).lower())

    def test_header_revision_markup_is_refused_in_clean_source_mode(self):
        header = (
            f'<w:hdr xmlns:w="{W}"><w:p>'
            '<w:ins w:id="9" w:author="Prior" w:date="2020-01-01T00:00:00Z">'
            "<w:r><w:t>Confidential</w:t></w:r></w:ins>"
            "</w:p></w:hdr>"
        )
        original = package(document(para(run("Body only."))), header_xml=header)
        with self.assertRaises(redline.RedlineError) as refused:
            apply(
                original,
                [{"op": "replace", "find": "Body only", "text": "Body revised"}],
            )
        self.assertIn("revision", str(refused.exception).lower())
        self.assertIn("1", str(refused.exception))

    def test_formatting_and_table_revisions_are_refused(self):
        samples = {
            "rPrChange": (
                para(
                    "<w:r><w:rPr><w:b/>"
                    '<w:rPrChange w:id="1" w:author="Prior" w:date="2020-01-01T00:00:00Z">'
                    "<w:rPr/></w:rPrChange></w:rPr><w:t>thirty days</w:t></w:r>"
                )
            ),
            "pPrChange": (
                '<w:p><w:pPr><w:jc w:val="center"/>'
                '<w:pPrChange w:id="2" w:author="Prior" w:date="2020-01-01T00:00:00Z">'
                "<w:pPr/></w:pPrChange></w:pPr>" + run("thirty days") + "</w:p>"
            ),
            "sectPrChange": (
                para(run("thirty days")) + "<w:sectPr>"
                '<w:sectPrChange w:id="3" w:author="Prior" w:date="2020-01-01T00:00:00Z">'
                "<w:sectPr/></w:sectPrChange></w:sectPr>"
            ),
            "cellIns": (
                "<w:tbl><w:tr><w:trPr>"
                '<w:cellIns w:id="4" w:author="Prior" w:date="2020-01-01T00:00:00Z"/>'
                "</w:trPr><w:tc>" + para(run("thirty days")) + "</w:tc></w:tr></w:tbl>"
            ),
            "tblPrChange": (
                "<w:tbl><w:tblPr>"
                '<w:tblPrChange w:id="5" w:author="Prior" w:date="2020-01-01T00:00:00Z">'
                "<w:tblPr/></w:tblPrChange></w:tblPr><w:tr><w:tc>"
                + para(run("thirty days"))
                + "</w:tc></w:tr></w:tbl>"
            ),
            "moveFromRangeStart": (
                para(
                    '<w:moveFromRangeStart w:id="6" w:name="m1" w:author="Prior" '
                    'w:date="2020-01-01T00:00:00Z"/>' + run("thirty days")
                )
            ),
        }
        for name, inner in samples.items():
            with self.subTest(name=name):
                with self.assertRaises(redline.RedlineError) as refused:
                    apply(
                        package(document(inner)),
                        [
                            {
                                "op": "replace",
                                "find": "thirty days",
                                "text": "fifteen days",
                            }
                        ],
                    )
                self.assertIn("revision", str(refused.exception).lower())

    def test_glossary_and_other_story_revisions_are_refused(self):
        body = document(para(run("Body only.")))
        glossary = (
            f'<w:glossaryDocument xmlns:w="{W}"><w:docParts><w:docPart>'
            "<w:docPartBody><w:p>"
            '<w:ins w:id="8" w:author="Prior" w:date="2020-01-01T00:00:00Z">'
            "<w:r><w:t>Boilerplate</w:t></w:r></w:ins>"
            "</w:p></w:docPartBody></w:docPart></w:docParts></w:glossaryDocument>"
        )
        footer = (
            f'<w:ftr xmlns:w="{W}"><w:p>'
            '<w:rPrChange w:id="9" w:author="Prior" w:date="2020-01-01T00:00:00Z">'
            "<w:rPr/></w:rPrChange>"
            "<w:r><w:t>Footer</w:t></w:r></w:p></w:ftr>"
        )
        comments = (
            f'<w:comments xmlns:w="{W}"><w:comment w:id="0" w:author="Prior">'
            "<w:p>"
            '<w:del w:id="10" w:author="Prior" w:date="2020-01-01T00:00:00Z">'
            "<w:r><w:delText>note</w:delText></w:r></w:del>"
            "</w:p></w:comment></w:comments>"
        )
        cases = {
            "word/glossary/document.xml": glossary,
            "word/footer1.xml": footer,
            "word/comments.xml": comments,
            "word/footnotes.xml": (
                f'<w:footnotes xmlns:w="{W}"><w:footnote w:id="1"><w:p>'
                '<w:pPrChange w:id="11" w:author="Prior" w:date="2020-01-01T00:00:00Z">'
                "<w:pPr/></w:pPrChange>"
                + run("fn")
                + "</w:p></w:footnote></w:footnotes>"
            ),
            "word/endnotes.xml": (
                f'<w:endnotes xmlns:w="{W}"><w:endnote w:id="1"><w:p>'
                '<w:cellDel w:id="12" w:author="Prior" w:date="2020-01-01T00:00:00Z"/>'
                + run("en")
                + "</w:p></w:endnote></w:endnotes>"
            ),
        }
        for part, xml in cases.items():
            with self.subTest(part=part):
                original = package(body, extra_parts={part: xml})
                with self.assertRaises(redline.RedlineError) as refused:
                    apply(
                        original,
                        [
                            {
                                "op": "replace",
                                "find": "Body only",
                                "text": "Body revised",
                            }
                        ],
                    )
                self.assertIn("revision", str(refused.exception).lower())

    def test_conflict_and_related_story_revisions_are_refused(self):
        w14 = "http://schemas.microsoft.com/office/word/2010/wordml"
        conflict = document(
            para(
                f'<w14:conflictIns xmlns:w14="{w14}" w:id="1" w:author="Prior" '
                'w:date="2020-01-01T00:00:00Z">'
                + run("thirty days")
                + "</w14:conflictIns>"
            )
        )
        with self.assertRaises(redline.RedlineError) as refused:
            apply(
                package(conflict),
                [{"op": "replace", "find": "thirty days", "text": "fifteen days"}],
            )
        self.assertIn("revision", str(refused.exception).lower())

        header = (
            f'<w:hdr xmlns:w="{W}"><w:p>'
            '<w:ins w:id="2" w:author="Prior" w:date="2020-01-01T00:00:00Z">'
            "<w:r><w:t>Confidential</w:t></w:r></w:ins>"
            "</w:p></w:hdr>"
        )
        related = package(
            document(para(run("Body only."))),
            extra_parts={"word/hdr_first.xml": header},
            extra_rels=(
                '<Relationship Id="rIdHdrFirst" '
                'Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/header" '
                'Target="hdr_first.xml"/>'
            ),
        )
        with self.assertRaises(redline.RedlineError) as related_refused:
            apply(
                related,
                [{"op": "replace", "find": "Body only", "text": "Body revised"}],
            )
        self.assertIn("revision", str(related_refused.exception).lower())

        for target in (
            "./hdr_first.xml",
            "../word/hdr_first.xml",
            r"..\word\hdr_first.xml",
        ):
            with self.subTest(target=target):
                dotted = package(
                    document(para(run("Body only."))),
                    extra_parts={"word/hdr_first.xml": header},
                    extra_rels=(
                        '<Relationship Id="rIdHdrDot" '
                        'Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/header" '
                        f'Target="{target}"/>'
                    ),
                )
                with self.assertRaises(redline.RedlineError) as dotted_refused:
                    apply(
                        dotted,
                        [
                            {
                                "op": "replace",
                                "find": "Body only",
                                "text": "Body revised",
                            }
                        ],
                    )
                self.assertIn("revision", str(dotted_refused.exception).lower())

    def test_strict_relationship_story_revisions_are_refused(self):
        header = (
            f'<w:hdr xmlns:w="{W}"><w:p>'
            '<w:ins w:id="2" w:author="Prior" w:date="2020-01-01T00:00:00Z">'
            "<w:r><w:t>Confidential</w:t></w:r></w:ins>"
            "</w:p></w:hdr>"
        )
        strict = package(
            document(para(run("Body only."))),
            extra_parts={"word/hdr_first.xml": header},
            extra_rels=(
                '<Relationship Id="rIdHdrStrict" '
                'Type="http://purl.oclc.org/ooxml/officeDocument/relationships/header" '
                'Target="hdr_first.xml"/>'
            ),
        )
        with self.assertRaises(redline.RedlineError) as refused:
            apply(
                strict,
                [{"op": "replace", "find": "Body only", "text": "Body revised"}],
            )
        self.assertIn("revision", str(refused.exception).lower())

    def test_unreadable_protection_and_strict_markup_are_refused(self):
        body = document(para(run("Payment is due within thirty days.")))
        edit = [{"op": "replace", "find": "thirty days", "text": "fifteen days"}]
        strict = "http://purl.oclc.org/ooxml/wordprocessingml/main"

        unknown = (
            '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
            f'<w:settings xmlns:w="{W}">'
            '<w:documentProtection w:edit="readOnly" w:enforcement="maybe"/>'
            "</w:settings>"
        )
        with self.assertRaises(redline.RedlineError):
            apply(package(body, settings_xml=unknown), edit)

        with self.assertRaises(redline.RedlineError):
            apply(package(body, settings_xml="<w:settings"), edit)

        strict_settings = (
            '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
            f'<w:settings xmlns:w="{strict}">'
            '<w:documentProtection w:edit="readOnly" w:enforcement="1"/>'
            "</w:settings>"
        )
        with self.assertRaises(redline.RedlineError) as protected:
            apply(package(body, settings_xml=strict_settings), edit)
        self.assertIn("protect", str(protected.exception).lower())

        strict_body = (
            '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
            f'<w:document xmlns:w="{strict}"><w:body><w:p>'
            '<w:ins w:id="1" w:author="Prior" w:date="2020-01-01T00:00:00Z">'
            "<w:r><w:t>Payment is due within thirty days.</w:t></w:r>"
            "</w:ins></w:p></w:body></w:document>"
        )
        with self.assertRaises(redline.RedlineError) as revised:
            apply(package(strict_body), edit)
        self.assertIn("revision", str(revised.exception).lower())

        header = (
            f'<w:hdr xmlns:w="{strict}"><w:p>'
            '<w:ins w:id="2" w:author="Prior" w:date="2020-01-01T00:00:00Z">'
            "<w:r><w:t>Confidential</w:t></w:r></w:ins>"
            "</w:p></w:hdr>"
        )
        related = package(
            document(para(run("Body only."))),
            extra_parts={"word/hdr_first.xml": header},
            extra_rels=(
                '<Relationship Id="rIdHdrStrictNs" '
                'Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/header" '
                'Target="hdr_first.xml"/>'
            ),
        )
        with self.assertRaises(redline.RedlineError) as header_refused:
            apply(
                related,
                [{"op": "replace", "find": "Body only", "text": "Body revised"}],
            )
        self.assertIn("revision", str(header_refused.exception).lower())

        broken = package(
            document(para(run("Body only."))),
            extra_parts={"word/hdr_first.xml": header.replace(strict, W)},
            extra_rels=(
                '<Relationship Id="rIdHdrBroken" '
                'Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/header" '
                'Target="hdr_first.xml"/>'
            ),
        )
        buf = io.BytesIO()
        with (
            zipfile.ZipFile(io.BytesIO(broken)) as zin,
            zipfile.ZipFile(buf, "w") as zout,
        ):
            for info in zin.infolist():
                data = zin.read(info.filename)
                if info.filename == "word/_rels/document.xml.rels":
                    data = b"<Relationships"
                zout.writestr(info, data)
        with self.assertRaises(redline.RedlineError):
            apply(
                buf.getvalue(),
                [{"op": "replace", "find": "Body only", "text": "Body revised"}],
            )

    def test_empty_parts_and_unresolved_story_targets_are_refused(self):
        body = document(para(run("Payment is due within thirty days.")))
        edit = [{"op": "replace", "find": "thirty days", "text": "fifteen days"}]
        base = package(body)

        def rewrite(data, replacements):
            buf = io.BytesIO()
            with (
                zipfile.ZipFile(io.BytesIO(data)) as zin,
                zipfile.ZipFile(buf, "w") as zout,
            ):
                for info in zin.infolist():
                    payload = replacements.get(info.filename, zin.read(info.filename))
                    zout.writestr(info, payload)
            return buf.getvalue()

        with self.assertRaises(redline.RedlineError):
            apply(rewrite(base, {"word/settings.xml": b""}), edit)
        with self.assertRaises(redline.RedlineError):
            apply(rewrite(base, {"word/_rels/document.xml.rels": b""}), edit)

        header = (
            f'<w:hdr xmlns:w="{W}"><w:p>'
            '<w:ins w:id="2" w:author="Prior" w:date="2020-01-01T00:00:00Z">'
            "<w:r><w:t>Confidential</w:t></w:r></w:ins>"
            "</w:p></w:hdr>"
        )
        for target, mode in (
            ("missing.xml", ""),
            ("../../hdr_first.xml", ""),
            ("https://example.com/hdr_first.xml", ' TargetMode="External"'),
        ):
            with self.subTest(target=target):
                related = package(
                    document(para(run("Body only."))),
                    extra_parts={"word/hdr_first.xml": header},
                    extra_rels=(
                        '<Relationship Id="rIdHdrBad" '
                        'Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/header" '
                        f'Target="{target}"{mode}/>'
                    ),
                )
                with self.assertRaises(redline.RedlineError):
                    apply(
                        related,
                        [
                            {
                                "op": "replace",
                                "find": "Body only",
                                "text": "Body revised",
                            }
                        ],
                    )

    def test_invalid_settings_or_relationship_roots_are_refused(self):
        body = document(para(run("Payment is due within thirty days.")))
        edit = [{"op": "replace", "find": "thirty days", "text": "fifteen days"}]

        def rewrite(data, replacements):
            buf = io.BytesIO()
            with (
                zipfile.ZipFile(io.BytesIO(data)) as zin,
                zipfile.ZipFile(buf, "w") as zout,
            ):
                for info in zin.infolist():
                    payload = replacements.get(info.filename, zin.read(info.filename))
                    zout.writestr(info, payload)
            return buf.getvalue()

        with self.assertRaises(redline.RedlineError):
            apply(rewrite(package(body), {"word/settings.xml": "<notSettings/>"}), edit)

        header = (
            f'<w:hdr xmlns:w="{W}"><w:p>'
            '<w:ins w:id="2" w:author="Prior" w:date="2020-01-01T00:00:00Z">'
            "<w:r><w:t>Confidential</w:t></w:r></w:ins>"
            "</w:p></w:hdr>"
        )
        related = package(
            document(para(run("Body only."))),
            extra_parts={"word/hdr_first.xml": header},
            extra_rels=(
                '<Relationship Id="rIdHdrRoot" '
                'Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/header" '
                'Target="hdr_first.xml"/>'
            ),
        )
        with self.assertRaises(redline.RedlineError):
            apply(
                rewrite(
                    related,
                    {
                        "word/_rels/document.xml.rels": (
                            '<?xml version="1.0"?><NotRelationships/>'
                        )
                    },
                ),
                [{"op": "replace", "find": "Body only", "text": "Body revised"}],
            )

    def test_invalid_protection_edit_or_namespace_is_refused(self):
        body = document(para(run("Payment is due within thirty days.")))
        edit = [{"op": "replace", "find": "thirty days", "text": "fifteen days"}]

        def settings(inner, extra_ns=""):
            return (
                '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
                f'<w:settings xmlns:w="{W}"{extra_ns}>{inner}</w:settings>'
            )

        refused = (
            settings('<w:documentProtection w:edit="bogus" w:enforcement="0"/>'),
            settings('<w:documentProtection w:edit="bogus"/>'),
            settings(
                '<x:documentProtection w:edit="readOnly" w:enforcement="1"/>',
                extra_ns=' xmlns:x="urn:example"',
            ),
            settings(
                '<w:documentProtection w:edit="readOnly" x:enforcement="1"/>',
                extra_ns=' xmlns:x="urn:example"',
            ),
            settings(
                '<w:documentProtection x:edit="readOnly"/>',
                extra_ns=' xmlns:x="urn:example"',
            ),
            settings('<w:documentProtection edit="readOnly"/>'),
        )
        for settings_xml in refused:
            with self.subTest(settings=settings_xml):
                with self.assertRaises(redline.RedlineError):
                    apply(package(body, settings_xml=settings_xml), edit)

    def test_related_and_case_variant_settings_protection_is_refused(self):
        body = document(para(run("Payment is due within thirty days.")))
        edit = [{"op": "replace", "find": "thirty days", "text": "fifteen days"}]
        strict_w = redline.W_STRICT
        protected_settings = (
            '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
            f'<w:settings xmlns:w="{W}">'
            '<w:documentProtection w:edit="readOnly" w:enforcement="1"/>'
            "</w:settings>"
        )
        strict_protected_settings = (
            '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
            f'<w:settings xmlns:w="{strict_w}">'
            '<w:documentProtection w:edit="readOnly" w:enforcement="1"/>'
            "</w:settings>"
        )
        unprotected_settings = (
            '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
            f'<w:settings xmlns:w="{W}"><w:zoom w:percent="100"/></w:settings>'
        )

        def build_docx(parts, doc_rels_xml, rels_name="word/_rels/document.xml.rels"):
            types = (
                '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
                '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
                '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
                '<Default Extension="xml" ContentType="application/xml"/>'
                '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>'
                "</Types>"
            )
            root_rels = (
                '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
                '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
                '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>'
                "</Relationships>"
            )
            buf = io.BytesIO()
            with zipfile.ZipFile(buf, "w") as zout:
                zout.writestr("[Content_Types].xml", types)
                zout.writestr("_rels/.rels", root_rels)
                zout.writestr("word/document.xml", body)
                if doc_rels_xml is not None:
                    zout.writestr(rels_name, doc_rels_xml)
                for name, payload in parts.items():
                    zout.writestr(name, payload)
            return buf.getvalue()

        def rels_doc(*items):
            return (
                '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
                '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
                + "".join(items)
                + "</Relationships>"
            )

        protected_cases = {
            "transitional custom settings target": build_docx(
                {"word/settings1.xml": protected_settings},
                rels_doc(
                    f'<Relationship Id="rIdS" Type="{redline.SETTINGS_REL}" Target="settings1.xml"/>'
                ),
            ),
            "strict settings rel to custom target": build_docx(
                {"word/docSettings.xml": strict_protected_settings},
                rels_doc(
                    f'<Relationship Id="rIdS" Type="{redline.STRICT_REL_NS}/settings" Target="docSettings.xml"/>'
                ),
            ),
            "case-variant Settings.xml via rel": build_docx(
                {"word/Settings.xml": protected_settings},
                rels_doc(
                    f'<Relationship Id="rIdS" Type="{redline.SETTINGS_REL}" Target="Settings.xml"/>'
                ),
            ),
            "case-variant Settings.xml via lowercase rel": build_docx(
                {"word/Settings.xml": protected_settings},
                rels_doc(
                    f'<Relationship Id="rIdS" Type="{redline.SETTINGS_REL}" Target="settings.xml"/>'
                ),
            ),
            "case-variant Settings.xml without rel": build_docx(
                {"word/Settings.xml": protected_settings},
                rels_doc(),
            ),
            "case-variant Document.xml.rels to protected settings1.xml": build_docx(
                {"word/settings1.xml": protected_settings},
                rels_doc(
                    f'<Relationship Id="rIdS" Type="{redline.SETTINGS_REL}" Target="settings1.xml"/>'
                ),
                rels_name="word/_rels/Document.xml.rels",
            ),
            "unprotected word/settings.xml alongside protected related settings1.xml": build_docx(
                {
                    "word/settings.xml": unprotected_settings,
                    "word/settings1.xml": protected_settings,
                },
                rels_doc(
                    f'<Relationship Id="rIdS" Type="{redline.SETTINGS_REL}" Target="settings1.xml"/>'
                ),
            ),
            "protected word/settings.xml alongside unprotected related settings1.xml": build_docx(
                {
                    "word/settings.xml": protected_settings,
                    "word/settings1.xml": unprotected_settings,
                },
                rels_doc(
                    f'<Relationship Id="rIdS" Type="{redline.SETTINGS_REL}" Target="settings1.xml"/>'
                ),
            ),
        }
        for label, data in protected_cases.items():
            with self.subTest(case=label):
                with self.assertRaises(redline.RedlineError) as refused:
                    apply(data, edit)
                self.assertIn("protect", str(refused.exception).lower())

        fail_closed_cases = {
            "missing settings target": build_docx(
                {},
                rels_doc(
                    f'<Relationship Id="rIdS" Type="{redline.SETTINGS_REL}" Target="missing_settings.xml"/>'
                ),
            ),
            "escaping settings target": build_docx(
                {"word/settings.xml": unprotected_settings},
                rels_doc(
                    f'<Relationship Id="rIdS" Type="{redline.SETTINGS_REL}" Target="../../settings.xml"/>'
                ),
            ),
            "external settings target": build_docx(
                {"word/settings.xml": unprotected_settings},
                rels_doc(
                    f'<Relationship Id="rIdS" Type="{redline.SETTINGS_REL}" '
                    'Target="https://example.com/settings.xml" TargetMode="External"/>'
                ),
            ),
            "strict settings rel missing target": build_docx(
                {},
                rels_doc(
                    f'<Relationship Id="rIdS" Type="{redline.STRICT_REL_NS}/settings" Target="missing.xml"/>'
                ),
            ),
            "ambiguous case-variant word/settings.xml duplicates": build_docx(
                {
                    "word/settings.xml": unprotected_settings,
                    "word/Settings.xml": unprotected_settings,
                },
                rels_doc(),
            ),
            "ambiguous case-variant related settings1.xml duplicates": build_docx(
                {
                    "word/settings1.xml": unprotected_settings,
                    "word/Settings1.xml": protected_settings,
                },
                rels_doc(
                    f'<Relationship Id="rIdS" Type="{redline.SETTINGS_REL}" Target="settings1.xml"/>'
                ),
            ),
            "non-internal settings target mode": build_docx(
                {"word/settings1.xml": unprotected_settings},
                rels_doc(
                    f'<Relationship Id="rIdS" Type="{redline.SETTINGS_REL}" '
                    'Target="settings1.xml" TargetMode="Invalid"/>'
                ),
            ),
        }
        # Exact duplicate ZIP entries shadowing word/settings.xml fail closed.
        import warnings

        dup_zip = io.BytesIO()
        with warnings.catch_warnings():
            warnings.simplefilter("ignore", UserWarning)
            with zipfile.ZipFile(dup_zip, "w") as zout:
                zout.writestr(
                    "[Content_Types].xml",
                    '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>',
                )
                zout.writestr("word/document.xml", body)
                zout.writestr("word/settings.xml", protected_settings)
                zout.writestr("word/settings.xml", unprotected_settings)
        fail_closed_cases["exact duplicate word/settings.xml zip entries"] = (
            dup_zip.getvalue()
        )
        for label, data in fail_closed_cases.items():
            with self.subTest(case=label):
                with self.assertRaises(redline.RedlineError):
                    apply(data, edit)

        # Unprotected custom-named and case-variant settings stay editable and update in place.
        custom_clean = build_docx(
            {"word/settings1.xml": unprotected_settings},
            rels_doc(
                f'<Relationship Id="rIdS" Type="{redline.SETTINGS_REL}" Target="settings1.xml"/>'
            ),
        )
        out_custom, report_custom = apply(custom_clean, edit)
        self.assertTrue(report_custom["verification"]["acceptMatchesEdits"])
        with zipfile.ZipFile(io.BytesIO(out_custom)) as zin:
            self.assertNotIn("word/settings.xml", zin.namelist())
            self.assertIn(b"<w:trackRevisions/>", zin.read("word/settings1.xml"))

        case_clean = build_docx(
            {"word/Settings.xml": unprotected_settings},
            rels_doc(
                f'<Relationship Id="rIdS" Type="{redline.SETTINGS_REL}" Target="Settings.xml"/>'
            ),
        )
        out_case, report_case = apply(case_clean, edit)
        self.assertTrue(report_case["verification"]["acceptMatchesEdits"])
        with zipfile.ZipFile(io.BytesIO(out_case)) as zin:
            self.assertNotIn("word/settings.xml", zin.namelist())
            self.assertIn(b"<w:trackRevisions/>", zin.read("word/Settings.xml"))

    def test_case_variant_rels_and_targets_story_revisions_are_refused(self):
        body = document(para(run("Body only.")))
        edit = [{"op": "replace", "find": "Body only", "text": "Body revised"}]
        revised_header = (
            f'<w:hdr xmlns:w="{W}"><w:p>'
            '<w:ins w:id="2" w:author="Prior" w:date="2020-01-01T00:00:00Z">'
            "<w:r><w:t>Confidential</w:t></w:r></w:ins>"
            "</w:p></w:hdr>"
        )
        clean_header = (
            f'<w:hdr xmlns:w="{W}"><w:p><w:r><w:t>Clean</w:t></w:r></w:p></w:hdr>'
        )

        def rewrite_names(data, rename=None, extra=None):
            rename = rename or {}
            buf = io.BytesIO()
            with (
                zipfile.ZipFile(io.BytesIO(data)) as zin,
                zipfile.ZipFile(buf, "w") as zout,
            ):
                for info in zin.infolist():
                    new_name = rename.get(info.filename, info.filename)
                    zout.writestr(new_name, zin.read(info.filename))
                for name, payload in (extra or {}).items():
                    zout.writestr(name, payload)
            return buf.getvalue()

        base_custom = package(
            body,
            extra_parts={"word/hdr_custom.xml": revised_header},
            extra_rels=(
                '<Relationship Id="rIdHdrCustom" '
                'Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/header" '
                'Target="hdr_custom.xml"/>'
            ),
        )
        case_rels = rewrite_names(
            base_custom,
            rename={"word/_rels/document.xml.rels": "word/_rels/Document.xml.rels"},
        )
        with self.assertRaises(redline.RedlineError) as refused:
            apply(case_rels, edit)
        self.assertIn("revision", str(refused.exception).lower())

        case_target = package(
            body,
            extra_parts={"word/hdr_custom.xml": revised_header},
            extra_rels=(
                '<Relationship Id="rIdHdrCustom" '
                'Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/header" '
                'Target="Hdr_Custom.xml"/>'
            ),
        )
        with self.assertRaises(redline.RedlineError) as target_refused:
            apply(case_target, edit)
        self.assertIn("revision", str(target_refused.exception).lower())

        ambiguous_rels = package(
            body,
            extra_parts={
                "word/hdr_custom.xml": revised_header,
                "word/_rels/Document.xml.rels": (
                    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
                    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
                    '<Relationship Id="rIdHdrCustom" '
                    'Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/header" '
                    'Target="hdr_custom.xml"/>'
                    "</Relationships>"
                ),
            },
        )
        with self.assertRaises(redline.RedlineError):
            apply(ambiguous_rels, edit)

        ambiguous_target = package(
            body,
            extra_parts={
                "word/hdr_custom.xml": clean_header,
                "word/Hdr_Custom.xml": revised_header,
            },
            extra_rels=(
                '<Relationship Id="rIdHdrCustom" '
                'Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/header" '
                'Target="hdr_custom.xml"/>'
            ),
        )
        with self.assertRaises(redline.RedlineError):
            apply(ambiguous_target, edit)

        # Malformed case-variant Document.xml.rels fails closed.
        broken_case_rels = rewrite_names(
            package(body),
            rename={"word/_rels/document.xml.rels": "word/_rels/Document.xml.rels"},
        )
        broken_buf = io.BytesIO()
        with (
            zipfile.ZipFile(io.BytesIO(broken_case_rels)) as zin,
            zipfile.ZipFile(broken_buf, "w") as zout,
        ):
            for info in zin.infolist():
                payload = (
                    b"<Relationships"
                    if info.filename == "word/_rels/Document.xml.rels"
                    else zin.read(info.filename)
                )
                zout.writestr(info, payload)
        with self.assertRaises(redline.RedlineError):
            apply(broken_buf.getvalue(), edit)

        # Clean package with case-variant Document.xml.rels remains editable.
        clean_case_rels = rewrite_names(
            package(
                body,
                extra_parts={"word/hdr_custom.xml": clean_header},
                extra_rels=(
                    '<Relationship Id="rIdHdrCustom" '
                    'Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/header" '
                    'Target="hdr_custom.xml"/>'
                ),
            ),
            rename={"word/_rels/document.xml.rels": "word/_rels/Document.xml.rels"},
        )
        out_clean, report_clean = apply(clean_case_rels, edit)
        self.assertTrue(report_clean["verification"]["acceptMatchesEdits"])
        self.assertIn("Body revised", "".join(texts(xml_of(out_clean))))

        # Clean package with case-variant Document.xml.rels and no settings part updates Document.xml.rels.
        no_settings_buf = io.BytesIO()
        with zipfile.ZipFile(no_settings_buf, "w") as zout:
            zout.writestr(
                "[Content_Types].xml",
                '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
                '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
                '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
                '<Default Extension="xml" ContentType="application/xml"/>'
                '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>'
                "</Types>",
            )
            zout.writestr("word/document.xml", body)
            zout.writestr(
                "word/_rels/Document.xml.rels",
                '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
                '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
                "</Relationships>",
            )
        out_no_settings, report_no_settings = apply(no_settings_buf.getvalue(), edit)
        self.assertTrue(report_no_settings["verification"]["acceptMatchesEdits"])
        with zipfile.ZipFile(io.BytesIO(out_no_settings)) as zin:
            self.assertNotIn("word/_rels/document.xml.rels", zin.namelist())
            self.assertIn(
                redline.SETTINGS_REL.encode(),
                zin.read("word/_rels/Document.xml.rels"),
            )
            self.assertIn(b"<w:trackRevisions/>", zin.read("word/settings.xml"))

    def test_malformed_story_relationship_records_are_refused(self):
        header = (
            f'<w:hdr xmlns:w="{W}"><w:p>'
            '<w:ins w:id="2" w:author="Prior" w:date="2020-01-01T00:00:00Z">'
            "<w:r><w:t>Confidential</w:t></w:r></w:ins>"
            "</w:p></w:hdr>"
        )
        edit = [{"op": "replace", "find": "Body only", "text": "Body revised"}]
        cases = (
            '<Relationship Id="rIdHdr" Target="hdr_custom.xml"/>',
            '<Relationship Id="rIdHdr" '
            'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" '
            'r:Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/header" '
            'Target="hdr_custom.xml"/>',
        )
        for rel in cases:
            with self.subTest(rel=rel):
                data = package(
                    document(para(run("Body only."))),
                    extra_parts={"word/hdr_custom.xml": header},
                    extra_rels=rel,
                )
                with self.assertRaises(redline.RedlineError):
                    apply(data, edit)

    def test_replace_noop_is_refused(self):
        original = package(document(para(run("Payment is due within thirty days."))))
        with self.assertRaises(redline.RedlineError) as refused:
            apply(
                original,
                [{"op": "replace", "find": "thirty days", "text": "thirty days"}],
            )
        self.assertIn("differ", str(refused.exception).lower())

    def test_mixed_batch_with_one_blocked_edit_writes_nothing(self):
        import json
        import tempfile

        original = package(
            document(
                para(run("Payment is due within thirty days."))
                + para(run("Notice stays at ten days."))
            )
        )
        with tempfile.TemporaryDirectory() as tmp:
            in_path = os.path.join(tmp, "in.docx")
            edits_path = os.path.join(tmp, "edits.json")
            out_path = os.path.join(tmp, "out.docx")
            with open(in_path, "wb") as handle:
                handle.write(original)
            with open(edits_path, "w", encoding="utf-8") as handle:
                json.dump(
                    spec(
                        [
                            {
                                "op": "replace",
                                "find": "thirty days",
                                "text": "fifteen days",
                            },
                            {
                                "op": "replace",
                                "find": "ten days",
                                "text": "ten days",
                            },
                        ]
                    ),
                    handle,
                )
            rc = redline.main(["redline_docx.py", in_path, edits_path, out_path])
            self.assertEqual(rc, 1)
            self.assertFalse(os.path.exists(out_path))
            with open(in_path, "rb") as handle:
                self.assertEqual(handle.read(), original)

    def test_phrase_inside_existing_revision_gets_history_error(self):
        inner = para(
            run("Keep ")
            + '<w:ins w:id="3" w:author="Prior" w:date="2020-01-01T00:00:00Z">'
            "<w:r><w:t>inserted clause</w:t></w:r></w:ins>" + run(" here.")
        )
        with self.assertRaises(redline.RedlineError) as refused:
            apply(
                package(document(inner)),
                [
                    {
                        "op": "replace",
                        "find": "inserted clause",
                        "text": "revised clause",
                    }
                ],
            )
        message = str(refused.exception).lower()
        self.assertIn("revision", message)
        self.assertNotIn("link or a content control", message)
        self.assertNotIn("bookmark, comment, or field", message)

    def test_header_phrase_is_not_edited(self):
        header = f'<w:hdr xmlns:w="{W}"><w:p><w:r><w:t>Confidential draft</w:t></w:r></w:p></w:hdr>'
        original = package(document(para(run("Body only."))), header_xml=header)
        with self.assertRaises(redline.RedlineError) as missing:
            apply(original, [{"op": "delete", "find": "Confidential"}])
        self.assertIn("header or footer", str(missing.exception))
        out, _report = apply(
            original, [{"op": "replace", "find": "Body only", "text": "Body revised"}]
        )
        with (
            zipfile.ZipFile(io.BytesIO(out)) as zin,
            zipfile.ZipFile(io.BytesIO(original)) as src,
        ):
            self.assertEqual(zin.read("word/header1.xml"), src.read("word/header1.xml"))

    def test_deleting_a_whole_paragraph_marks_the_paragraph_mark(self):
        original = package(
            document(para(run("Remove this sentence.")) + para(run("Keep this.")))
        )
        out, report = apply(
            original, [{"op": "delete", "find": "Remove this sentence."}]
        )
        root = xml_of(out)
        first = next(root.iter(q("p")))
        marker = first.find(f"{q('pPr')}/{q('rPr')}/{q('del')}")
        self.assertIsNotNone(marker)
        self.assertEqual(marker.get(q("author")), AUTHOR)
        self.assertEqual(report["verification"]["deletions"], 2)
        self.assertEqual(
            "".join(n.text or "" for n in list(root.iter(q("p")))[1].iter(q("t"))),
            "Keep this.",
        )

    def test_writer_document_round_trip(self):
        # The packaged Word writer is what new firm documents come from.
        import tempfile

        with tempfile.TemporaryDirectory() as tmp:
            content = os.path.join(tmp, "content.txt")
            target = os.path.join(tmp, "memo.docx")
            with open(content, "w", encoding="utf-8") as handle:
                handle.write(
                    "# Engagement\nPayment is due within thirty days.\n- First action\n"
                )
            styles, font, spacing = write_docx.load_style_config()
            primary = write_docx._resolve_primary_hex(styles)
            write_docx.write_docx(target, content, styles, font, spacing, primary)
            with open(target, "rb") as handle:
                original = handle.read()
        out, report = apply(
            original,
            [
                {"op": "replace", "find": "thirty days", "text": "fifteen days"},
                {"op": "insert_after", "find": "First action", "text": " this week"},
            ],
        )
        root = xml_of(out)
        accepted = "".join(n.text or "" for n in root.iter(q("t")))
        self.assertIn("fifteen days", accepted)
        self.assertIn("First action this week", accepted)
        self.assertNotIn("thirty days", accepted)
        self.assertEqual(report["edits"][0]["paragraph"] > 0, True)
        with zipfile.ZipFile(io.BytesIO(out)) as zin:
            self.assertIsNone(zin.testzip())
            self.assertIn(b"trackRevisions", zin.read("word/settings.xml"))

    def test_rejects_macros_and_cross_paragraph_find(self):
        original = package(document(para(run("One.")) + para(run("Two."))))
        with self.assertRaises(redline.RedlineError):
            apply(original, [{"op": "delete", "find": "One.\nTwo."}])
        buf = io.BytesIO(original)
        with zipfile.ZipFile(buf, "a") as zout:
            zout.writestr("word/vbaProject.bin", b"macro")
        with self.assertRaises(redline.RedlineError) as macro:
            apply(buf.getvalue(), [{"op": "delete", "find": "One."}])
        self.assertIn("macro", str(macro.exception))

    def test_preserves_mc_ignorable_namespaces_and_settings_order(self):
        import re

        w14 = "http://schemas.microsoft.com/office/word/2010/wordml"
        wp14 = "http://schemas.microsoft.com/office/word/2010/wordprocessingDrawing"
        mc = redline.MC
        doc_xml = (
            '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
            f'<w:document xmlns:w="{W}" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" '
            f'xmlns:mc="{mc}" xmlns:w14="{w14}" xmlns:wp14="{wp14}" mc:Ignorable="w14 wp14">'
            f"<w:body>{para(run('Studio will deliver the inventory within 15 days of kickoff.'))}"
            '<w:sectPr><w:pgSz w:w="12240" w:h="15840"/></w:sectPr></w:body></w:document>'
        )
        settings_xml = (
            '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
            f'<w:settings xmlns:w="{W}">'
            '<w:zoom w:percent="100"/>'
            '<w:defaultTabStop w:val="720"/>'
            "<w:compat/>"
            "</w:settings>"
        )
        original = package(doc_xml, settings_xml=settings_xml)
        out, report = apply(
            original, [{"op": "replace", "find": "15 days", "text": "20 days"}]
        )
        self.assertTrue(report["verification"]["acceptMatchesEdits"])
        self.assertTrue(report["verification"]["rejectRestoresOriginal"])
        self.assertEqual(report["verification"]["insertions"], 1)
        self.assertEqual(report["verification"]["deletions"], 1)

        with (
            zipfile.ZipFile(io.BytesIO(out)) as zin,
            zipfile.ZipFile(io.BytesIO(original)) as src,
        ):
            out_doc = zin.read("word/document.xml").decode("utf-8")
            start_tag = re.search(r"<w:document\b[^>]*>", out_doc).group(0)
            self.assertIn('mc:Ignorable="w14 wp14"', start_tag)
            self.assertIn(f'xmlns:w14="{w14}"', start_tag)
            self.assertIn(f'xmlns:wp14="{wp14}"', start_tag)

            out_settings = zin.read("word/settings.xml")
            sroot = ET.fromstring(out_settings)
            locals_order = [child.tag.split("}")[-1] for child in sroot]
            self.assertEqual(
                locals_order, ["zoom", "trackRevisions", "defaultTabStop", "compat"]
            )
            self.assertEqual(zin.read("word/styles.xml"), src.read("word/styles.xml"))

    def test_normalizes_and_repositions_existing_track_revisions(self):
        # Case 1: disabled trackRevisions placed after compat.
        settings_disabled = (
            '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
            f'<w:settings xmlns:w="{W}">'
            '<w:zoom w:percent="100"/>'
            '<w:defaultTabStop w:val="720"/>'
            "<w:compat/>"
            '<w:trackRevisions w:val="false"/>'
            "</w:settings>"
        )
        out_disabled, _ = apply(
            package(document(para(run("Item A."))), settings_xml=settings_disabled),
            [{"op": "replace", "find": "Item A", "text": "Item B"}],
        )
        with zipfile.ZipFile(io.BytesIO(out_disabled)) as zin:
            sroot = ET.fromstring(zin.read("word/settings.xml"))
            self.assertEqual(
                [c.tag.split("}")[-1] for c in sroot],
                ["zoom", "trackRevisions", "defaultTabStop", "compat"],
            )
            tr = sroot.find(q("trackRevisions"))
            self.assertIsNone(tr.get(q("val")))

        # Case 2: already-enabled trackRevisions placed after compat.
        settings_misplaced = (
            '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
            f'<w:settings xmlns:w="{W}">'
            '<w:zoom w:percent="100"/>'
            '<w:defaultTabStop w:val="720"/>'
            "<w:compat/>"
            "<w:trackRevisions/>"
            "</w:settings>"
        )
        out_misplaced, _ = apply(
            package(document(para(run("Item A."))), settings_xml=settings_misplaced),
            [{"op": "replace", "find": "Item A", "text": "Item B"}],
        )
        with zipfile.ZipFile(io.BytesIO(out_misplaced)) as zin:
            sroot = ET.fromstring(zin.read("word/settings.xml"))
            self.assertEqual(
                [c.tag.split("}")[-1] for c in sroot],
                ["zoom", "trackRevisions", "defaultTabStop", "compat"],
            )

        # Case 3: self-closing w:settings element.
        settings_self_closing = (
            '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
            f'<w:settings xmlns:w="{W}"/>'
        )
        out_sc, _ = apply(
            package(document(para(run("Item A."))), settings_xml=settings_self_closing),
            [{"op": "replace", "find": "Item A", "text": "Item B"}],
        )
        with zipfile.ZipFile(io.BytesIO(out_sc)) as zin:
            sroot = ET.fromstring(zin.read("word/settings.xml"))
            self.assertEqual([c.tag.split("}")[-1] for c in sroot], ["trackRevisions"])

    def test_verify_serialized_xml_fails_closed_without_writing_output(self):
        import json
        import tempfile
        from unittest import mock

        valid_doc = (
            f'<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n'
            f'<w:document xmlns:w="{W}" xmlns:mc="{redline.MC}" '
            f'xmlns:w14="http://schemas.microsoft.com/office/word/2010/wordml" mc:Ignorable="w14">'
            f"<w:body/></w:document>"
        ).encode()
        missing_ns_doc = (
            f'<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n'
            f'<w:document xmlns:w="{W}" xmlns:mc="{redline.MC}" mc:Ignorable="w14">'
            f"<w:body/></w:document>"
        ).encode()
        valid_settings = (
            f'<w:settings xmlns:w="{W}"><w:zoom w:percent="100"/><w:trackRevisions/><w:compat/></w:settings>'
        ).encode()
        redline.verify_serialized_xml(valid_doc, valid_settings)

        with self.assertRaises(redline.RedlineError):
            redline.verify_serialized_xml(missing_ns_doc, valid_settings)
        with self.assertRaises(redline.RedlineError):
            redline.verify_serialized_xml(
                valid_doc,
                f'<w:settings xmlns:w="{W}"><w:zoom w:percent="100"/><w:compat/></w:settings>'.encode(),
            )
        with self.assertRaises(redline.RedlineError):
            redline.verify_serialized_xml(
                valid_doc,
                f'<w:settings xmlns:w="{W}"><w:trackRevisions w:val="false"/><w:compat/></w:settings>'.encode(),
            )
        with self.assertRaises(redline.RedlineError):
            redline.verify_serialized_xml(
                valid_doc,
                f'<w:settings xmlns:w="{W}"><w:compat/><w:trackRevisions/></w:settings>'.encode(),
            )
        with self.assertRaises(redline.RedlineError):
            redline.verify_serialized_xml(
                valid_doc,
                f'<w:settings xmlns:w="{W}"><w:trackRevisions/><w:zoom w:percent="100"/></w:settings>'.encode(),
            )

        with tempfile.TemporaryDirectory() as tmp:
            in_path = os.path.join(tmp, "in.docx")
            edits_path = os.path.join(tmp, "edits.json")
            out_path = os.path.join(tmp, "out.docx")
            with open(in_path, "wb") as handle:
                handle.write(package(document(para(run("Hello world.")))))
            with open(edits_path, "w", encoding="utf-8") as handle:
                json.dump(
                    spec([{"op": "replace", "find": "Hello", "text": "Hi"}]), handle
                )
            with mock.patch.object(
                redline,
                "verify_serialized_xml",
                side_effect=redline.RedlineError("synthetic validation failure"),
            ):
                rc = redline.main(["redline_docx.py", in_path, edits_path, out_path])
            self.assertEqual(rc, 1)
            self.assertFalse(os.path.exists(out_path))

    def test_enforces_wordprocessingml_qnames_in_settings_and_verifier(self):
        valid_doc = (
            f'<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n'
            f'<w:document xmlns:w="{W}"><w:body/></w:document>'
        ).encode()
        valid_settings = (
            f'<w:settings xmlns:w="{W}"><w:trackRevisions/></w:settings>'.encode()
        )
        # Non-WordprocessingML document root rejected.
        with self.assertRaises(redline.RedlineError):
            redline.verify_serialized_xml(
                b'<other:document xmlns:other="urn:example"/>',
                valid_settings,
            )
        # Non-WordprocessingML settings root rejected even with local trackRevisions.
        with self.assertRaises(redline.RedlineError):
            redline.verify_serialized_xml(
                valid_doc,
                b'<other:settings xmlns:other="urn:example"><other:trackRevisions/></other:settings>',
            )
        # Foreign-namespace trackRevisions inside w:settings does not count.
        with self.assertRaises(redline.RedlineError):
            redline.verify_serialized_xml(
                valid_doc,
                f'<w:settings xmlns:w="{W}" xmlns:other="urn:example"><other:trackRevisions/></w:settings>'.encode(),
            )
        # enable_tracking rejects non-WordprocessingML settings root.
        with self.assertRaises(redline.RedlineError):
            redline.enable_tracking(b'<other:settings xmlns:other="urn:example"/>')
        # enable_tracking ignores foreign trackRevisions and inserts real w:trackRevisions.
        updated = redline.enable_tracking(
            f'<w:settings xmlns:w="{W}" xmlns:other="urn:example"><w:zoom w:percent="100"/><other:trackRevisions/><w:compat/></w:settings>'.encode()
        )
        redline.verify_serialized_xml(valid_doc, updated)
        sroot = ET.fromstring(updated)
        self.assertIsNotNone(sroot.find(q("trackRevisions")))


if __name__ == "__main__":
    unittest.main(verbosity=2)
