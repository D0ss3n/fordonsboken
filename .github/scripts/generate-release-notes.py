from __future__ import annotations

import html
import os
import re
import subprocess
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
INDEX = ROOT / "index.html"
WEB_EXTENSIONS = {".html", ".css", ".js", ".svg", ".json", ".xml", ".txt", ".webmanifest", ".png", ".ico"}
GENERIC_SUBJECTS = {
    ".", "update", "updated", "update files", "update index.html", "ändringar", "uppdatering",
    "automate release summaries", "automatisera ändringssammanfattningen",
}
PREFIX = re.compile(r"^(?:feat(?:ure)?|fix|bugfix|ui|docs|refactor|perf|chore)(?:\([^)]*\))?:\s*", re.I)


def git(*args: str) -> str:
    return subprocess.check_output(["git", *args], cwd=ROOT, text=True, encoding="utf-8").strip()


def public_paths(commit: str) -> list[str]:
    parents = git("rev-list", "--parents", "-n", "1", commit).split()[1:]
    if not parents:
        names = git("ls-tree", "-r", "--name-only", commit).splitlines()
    else:
        names = git("diff", "--name-only", parents[0], commit).splitlines()
    return [name for name in names if Path(name).suffix.lower() in WEB_EXTENSIONS and not name.startswith(("tests/", ".github/"))]


def commit_note(commit: str) -> str:
    raw = git("show", "-s", "--format=%s%x00%b", commit)
    subject, _, body = raw.partition("\x00")
    subject = subject.strip()
    if subject.lower().startswith("merge pull request") or subject.lower().startswith("merge branch"):
        subject = next((line.strip() for line in body.splitlines() if line.strip()), "")
    note = PREFIX.sub("", subject).strip(" .-–—")
    if not note or note.lower() in GENERIC_SUBJECTS:
        return ""
    note = note.replace("|", "–")
    return note[0].upper() + note[1:] if note else ""


def main() -> None:
    head = os.environ.get("HEAD_SHA", "HEAD")
    before = os.environ.get("BEFORE_SHA", "")
    if before and before.strip("0"):
        revision = f"{before}..{head}"
    else:
        revision = f"{head}^..{head}"

    try:
        commits = git("rev-list", "--first-parent", "--reverse", revision).splitlines()
    except subprocess.CalledProcessError:
        commits = [head]

    notes: list[str] = []
    for commit in commits:
        if not public_paths(commit):
            continue
        note = commit_note(commit)
        if note and note not in notes:
            notes.append(note)

    notes = notes[-5:]
    meta_content = "|".join(html.escape(note, quote=True) for note in notes)
    source = INDEX.read_text(encoding="utf-8")
    marker = '<meta name="app-release-notes" content="'
    start = source.find(marker)
    if start < 0:
        raise SystemExit("Kunde inte hitta app-release-notes i index.html")
    value_start = start + len(marker)
    value_end = source.find('">', value_start)
    if value_end < 0:
        raise SystemExit("app-release-notes saknar avslutande citationstecken")
    updated = source[:value_start] + meta_content + source[value_end:]
    INDEX.write_text(updated, encoding="utf-8")
    print("Versionssammanfattning:")
    for note in notes:
        print(f"- {note}")


if __name__ == "__main__":
    main()