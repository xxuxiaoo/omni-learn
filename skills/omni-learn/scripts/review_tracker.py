#!/usr/bin/env python3
"""Read-only inspection of Omni-Learn v1, v2 and v3 archives."""

from __future__ import annotations

import argparse
import datetime as dt
import json
import os
import re
import sys
from pathlib import Path
from typing import Any

SLUG = re.compile(r"[a-z0-9][a-z0-9_.-]{0,63}\Z")
BLOCKED = {
    "init": "open_studio(subjectInit)",
    "upsert-topic": "open_studio(memoryUpdates) or app_calibrate_concept",
    "add-mistake": "open_studio(mistakes)",
    "resolve-mistake": "app_review_item",
    "save-note": "open_studio(detailNote)",
    "export-html": "app_export_guide",
}


def load_state(home: Path, slug: str) -> tuple[Path, dict[str, Any]]:
    if not SLUG.fullmatch(slug) or ".." in slug:
        raise ValueError(f"Invalid subject slug: {slug!r}")
    folder = (home / slug).resolve()
    if folder.parent != home:
        raise ValueError(f"Subject escapes archive home: {slug}")
    file = (folder / "state.json").resolve()
    if file.parent != folder:
        raise ValueError(f"State file escapes subject directory: {slug}")
    state = json.loads(file.read_text(encoding="utf-8-sig"))
    if not isinstance(state, dict) or state.get("schemaVersion", 1) not in (1, 2, 3):
        raise ValueError(f"Unsupported archive format: {file}")
    return folder, state


def topic_rows(state: dict[str, Any]) -> list[dict[str, Any]]:
    if state.get("schemaVersion", 1) < 3:
        return state.get("topics", [])
    records = state.get("learningRecords", {})
    rows = []
    for concept_id, concept in state.get("concepts", {}).items():
        record = records.get(concept_id, {})
        mastery = record.get("mastery", {})
        rows.append({
            "conceptId": concept_id,
            "topic": concept["name"],
            "level": mastery.get("level", 0),
            "verifiedLevel": mastery.get("verifiedLevel", 0),
            "pendingVerification": mastery.get("pendingVerification", False),
            "nextReviewAt": record.get("memory", {}).get("nextCheckAt", ""),
            "calibration": record.get("calibration"),
        })
    return rows


def inspect(folder: Path, state: dict[str, Any], today: str) -> dict[str, Any]:
    schema = state.get("schemaVersion", 1)
    topics = topic_rows(state)
    profile = folder / "profile.md"
    open_mistakes = [item for item in state.get("mistakes", [])
                     if item.get("status") != "resolved" and not item.get("isDemo")]
    return {
        "slug": state.get("slug", folder.name), "title": state.get("title", folder.name),
        "mode": state.get("mode", "general"), "goal": state.get("goal", ""),
        "deadline": state.get("deadline", ""), "schemaVersion": schema, "revision": state.get("revision", 0),
        "dir": str(folder), "updatedAt": state.get("updatedAt", ""), "hasProfile": profile.is_file(),
        "profilePath": str(profile) if profile.is_file() else None,
        "topicCount": len(topics), "conceptCount": len(topics),
        "avgMastery": round(sum(int(topic.get("level", 0)) for topic in topics) / len(topics), 2) if topics else 0.0,
        "distribution": {str(level): sum(int(topic.get("level", 0)) == level for topic in topics) for level in range(6)},
        "dueTopics": [topic for topic in topics if (schema < 3 and int(topic.get("level", 0)) == 0)
                      or (topic.get("nextReviewAt") and topic["nextReviewAt"] <= today)],
        "openMistakes": open_mistakes,
        "activeGraphId": state.get("activeGraphId", ""), "activePageId": state.get("activePageId", ""),
    }


def main(argv: list[str] | None = None) -> int:
    for stream in (sys.stdout, sys.stderr):
        if hasattr(stream, "reconfigure"):
            stream.reconfigure(encoding="utf-8", errors="replace")
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--home", help="Override OMNI_LEARN_HOME")
    parser.add_argument("command", choices=["list", "status", "due", "read-note", *BLOCKED])
    prefix, _ = parser.parse_known_args(argv)
    if prefix.command in BLOCKED:
        print(f"{prefix.command} is disabled because review_tracker is read-only. Use MCP {BLOCKED[prefix.command]}.", file=sys.stderr)
        return 2
    if prefix.command in {"due", "read-note"}:
        print(f"{prefix.command} was retired. Use status for archive inspection or app_get_workspace for current review state.", file=sys.stderr)
        return 2
    if prefix.command == "status":
        parser.add_argument("slug")
    parser.add_argument("--today", help="ISO date YYYY-MM-DD")
    parser.add_argument("--json", action="store_true", dest="as_json")
    args = parser.parse_args(argv)
    try:
        home = Path(args.home or os.environ.get("OMNI_LEARN_HOME") or "~/.omni-learn").expanduser().resolve()
        today = (dt.date.fromisoformat(args.today) if args.today else dt.date.today()).isoformat()
        if args.today and today != args.today:
            raise ValueError("Expected YYYY-MM-DD")
        if args.command == "status":
            payload = inspect(*load_state(home, args.slug), today)
            if args.as_json:
                print(json.dumps(payload, ensure_ascii=False, indent=2))
            else:
                print(f"{payload['title']} ({payload['slug']}) | schema={payload['schemaVersion']} | revision={payload['revision']}")
                print(f"Concepts={payload['conceptCount']} | due={len(payload['dueTopics'])} | open mistakes={len(payload['openMistakes'])}")
                for topic in payload["dueTopics"]:
                    print(f"- {topic['topic']} ({topic.get('nextReviewAt') or 'unscheduled'})")
                for mistake in payload["openMistakes"]:
                    print(f"- {mistake.get('id', '')} {mistake.get('question') or mistake.get('topic', '')}: {mistake.get('gap', '')}")
        else:
            subjects = []
            warnings = []
            for folder in sorted(home.iterdir()) if home.is_dir() else []:
                if not (folder / "state.json").is_file() or not SLUG.fullmatch(folder.name):
                    continue
                try:
                    item = inspect(*load_state(home, folder.name), today)
                except (ValueError, OSError, TypeError, KeyError) as error:
                    warnings.append(f"{folder.name}: {error}")
                    continue
                summary_keys = ("slug", "title", "mode", "schemaVersion", "revision", "avgMastery", "hasProfile", "profilePath", "updatedAt", "dir")
                subjects.append({**{key: item[key] for key in summary_keys}, "topics": item["conceptCount"],
                                 "dueTopics": len(item["dueTopics"]), "openMistakes": len(item["openMistakes"])})
            if args.as_json:
                print(json.dumps({"home": str(home), "subjects": subjects, "warnings": warnings}, ensure_ascii=False, indent=2))
            else:
                print(f"Study Home: {home}")
                for item in subjects:
                    print(f"- {item['slug']} ({item['title']}) | schema={item['schemaVersion']} | concepts={item['topics']}")
                for warning in warnings:
                    print(warning, file=sys.stderr)
    except (ValueError, OSError, TypeError, KeyError) as error:
        print(error, file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
