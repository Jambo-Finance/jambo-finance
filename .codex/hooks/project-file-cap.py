"""Surface the Jambo Finance file cap and intercept new permanent patch files."""

import json
from pathlib import Path
import re
import sys


ROOT = Path(__file__).resolve().parents[2]
GUIDANCE = (
    "Jambo Finance permits at most one maintained test file and one lightweight, "
    "searchable text reference per workstream. Put documentation, decisions, "
    "commands, results and text evidence in that same reference. Use a filename "
    "that identifies the feature and workstream, and record the chat title or ID "
    "in the execution board. Extend the existing top-level route or shared suite "
    "with named sections and use the existing CLI menu. Keep temporary output "
    "under docs/output/.tmp. This rule applies to shell and editor writes too. "
    "Find your owning paths in AGENTS.md and docs/architecture/DEVELOPMENT_HANDOFF.md."
)
TEST_DIRECTORIES = {"tests", "test", "__tests__", "specs", "spec", "__specs__"}
TEXT_SUFFIXES = {
    ".md", ".mdx", ".markdown", ".txt", ".text", ".rst", ".adoc", ".log",
    ".csv", ".tsv", ".pdf", ".doc", ".docx", ".odt", ".rtf",
}
EVIDENCE_SUFFIXES = {".json", ".jsonl", ".ndjson", ".yaml", ".yml", ".html", ".xml"}
EVIDENCE_DIRECTORIES = {"evidence", "receipts", "reports", "artifacts", "exports"}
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
        or any(folder in {"node_modules", ".next", "__pycache__"} for folder in folders)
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


def owning_file(target, role):
    if role == "text reference":
        # A nearby maintained guide can own a new feature note. Broader folders
        # like docs/output serve many workstreams and need an ownership reminder.
        if target.parts[:4] == ("apps", "web", "src", "features"):
            for guide in sorted((ROOT / target.parent).glob("*")):
                if guide.is_file() and (
                    guide.name == "README.md" or guide.name.endswith("-guide.md")
                ):
                    return guide.relative_to(ROOT)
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
                return browser / (suite + ".test.mjs")
    if target.parent == Path("apps/web/tests/error-pages"):
        return target.parent / "production.mjs"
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


def main():
    event = json.load(sys.stdin)
    name = event["hook_event_name"]
    if name in {"SessionStart", "UserPromptSubmit", "SubagentStart"}:
        output = {"hookSpecificOutput": {"hookEventName": name, "additionalContext": GUIDANCE}}
        if name == "SessionStart":
            output["systemMessage"] = "Jambo Finance file cap active: one test and one text reference per workstream."
        print(json.dumps(output))
    elif name == "PreToolUse" and event.get("tool_name") == "apply_patch":
        command = event.get("tool_input", {}).get("command", "")
        additions = list(new_patch_files(command, Path(event["cwd"])))
        if not additions:
            return
        destinations = [(path, owning_file(path, role)) for path, role in additions]
        duplicates = [f"{path} → {owner}" for path, owner in destinations if owner]
        output = {"hookEventName": name, "additionalContext": GUIDANCE}
        if duplicates:
            output.update({
                "permissionDecision": "deny",
                "permissionDecisionReason": (
                    "Extend the existing owning file instead of adding another: "
                    + "; ".join(duplicates)
                ),
            })
        response = {"hookSpecificOutput": output}
        if not duplicates:
            paths = ", ".join(str(path) for path, _ in additions)
            response["systemMessage"] = f"Check the workstream file cap before keeping: {paths}"
        print(json.dumps(response))



if __name__ == "__main__":
    main()
