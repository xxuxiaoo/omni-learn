#!/usr/bin/env python3
"""Zero-dependency study progress, 0-5 mastery map, mistake notebook, and spaced-repetition tracker for Omni-Learn.

Maintains per-subject state inside `<OMNI_LEARN_HOME>/<slug>/`:
- state.json               (structured source of truth, written atomically)
- 00-map.md                (human-readable knowledge map & 0-5 mastery overview)
- 01-plan.md               (study goal, module progress, due & upcoming review queue)
- 02-mistakes.md           (open & resolved mistake / defense anti-trap notebook)
- <slug>-study-pack.html   (optional standalone print-ready HTML study pack)
"""

from __future__ import annotations

import argparse
import datetime as dt
import html
import json
import os
import re
import sys
import tempfile
from pathlib import Path
from typing import Any

DEFAULT_HOME = Path("~/.omni-learn")
SLUG_RE = re.compile(r"^[a-z0-9][a-z0-9._-]{0,63}$")
DATE_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")

VALID_MODES = ("theory", "tech", "defense", "plan", "general")
VALID_MISTAKE_KINDS = ("concept", "boundary", "derivation", "practice", "defense")

MASTERY_LABELS = {
    0: "未学",
    1: "初识",
    2: "听懂",
    3: "能复述",
    4: "能实战/抗追问",
    5: "融会迁移",
}

MISTAKE_KIND_LABELS = {
    "concept": "概念混淆",
    "boundary": "边界遗漏",
    "derivation": "推导断层",
    "practice": "实操踩坑",
    "defense": "答辩卡壳",
}

BASE_INTERVAL_DAYS = {
    0: 0,
    1: 1,
    2: 1,
    3: 3,
    4: 7,
    5: 14,
}


def configure_stdio() -> None:
    for stream in (sys.stdout, sys.stderr):
        if hasattr(stream, "reconfigure"):
            try:
                stream.reconfigure(encoding="utf-8", errors="replace")
            except Exception:
                pass


def resolve_home(cli_home: str | None = None) -> Path:
    if cli_home:
        return Path(cli_home).expanduser().resolve()
    env_home = os.environ.get("OMNI_LEARN_HOME", "").strip()
    if env_home:
        return Path(env_home).expanduser().resolve()
    return DEFAULT_HOME.expanduser().resolve()


def validate_slug(slug: str) -> str:
    if not slug or not SLUG_RE.match(slug) or ".." in slug:
        raise ValueError(
            f"Invalid slug '{slug}'. Use 1-64 lowercase ASCII letters, digits, '.', '_' or '-', starting with alphanumeric."
        )
    return slug


def parse_date(date_str: str | None) -> dt.date:
    if not date_str:
        return dt.date.today()
    if not DATE_RE.match(date_str):
        raise ValueError(f"Invalid date '{date_str}'. Expected YYYY-MM-DD.")
    return dt.date.fromisoformat(date_str)


def subject_dir(home: Path, slug: str) -> Path:
    validate_slug(slug)
    home_resolved = home.resolve()
    target = (home_resolved / slug).resolve()
    try:
        target.relative_to(home_resolved)
    except ValueError as exc:
        raise ValueError(f"Slug '{slug}' escapes home directory.") from exc
    return target


def atomic_write_text(path: Path, text: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(prefix=f".{path.name}.", suffix=".tmp", dir=str(path.parent))
    tmp_path = Path(tmp_name)
    try:
        with os.fdopen(fd, "w", encoding="utf-8", newline="\n") as handle:
            handle.write(text)
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(tmp_path, path)
    except Exception:
        try:
            tmp_path.unlink(missing_ok=True)
        except OSError:
            pass
        raise


def load_state(home: Path, slug: str) -> tuple[Path, dict[str, Any]]:
    sdir = subject_dir(home, slug)
    state_path = sdir / "state.json"
    if not state_path.exists():
        raise FileNotFoundError(f"Subject '{slug}' not found at {state_path}. Run `init {slug}` first.")
    data = json.loads(state_path.read_text(encoding="utf-8"))
    return sdir, data


def compute_next_review(level: int, today: dt.date, prev_level: int | None, review_count: int) -> str:
    days = BASE_INTERVAL_DAYS[level]
    if level == 5 and prev_level == 5 and review_count >= 2:
        days = 30
    return (today + dt.timedelta(days=days)).isoformat()


def _md_escape_cell(value: str) -> str:
    return (value or "").replace("|", "\\|").replace("\r", " ").replace("\n", " ").strip()


def render_map_md(state: dict[str, Any]) -> str:
    topics = state.get("topics", [])
    avg = (sum(t.get("level", 0) for t in topics) / len(topics)) if topics else 0.0
    lines = [
        f"# 知识地图：{state.get('title', state['slug'])}",
        "",
        f"- **科目代号**：`{state['slug']}` | **模式**：`{state.get('mode', 'general')}`",
        f"- **学习目标**：{state.get('goal') or '（未填写）'}",
        f"- **知识点数**：{len(topics)} | **平均掌握度**：{avg:.2f} / 5.00 | **最近更新**：{state.get('updatedAt', '')}",
        "",
    ]
    if state.get("sources"):
        lines.append("## 参考资料源")
        for src in state["sources"]:
            lines.append(f"- `{src}`")
        lines.append("")

    if not topics:
        lines.append("> 尚未登记知识点。使用 `upsert-topic` 添加第一个知识点。")
        return "\n".join(lines) + "\n"

    by_module: dict[str, list[dict[str, Any]]] = {}
    for t in topics:
        mod = t.get("module") or "通用模块"
        by_module.setdefault(mod, []).append(t)

    for mod, items in by_module.items():
        lines.append(f"## {mod}")
        lines.append("")
        lines.append("| 知识点 | 掌握度 | 复习次数 | 上次复习 | 下次复习 | 关键要点 | 细节卡片 |")
        lines.append("| --- | --- | --- | --- | --- | --- | --- |")
        for t in items:
            lvl = int(t.get("level", 0))
            label = MASTERY_LABELS.get(lvl, str(lvl))
            note_rel = t.get("noteFile") or ""
            note_cell = f"[查看](./{note_rel})" if note_rel else "-"
            lines.append(
                f"| {_md_escape_cell(t.get('topic', ''))} "
                f"| `{lvl}/5` {label} "
                f"| {t.get('reviewCount', 0)} "
                f"| {t.get('lastReviewedAt') or '-'} "
                f"| {t.get('nextReviewAt') or '-'} "
                f"| {_md_escape_cell(t.get('notes', ''))} "
                f"| {note_cell} |"
            )
        lines.append("")

    return "\n".join(lines)


def render_plan_md(state: dict[str, Any], today: dt.date) -> str:
    today_iso = today.isoformat()
    topics = state.get("topics", [])
    mistakes = state.get("mistakes", [])
    due_topics = [
        t for t in topics
        if int(t.get("level", 0)) == 0 or (t.get("nextReviewAt") and t["nextReviewAt"] <= today_iso)
    ]
    upcoming_topics = sorted(
        [t for t in topics if t not in due_topics and t.get("nextReviewAt")],
        key=lambda t: t["nextReviewAt"],
    )
    open_mistakes = [m for m in mistakes if m.get("status") != "resolved" and not m.get("isDemo")]

    lines = [
        f"# 学习计划与复习队列：{state.get('title', state['slug'])}",
        "",
        f"- **目标**：{state.get('goal') or '（未填写）'}",
        f"- **目标截止日**：{state.get('deadline') or '（未设置）'}",
        f"- **快照基准日**：{today_iso}",
        "",
        "## 今日优先队列（到期复习 + 未学）",
        "",
    ]
    if due_topics:
        for t in sorted(due_topics, key=lambda x: (x.get("level", 0), x.get("nextReviewAt") or "")):
            lvl = int(t.get("level", 0))
            lines.append(
                f"- [ ] **[{t.get('module') or '通用模块'}] {t['topic']}** — "
                f"当前 `{lvl}/5`（{MASTERY_LABELS.get(lvl, '')}），计划复习日 `{t.get('nextReviewAt') or today_iso}`"
            )
    else:
        lines.append("- 今日暂无到期知识点，可推进新模块或抽查开放错题。")

    lines.append("")
    lines.append(f"## 未攻克卡点 / 防雷点（{len(open_mistakes)} 项）")
    lines.append("")
    if open_mistakes:
        for m in open_mistakes[:15]:
            kind_lbl = MISTAKE_KIND_LABELS.get(m.get("kind", "concept"), m.get("kind", ""))
            lines.append(f"- `{m['id']}` [{kind_lbl}] **{m['topic']}**：{m['gap']}")
    else:
        lines.append("- 当前无未解决错题。")

    lines.append("")
    lines.append("## 后续排期")
    lines.append("")
    if upcoming_topics:
        for t in upcoming_topics[:20]:
            lines.append(f"- `{t['nextReviewAt']}` — [{t.get('module') or '通用模块'}] {t['topic']} (`{t.get('level', 0)}/5`)")
    else:
        lines.append("- 暂无后续排期。")

    recent_logs = state.get("logs", [])[-10:]
    if recent_logs:
        lines.append("")
        lines.append("## 最近学习记录")
        lines.append("")
        for entry in reversed(recent_logs):
            lines.append(f"- `{entry.get('date', '')}` {entry.get('summary', '')}")

    return "\n".join(lines) + "\n"


def render_mistakes_md(state: dict[str, Any]) -> str:
    mistakes = [m for m in state.get("mistakes", []) if not m.get("isDemo")]
    open_items = [m for m in mistakes if m.get("status") != "resolved"]
    resolved_items = [m for m in mistakes if m.get("status") == "resolved"]

    lines = [
        f"# 错题与答辩防雷手册：{state.get('title', state['slug'])}",
        "",
        f"- **未解决**：{len(open_items)} | **已攻克**：{len(resolved_items)} | **总计**：{len(mistakes)}",
        "",
        "## 未解决卡点（优先抽查）",
        "",
    ]
    if open_items:
        for m in open_items:
            kind_lbl = MISTAKE_KIND_LABELS.get(m.get("kind", "concept"), m.get("kind", ""))
            lines.append(f"### {m['id']} · [{kind_lbl}] {m['topic']}")
            lines.append(f"- **登记日**：`{m.get('createdAt', '')}`" + (f" | **来源**：`{m['source']}`" if m.get("source") else ""))
            lines.append(f"- **卡壳/错因**：{m['gap']}")
            lines.append(f"- **精炼纠偏 / 30 秒标准表述**：{m['fix']}")
            lines.append("")
    else:
        lines.append("> 当前没有未解决的错题或答辩卡点。\n")

    lines.append("## 已攻克记录")
    lines.append("")
    if resolved_items:
        for m in resolved_items:
            kind_lbl = MISTAKE_KIND_LABELS.get(m.get("kind", "concept"), m.get("kind", ""))
            note = f"（复核备注：{m['resolutionNote']}）" if m.get("resolutionNote") else ""
            lines.append(
                f"- ~~`{m['id']}` [{kind_lbl}] **{m['topic']}**~~ — 攻克于 `{m.get('resolvedAt', '')}`{note}"
            )
    else:
        lines.append("- 暂无已攻克记录。")

    return "\n".join(lines) + "\n"


def save_and_render(sdir: Path, state: dict[str, Any], today: dt.date) -> None:
    state["updatedAt"] = today.isoformat()
    atomic_write_text(sdir / "state.json", json.dumps(state, ensure_ascii=False, indent=2) + "\n")
    atomic_write_text(sdir / "00-map.md", render_map_md(state))
    atomic_write_text(sdir / "01-plan.md", render_plan_md(state, today))
    atomic_write_text(sdir / "02-mistakes.md", render_mistakes_md(state))


def render_study_pack_html(state: dict[str, Any], today: dt.date) -> str:
    esc = html.escape
    title = esc(state.get("title") or state["slug"])
    slug = esc(state["slug"])
    goal = esc(state.get("goal") or "（未填写学习目标）")
    mode = esc(state.get("mode") or "general")
    deadline = esc(state.get("deadline") or "未设置")

    topics = state.get("topics", [])
    mistakes = state.get("mistakes", [])
    open_mistakes = [m for m in mistakes if m.get("status") != "resolved" and not m.get("isDemo")]
    resolved_mistakes = [m for m in mistakes if m.get("status") == "resolved" and not m.get("isDemo")]
    avg = (sum(int(t.get("level", 0)) for t in topics) / len(topics)) if topics else 0.0
    pct = int(round((avg / 5.0) * 100))

    by_module: dict[str, list[dict[str, Any]]] = {}
    for t in topics:
        by_module.setdefault(t.get("module") or "通用模块", []).append(t)

    module_sections: list[str] = []
    for mod, items in by_module.items():
        rows = []
        for t in items:
            lvl = int(t.get("level", 0))
            lbl = MASTERY_LABELS.get(lvl, str(lvl))
            rows.append(
                "<tr>"
                f"<td><strong>{esc(t.get('topic', ''))}</strong></td>"
                f"<td><span class=\"badge lvl-{lvl}\">{lvl}/5 {esc(lbl)}</span></td>"
                f"<td>{int(t.get('reviewCount', 0))}</td>"
                f"<td>{esc(t.get('nextReviewAt') or '-')}</td>"
                f"<td>{esc(t.get('notes') or '')}</td>"
                "</tr>"
            )
        module_sections.append(
            f"<section class=\"card\"><h3>{esc(mod)}</h3>"
            "<table><thead><tr><th>知识点</th><th>掌握度</th><th>复习次数</th><th>下次复习</th><th>核心要点</th></tr></thead>"
            f"<tbody>{''.join(rows)}</tbody></table></section>"
        )

    if not module_sections:
        module_sections.append("<section class=\"card\"><p class=\"muted\">暂无已登记知识点。</p></section>")

    mistake_cards: list[str] = []
    for m in open_mistakes:
        kind = m.get("kind", "concept")
        kind_lbl = MISTAKE_KIND_LABELS.get(kind, kind)
        mistake_cards.append(
            "<article class=\"mistake-card\">"
            f"<div class=\"m-head\"><span class=\"m-id\">{esc(m['id'])}</span>"
            f"<span class=\"m-kind\">{esc(kind_lbl)}</span>"
            f"<strong>{esc(m.get('topic', ''))}</strong></div>"
            f"<p class=\"m-gap\"><strong>卡壳/错因：</strong>{esc(m.get('gap', ''))}</p>"
            f"<p class=\"m-fix\"><strong>纠偏 / 标准表述：</strong>{esc(m.get('fix', ''))}</p>"
            "</article>"
        )
    if not mistake_cards:
        mistake_cards.append("<p class=\"muted\">当前无未解决错题或防雷点。</p>")

    resolved_html = ""
    if resolved_mistakes:
        items_li = "".join(
            f"<li><code>{esc(m['id'])}</code> [{esc(MISTAKE_KIND_LABELS.get(m.get('kind', ''), m.get('kind', '')))}] "
            f"{esc(m.get('topic', ''))} — 攻克于 {esc(m.get('resolvedAt', ''))}</li>"
            for m in resolved_mistakes
        )
        resolved_html = f"<details class=\"resolved\"><summary>已攻克记录（{len(resolved_mistakes)}）</summary><ul>{items_li}</ul></details>"

    return f"""<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>{title} — Omni-Learn 学习讲义与错题本</title>
<style>
  :root {{
    --bg: #f7f8fa; --paper: #ffffff; --ink: #1b2430; --muted: #5c6878;
    --line: #e2e8f0; --accent: #2563eb; --warn: #d97706; --ok: #15803d;
  }}
  * {{ box-sizing: border-box; }}
  body {{
    margin: 0; padding: 28px 20px; background: var(--bg); color: var(--ink);
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
    line-height: 1.6;
  }}
  main {{ max-width: 960px; margin: 0 auto; }}
  header {{
    background: var(--paper); border: 1px solid var(--line); border-radius: 14px;
    padding: 22px 24px; margin-bottom: 20px;
  }}
  .top-row {{ display: flex; justify-content: space-between; align-items: flex-start; gap: 16px; flex-wrap: wrap; }}
  h1 {{ margin: 0 0 6px; font-size: 24px; }}
  h2 {{ margin: 26px 0 12px; font-size: 18px; border-left: 4px solid var(--accent); padding-left: 10px; }}
  h3 {{ margin: 0 0 12px; font-size: 15px; color: var(--ink); }}
  .meta {{ color: var(--muted); font-size: 13px; margin: 4px 0; }}
  .print-btn {{
    border: 1px solid var(--line); background: var(--accent); color: #fff;
    padding: 8px 14px; border-radius: 8px; cursor: pointer; font-size: 13px; font-weight: 600;
  }}
  .stats {{ display: grid; grid-template-columns: repeat(auto-fit, minmax(160px, 1fr)); gap: 12px; margin-top: 16px; }}
  .stat {{ background: #f8fafc; border: 1px solid var(--line); border-radius: 10px; padding: 12px 14px; }}
  .stat .label {{ font-size: 12px; color: var(--muted); }}
  .stat .val {{ font-size: 20px; font-weight: 700; margin-top: 2px; }}
  .bar {{ height: 8px; background: #e2e8f0; border-radius: 999px; overflow: hidden; margin-top: 8px; }}
  .bar > span {{ display: block; height: 100%; background: var(--accent); width: {pct}%; }}
  .card {{
    background: var(--paper); border: 1px solid var(--line); border-radius: 12px;
    padding: 16px 18px; margin-bottom: 14px; page-break-inside: avoid;
  }}
  table {{ width: 100%; border-collapse: collapse; font-size: 13px; }}
  th, td {{ text-align: left; padding: 8px 10px; border-bottom: 1px solid var(--line); vertical-align: top; }}
  th {{ color: var(--muted); font-weight: 600; background: #f8fafc; }}
  .badge {{ display: inline-block; padding: 2px 8px; border-radius: 999px; font-size: 12px; font-weight: 600; white-space: nowrap; }}
  .lvl-0 {{ background: #f1f5f9; color: #475569; }}
  .lvl-1 {{ background: #fee2e2; color: #b91c1c; }}
  .lvl-2 {{ background: #ffedd5; color: #c2410c; }}
  .lvl-3 {{ background: #fef3c7; color: #a16207; }}
  .lvl-4 {{ background: #dcfce7; color: #15803d; }}
  .lvl-5 {{ background: #dbeafe; color: #1d4ed8; }}
  .mistake-card {{
    background: var(--paper); border: 1px solid var(--line); border-left: 4px solid var(--warn);
    border-radius: 10px; padding: 14px 16px; margin-bottom: 12px; page-break-inside: avoid;
  }}
  .m-head {{ display: flex; align-items: center; gap: 8px; flex-wrap: wrap; margin-bottom: 8px; }}
  .m-id {{ font-family: monospace; font-size: 12px; background: #f1f5f9; padding: 2px 6px; border-radius: 4px; }}
  .m-kind {{ font-size: 12px; background: #fef3c7; color: #92400e; padding: 2px 8px; border-radius: 999px; font-weight: 600; }}
  .m-gap, .m-fix {{ margin: 6px 0; font-size: 13.5px; }}
  .m-fix {{ color: #14532d; background: #f0fdf4; padding: 8px 10px; border-radius: 6px; }}
  .muted {{ color: var(--muted); font-size: 13.5px; }}
  .resolved {{ margin-top: 14px; font-size: 13px; color: var(--muted); }}
  @media print {{
    body {{ background: #fff; padding: 0; }}
    .print-btn {{ display: none; }}
    header, .card, .mistake-card {{ border-color: #cbd5e1; }}
  }}
</style>
</head>
<body>
<main>
  <header>
    <div class="top-row">
      <div>
        <h1>{title}</h1>
        <div class="meta">科目代号：<code>{slug}</code> · 模式：<code>{mode}</code> · 截止日：{deadline} · 导出日：{today.isoformat()}</div>
        <div class="meta">目标：{goal}</div>
      </div>
      <button class="print-btn" onclick="window.print()">打印 / 另存为 PDF</button>
    </div>
    <div class="stats">
      <div class="stat"><div class="label">知识点总数</div><div class="val">{len(topics)}</div></div>
      <div class="stat"><div class="label">平均掌握度</div><div class="val">{avg:.2f} / 5.0</div><div class="bar"><span></span></div></div>
      <div class="stat"><div class="label">未攻克错题 / 防雷点</div><div class="val">{len(open_mistakes)}</div></div>
      <div class="stat"><div class="label">已攻克错题</div><div class="val">{len(resolved_mistakes)}</div></div>
    </div>
  </header>

  <h2>一、知识地图与 0–5 级掌握度</h2>
  {''.join(module_sections)}

  <h2>二、未解决错题与答辩防雷卡片</h2>
  {''.join(mistake_cards)}
  {resolved_html}
</main>
</body>
</html>
"""


def cmd_init(args: argparse.Namespace, home: Path) -> int:
    slug = validate_slug(args.slug)
    today = parse_date(args.today)
    sdir = subject_dir(home, slug)
    state_path = sdir / "state.json"
    if state_path.exists() and not args.force:
        print(f"Subject '{slug}' already exists at {sdir}. Pass --force to reinitialize.", file=sys.stderr)
        return 1
    state: dict[str, Any] = {
        "schemaVersion": 1,
        "slug": slug,
        "title": args.title or slug,
        "mode": args.mode,
        "goal": args.goal or "",
        "deadline": args.deadline or "",
        "sources": list(args.source or []),
        "createdAt": today.isoformat(),
        "updatedAt": today.isoformat(),
        "topics": [],
        "mistakes": [],
        "logs": [{"date": today.isoformat(), "summary": f"Initialized subject '{args.title or slug}' ({args.mode})."}],
    }
    save_and_render(sdir, state, today)
    out = {"slug": slug, "dir": str(sdir), "title": state["title"], "mode": state["mode"]}
    if args.as_json:
        print(json.dumps(out, ensure_ascii=False, indent=2))
    else:
        print(f"Initialized '{slug}' ({state['title']}) at {sdir}")
    return 0


def _collect_subjects(home: Path) -> list[tuple[Path, dict[str, Any]]]:
    if not home.exists():
        return []
    found: list[tuple[Path, dict[str, Any]]] = []
    for child in sorted(home.iterdir()):
        state_file = child / "state.json"
        if child.is_dir() and state_file.is_file():
            try:
                data = json.loads(state_file.read_text(encoding="utf-8"))
                found.append((child, data))
            except (OSError, json.JSONDecodeError):
                continue
    return found


def cmd_list(args: argparse.Namespace, home: Path) -> int:
    today_iso = parse_date(args.today).isoformat()
    items = []
    for sdir, st in _collect_subjects(home):
        topics = st.get("topics", [])
        mistakes = st.get("mistakes", [])
        avg = (sum(int(t.get("level", 0)) for t in topics) / len(topics)) if topics else 0.0
        due_cnt = sum(
            1 for t in topics
            if int(t.get("level", 0)) == 0 or (t.get("nextReviewAt") and t["nextReviewAt"] <= today_iso)
        )
        open_m = sum(1 for m in mistakes if m.get("status") != "resolved" and not m.get("isDemo"))
        profile_file = sdir / "profile.md"
        items.append(
            {
                "slug": st.get("slug", sdir.name),
                "title": st.get("title", sdir.name),
                "mode": st.get("mode", "general"),
                "topics": len(topics),
                "avgMastery": round(avg, 2),
                "dueTopics": due_cnt,
                "openMistakes": open_m,
                "hasProfile": profile_file.is_file(),
                "profilePath": str(profile_file) if profile_file.is_file() else None,
                "updatedAt": st.get("updatedAt", ""),
                "dir": str(sdir),
            }
        )
    if args.as_json:
        print(json.dumps({"home": str(home), "subjects": items}, ensure_ascii=False, indent=2))
        return 0
    if not items:
        print(f"No subjects initialized under {home}.")
        return 0
    print(f"Study Home: {home}\n")
    for it in items:
        prof = f" | profile={it['profilePath']}" if it["hasProfile"] else ""
        print(
            f"- {it['slug']} ({it['title']}) | mode={it['mode']} | topics={it['topics']} "
            f"| avg={it['avgMastery']:.2f}/5 | due={it['dueTopics']} | open_mistakes={it['openMistakes']}{prof}"
        )
    return 0


def cmd_status(args: argparse.Namespace, home: Path) -> int:
    today_iso = parse_date(args.today).isoformat()
    sdir, st = load_state(home, args.slug)
    topics = st.get("topics", [])
    mistakes = st.get("mistakes", [])
    avg = (sum(int(t.get("level", 0)) for t in topics) / len(topics)) if topics else 0.0
    due_topics = [
        t for t in topics
        if int(t.get("level", 0)) == 0 or (t.get("nextReviewAt") and t["nextReviewAt"] <= today_iso)
    ]
    open_mistakes = [m for m in mistakes if m.get("status") != "resolved" and not m.get("isDemo")]
    dist = {str(lvl): sum(1 for t in topics if int(t.get("level", 0)) == lvl) for lvl in range(6)}
    profile_file = sdir / "profile.md"

    payload = {
        "slug": st["slug"],
        "title": st.get("title", st["slug"]),
        "mode": st.get("mode", "general"),
        "goal": st.get("goal", ""),
        "deadline": st.get("deadline", ""),
        "dir": str(sdir),
        "hasProfile": profile_file.is_file(),
        "profilePath": str(profile_file) if profile_file.is_file() else None,
        "topicCount": len(topics),
        "avgMastery": round(avg, 2),
        "distribution": dist,
        "dueTopics": due_topics,
        "openMistakes": open_mistakes,
        "updatedAt": st.get("updatedAt", ""),
    }
    if args.as_json:
        print(json.dumps(payload, ensure_ascii=False, indent=2))
        return 0

    print(f"# {payload['title']} (`{payload['slug']}`)")
    print(f"Mode: {payload['mode']} | Goal: {payload['goal'] or '(none)'} | Deadline: {payload['deadline'] or '(none)'}")
    print(f"Dir: {sdir}")
    if payload["hasProfile"]:
        print(f"Profile (MUST READ BEFORE TEACHING): {payload['profilePath']}")
    print(f"Topics: {payload['topicCount']} | Avg Mastery: {payload['avgMastery']:.2f}/5 | Due today: {len(due_topics)} | Open mistakes: {len(open_mistakes)}")
    if due_topics:
        print("\nDue Topics:")
        for t in due_topics:
            print(f"  - [{t.get('module') or '通用模块'}] {t['topic']} (level {t['level']}/5, due {t.get('nextReviewAt')})")
    if open_mistakes:
        print("\nOpen Mistakes / Traps:")
        for m in open_mistakes:
            print(f"  - {m['id']} [{m['kind']}] {m['topic']}: {m['gap']}")
    return 0


def cmd_upsert_topic(args: argparse.Namespace, home: Path) -> int:
    if not (0 <= args.level <= 5):
        print("--level must be an integer between 0 and 5.", file=sys.stderr)
        return 1
    today = parse_date(args.today)
    sdir, st = load_state(home, args.slug)
    module_name = (args.module or "通用模块").strip()
    topic_name = args.topic.strip()
    if not topic_name:
        print("--topic cannot be empty.", file=sys.stderr)
        return 1

    topics = st.setdefault("topics", [])
    existing = None
    for t in topics:
        if t.get("topic", "").strip().lower() == topic_name.lower() and (
            not args.module or t.get("module", "").strip().lower() == module_name.lower()
        ):
            existing = t
            break

    if existing is not None:
        prev_level = int(existing.get("level", 0))
        review_count = int(existing.get("reviewCount", 0)) + (1 if args.level > 0 else 0)
        next_review = compute_next_review(args.level, today, prev_level, review_count)
        existing["module"] = module_name if args.module else (existing.get("module") or module_name)
        existing["level"] = args.level
        existing["reviewCount"] = review_count
        existing["lastReviewedAt"] = today.isoformat() if args.level > 0 else existing.get("lastReviewedAt", "")
        existing["nextReviewAt"] = next_review
        if args.notes is not None:
            existing["notes"] = args.notes.strip()
        if args.source:
            existing["source"] = args.source.strip()
        action = "updated"
        record = existing
    else:
        review_count = 1 if args.level > 0 else 0
        next_review = compute_next_review(args.level, today, None, review_count)
        record = {
            "module": module_name,
            "topic": topic_name,
            "level": args.level,
            "reviewCount": review_count,
            "lastReviewedAt": today.isoformat() if args.level > 0 else "",
            "nextReviewAt": next_review,
            "notes": (args.notes or "").strip(),
            "source": (args.source or "").strip(),
        }
        topics.append(record)
        action = "added"

    if args.source and args.source.strip() not in st.setdefault("sources", []):
        st["sources"].append(args.source.strip())

    st.setdefault("logs", []).append(
        {
            "date": today.isoformat(),
            "summary": f"Topic {action}: [{record['module']}] {record['topic']} -> {args.level}/5 (next {record['nextReviewAt']})",
        }
    )
    save_and_render(sdir, st, today)

    if args.as_json:
        print(json.dumps({"action": action, "topic": record}, ensure_ascii=False, indent=2))
    else:
        print(
            f"{action.capitalize()} topic [{record['module']}] {record['topic']}: "
            f"level {record['level']}/5 ({MASTERY_LABELS[record['level']]}), next review {record['nextReviewAt']}"
        )
    return 0


def cmd_add_mistake(args: argparse.Namespace, home: Path) -> int:
    today = parse_date(args.today)
    sdir, st = load_state(home, args.slug)
    mistakes = st.setdefault("mistakes", [])
    next_num = 1
    for m in mistakes:
        match = re.match(r"^M(\d+)$", str(m.get("id", "")))
        if match:
            next_num = max(next_num, int(match.group(1)) + 1)
    mid = f"M{next_num:03d}"
    entry = {
        "id": mid,
        "topic": args.topic.strip(),
        "kind": args.kind,
        "gap": args.gap.strip(),
        "fix": args.fix.strip(),
        "source": (args.source or "").strip(),
        "status": "open",
        "createdAt": today.isoformat(),
        "nextReviewAt": (today + dt.timedelta(days=1)).isoformat(),
        "resolvedAt": "",
        "resolutionNote": "",
    }
    mistakes.append(entry)
    st.setdefault("logs", []).append(
        {
            "date": today.isoformat(),
            "summary": f"Logged mistake {mid} [{args.kind}] on '{entry['topic']}'",
        }
    )
    save_and_render(sdir, st, today)
    if args.as_json:
        print(json.dumps(entry, ensure_ascii=False, indent=2))
    else:
        print(f"Logged {mid} [{args.kind}] on '{entry['topic']}' (next check {entry['nextReviewAt']})")
    return 0


def cmd_resolve_mistake(args: argparse.Namespace, home: Path) -> int:
    today = parse_date(args.today)
    sdir, st = load_state(home, args.slug)
    target_id = args.mistake_id.strip().upper()
    found = None
    for m in st.get("mistakes", []):
        if str(m.get("id", "")).upper() == target_id:
            found = m
            break
    if found is None:
        print(f"Mistake '{target_id}' not found in '{args.slug}'.", file=sys.stderr)
        return 1
    found["status"] = "resolved"
    found["resolvedAt"] = today.isoformat()
    if args.note:
        found["resolutionNote"] = args.note.strip()
    st.setdefault("logs", []).append(
        {
            "date": today.isoformat(),
            "summary": f"Resolved mistake {target_id} on '{found['topic']}'",
        }
    )
    save_and_render(sdir, st, today)
    if args.as_json:
        print(json.dumps(found, ensure_ascii=False, indent=2))
    else:
        print(f"Resolved {target_id} ({found['topic']})")
    return 0


def cmd_due(args: argparse.Namespace, home: Path) -> int:
    today = parse_date(args.today)
    today_iso = today.isoformat()
    if args.slug:
        subjects = [load_state(home, args.slug)]
    else:
        subjects = _collect_subjects(home)

    due_topics_out: list[dict[str, Any]] = []
    open_mistakes_out: list[dict[str, Any]] = []

    for _sdir, st in subjects:
        slug = st["slug"]
        title = st.get("title", slug)
        for t in st.get("topics", []):
            if int(t.get("level", 0)) == 0 or (t.get("nextReviewAt") and t["nextReviewAt"] <= today_iso):
                due_topics_out.append(
                    {
                        "slug": slug,
                        "title": title,
                        "module": t.get("module") or "通用模块",
                        "topic": t["topic"],
                        "level": int(t.get("level", 0)),
                        "nextReviewAt": t.get("nextReviewAt") or today_iso,
                    }
                )
        for m in st.get("mistakes", []):
            if m.get("status") != "resolved" and not m.get("isDemo"):
                open_mistakes_out.append(
                    {
                        "slug": slug,
                        "title": title,
                        "id": m["id"],
                        "kind": m.get("kind", "concept"),
                        "topic": m["topic"],
                        "gap": m["gap"],
                        "nextReviewAt": m.get("nextReviewAt", ""),
                    }
                )

    result = {
        "today": today_iso,
        "dueTopics": due_topics_out,
        "openMistakes": open_mistakes_out,
    }
    if args.as_json:
        print(json.dumps(result, ensure_ascii=False, indent=2))
        return 0

    print(f"Review Check ({today_iso}) — Due Topics: {len(due_topics_out)} | Open Mistakes: {len(open_mistakes_out)}")
    if due_topics_out:
        print("\nDue Topics:")
        for item in due_topics_out:
            print(
                f"  - [{item['slug']}] {item['module']} / {item['topic']} "
                f"(level {item['level']}/5, due {item['nextReviewAt']})"
            )
    if open_mistakes_out:
        print("\nOpen Mistakes:")
        for item in open_mistakes_out:
            print(f"  - [{item['slug']}] {item['id']} ({item['kind']}) {item['topic']}: {item['gap']}")
    if not due_topics_out and not open_mistakes_out:
        print("All caught up!")
    return 0


def _resolve_note_path(sdir: Path, note_slug: str) -> tuple[str, Path]:
    validate_slug(note_slug)
    notes_dir = (sdir / "notes").resolve()
    target = (notes_dir / f"{note_slug}.md").resolve()
    try:
        target.relative_to(notes_dir)
    except ValueError as exc:
        raise ValueError(f"Note slug '{note_slug}' escapes notes directory.") from exc
    return f"notes/{note_slug}.md", target


def _next_auto_note_slug(sdir: Path, state: dict[str, Any]) -> str:
    used: set[str] = set()
    for t in state.get("topics", []):
        nf = t.get("noteFile") or ""
        if nf.startswith("notes/") and nf.endswith(".md"):
            used.add(nf[len("notes/") : -3])
    notes_dir = sdir / "notes"
    if notes_dir.is_dir():
        for p in notes_dir.glob("*.md"):
            used.add(p.stem)
    idx = 1
    while f"note-{idx:03d}" in used:
        idx += 1
    return f"note-{idx:03d}"


def render_detail_card_md(
    state: dict[str, Any],
    topic_name: str,
    today: dt.date,
    essence: str,
    definition: str,
    derivation: str,
    source: str,
    boundary: str,
) -> str:
    lines = [
        f"# 细节卡片：{topic_name}",
        "",
        f"- **所属科目**：{state.get('title', state['slug'])} (`{state['slug']}`)",
        f"- **更新日期**：`{today.isoformat()}`",
        f"- **原著 / 源码出处**：{source or '（待补充）'}",
        "",
        "## 一句话本质",
        "",
        essence.strip(),
        "",
        "## 精确术语与公式定义",
        "",
        (definition.strip() if definition.strip() else "（待补充）"),
        "",
        "## 关键推导与运作机制",
        "",
        (derivation.strip() if derivation.strip() else "（待补充）"),
        "",
        "## 易混边界与反例",
        "",
        (boundary.strip() if boundary.strip() else "（待补充）"),
        "",
    ]
    return "\n".join(lines)


def cmd_save_note(args: argparse.Namespace, home: Path) -> int:
    today = parse_date(args.today)
    sdir, st = load_state(home, args.slug)
    topic_name = args.topic.strip()
    if not topic_name:
        print("--topic cannot be empty.", file=sys.stderr)
        return 1

    topics = st.setdefault("topics", [])
    existing = None
    for t in topics:
        if t.get("topic", "").strip().lower() == topic_name.lower():
            existing = t
            break

    if args.note_slug:
        note_slug = validate_slug(args.note_slug.strip())
    elif existing and existing.get("noteFile", "").startswith("notes/") and existing["noteFile"].endswith(".md"):
        note_slug = existing["noteFile"][len("notes/") : -3]
    else:
        note_slug = _next_auto_note_slug(sdir, st)

    note_rel, note_abs = _resolve_note_path(sdir, note_slug)
    card_md = render_detail_card_md(
        state=st,
        topic_name=topic_name,
        today=today,
        essence=args.essence,
        definition=args.definition or "",
        derivation=args.derivation or "",
        source=args.source or "",
        boundary=args.boundary or "",
    )
    atomic_write_text(note_abs, card_md)

    if existing is None:
        existing = {
            "module": (args.module or "通用模块").strip(),
            "topic": topic_name,
            "level": 1,
            "reviewCount": 1,
            "lastReviewedAt": today.isoformat(),
            "nextReviewAt": compute_next_review(1, today, None, 1),
            "notes": args.essence.strip()[:160],
            "source": (args.source or "").strip(),
            "noteFile": note_rel,
        }
        topics.append(existing)
    else:
        existing["noteFile"] = note_rel
        if args.source and not existing.get("source"):
            existing["source"] = args.source.strip()
        if not existing.get("notes"):
            existing["notes"] = args.essence.strip()[:160]

    st.setdefault("logs", []).append(
        {
            "date": today.isoformat(),
            "summary": f"Saved detail note card '{note_rel}' for '{topic_name}'",
        }
    )
    save_and_render(sdir, st, today)

    payload = {"slug": st["slug"], "topic": topic_name, "noteFile": note_rel, "path": str(note_abs)}
    if args.as_json:
        print(json.dumps(payload, ensure_ascii=False, indent=2))
    else:
        print(f"Saved detail note card for '{topic_name}' -> {note_abs}")
    return 0


def cmd_read_note(args: argparse.Namespace, home: Path) -> int:
    sdir, st = load_state(home, args.slug)
    query = args.query.strip()
    if not query:
        print("Note query cannot be empty.", file=sys.stderr)
        return 1

    note_rel = None
    matched_topic = None
    for t in st.get("topics", []):
        nf = t.get("noteFile") or ""
        if t.get("topic", "").strip().lower() == query.lower() or nf in (query, f"notes/{query}.md"):
            matched_topic = t.get("topic")
            note_rel = nf
            break

    if not note_rel:
        # Allow direct valid note slug lookup
        try:
            note_rel, _ = _resolve_note_path(sdir, query)
        except ValueError:
            pass

    if not note_rel or not note_rel.startswith("notes/") or not note_rel.endswith(".md"):
        raise FileNotFoundError(f"Detail note card matching '{query}' not found in '{args.slug}'.")

    note_slug = note_rel[len("notes/") : -3]
    note_rel, note_abs = _resolve_note_path(sdir, note_slug)
    if not note_abs.is_file():
        raise FileNotFoundError(f"Detail note file missing: {note_abs}")

    content = note_abs.read_text(encoding="utf-8")
    if args.as_json:
        print(
            json.dumps(
                {
                    "slug": st["slug"],
                    "topic": matched_topic or note_slug,
                    "noteFile": note_rel,
                    "path": str(note_abs),
                    "content": content,
                },
                ensure_ascii=False,
                indent=2,
            )
        )
    else:
        print(content)
    return 0


def cmd_export_html(args: argparse.Namespace, home: Path) -> int:
    today = parse_date(args.today)
    sdir, st = load_state(home, args.slug)
    out_path = Path(args.output).expanduser().resolve() if args.output else (sdir / f"{st['slug']}-study-pack.html")
    html_doc = render_study_pack_html(st, today)
    atomic_write_text(out_path, html_doc)
    if args.as_json:
        print(json.dumps({"slug": st["slug"], "output": str(out_path)}, ensure_ascii=False, indent=2))
    else:
        print(f"Exported study pack HTML to {out_path}")
    return 0


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description="Omni-Learn study memory, 0-5 mastery map, mistake notebook, and spaced-repetition tracker."
    )
    parser.add_argument("--home", default=None, help="Override study archive home directory (or set OMNI_LEARN_HOME).")
    sub = parser.add_subparsers(dest="command", required=True)

    p_init = sub.add_parser("init", help="Initialize a new study subject.")
    p_init.add_argument("slug", help="Subject identifier (lowercase ASCII, digits, '.', '_', '-').")
    p_init.add_argument("--title", default="", help="Human-readable subject title.")
    p_init.add_argument("--mode", choices=VALID_MODES, default="general", help="Primary learning mode.")
    p_init.add_argument("--goal", default="", help="Learning goal or target milestone.")
    p_init.add_argument("--deadline", default="", help="Optional target deadline (YYYY-MM-DD).")
    p_init.add_argument("--source", action="append", default=[], help="Reference file/directory/URL (repeatable).")
    p_init.add_argument("--force", action="store_true", help="Overwrite existing state.json.")
    p_init.add_argument("--today", default=None, help="Override current date (YYYY-MM-DD).")
    p_init.add_argument("--json", action="store_true", dest="as_json")

    p_list = sub.add_parser("list", help="List all study subjects.")
    p_list.add_argument("--today", default=None, help="Override current date (YYYY-MM-DD).")
    p_list.add_argument("--json", action="store_true", dest="as_json")

    p_status = sub.add_parser("status", help="Show status of a subject.")
    p_status.add_argument("slug")
    p_status.add_argument("--today", default=None, help="Override current date (YYYY-MM-DD).")
    p_status.add_argument("--json", action="store_true", dest="as_json")

    p_topic = sub.add_parser("upsert-topic", help="Add or update a topic's 0-5 mastery level.")
    p_topic.add_argument("slug")
    p_topic.add_argument("--topic", required=True, help="Topic or concept name.")
    p_topic.add_argument("--level", type=int, required=True, help="Mastery level (0-5).")
    p_topic.add_argument("--module", default="", help="Module or chapter name.")
    p_topic.add_argument("--notes", default=None, help="Concise takeaway or key boundary notes.")
    p_topic.add_argument("--source", default="", help="Optional reference anchor (chapter/slide/file).")
    p_topic.add_argument("--today", default=None, help="Override current date (YYYY-MM-DD).")
    p_topic.add_argument("--json", action="store_true", dest="as_json")

    p_mistake = sub.add_parser("add-mistake", help="Log a mistake, misconception, or defense trap.")
    p_mistake.add_argument("slug")
    p_mistake.add_argument("--topic", required=True, help="Related topic.")
    p_mistake.add_argument("--kind", choices=VALID_MISTAKE_KINDS, default="concept", help="Mistake category.")
    p_mistake.add_argument("--gap", required=True, help="What went wrong or caused hesitation.")
    p_mistake.add_argument("--fix", required=True, help="Concise correction or 30s crisp phrasing.")
    p_mistake.add_argument("--source", default="", help="Optional reference anchor.")
    p_mistake.add_argument("--today", default=None, help="Override current date (YYYY-MM-DD).")
    p_mistake.add_argument("--json", action="store_true", dest="as_json")

    p_resolve = sub.add_parser("resolve-mistake", help="Mark a logged mistake as resolved.")
    p_resolve.add_argument("slug")
    p_resolve.add_argument("mistake_id", help="Mistake ID, e.g. M001.")
    p_resolve.add_argument("--note", default="", help="Optional verification note.")
    p_resolve.add_argument("--today", default=None, help="Override current date (YYYY-MM-DD).")
    p_resolve.add_argument("--json", action="store_true", dest="as_json")

    p_due = sub.add_parser("due", help="List due review topics and open mistakes.")
    p_due.add_argument("slug", nargs="?", default=None, help="Optional subject slug (all subjects if omitted).")
    p_due.add_argument("--today", default=None, help="Override current date (YYYY-MM-DD).")
    p_due.add_argument("--json", action="store_true", dest="as_json")

    p_export = sub.add_parser("export-html", help="Export a standalone print-ready HTML study pack.")
    p_export.add_argument("slug")
    p_export.add_argument("--output", default=None, help="Optional custom output HTML path.")
    p_export.add_argument("--today", default=None, help="Override current date (YYYY-MM-DD).")
    p_export.add_argument("--json", action="store_true", dest="as_json")

    p_snote = sub.add_parser("save-note", help="Save or update a high-density detail note card for a topic.")
    p_snote.add_argument("slug")
    p_snote.add_argument("--topic", required=True, help="Topic name.")
    p_snote.add_argument("--note-slug", default="", help="Optional ASCII slug for notes/<note-slug>.md.")
    p_snote.add_argument("--module", default="", help="Optional module name if topic does not exist yet.")
    p_snote.add_argument("--essence", required=True, help="One-sentence core intuition/essence.")
    p_snote.add_argument("--definition", default="", help="Exact terminology, definitions, or formulas.")
    p_snote.add_argument("--derivation", default="", help="Step-by-step derivation or mechanism.")
    p_snote.add_argument("--source", default="", help="Primary text chapter, paper section, or source file anchor.")
    p_snote.add_argument("--boundary", default="", help="Common misconceptions, edge cases, or school boundaries.")
    p_snote.add_argument("--today", default=None, help="Override current date (YYYY-MM-DD).")
    p_snote.add_argument("--json", action="store_true", dest="as_json")

    p_rnote = sub.add_parser("read-note", help="Read a saved detail note card by topic name or note slug.")
    p_rnote.add_argument("slug")
    p_rnote.add_argument("query", help="Topic name or note slug.")
    p_rnote.add_argument("--json", action="store_true", dest="as_json")

    return parser


def main(argv: list[str] | None = None) -> int:
    configure_stdio()
    parser = build_parser()
    args = parser.parse_args(argv)
    home = resolve_home(args.home)

    handlers = {
        "init": cmd_init,
        "list": cmd_list,
        "status": cmd_status,
        "upsert-topic": cmd_upsert_topic,
        "add-mistake": cmd_add_mistake,
        "resolve-mistake": cmd_resolve_mistake,
        "due": cmd_due,
        "export-html": cmd_export_html,
        "save-note": cmd_save_note,
        "read-note": cmd_read_note,
    }
    try:
        return handlers[args.command](args, home)
    except (ValueError, FileNotFoundError) as exc:
        if getattr(args, "as_json", False):
            print(json.dumps({"error": str(exc)}, ensure_ascii=False, indent=2))
        else:
            print(f"Error: {exc}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
