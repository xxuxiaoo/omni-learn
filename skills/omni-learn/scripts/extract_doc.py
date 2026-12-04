#!/usr/bin/env python3
"""Zero-dependency local document, presentation, code, and directory extractor for Omni-Learn.

Supports:
- .docx (headings, paragraphs, tables via Python stdlib zipfile + xml)
- .pptx (numerically ordered slides + speaker notes via Python stdlib zipfile + xml)
- .md / .txt / .tex / source code files (full text or structural outline)
- .pdf (optional PyMuPDF / pypdf if installed; graceful fallback otherwise)
- Directories (filtered inventory + optional brief outlines of documents)
"""

from __future__ import annotations

import argparse
import ast
import json
import os
import re
import sys
import xml.etree.ElementTree as ET
import zipfile
from pathlib import Path
from typing import Any

SKIP_DIRS = {
    ".git",
    ".hg",
    ".svn",
    "node_modules",
    "__pycache__",
    ".venv",
    "venv",
    "env",
    "dist",
    "build",
    ".next",
    ".nuxt",
    ".pytest_cache",
    ".mypy_cache",
    ".ruff_cache",
    ".idea",
    ".vscode",
    "target",
    "bin",
    "obj",
}

TEXT_EXTENSIONS = {
    ".md",
    ".markdown",
    ".txt",
    ".rst",
    ".tex",
    ".csv",
    ".tsv",
    ".json",
    ".yaml",
    ".yml",
    ".toml",
    ".ini",
    ".cfg",
    ".xml",
    ".html",
    ".htm",
    ".css",
    ".scss",
    ".sql",
    ".py",
    ".js",
    ".mjs",
    ".cjs",
    ".ts",
    ".tsx",
    ".jsx",
    ".java",
    ".kt",
    ".go",
    ".rs",
    ".c",
    ".h",
    ".cpp",
    ".cc",
    ".cxx",
    ".hpp",
    ".cs",
    ".php",
    ".rb",
    ".sh",
    ".bash",
    ".zsh",
    ".ps1",
    ".bat",
    ".cmd",
    ".r",
    ".m",
    ".lua",
    ".vue",
    ".svelte",
}

CODE_EXTENSIONS = {
    ".py",
    ".js",
    ".mjs",
    ".cjs",
    ".ts",
    ".tsx",
    ".jsx",
    ".java",
    ".kt",
    ".go",
    ".rs",
    ".c",
    ".h",
    ".cpp",
    ".cc",
    ".cxx",
    ".hpp",
    ".cs",
    ".php",
    ".rb",
    ".sh",
    ".ps1",
    ".sql",
}

DOC_EXTENSIONS = {".docx", ".pptx", ".pdf", ".doc", ".ppt", ".md", ".markdown", ".tex"}

W_NS = "http://schemas.openxmlformats.org/wordprocessingml/2006/main"
A_NS = "http://schemas.openxmlformats.org/drawingml/2006/main"
P_NS = "http://schemas.openxmlformats.org/presentationml/2006/main"
REL_NS = "http://schemas.openxmlformats.org/package/2006/relationships"

HEADING_STYLE_RE = re.compile(r"^(?:heading|标题|title|subtitle)\s*(\d*)$", re.IGNORECASE)
CJK_HEADING_RE = re.compile(
    r"^(?:第[一二三四五六七八九十百零0-9]+[章节篇部讲]|[0-9]+(?:\.[0-9]+){0,3}[\s、.）)])"
)


def configure_stdio() -> None:
    for stream in (sys.stdout, sys.stderr):
        if hasattr(stream, "reconfigure"):
            try:
                stream.reconfigure(encoding="utf-8", errors="replace")
            except Exception:
                pass


def local_name(tag: str) -> str:
    return tag.rsplit("}", 1)[-1] if "}" in tag else tag


def human_size(num_bytes: int) -> str:
    size = float(num_bytes)
    for unit in ("B", "KB", "MB", "GB"):
        if size < 1024.0 or unit == "GB":
            return f"{int(size)} B" if unit == "B" else f"{size:.1f} {unit}"
        size /= 1024.0
    return f"{num_bytes} B"


def read_text_safely(path: Path) -> str:
    raw = path.read_bytes()
    for encoding in ("utf-8-sig", "utf-8", "gb18030", "latin-1"):
        try:
            return raw.decode(encoding)
        except UnicodeDecodeError:
            continue
    return raw.decode("utf-8", errors="replace")


def truncate_text(text: str, max_chars: int) -> tuple[str, bool, int]:
    total = len(text)
    if max_chars <= 0 or total <= max_chars:
        return text, False, total
    omitted = total - max_chars
    clipped = text[:max_chars].rstrip()
    notice = f"\n\n... [truncated: showing {max_chars} of {total} chars, {omitted} chars omitted; use --max-chars to inspect more]"
    return clipped + notice, True, total


def _docx_paragraph_text(p_elem: ET.Element) -> str:
    parts: list[str] = []
    for node in p_elem.iter():
        name = local_name(node.tag)
        if name == "t" and node.text:
            parts.append(node.text)
        elif name == "tab":
            parts.append("\t")
        elif name in ("br", "cr"):
            parts.append("\n")
    return "".join(parts).strip()


def _docx_heading_level(p_elem: ET.Element) -> int | None:
    ppr = p_elem.find(f"{{{W_NS}}}pPr")
    if ppr is None:
        return None
    pstyle = ppr.find(f"{{{W_NS}}}pStyle")
    if pstyle is not None:
        val = pstyle.attrib.get(f"{{{W_NS}}}val", "") or pstyle.attrib.get("val", "")
        match = HEADING_STYLE_RE.match(val.strip())
        if match:
            digits = match.group(1)
            if digits.isdigit():
                return max(1, min(6, int(digits)))
            return 1
        # Numeric heading styles in localized Word templates (e.g., "1", "2", "3", "Heading1", "标题 1")
        m_num = re.match(r"^(?:heading|标题)\D*(\d+)$", val.strip(), re.IGNORECASE)
        if m_num:
            return max(1, min(6, int(m_num.group(1))))
        if val.strip() in {"1", "2", "3", "4", "5", "6"}:
            return int(val.strip())
    # Skip Table-of-Contents styles even if they carry outlineLvl
    if pstyle is not None:
        raw_val = (pstyle.attrib.get(f"{{{W_NS}}}val", "") or pstyle.attrib.get("val", "")).strip().lower()
        if raw_val.startswith("toc"):
            return None
    outline = ppr.find(f"{{{W_NS}}}outlineLvl")
    if outline is not None:
        val = outline.attrib.get(f"{{{W_NS}}}val", "") or outline.attrib.get("val", "")
        if val.isdigit():
            lvl = int(val)
            if 0 <= lvl <= 5:
                return lvl + 1
    return None


def _docx_table_lines(tbl_elem: ET.Element) -> list[str]:
    rows: list[list[str]] = []
    for tr in tbl_elem.findall(f"{{{W_NS}}}tr"):
        row_cells: list[str] = []
        for tc in tr.findall(f"{{{W_NS}}}tc"):
            cell_paras = [
                _docx_paragraph_text(p)
                for p in tc.findall(f"{{{W_NS}}}p")
            ]
            cell_text = " / ".join(p for p in cell_paras if p).replace("|", "\\|").replace("\n", " ")
            row_cells.append(cell_text)
        if any(row_cells):
            rows.append(row_cells)
    if not rows:
        return []
    width = max(len(r) for r in rows)
    normalized = [r + [""] * (width - len(r)) for r in rows]
    lines = ["| " + " | ".join(normalized[0]) + " |"]
    lines.append("| " + " | ".join(["---"] * width) + " |")
    for row in normalized[1:]:
        lines.append("| " + " | ".join(row) + " |")
    return lines


def extract_docx(path: Path, outline_only: bool, max_chars: int) -> dict[str, Any]:
    headings: list[dict[str, Any]] = []
    blocks: list[str] = []
    para_count = 0
    table_count = 0
    fallback_candidates: list[str] = []

    try:
        with zipfile.ZipFile(path, "r") as zf:
            if "word/document.xml" not in zf.namelist():
                return {
                    "path": str(path),
                    "kind": "docx",
                    "warning": "Archive is missing word/document.xml.",
                    "content": "",
                }
            root = ET.fromstring(zf.read("word/document.xml"))
    except (zipfile.BadZipFile, ET.ParseError, OSError) as exc:
        return {
            "path": str(path),
            "kind": "docx",
            "warning": f"Failed to parse .docx archive: {exc}",
            "content": "",
        }

    body = root.find(f"{{{W_NS}}}body")
    if body is None:
        body = root

    for child in list(body):
        cname = local_name(child.tag)
        if cname == "p":
            text = _docx_paragraph_text(child)
            if not text:
                continue
            para_count += 1
            level = _docx_heading_level(child)
            if level is not None:
                headings.append({"level": level, "text": text})
                blocks.append(f"{'#' * level} {text}")
            else:
                blocks.append(text)
                if len(text) <= 90 and CJK_HEADING_RE.match(text):
                    fallback_candidates.append(text)
        elif cname == "tbl":
            tbl_lines = _docx_table_lines(child)
            if tbl_lines:
                table_count += 1
                blocks.append("\n".join(tbl_lines))

    if outline_only:
        outline_lines = [f"# DOCX Outline: {path.name}", f"Paragraphs: {para_count} | Tables: {table_count}", ""]
        if headings:
            for item in headings:
                indent = "  " * (item["level"] - 1)
                outline_lines.append(f"{indent}- [H{item['level']}] {item['text']}")
        elif fallback_candidates:
            outline_lines.append("(No Word heading styles detected; inferred section lines:)")
            for line in fallback_candidates[:60]:
                outline_lines.append(f"- {line}")
        else:
            outline_lines.append("(No explicit headings detected; opening paragraphs:)")
            for line in blocks[:15]:
                preview = line.splitlines()[0][:140]
                outline_lines.append(f"- {preview}")
        raw_content = "\n".join(outline_lines)
    else:
        header = f"# DOCX Content: {path.name}\nParagraphs: {para_count} | Tables: {table_count}\n\n"
        raw_content = header + "\n\n".join(blocks)

    content, truncated, total_chars = truncate_text(raw_content, max_chars)
    return {
        "path": str(path),
        "kind": "docx",
        "paragraphs": para_count,
        "tables": table_count,
        "headings": headings,
        "truncated": truncated,
        "totalChars": total_chars,
        "content": content,
    }


def _slide_sort_key(member_name: str) -> tuple[int, str]:
    match = re.search(r"slide(\d+)\.xml$", member_name, re.IGNORECASE)
    return (int(match.group(1)) if match else 10**9, member_name)


def _extract_drawingml_paragraphs(root: ET.Element) -> list[str]:
    lines: list[str] = []
    for p in root.iter(f"{{{A_NS}}}p"):
        runs = [t.text for t in p.iter(f"{{{A_NS}}}t") if t.text]
        joined = "".join(runs).strip()
        if joined:
            lines.append(joined)
    return lines


def _extract_pptx_slide_title_and_body(root: ET.Element) -> tuple[str, list[str]]:
    title = ""
    body_lines: list[str] = []
    for sp in root.iter(f"{{{P_NS}}}sp"):
        ph = sp.find(f".//{{{P_NS}}}ph")
        ph_type = ph.attrib.get("type", "") if ph is not None else ""
        sp_lines = _extract_drawingml_paragraphs(sp)
        if not sp_lines:
            continue
        if not title and ph_type in ("title", "ctrTitle"):
            title = " ".join(sp_lines)
        elif ph_type in ("sldNum", "ftr", "dt"):
            continue
        else:
            body_lines.extend(sp_lines)
    # Also capture table text inside graphicFrame
    for tbl in root.iter(f"{{{A_NS}}}tbl"):
        for tr in tbl.findall(f"{{{A_NS}}}tr"):
            cells: list[str] = []
            for tc in tr.findall(f"{{{A_NS}}}tc"):
                cell_text = " ".join(_extract_drawingml_paragraphs(tc)).replace("|", "\\|")
                cells.append(cell_text)
            if any(cells):
                body_lines.append("| " + " | ".join(cells) + " |")
    if not title and body_lines:
        title = body_lines[0][:100]
    return title, body_lines


def _resolve_pptx_notes_member(zf: zipfile.ZipFile, slide_member: str, slide_num: int) -> str | None:
    names = set(zf.namelist())
    rels_member = slide_member.replace("ppt/slides/", "ppt/slides/_rels/") + ".rels"
    if rels_member in names:
        try:
            rels_root = ET.fromstring(zf.read(rels_member))
            for rel in rels_root.findall(f"{{{REL_NS}}}Relationship"):
                rtype = rel.attrib.get("Type", "")
                target = rel.attrib.get("Target", "")
                if "notesSlide" in rtype and target:
                    normalized = os.path.normpath(os.path.join("ppt/slides", target)).replace("\\", "/")
                    if normalized in names:
                        return normalized
        except ET.ParseError:
            pass
    fallback = f"ppt/notesSlides/notesSlide{slide_num}.xml"
    return fallback if fallback in names else None


def extract_pptx(path: Path, outline_only: bool, max_chars: int) -> dict[str, Any]:
    slides_data: list[dict[str, Any]] = []
    try:
        with zipfile.ZipFile(path, "r") as zf:
            slide_members = sorted(
                [m for m in zf.namelist() if re.match(r"^ppt/slides/slide\d+\.xml$", m)],
                key=_slide_sort_key,
            )
            if not slide_members:
                return {
                    "path": str(path),
                    "kind": "pptx",
                    "warning": "Archive contains no ppt/slides/slideN.xml entries.",
                    "content": "",
                }
            for idx, member in enumerate(slide_members, start=1):
                m_num = re.search(r"slide(\d+)\.xml$", member)
                slide_num = int(m_num.group(1)) if m_num else idx
                root = ET.fromstring(zf.read(member))
                title, body_lines = _extract_pptx_slide_title_and_body(root)
                notes_lines: list[str] = []
                notes_member = _resolve_pptx_notes_member(zf, member, slide_num)
                if notes_member:
                    try:
                        notes_root = ET.fromstring(zf.read(notes_member))
                        notes_lines = [
                            ln for ln in _extract_drawingml_paragraphs(notes_root)
                            if ln != str(slide_num)
                        ]
                    except ET.ParseError:
                        notes_lines = []
                slides_data.append(
                    {
                        "index": idx,
                        "slideNumber": slide_num,
                        "title": title or f"(Untitled Slide {idx})",
                        "lines": body_lines,
                        "notes": notes_lines,
                    }
                )
    except (zipfile.BadZipFile, ET.ParseError, OSError) as exc:
        return {
            "path": str(path),
            "kind": "pptx",
            "warning": f"Failed to parse .pptx archive: {exc}",
            "content": "",
        }

    if outline_only:
        out_lines = [f"# PPTX Outline: {path.name}", f"Slides: {len(slides_data)}", ""]
        for s in slides_data:
            note_tag = f" [notes: {len(s['notes'])} lines]" if s["notes"] else ""
            out_lines.append(f"- Slide {s['index']}: {s['title']}{note_tag}")
        raw_content = "\n".join(out_lines)
    else:
        out_lines = [f"# PPTX Content: {path.name}", f"Slides: {len(slides_data)}", ""]
        for s in slides_data:
            out_lines.append(f"## Slide {s['index']}: {s['title']}")
            for ln in s["lines"]:
                if ln == s["title"]:
                    continue
                out_lines.append(f"- {ln}")
            if s["notes"]:
                out_lines.append("**Speaker Notes:** " + " ".join(s["notes"]))
            out_lines.append("")
        raw_content = "\n".join(out_lines)

    content, truncated, total_chars = truncate_text(raw_content, max_chars)
    return {
        "path": str(path),
        "kind": "pptx",
        "slideCount": len(slides_data),
        "slides": [{"index": s["index"], "title": s["title"], "hasNotes": bool(s["notes"])} for s in slides_data],
        "truncated": truncated,
        "totalChars": total_chars,
        "content": content,
    }


def extract_pdf(path: Path, outline_only: bool, max_chars: int) -> dict[str, Any]:
    # Optional backend 1: PyMuPDF (fitz)
    try:
        import fitz  # type: ignore

        doc = fitz.open(str(path))
        try:
            page_count = len(doc)
            toc = doc.get_toc()
            if outline_only:
                lines = [f"# PDF Outline: {path.name}", f"Pages: {page_count} (backend: PyMuPDF)", ""]
                if toc:
                    for level, title, page in toc[:200]:
                        indent = "  " * max(0, level - 1)
                        lines.append(f"{indent}- [p.{page}] {title}")
                else:
                    lines.append("(No embedded PDF bookmarks; first non-empty line per page:)")
                    for i in range(min(page_count, 40)):
                        text = doc[i].get_text("text").strip()
                        first = next((ln.strip() for ln in text.splitlines() if ln.strip()), "(empty)")
                        lines.append(f"- [p.{i + 1}] {first[:140]}")
                raw_content = "\n".join(lines)
            else:
                parts = [f"# PDF Content: {path.name}", f"Pages: {page_count} (backend: PyMuPDF)", ""]
                for i in range(page_count):
                    page_text = doc[i].get_text("text").strip()
                    if page_text:
                        parts.append(f"## Page {i + 1}\n{page_text}")
                raw_content = "\n\n".join(parts)
            content, truncated, total_chars = truncate_text(raw_content, max_chars)
            return {
                "path": str(path),
                "kind": "pdf",
                "backend": "pymupdf",
                "pageCount": page_count,
                "truncated": truncated,
                "totalChars": total_chars,
                "content": content,
            }
        finally:
            doc.close()
    except ImportError:
        pass
    except Exception as exc:
        return {
            "path": str(path),
            "kind": "pdf",
            "warning": f"PyMuPDF failed to read PDF: {exc}",
            "content": "",
        }

    # Optional backend 2: pypdf
    try:
        import pypdf  # type: ignore

        reader = pypdf.PdfReader(str(path))
        page_count = len(reader.pages)
        parts = [f"# PDF {'Outline' if outline_only else 'Content'}: {path.name}", f"Pages: {page_count} (backend: pypdf)", ""]
        limit = min(page_count, 40) if outline_only else page_count
        for i in range(limit):
            txt = (reader.pages[i].extract_text() or "").strip()
            if outline_only:
                first = next((ln.strip() for ln in txt.splitlines() if ln.strip()), "(empty)")
                parts.append(f"- [p.{i + 1}] {first[:140]}")
            elif txt:
                parts.append(f"## Page {i + 1}\n{txt}")
        raw_content = "\n".join(parts) if outline_only else "\n\n".join(parts)
        content, truncated, total_chars = truncate_text(raw_content, max_chars)
        return {
            "path": str(path),
            "kind": "pdf",
            "backend": "pypdf",
            "pageCount": page_count,
            "truncated": truncated,
            "totalChars": total_chars,
            "content": content,
        }
    except ImportError:
        msg = (
            f"# PDF Notice: {path.name}\n"
            "No optional PDF library ('pymupdf' or 'pypdf') is installed in this Python environment.\n"
            "Install one with `pip install pymupdf` or `pip install pypdf` to extract text from PDFs."
        )
        return {
            "path": str(path),
            "kind": "pdf",
            "warning": "Optional PDF library (pymupdf/pypdf) not installed.",
            "content": msg,
        }
    except Exception as exc:
        return {
            "path": str(path),
            "kind": "pdf",
            "warning": f"pypdf failed to read PDF: {exc}",
            "content": "",
        }


def _extract_python_symbols(text: str) -> list[str]:
    symbols: list[str] = []
    try:
        tree = ast.parse(text)
        for node in tree.body:
            if isinstance(node, ast.ClassDef):
                symbols.append(f"L{node.lineno}: class {node.name}")
                for item in node.body:
                    if isinstance(item, (ast.FunctionDef, ast.AsyncFunctionDef)):
                        symbols.append(f"  L{item.lineno}: def {item.name}()")
            elif isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
                prefix = "async def" if isinstance(node, ast.AsyncFunctionDef) else "def"
                symbols.append(f"L{node.lineno}: {prefix} {node.name}()")
        return symbols
    except SyntaxError:
        return []


GENERIC_SYMBOL_PATTERNS = [
    re.compile(r"^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s+([A-Za-z_]\w*)"),
    re.compile(r"^\s*(?:export\s+)?(?:abstract\s+)?(?:class|interface|type|enum|struct|trait)\s+([A-Za-z_]\w*)"),
    re.compile(r"^\s*(?:export\s+)?(?:const|let|var)\s+([A-Za-z_]\w*)\s*=\s*(?:async\s*)?\([^)]*\)\s*=>"),
    re.compile(r"^\s*func\s+(?:\([^)]*\)\s*)?([A-Za-z_]\w*)\s*\("),
    re.compile(r"^\s*(?:pub\s+)?(?:async\s+)?fn\s+([A-Za-z_]\w*)"),
    re.compile(r"^\s*(?:public|private|protected|static|\s)*[\w<>\[\]]+\s+([A-Za-z_]\w*)\s*\([^;]*\)\s*\{?\s*$"),
    re.compile(r"^\s*def\s+([A-Za-z_]\w*)\s*\("),
]


def extract_text_or_code(path: Path, outline_only: bool, max_chars: int) -> dict[str, Any]:
    text = read_text_safely(path)
    lines = text.splitlines()
    ext = path.suffix.lower()

    if outline_only:
        out_lines = [f"# File Outline: {path.name}", f"Lines: {len(lines)} | Size: {human_size(path.stat().st_size)}", ""]
        if ext in (".md", ".markdown"):
            headings = [f"L{idx}: {ln.strip()}" for idx, ln in enumerate(lines, start=1) if re.match(r"^#{1,6}\s+", ln)]
            if headings:
                out_lines.extend(headings[:150])
            else:
                out_lines.extend(lines[:20])
        elif ext == ".tex":
            sec_re = re.compile(r"\\(chapter|section|subsection|subsubsection|title)\*?\{([^}]*)\}")
            found = []
            for idx, ln in enumerate(lines, start=1):
                m = sec_re.search(ln)
                if m:
                    found.append(f"L{idx}: \\{m.group(1)}{{{m.group(2)}}}")
            out_lines.extend(found[:150] if found else lines[:20])
        elif ext == ".py":
            syms = _extract_python_symbols(text)
            if syms:
                out_lines.extend(syms[:200])
            else:
                out_lines.extend(lines[:25])
        elif ext in CODE_EXTENSIONS:
            syms: list[str] = []
            for idx, ln in enumerate(lines, start=1):
                for pat in GENERIC_SYMBOL_PATTERNS:
                    if pat.match(ln):
                        syms.append(f"L{idx}: {ln.strip()[:120]}")
                        break
            out_lines.extend(syms[:200] if syms else lines[:25])
        else:
            out_lines.extend(lines[:30])
        raw_content = "\n".join(out_lines)
    else:
        header = f"# File Content: {path.name}\nLines: {len(lines)} | Size: {human_size(path.stat().st_size)}\n\n"
        raw_content = header + text

    content, truncated, total_chars = truncate_text(raw_content, max_chars)
    return {
        "path": str(path),
        "kind": "code" if ext in CODE_EXTENSIONS else "text",
        "lines": len(lines),
        "truncated": truncated,
        "totalChars": total_chars,
        "content": content,
    }


def extract_directory(path: Path, outline_only: bool, max_chars: int, max_files: int) -> dict[str, Any]:
    files: list[dict[str, Any]] = []
    ext_counts: dict[str, int] = {}
    skipped_overflow = 0

    for root, dirs, filenames in os.walk(path):
        dirs[:] = sorted(d for d in dirs if d not in SKIP_DIRS and not d.startswith("."))
        for fname in sorted(filenames):
            if fname.startswith("~$"):  # Office lock/temp files
                continue
            fpath = Path(root) / fname
            rel = fpath.relative_to(path).as_posix()
            ext = fpath.suffix.lower() or "(no-ext)"
            ext_counts[ext] = ext_counts.get(ext, 0) + 1
            if len(files) >= max_files:
                skipped_overflow += 1
                continue
            try:
                size = fpath.stat().st_size
            except OSError:
                size = 0
            files.append({"rel": rel, "ext": ext, "size": size, "abs": fpath})

    summary_exts = ", ".join(f"{k}:{v}" for k, v in sorted(ext_counts.items(), key=lambda kv: (-kv[1], kv[0]))[:12])
    out_lines = [
        f"# Directory Inventory: {path.name}",
        f"Path: {path}",
        f"Files indexed: {len(files)}" + (f" (+{skipped_overflow} omitted by --max-files)" if skipped_overflow else ""),
        f"Extensions: {summary_exts or '(empty)'}",
        "",
    ]

    # Put key document outlines ahead of full file list so large asset/backup folders never crowd out document structure
    doc_candidates = sorted(
        [f for f in files if f["ext"] in {".docx", ".pptx", ".md", ".pdf"}],
        key=lambda f: (f["rel"].count("/"), f["rel"]),
    )[:10]
    if doc_candidates:
        out_lines.append("## Document Outlines (Preview)")
        per_doc_budget = max(1200, (max_chars // max(len(doc_candidates) + 1, 2)) if max_chars > 0 else 4000)
        for doc_item in doc_candidates:
            sub = extract_file(doc_item["abs"], outline_only=True, max_chars=per_doc_budget)
            out_lines.append(f"\n### {doc_item['rel']}")
            if sub.get("warning"):
                out_lines.append(f"> Warning: {sub['warning']}")
            if sub.get("content"):
                sub_lines = sub["content"].splitlines()
                if sub_lines and sub_lines[0].startswith("# "):
                    sub_lines = sub_lines[1:]
                out_lines.extend(sub_lines[:45])
        out_lines.append("")

    out_lines.append("## Files")
    for item in files:
        out_lines.append(f"- `{item['rel']}` ({human_size(item['size'])})")

    raw_content = "\n".join(out_lines)
    content, truncated, total_chars = truncate_text(raw_content, max_chars)
    return {
        "path": str(path),
        "kind": "directory",
        "fileCount": len(files),
        "omittedFiles": skipped_overflow,
        "extensions": ext_counts,
        "files": [{"rel": f["rel"], "ext": f["ext"], "size": f["size"]} for f in files],
        "truncated": truncated,
        "totalChars": total_chars,
        "content": content,
    }


def extract_file(path: Path, outline_only: bool, max_chars: int) -> dict[str, Any]:
    ext = path.suffix.lower()
    if ext == ".docx":
        return extract_docx(path, outline_only=outline_only, max_chars=max_chars)
    if ext == ".pptx":
        return extract_pptx(path, outline_only=outline_only, max_chars=max_chars)
    if ext == ".pdf":
        return extract_pdf(path, outline_only=outline_only, max_chars=max_chars)
    if ext in (".doc", ".ppt"):
        msg = (
            f"# Legacy Binary Office File: {path.name}\n"
            f"The `{ext}` format is a legacy binary format not natively parsable via stdlib XML.\n"
            "Save/convert it to `.docx` / `.pptx` / `.pdf` for full structured extraction."
        )
        return {
            "path": str(path),
            "kind": f"legacy-{ext.lstrip('.')}",
            "warning": f"Legacy binary {ext} format requires conversion to {ext}x or .pdf.",
            "content": msg,
        }
    if ext in TEXT_EXTENSIONS:
        return extract_text_or_code(path, outline_only=outline_only, max_chars=max_chars)

    # Try safe heuristic detection for unknown extension text files
    try:
        sample = path.read_bytes()[:2048]
        if b"\x00" not in sample:
            return extract_text_or_code(path, outline_only=outline_only, max_chars=max_chars)
    except OSError as exc:
        return {
            "path": str(path),
            "kind": "error",
            "warning": f"Cannot read file: {exc}",
            "content": "",
        }

    size = path.stat().st_size if path.exists() else 0
    return {
        "path": str(path),
        "kind": "binary",
        "size": size,
        "warning": f"Unsupported binary file ({ext or 'no extension'}, {human_size(size)}).",
        "content": f"# Binary File: {path.name}\nType: {ext or 'unknown'} | Size: {human_size(size)} (skipped binary content)",
    }


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description="Extract outlines or bounded text from .docx, .pptx, .pdf, markdown, source code, or directories."
    )
    parser.add_argument("target", help="Path to a local file or directory.")
    parser.add_argument(
        "--outline-only",
        action="store_true",
        help="Return headings, slide titles, code symbols, or directory inventory instead of full content.",
    )
    parser.add_argument(
        "--max-chars",
        type=int,
        default=24000,
        help="Maximum output characters (0 = unlimited; default: 24000).",
    )
    parser.add_argument(
        "--max-files",
        type=int,
        default=200,
        help="Maximum files listed when scanning a directory (default: 200).",
    )
    parser.add_argument(
        "--json",
        action="store_true",
        dest="as_json",
        help="Emit structured JSON output.",
    )
    return parser


def main(argv: list[str] | None = None) -> int:
    configure_stdio()
    parser = build_parser()
    args = parser.parse_args(argv)
    target = Path(args.target).expanduser().resolve()
    if not target.exists():
        err = {"error": f"Path not found: {target}"}
        if args.as_json:
            print(json.dumps(err, ensure_ascii=False, indent=2))
        else:
            print(err["error"], file=sys.stderr)
        return 1

    if target.is_dir():
        result = extract_directory(
            target,
            outline_only=args.outline_only,
            max_chars=args.max_chars,
            max_files=args.max_files,
        )
    else:
        result = extract_file(
            target,
            outline_only=args.outline_only,
            max_chars=args.max_chars,
        )

    if args.as_json:
        print(json.dumps(result, ensure_ascii=False, indent=2))
    else:
        print(result.get("content", ""))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
