#!/usr/bin/env python3
"""Unit tests for Omni-Learn scripts (extract_doc.py & review_tracker.py)."""

from __future__ import annotations

import json
import os
import subprocess
import sys
import tempfile
import unittest
import zipfile
from pathlib import Path

SKILL_DIR = Path(__file__).resolve().parent.parent
EXTRACT_SCRIPT = SKILL_DIR / "scripts" / "extract_doc.py"
TRACKER_SCRIPT = SKILL_DIR / "scripts" / "review_tracker.py"


def run_cli(script: Path, args: list[str], env: dict[str, str] | None = None) -> subprocess.CompletedProcess[str]:
    merged_env = os.environ.copy()
    if env is not None:
        merged_env.update(env)
    return subprocess.run(
        [sys.executable, str(script), *args],
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        env=merged_env,
        check=False,
    )


def create_synthetic_docx(path: Path) -> None:
    doc_xml = """<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>
    <w:p>
      <w:pPr><w:pStyle w:val="Heading1"/></w:pPr>
      <w:r><w:t>Chapter 1 Overview</w:t></w:r>
    </w:p>
    <w:p>
      <w:r><w:t>First principle explanation of distributed consensus.</w:t></w:r>
    </w:p>
    <w:p>
      <w:pPr><w:pStyle w:val="Heading2"/></w:pPr>
      <w:r><w:t>1.1 Core Metrics</w:t></w:r>
    </w:p>
    <w:tbl>
      <w:tr>
        <w:tc><w:p><w:r><w:t>Metric</w:t></w:r></w:p></w:tc>
        <w:tc><w:p><w:r><w:t>Result</w:t></w:r></w:p></w:tc>
      </w:tr>
      <w:tr>
        <w:tc><w:p><w:r><w:t>Latency</w:t></w:r></w:p></w:tc>
        <w:tc><w:p><w:r><w:t>12ms</w:t></w:r></w:p></w:tc>
      </w:tr>
    </w:tbl>
  </w:body>
</w:document>
"""
    with zipfile.ZipFile(path, "w", zipfile.ZIP_DEFLATED) as zf:
        zf.writestr("word/document.xml", doc_xml.encode("utf-8"))


def create_synthetic_pptx(path: Path) -> None:
    def slide_xml(title: str, bullet: str) -> str:
        return f"""<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"
       xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">
  <p:cSld><p:spTree>
    <p:sp>
      <p:nvSpPr><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr>
      <p:txBody><a:p><a:r><a:t>{title}</a:t></a:r></a:p></p:txBody>
    </p:sp>
    <p:sp>
      <p:nvSpPr><p:nvPr/></p:nvSpPr>
      <p:txBody><a:p><a:r><a:t>{bullet}</a:t></a:r></a:p></p:txBody>
    </p:sp>
  </p:spTree></p:cSld>
</p:sld>
"""

    notes2_xml = """<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:notes xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"
         xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">
  <p:cSld><p:spTree><p:sp>
    <p:txBody><a:p><a:r><a:t>Emphasize O(log n) bound during Q&amp;A.</a:t></a:r></a:p></p:txBody>
  </p:sp></p:spTree></p:cSld>
</p:notes>
"""
    rels2_xml = """<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/notesSlide" Target="../notesSlides/notesSlide2.xml"/>
</Relationships>
"""
    with zipfile.ZipFile(path, "w", zipfile.ZIP_DEFLATED) as zf:
        # Write slide10 before slide2 intentionally to test numeric sort
        zf.writestr("ppt/slides/slide10.xml", slide_xml("Slide Ten Conclusion", "Future work").encode("utf-8"))
        zf.writestr("ppt/slides/slide1.xml", slide_xml("Slide One Intro", "Motivation and scope").encode("utf-8"))
        zf.writestr("ppt/slides/slide2.xml", slide_xml("Slide Two Architecture", "Pipeline stages").encode("utf-8"))
        zf.writestr("ppt/slides/_rels/slide2.xml.rels", rels2_xml.encode("utf-8"))
        zf.writestr("ppt/notesSlides/notesSlide2.xml", notes2_xml.encode("utf-8"))


class ExtractDocTests(unittest.TestCase):
    def test_docx_outline_and_full_extraction(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            docx_path = Path(td) / "report.docx"
            create_synthetic_docx(docx_path)

            res_outline = run_cli(EXTRACT_SCRIPT, [str(docx_path), "--outline-only", "--json"])
            self.assertEqual(res_outline.returncode, 0, res_outline.stderr)
            payload = json.loads(res_outline.stdout)
            self.assertEqual(payload["kind"], "docx")
            self.assertEqual(payload["tables"], 1)
            self.assertEqual(len(payload["headings"]), 2)
            self.assertIn("[H1] Chapter 1 Overview", payload["content"])
            self.assertIn("[H2] 1.1 Core Metrics", payload["content"])

            res_full = run_cli(EXTRACT_SCRIPT, [str(docx_path)])
            self.assertEqual(res_full.returncode, 0, res_full.stderr)
            self.assertIn("First principle explanation of distributed consensus.", res_full.stdout)
            self.assertIn("| Latency | 12ms |", res_full.stdout)

    def test_pptx_numeric_slide_order_and_speaker_notes(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            pptx_path = Path(td) / "deck.pptx"
            create_synthetic_pptx(pptx_path)

            res = run_cli(EXTRACT_SCRIPT, [str(pptx_path), "--json"])
            self.assertEqual(res.returncode, 0, res.stderr)
            payload = json.loads(res.stdout)
            self.assertEqual(payload["kind"], "pptx")
            self.assertEqual(payload["slideCount"], 3)
            titles = [s["title"] for s in payload["slides"]]
            self.assertEqual(titles, ["Slide One Intro", "Slide Two Architecture", "Slide Ten Conclusion"])
            self.assertIn("Emphasize O(log n) bound during Q&A.", payload["content"])

    def test_directory_code_outline_truncation_and_legacy_doc(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            (root / "src").mkdir()
            (root / "node_modules").mkdir()
            (root / "node_modules" / "ignored.js").write_text("function skipMe() {}", encoding="utf-8")
            py_file = root / "src" / "engine.py"
            py_file.write_text(
                "class Scheduler:\n    def run(self):\n        return 1\n\ndef helper_fn(x):\n    return x * 2\n",
                encoding="utf-8",
            )
            legacy_doc = root / "old.doc"
            legacy_doc.write_bytes(b"\xd0\xcf\x11\xe0legacy")
            create_synthetic_docx(root / "notes.docx")

            dir_res = run_cli(EXTRACT_SCRIPT, [str(root), "--outline-only", "--json"])
            self.assertEqual(dir_res.returncode, 0, dir_res.stderr)
            dir_data = json.loads(dir_res.stdout)
            rels = [f["rel"] for f in dir_data["files"]]
            self.assertIn("src/engine.py", rels)
            self.assertIn("notes.docx", rels)
            self.assertNotIn("node_modules/ignored.js", rels)

            code_res = run_cli(EXTRACT_SCRIPT, [str(py_file), "--outline-only"])
            self.assertEqual(code_res.returncode, 0, code_res.stderr)
            self.assertIn("class Scheduler", code_res.stdout)
            self.assertIn("def helper_fn()", code_res.stdout)

            legacy_res = run_cli(EXTRACT_SCRIPT, [str(legacy_doc), "--json"])
            self.assertEqual(legacy_res.returncode, 0, legacy_res.stderr)
            legacy_data = json.loads(legacy_res.stdout)
            self.assertEqual(legacy_data["kind"], "legacy-doc")
            self.assertIn("warning", legacy_data)

            trunc_res = run_cli(EXTRACT_SCRIPT, [str(py_file), "--max-chars", "40", "--json"])
            self.assertEqual(trunc_res.returncode, 0, trunc_res.stderr)
            self.assertTrue(json.loads(trunc_res.stdout)["truncated"])


class ReviewTrackerTests(unittest.TestCase):
    def test_lists_v1_v2_and_v3_with_bom_without_writing(self) -> None:
        with tempfile.TemporaryDirectory() as folder:
            home = Path(folder)
            fixtures = {
                "first": {"slug": "first", "topics": [{"topic": "Legacy", "level": 0}]},
                "second": {"slug": "second", "schemaVersion": 2, "topics": [{"topic": "Second", "level": 2}]},
                "third": {"slug": "third", "schemaVersion": 3, "revision": 19,
                          "concepts": {"c1": {"id": "c1", "name": "实测概念"}},
                          "learningRecords": {"c1": {"mastery": {"level": 3, "verifiedLevel": 2},
                                                    "memory": {"nextCheckAt": "2026-01-01"}}},
                          "mistakes": [{"id": "demo", "isDemo": True}, {"id": "open"},
                                       {"id": "closed", "status": "resolved"}]},
            }
            for slug, data in fixtures.items():
                (home / slug).mkdir()
                (home / slug / "state.json").write_text(json.dumps(data, ensure_ascii=False), encoding="utf-8-sig")
            (home / "third" / "profile.md").write_text("profile", encoding="utf-8")
            before = {p.relative_to(home): p.read_bytes() for p in home.rglob("*") if p.is_file()}
            listing = run_cli(TRACKER_SCRIPT, ["--home", str(home), "list", "--json"])
            self.assertEqual(listing.returncode, 0, listing.stderr)
            self.assertEqual([s["schemaVersion"] for s in json.loads(listing.stdout)["subjects"]], [1, 2, 3])
            status = run_cli(TRACKER_SCRIPT, ["--home", str(home), "status", "third", "--today", "2026-01-02", "--json"])
            self.assertEqual(status.returncode, 0, status.stderr)
            data = json.loads(status.stdout)
            self.assertEqual(data["revision"], 19)
            self.assertEqual(data["dueTopics"][0]["conceptId"], "c1")
            self.assertEqual(data["dueTopics"][0]["verifiedLevel"], 2)
            self.assertEqual([item["id"] for item in data["openMistakes"]], ["open"])
            self.assertTrue(data["hasProfile"])
            self.assertEqual(before, {p.relative_to(home): p.read_bytes() for p in home.rglob("*") if p.is_file()})

    def test_write_commands_are_disabled_before_touching_disk(self) -> None:
        with tempfile.TemporaryDirectory() as folder:
            home = Path(folder)
            (home / "subject").mkdir()
            state = home / "subject" / "state.json"
            state.write_bytes(b'{"schemaVersion":3,"revision":7}')
            for command in ["init", "upsert-topic", "add-mistake", "resolve-mistake", "save-note", "export-html"]:
                with self.subTest(command=command):
                    result = run_cli(TRACKER_SCRIPT, ["--home", str(home), command, "subject", "--force"])
                    self.assertNotEqual(result.returncode, 0)
                    self.assertIn("read-only", result.stderr)
                    self.assertIn("MCP", result.stderr)
            self.assertEqual(state.read_bytes(), b'{"schemaVersion":3,"revision":7}')
            self.assertEqual(sorted(path.name for path in home.rglob("*")), ["state.json", "subject"])

    def test_invalid_slug_and_corrupt_state_produce_errors(self) -> None:
        with tempfile.TemporaryDirectory() as folder:
            home = Path(folder)
            broken = home / "broken"
            broken.mkdir()
            file = broken / "state.json"
            file.write_bytes(b'{"unfinished":')
            for slug, error in [("../escape", "Invalid subject slug"), ("broken", "Expecting value")]:
                result = run_cli(TRACKER_SCRIPT, ["--home", str(home), "status", slug])
                self.assertNotEqual(result.returncode, 0)
                self.assertIn(error, result.stderr)
            listing = run_cli(TRACKER_SCRIPT, ["--home", str(home), "list", "--json"])
            self.assertEqual(listing.returncode, 0, listing.stderr)
            self.assertTrue(json.loads(listing.stdout)["warnings"])
            self.assertEqual(file.read_bytes(), b'{"unfinished":')


if __name__ == "__main__":
    unittest.main()
