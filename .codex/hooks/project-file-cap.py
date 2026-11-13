"""Surface the project file cap and check additions made by Codex tools."""

import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile
import time


ROOT = Path(__file__).resolve().parents[2]
GUIDANCE = (
    "Jambo Finance permits at most one maintained test file and one lightweight, "
    "searchable text reference per workstream. Put documentation, decisions, "
    "commands, results and text evidence in that same reference. Use a filename "
    "that identifies the feature and workstream, and record the chat title or ID "
    "in the execution board. Extend the existing top-level route or shared suite "
    "with named sections and use the existing CLI menu. Keep temporary output "
    "under docs/output/.tmp. This rule applies to Codex shell and editor writes too. "
    "Find your owning paths in AGENTS.md and docs/architecture/DEVELOPMENT_HANDOFF.md."
)
TEST_DIRECTORIES = {"tests", "test", "__tests__", "specs", "spec", "__specs__"}
TEXT_SUFFIXES = {
    ".md", ".mdx", ".markdown", ".txt", ".text", ".rst", ".adoc", ".log",
    ".csv", ".tsv", ".pdf", ".doc", ".docx", ".odt", ".rtf",
}
EVIDENCE_SUFFIXES = {".json", ".jsonl", ".ndjson", ".yaml", ".yml", ".html", ".xml"}
EVIDENCE_DIRECTORIES = {"evidence", "receipts", "reports", "artifacts", "exports"}
IGNORED_DIRECTORIES = {".git", ".codex", ".local", "node_modules", ".next", "__pycache__"}
EVIDENCE_NAME = re.compile(
    r"(?:^|[._-])(?:evidence|receipt|report|verification|walkthrough|handoff|notes|checkpoint)(?:[._-]|$)"
)


def project_path(cwd, filename):
    try:
        return (cwd / filename).resolve().relative_to(ROOT)
    except ValueError:
        return None


def file_role(path):
    parts = tuple(part.lower() for part in path.parts)
    folders, name = parts[:-1], parts[-1]
    suffix = path.suffix.lower()
    if (
        parts[:3] == ("docs", "output", ".tmp")
        or parts[0] in {".git", ".codex", ".local"}
        or IGNORED_DIRECTORIES.intersection(folders)
    ):
        return None

    if re.search(r"\.(?:test|spec)\.|^test[_.-]|_test\.py$", name):
        return "test"
    if TEST_DIRECTORIES.intersection(folders):
        if "fixtures" in folders or re.search(r"(?:^|[._-])fixture(?:[._-]|$)", name):
            return None
        if suffix not in TEXT_SUFFIXES and suffix not in EVIDENCE_SUFFIXES:
            return "test"
    if "licenses" in folders or name.startswith(("license.", "licence.")):
        return None
    if suffix in TEXT_SUFFIXES:
        return "text reference"
    if suffix in EVIDENCE_SUFFIXES and (
        parts[:2] == ("docs", "output")
        or EVIDENCE_DIRECTORIES.intersection(folders)
        or EVIDENCE_NAME.search(name)
    ):
        return "text reference"
    return None


def owning_file(target, role, before):
    if role == "text reference":
        # A nearby maintained guide can own a new feature note. Broader folders
        # like docs/output serve many workstreams and need an ownership reminder.
        if target.parts[:4] == ("apps", "web", "src", "features"):
            for guide in sorted((ROOT / target.parent).glob("*")):
                if guide != ROOT / target and guide.is_file() and (
                    guide.name == "README.md" or guide.name.endswith("-guide.md")
                ):
                    relative = guide.relative_to(ROOT)
                    if before is None or relative in before:
                        return relative
        return None

    browser = Path("apps/web/tests/browser")
    if target.parent == browser:
        for prefix, suite in (
            ("client-account-", "account"), ("account-", "account"),
            ("dashboard-", "dashboard"), ("staff-", "staff"),
            ("guest-support-", "support"), ("general-support-", "support"),
            ("support-", "support"), ("home-", "home"),
        ):
            if target.name.lower().startswith(prefix):
                owner = browser / (suite + ".test.mjs")
                return owner if owner != target and (ROOT / owner).is_file() else None
    if target.parent == Path("apps/web/tests/error-pages"):
        owner = target.parent / "production.mjs"
        return owner if owner != target and (ROOT / owner).is_file() else None
    return None


def new_patch_files(command, cwd):
    """Allow edits, deletions and same-directory renames of existing files."""
    previous = None
    for line in command.splitlines():
        if line.startswith("*** Update File: "):
            previous = project_path(cwd, line.removeprefix("*** Update File: "))
            continue
        if line.startswith("*** Add File: "):
            target = project_path(cwd, line.removeprefix("*** Add File: "))
            previous = None
        elif line.startswith("*** Move to: "):
            target = project_path(cwd, line.removeprefix("*** Move to: "))
            if (
                previous is not None
                and target is not None
                and previous.parent == target.parent
                and (ROOT / previous).is_file()
                and file_role(previous) == file_role(target)
            ):
                previous = None
                continue
            previous = None
        else:
            continue
        if target is not None and target.parts and not (ROOT / target).exists():
            role = file_role(target)
            if role is not None:
                yield target, role


def project_files():
    """Inventory relevant paths without reading file contents or the Git index for writes."""
    git_paths = subprocess.check_output(
        ["git", "ls-files", "--cached", "--others", "--exclude-standard", "-z"], cwd=ROOT,
    )
    candidates = {Path(os.fsdecode(name)) for name in git_paths.split(b"\0") if name}
    # Local reference packs are ignored by Git but still subject to the file cap.
    for directory in ("docs", "output", "sites"):
        for parent, folders, files in os.walk(ROOT / directory):
            folders[:] = [name for name in folders if name not in IGNORED_DIRECTORIES]
            if Path(parent) == ROOT / "docs/output" and ".tmp" in folders:
                folders.remove(".tmp")
            candidates.update((Path(parent) / name).relative_to(ROOT) for name in files)
    return {
        path for path in candidates
        if file_role(path) and ((ROOT / path).is_file() or (ROOT / path).is_symlink())
    }


def snapshot_directory():
    state = Path(tempfile.gettempdir()) / f"jambo-finance-file-cap-{os.getuid()}"
    state.mkdir(mode=0o700, exist_ok=True)
    return state


def snapshot_path(event):
    key = json.dumps([str(ROOT), event["session_id"], event["tool_use_id"]])
    return snapshot_directory() / (hashlib.sha256(key.encode()).hexdigest() + ".json")


def discard_stale_snapshots():
    # Calls interrupted before PostToolUse can leave a snapshot behind.
    cutoff = time.time() - 86400
    for snapshot in snapshot_directory().glob("*.json"):
        try:
            if snapshot.stat().st_mtime < cutoff:
                snapshot.unlink()
        except FileNotFoundError:
            pass


def review_additions(event_name, additions, before=None):
    if not additions:
        return
    destinations = [(path, owning_file(path, role, before)) for path, role in additions]
    duplicates = [f"{path} → {owner}" for path, owner in destinations
                  if owner and (before is None or owner in before)]
    context = {"hookEventName": event_name, "additionalContext": GUIDANCE}
    response = {"hookSpecificOutput": context}
    if duplicates and event_name == "PreToolUse":
        context.update({
            "permissionDecision": "deny",
            "permissionDecisionReason": (
                "Extend the existing owning file instead of adding another: " + "; ".join(duplicates)
            ),
        })
    elif duplicates:
        response.update({
            "decision": "block",
            "reason": (
                "Duplicate test or text files appeared during this Codex tool call: "
                + "; ".join(duplicates)
                + ". If you created them, fold their useful content into the owning files and "
                "remove only your duplicate additions before continuing. Preserve files created by "
                "the owner or another workstream. The completed write is still on disk."
            ),
        })
    else:
        paths = ", ".join(str(path) for path, _ in additions)
        response["systemMessage"] = f"Check the workstream file cap before keeping: {paths}"
    print(json.dumps(response))


def main():
    event = json.load(sys.stdin)
    name = event["hook_event_name"]
    if name in {"SessionStart", "UserPromptSubmit", "SubagentStart"}:
        output = {"hookSpecificOutput": {"hookEventName": name, "additionalContext": GUIDANCE}}
        if name == "SessionStart":
            discard_stale_snapshots()
            output["systemMessage"] = "Jambo Finance file cap active: one test and one text reference per workstream."
        print(json.dumps(output))
    elif name == "PreToolUse":
        if event.get("tool_name") == "apply_patch":
            command = event.get("tool_input", {}).get("command", "")
            review_additions(name, list(new_patch_files(command, Path(event["cwd"]))))
        else:
            snapshot_path(event).write_text(json.dumps(sorted(map(str, project_files()))))
    elif name == "PostToolUse":
        snapshot = snapshot_path(event)
        if snapshot.is_file():
            try:
                before = set(map(Path, json.loads(snapshot.read_text())))
                added = sorted(project_files() - before)
                review_additions(name, [(path, file_role(path)) for path in added], before)
            finally:
                snapshot.unlink(missing_ok=True)


if __name__ == "__main__":
    main()
