#!/usr/bin/env python3
"""Pre-release checks for the Sidebar Video Preview mod (Python 3.9+, standard library only).

    python3 dev/release-check.py

Exits 1 with a message per problem if:
  - a placeholder (see PLACEHOLDER) is left in a tracked text file,
  - theme.json is not valid JSON or lacks id / name / version / updatedAt,
  - a file named by theme.json (style, scripts) is missing at the repo root,
  - updatedAt is not later than the one in the last git tag's theme.json
    (skipped when there are no tags), because Sine only updates users when the
    remote updatedAt is newer.
"""

from __future__ import annotations

import json
import subprocess
import sys
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Optional

ROOT = Path(__file__).resolve().parent.parent
PLACEHOLDER = "GITHUB" + "_USER"  # split so this file does not match itself
REQUIRED = ("id", "name", "version", "updatedAt")


def git(*args: str) -> Optional[str]:
    try:
        result = subprocess.run(["git", *args], cwd=ROOT, capture_output=True, text=True, encoding="utf-8")
    except OSError:
        return None
    return result.stdout if result.returncode == 0 else None


def parse_time(value: Any) -> Optional[datetime]:
    if not isinstance(value, str):
        return None
    try:
        parsed = datetime.fromisoformat(value.strip().replace("Z", "+00:00"))
    except ValueError:
        return None
    return parsed if parsed.tzinfo else parsed.replace(tzinfo=timezone.utc)


def check_placeholders(problems: list[str]) -> None:
    listing = git("ls-files", "-z")
    if listing is None:
        problems.append("cannot list tracked files (is this a git repository?)")
        return
    for name in filter(None, listing.split("\0")):
        path = ROOT / name
        if not path.is_file():
            continue
        try:
            text = path.read_bytes().decode("utf-8")
        except UnicodeDecodeError:
            continue  # binary
        for number, line in enumerate(text.splitlines(), 1):
            if PLACEHOLDER in line:
                problems.append(f"placeholder {PLACEHOLDER} left in {name}:{number}")


def check_theme(problems: list[str]) -> Optional[dict[str, Any]]:
    try:
        theme = json.loads((ROOT / "theme.json").read_text(encoding="utf-8"))
    except (OSError, ValueError) as error:
        problems.append(f"theme.json is not valid JSON: {error}")
        return None
    if not isinstance(theme, dict):
        problems.append("theme.json is not a JSON object")
        return None
    for key in REQUIRED:
        if not theme.get(key):
            problems.append(f"theme.json lacks \"{key}\"")
    if theme.get("updatedAt") and parse_time(theme["updatedAt"]) is None:
        problems.append(f"theme.json updatedAt is not an ISO date: {theme['updatedAt']!r}")

    names = list(theme.get("scripts") or {})
    style = theme.get("style")
    chrome = style.get("chrome") if isinstance(style, dict) else style
    if chrome:
        names.append(chrome)
    for name in names:
        if not (ROOT / name).is_file():
            problems.append(f"theme.json names \"{name}\" but it does not exist at the repo root")
    return theme


def check_against_last_tag(theme: dict[str, Any], problems: list[str]) -> None:
    tag = (git("describe", "--tags", "--abbrev=0") or "").strip()
    if not tag:
        print("no git tags yet, skipping the updatedAt comparison")
        return
    old_text = git("show", f"{tag}:theme.json")
    try:
        old = json.loads(old_text) if old_text else None
    except ValueError:
        old = None
    old_time = parse_time(old.get("updatedAt")) if isinstance(old, dict) else None
    if old_time is None:
        problems.append(f"cannot read updatedAt from theme.json at tag {tag}")
        return
    new_time = parse_time(theme.get("updatedAt"))
    if new_time is not None and new_time <= old_time:
        problems.append(
            f"updatedAt ({theme['updatedAt']}) is not later than at tag {tag} ({old['updatedAt']}): "
            "Sine will not offer this release to users"
        )


def main() -> int:
    problems: list[str] = []
    check_placeholders(problems)
    theme = check_theme(problems)
    if theme is not None:
        check_against_last_tag(theme, problems)
    if problems:
        print("release check FAILED:", file=sys.stderr)
        for problem in problems:
            print(f"  - {problem}", file=sys.stderr)
        return 1
    print(f"release check passed: {theme['id']} {theme['version']} ({theme['updatedAt']})")
    return 0


if __name__ == "__main__":
    sys.exit(main())
