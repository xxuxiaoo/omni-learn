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
    def test_full_study_lifecycle_and_html_xss_escape(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            env = {"OMNI_LEARN_HOME": td}

            # 1. Init
            r_init = run_cli(
                TRACKER_SCRIPT,
                [
                    "init",
                    "algo-foundations",
                    "--title",
                    "Algorithms & Data Structures",
                    "--mode",
                    "tech",
                    "--goal",
                    "Master graph & dynamic programming",
                    "--deadline",
                    "2026-12-31",
                    "--today",
                    "2026-12-01",
                    "--json",
                ],
                env=env,
            )
            self.assertEqual(r_init.returncode, 0, r_init.stderr)
            sdir = Path(td) / "algo-foundations"
            for fname in ("state.json", "00-map.md", "01-plan.md", "02-mistakes.md"):
                self.assertTrue((sdir / fname).is_file(), f"missing {fname}")

            # 2. Upsert topics & verify spaced repetition intervals
            r_t1 = run_cli(
                TRACKER_SCRIPT,
                [
                    "upsert-topic",
                    "algo-foundations",
                    "--module",
                    "Graph",
                    "--topic",
                    "Dijkstra Shortest Path",
                    "--level",
                    "3",
                    "--notes",
                    "Requires non-negative edge weights",
                    "--today",
                    "2026-12-01",
                    "--json",
                ],
                env=env,
            )
            self.assertEqual(r_t1.returncode, 0, r_t1.stderr)
            t1_data = json.loads(r_t1.stdout)["topic"]
            self.assertEqual(t1_data["nextReviewAt"], "2026-12-04")  # +3 days for level 3

            # Level 5 first time -> +14 days; second time at level 5 -> +30 days
            r_t2a = run_cli(
                TRACKER_SCRIPT,
                [
                    "upsert-topic",
                    "algo-foundations",
                    "--module",
                    "Graph",
                    "--topic",
                    "BFS Traversal",
                    "--level",
                    "5",
                    "--today",
                    "2026-12-01",
                    "--json",
                ],
                env=env,
            )
            self.assertEqual(json.loads(r_t2a.stdout)["topic"]["nextReviewAt"], "2026-12-15")
            r_t2b = run_cli(
                TRACKER_SCRIPT,
                [
                    "upsert-topic",
                    "algo-foundations",
                    "--module",
                    "Graph",
                    "--topic",
                    "BFS Traversal",
                    "--level",
                    "5",
                    "--today",
                    "2026-12-15",
                    "--json",
                ],
                env=env,
            )
            self.assertEqual(json.loads(r_t2b.stdout)["topic"]["nextReviewAt"], "2027-01-14")

            # 3. Add mistake with HTML special characters to test escaping
            r_m1 = run_cli(
                TRACKER_SCRIPT,
                [
                    "add-mistake",
                    "algo-foundations",
                    "--topic",
                    "Dijkstra <script>alert(1)</script>",
                    "--kind",
                    "boundary",
                    "--gap",
                    "Forgot negative weight edges break greedy invariant",
                    "--fix",
                    "Use Bellman-Ford when weights < 0",
                    "--today",
                    "2026-12-01",
                    "--json",
                ],
                env=env,
            )
            self.assertEqual(r_m1.returncode, 0, r_m1.stderr)
            m1_id = json.loads(r_m1.stdout)["id"]
            self.assertEqual(m1_id, "M001")

            # 4. Due check on 2026-12-04 -> Dijkstra is due + M001 open
            r_due = run_cli(TRACKER_SCRIPT, ["due", "--today", "2026-12-04", "--json"], env=env)
            self.assertEqual(r_due.returncode, 0, r_due.stderr)
            due_data = json.loads(r_due.stdout)
            due_names = [t["topic"] for t in due_data["dueTopics"]]
            self.assertIn("Dijkstra Shortest Path", due_names)
            self.assertNotIn("BFS Traversal", due_names)
            self.assertEqual(len(due_data["openMistakes"]), 1)

            # 5. Export HTML & assert XSS safety
            r_html = run_cli(
                TRACKER_SCRIPT,
                ["export-html", "algo-foundations", "--today", "2026-12-04", "--json"],
                env=env,
            )
            self.assertEqual(r_html.returncode, 0, r_html.stderr)
            html_path = Path(json.loads(r_html.stdout)["output"])
            html_text = html_path.read_text(encoding="utf-8")
            self.assertNotIn("<script>alert(1)</script>", html_text)
            self.assertIn("&lt;script&gt;alert(1)&lt;/script&gt;", html_text)
            self.assertIn("Dijkstra Shortest Path", html_text)

            # 6. Resolve mistake & verify status + list
            r_res = run_cli(
                TRACKER_SCRIPT,
                ["resolve-mistake", "algo-foundations", "M001", "--note", "Explained clearly", "--today", "2026-12-04"],
                env=env,
            )
            self.assertEqual(r_res.returncode, 0, r_res.stderr)

            r_status = run_cli(
                TRACKER_SCRIPT,
                ["status", "algo-foundations", "--today", "2026-12-04", "--json"],
                env=env,
            )
            self.assertEqual(r_status.returncode, 0, r_status.stderr)
            status_data = json.loads(r_status.stdout)
            self.assertEqual(status_data["topicCount"], 2)
            self.assertEqual(len(status_data["openMistakes"]), 0)

            r_list = run_cli(TRACKER_SCRIPT, ["list", "--today", "2026-12-04", "--json"], env=env)
            self.assertEqual(r_list.returncode, 0, r_list.stderr)
            self.assertEqual(len(json.loads(r_list.stdout)["subjects"]), 1)

    def test_invalid_slug_rejected(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            env = {"OMNI_LEARN_HOME": td}
            for bad_slug in ("../escape", "BadUpper", "a/b", "has space", ".."):
                res = run_cli(TRACKER_SCRIPT, ["init", bad_slug], env=env)
                self.assertNotEqual(res.returncode, 0, f"expected failure for slug {bad_slug!r}")

    def test_detail_note_card_and_profile_detection(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            env = {"OMNI_LEARN_HOME": td}
            r_init = run_cli(TRACKER_SCRIPT, ["init", "systems-101", "--title", "Systems Principles"], env=env)
            self.assertEqual(r_init.returncode, 0, r_init.stderr)

            profile_file = Path(td) / "systems-101" / "profile.md"
            profile_file.write_text("# Profile\nFocus on formal proofs and exact invariants.\n", encoding="utf-8")
            r_list = run_cli(TRACKER_SCRIPT, ["list", "--json"], env=env)
            self.assertEqual(r_list.returncode, 0, r_list.stderr)
            subj = json.loads(r_list.stdout)["subjects"][0]
            self.assertTrue(subj["hasProfile"])
            self.assertEqual(Path(subj["profilePath"]).resolve(), profile_file.resolve())

            r_up = run_cli(
                TRACKER_SCRIPT,
                ["upsert-topic", "systems-101", "--module", "Storage", "--topic", "Write-Ahead Log", "--level", "2"],
                env=env,
            )
            self.assertEqual(r_up.returncode, 0, r_up.stderr)

            # Reject path traversal note slug
            r_bad = run_cli(
                TRACKER_SCRIPT,
                ["save-note", "systems-101", "--topic", "Write-Ahead Log", "--note-slug", "../escape", "--essence", "bad"],
                env=env,
            )
            self.assertNotEqual(r_bad.returncode, 0)

            r_save = run_cli(
                TRACKER_SCRIPT,
                [
                    "save-note",
                    "systems-101",
                    "--topic",
                    "Write-Ahead Log",
                    "--note-slug",
                    "wal-durability",
                    "--essence",
                    "Flush sequential log records before mutating in-place pages.",
                    "--definition",
                    "LSN = Log Sequence Number; fsync barrier guarantees durability.",
                    "--derivation",
                    "1) Append log -> 2) fsync log -> 3) Dirty buffer pool -> 4) Checkpoint.",
                    "--source",
                    "ARIES paper Sec. 2",
                    "--boundary",
                    "Without fsync on commit, OS page cache loss still drops committed transactions.",
                    "--json",
                ],
                env=env,
            )
            self.assertEqual(r_save.returncode, 0, r_save.stderr)
            saved = json.loads(r_save.stdout)
            self.assertEqual(saved["noteFile"], "notes/wal-durability.md")
            self.assertTrue(Path(saved["path"]).is_file())

            map_md = (Path(td) / "systems-101" / "00-map.md").read_text(encoding="utf-8")
            self.assertIn("[查看](./notes/wal-durability.md)", map_md)

            r_read = run_cli(TRACKER_SCRIPT, ["read-note", "systems-101", "Write-Ahead Log", "--json"], env=env)
            self.assertEqual(r_read.returncode, 0, r_read.stderr)
            read_data = json.loads(r_read.stdout)
            self.assertIn("ARIES paper Sec. 2", read_data["content"])
            self.assertIn("fsync barrier", read_data["content"])

    def test_demo_mistakes_excluded_from_cli_markdown_and_html(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            env = {"OMNI_LEARN_HOME": td}
            r_init = run_cli(TRACKER_SCRIPT, ["init", "demo-iso", "--title", "Demo Isolation", "--today", "2026-12-01"], env=env)
            self.assertEqual(r_init.returncode, 0, r_init.stderr)

            state_path = Path(td) / "demo-iso" / "state.json"
            state = json.loads(state_path.read_text(encoding="utf-8"))
            state["mistakes"] = [
                {
                    "id": "M001",
                    "topic": "Real Topic",
                    "kind": "concept",
                    "gap": "REAL_MISTAKE_VISIBLE",
                    "fix": "Real fix",
                    "source": "",
                    "status": "open",
                    "isDemo": False,
                    "createdAt": "2026-12-01",
                    "nextReviewAt": "2026-12-01",
                    "resolvedAt": "",
                    "resolutionNote": "",
                },
                {
                    "id": "M002",
                    "topic": "Demo Topic",
                    "kind": "concept",
                    "gap": "DEMO_MISTAKE_MUST_HIDE",
                    "fix": "Demo fix",
                    "source": "",
                    "status": "open",
                    "isDemo": True,
                    "createdAt": "2026-12-01",
                    "nextReviewAt": "2026-12-01",
                    "resolvedAt": "",
                    "resolutionNote": "",
                },
            ]
            state_path.write_text(json.dumps(state, ensure_ascii=False, indent=2), encoding="utf-8")

            # Trigger markdown sync via upsert-topic
            r_up = run_cli(
                TRACKER_SCRIPT,
                ["upsert-topic", "demo-iso", "--module", "Core", "--topic", "Real Topic", "--level", "2", "--today", "2026-12-02"],
                env=env,
            )
            self.assertEqual(r_up.returncode, 0, r_up.stderr)

            mistakes_md = (Path(td) / "demo-iso" / "02-mistakes.md").read_text(encoding="utf-8")
            plan_md = (Path(td) / "demo-iso" / "01-plan.md").read_text(encoding="utf-8")
            self.assertIn("REAL_MISTAKE_VISIBLE", mistakes_md)
            self.assertNotIn("DEMO_MISTAKE_MUST_HIDE", mistakes_md)
            self.assertNotIn("DEMO_MISTAKE_MUST_HIDE", plan_md)

            r_due = run_cli(TRACKER_SCRIPT, ["due", "--today", "2026-12-02", "--json"], env=env)
            due_data = json.loads(r_due.stdout)
            self.assertEqual(len(due_data["openMistakes"]), 1)
            self.assertEqual(due_data["openMistakes"][0]["id"], "M001")

            r_status = run_cli(TRACKER_SCRIPT, ["status", "demo-iso", "--today", "2026-12-02", "--json"], env=env)
            status_data = json.loads(r_status.stdout)
            self.assertEqual(len(status_data["openMistakes"]), 1)

            r_list = run_cli(TRACKER_SCRIPT, ["list", "--today", "2026-12-02", "--json"], env=env)
            list_data = json.loads(r_list.stdout)
            self.assertEqual(list_data["subjects"][0]["openMistakes"], 1)

            r_html = run_cli(TRACKER_SCRIPT, ["export-html", "demo-iso", "--today", "2026-12-02", "--json"], env=env)
            html_text = Path(json.loads(r_html.stdout)["output"]).read_text(encoding="utf-8")
            self.assertIn("REAL_MISTAKE_VISIBLE", html_text)
            self.assertNotIn("DEMO_MISTAKE_MUST_HIDE", html_text)


if __name__ == "__main__":
    unittest.main()
