"""Apply the workstream file policy to local Codex writes."""

from collections import Counter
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

# One (suite, text reference) pair per workstream. None means no owned file yet.
# Shared references can hold named sections for multiple workstreams. Add a new
# entry only for a distinct scope, and record its ownership on the execution board.
WORKSTREAMS = {
    "authentication": (
        "apps/web/tests/authentication/authentication-client.test.mjs",
        "apps/web/src/features/authentication/authentication-guide.md",
    ),
    "account": ("apps/web/tests/browser/account.test.mjs", "apps/web/README.md"),
    "dashboard": (
        "apps/web/tests/browser/dashboard.test.mjs",
        "docs/output/client-dashboard-design-and-verification.json",
    ),
    "staff": (
        "apps/web/tests/browser/staff.test.mjs",
        "apps/web/src/features/staff-workspace/README.md",
    ),
    "staff-password-reset": (
        "apps/web/tests/database/staff-password-reset.test.mjs",
        "apps/web/src/server/staff-workspace/README.md",
    ),
    "support": (
        "apps/web/tests/browser/support.test.mjs",
        "apps/web/src/features/general-support/README.md",
    ),
    "home": ("apps/web/tests/browser/home.test.mjs", "apps/web/README.md"),
    "shared-components": (
        "apps/web/tests/browser/toast.test.mjs",
        "docs/architecture/DEVELOPMENT_HANDOFF.md",
    ),
    "application-performance": (None, "docs/architecture/DEVELOPMENT_HANDOFF.md"),
    "case": (
        "apps/web/tests/database/tax-filing-case-services.test.mjs",
        "apps/web/src/features/tax-filing-cases/README.md",
    ),
    "identity": (
        "apps/web/tests/database/identity-review-services.test.mjs",
        "docs/output/form-8879-requirements-preparation-2026-11-07/review.json",
    ),
    "database-migrations": (
        "apps/web/tests/database/migration-chain.test.mjs",
        "apps/web/migrations/README.md",
    ),
    "founder-provisioning": (
        "apps/web/tests/database/founder-provisioning.test.mjs",
        "apps/web/scripts/provision-founders.md",
    ),
    "database-privileges": (
        "apps/web/tests/database/neon-runtime-profile.test.mjs",
        "apps/web/scripts/neon-runtime-profile.md",
    ),
    "synthetic-browser": (
        "apps/web/tests/database/synthetic-browser-run.test.mjs",
        "apps/web/scripts/prepare-local-tax-filing-cases.md",
    ),
    "neon-release": (
        "apps/web/tests/database/neon-development-release.test.mjs",
        "apps/web/scripts/apply-neon-development.md",
    ),
    "neon-acceptance": (
        "apps/web/tests/database/neon-development-flow.mjs",
        "apps/web/tests/database/neon-development-flow.md",
    ),
    "error-pages": (
        "apps/web/tests/error-pages/production.mjs",
        "apps/web/tests/error-pages/README.md",
    ),
    "mail": ("packages/mail/tests/mail.test.mjs", "packages/mail/README.md"),
    "worker": ("apps/worker/tests/delivery.test.mjs", "apps/worker/README.md"),
    "ci-runtime": ("scripts/ci/check-runtime.test.mjs", "scripts/ci/README.md"),
    "ci-container-ingress": ("scripts/ci/smoke-containers.sh", "scripts/ci/README.md"),
    "ci-worker-wake": ("scripts/ci/smoke-mail-worker.sh", "scripts/ci/README.md"),
    "ci-proxy-logs": ("scripts/ci/test-nginx-logging.mjs", "scripts/ci/README.md"),
    "language-review": (
        ".agents/skills/jambo-language-review/tests/language-review.test.mjs",
        ".agents/skills/jambo-language-review/SKILL.md",
    ),
    "architecture": ("docs/scripts/check_architecture.mjs", "docs/architecture/ARCHITECTURE.md"),
    "mail-release-rehearsal": (
        "docs/scripts/check-mail-release.test.mjs",
        "docs/output/ses-cutover-and-archive-review-2026-11-12/zeptomail-runtime-release.md",
    ),
    "requirements": (None, "docs/JAMBO_FINANCE_REQUIREMENTS.md"),
    "canvas": (None, "docs/design/PROTOTYPE_CANVAS.md"),
    "brand-assets": (None, "docs/design/DESIGN_SYSTEM_AND_BRAND_ASSETS.md"),
    "test-consolidation": (None, "docs/output/web-test-consolidation-verification.txt"),
    "project-overview": (None, "README.md"),
}

OWNERS = {
    role: {Path(paths[index]) for paths in WORKSTREAMS.values() if paths[index]}
    for index, role in enumerate(("test", "text reference"))
}

GUIDANCE = (
    "Use one maintained test file and one lightweight, searchable text reference per "
    "Jambo Finance workstream. Keep READMEs brief with purpose, setup, usage, "
    "and named checks. At closeout, update the existing outcome with the result, "
    "scope, and limits. Remove superseded notes in the same edit and link the "
    "owning evidence once. Retain intermediate attempts only for distinct "
    "findings, decisions, open problems, or recovery. Extend the existing named "
    "test sections with new behavior "
    "coverage, reuse compatible fixtures, and preserve existing cases and named "
    "runs. Use the existing test menu. "
    "Before implementing, search for the owning function or component and inspect "
    "supported native and installed-library APIs. Reuse or extend the existing "
    "implementation for a demonstrated consumer. For UI, check native controls, "
    "existing wrappers, and compatible official shadcn components or maintained "
    "primitives. Keep application variants in consumed wrappers. Explain the gap "
    "before adding custom behavior or a dependency, then verify affected consumers. "
    "Use WORKSTREAMS in .codex/hooks/project-file-cap.py to find the owning paths. "
    "For a new workstream, register its paths and record its chat title or ID on "
    "the execution board. Keep temporary output under docs/output/.tmp. "
    "At closeout, stop owned fixtures and review this workstream's files. Remove "
    "its proven unused temporaries and duplicates after checking ownership, "
    "references and coverage or evidence. Preserve held files, other owners' "
    "work, unique evidence and recovery material. Record meaningful removals "
    "and what remains in the owning record."
)
TEST_DIRECTORIES = {"tests", "test", "__tests__", "specs", "spec", "__specs__"}
TEXT_SUFFIXES = {
    ".md", ".mdx", ".markdown", ".txt", ".text", ".rst", ".adoc", ".log",
    ".csv", ".tsv", ".pdf", ".doc", ".docx", ".odt", ".rtf",
}
EVIDENCE_SUFFIXES = {".json", ".jsonl", ".ndjson", ".yaml", ".yml", ".html", ".xml"}
EVIDENCE_DIRECTORIES = {"evidence", "receipts", "reports", "artifacts", "exports"}
IGNORED_DIRECTORIES = {
    ".git", ".codex", ".local", "node_modules", ".next", "__pycache__",
    ".pnpm-store", "test-results", "playwright-report", "coverage",
}
FIXTURE_DIRECTORIES = {"fixture", "fixtures", "helper", "helpers"}
FIXTURE_NAME = re.compile(r"(?:^|[._-])(?:fixtures?|helpers?)(?:[._-]|$)")
TEST_NAME = re.compile(r"\.(?:test|spec)\.|^test[_.-]|_test\.py$")
CHECK_NAME = re.compile(r"^(?:check|smoke|verify|acceptance)[_.-]")
EVIDENCE_NAME = re.compile(
    r"(?:^|[._-])(?:evidence|receipt|report|verification|walkthrough|handoff|notes|checkpoint)(?:[._-]|$)"
)
JS_TESTS = re.compile(
    r"^\s*(?:await\s+)?(?:(?:test|it|describe|suite)(?:\.(?:only|skip|todo|each|concurrent))?"
    r"|(?:t|context)\.test)\s*\(\s*['\"`]"
    r"|\b(?:from\s+|import\s*(?:\(\s*)?|require\s*\(\s*)['\"]"
    r"(?:node:test|vitest|@jest/globals|@playwright/test|bun:test)['\"]",
    re.MULTILINE,
)
TEST_DECLARATIONS = {
    suffix: JS_TESTS for suffix in (".mjs", ".cjs", ".js", ".jsx", ".mts", ".cts", ".ts", ".tsx")
}
TEST_DECLARATIONS[".py"] = re.compile(r"^\s*(?:async\s+)?def\s+test_\w+\s*\(", re.MULTILINE)
TEST_DECLARATIONS[".sh"] = re.compile(r"^\s*@test\s", re.MULTILINE)


# Only static, plain JavaScript test calls count here. Parameterized titles,
# skipped cases and nested t.test calls can legitimately repeat across profiles.
TEST_CASE_START = re.compile(r"(?m)^([ \t]*)(?:test|it)\([ \t]*['\"]")
FENCE = re.compile(r"^(`{3,}|~{3,})")
NON_PROSE = re.compile(r"^(?:[#>|<]|(?:[-+*]|\d+[.)])\s|\[|(?:---|===))")


def project_path(cwd, filename):
    # Match the name written by the tool, including the path of a new symlink.
    absolute = Path(os.path.abspath(cwd / filename))
    try:
        return absolute.relative_to(ROOT)
    except ValueError:
        return None


def file_role(path):
    parts = tuple(part.lower() for part in path.parts)
    folders, name = parts[:-1], parts[-1]
    suffix = path.suffix.lower()
    if parts[:3] == ("docs", "output", ".tmp") or IGNORED_DIRECTORIES.intersection(folders):
        return None

    if TEST_NAME.search(name) or suffix == ".bats":
        return "test"
    fixture = FIXTURE_DIRECTORIES.intersection(folders) or FIXTURE_NAME.search(name)
    in_tests = TEST_DIRECTORIES.intersection(folders)
    in_check_tools = parts[:2] in {("scripts", "ci"), ("docs", "scripts")}
    if (in_tests or in_check_tools) and not fixture and CHECK_NAME.search(name):
        return "test"
    if in_tests and fixture:
        return None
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


def declaration_pattern(path):
    if path.parts[:3] == ("docs", "output", ".tmp") or IGNORED_DIRECTORIES.intersection(path.parts[:-1]):
        return None
    return TEST_DECLARATIONS.get(path.suffix.lower())


def declarations(path, source):
    pattern = declaration_pattern(path)
    return sum(1 for _ in pattern.finditer(source)) if pattern else 0


def new_file_role(path, count):
    # A module under tests is fixture infrastructure if it is named or placed as
    # such. Explicit suite names and recognized test declarations still count.
    folders, name = path.parts[:-1], path.name.lower()
    role = file_role(path)
    if role or count:
        return role or "test"
    if (
        TEST_DIRECTORIES.intersection(folders)
        and declaration_pattern(path)
        and not (FIXTURE_DIRECTORIES.intersection(folders) or FIXTURE_NAME.search(name))
    ):
        return "test"
    return None


def owning_file(path, role):
    index = 0 if role == "test" else 1
    if role == "test" and path.parts[:4] == ("apps", "web", "tests", "error-pages"):
        return WORKSTREAMS["error-pages"][0]
    aliases = {
        "authentication": ("auth", "passkey", "session-reference", "password-reset"),
        "account": ("client-account", "client-identity", "tax-filing-case-intake"),
        "support": ("general-support", "guest-support"),
        "case": ("tax-filing-case", "case-conversation", "case-notification"),
    }
    name = path.stem.lower().split(".")[0]
    scope, owner = "", None
    for workstream, paths in WORKSTREAMS.items():
        for candidate in (workstream, *aliases.get(workstream, ())):
            if len(candidate) > len(scope) and (name == candidate or name.startswith(candidate + "-")):
                scope = candidate
                owner = paths[index]
    if scope and owner:
        return owner
    if role == "text reference" and path.parts[:4] == ("apps", "web", "src", "features"):
        for reference in sorted(OWNERS[role]):
            if path.parent == reference.parent:
                return str(reference)
    return None


def patch_changes(command, cwd):
    """Read file actions and added/removed lines from structured patch input."""
    path = None
    new = False
    added, removed, hunks = [], [], []
    for line in command.splitlines():
        action, marker, filename = line.partition(" File: ")
        if marker and action in {"*** Add", "*** Update", "*** Delete"}:
            if path:
                yield path, new, "\n".join(added), "\n".join(removed), hunks
            path = project_path(cwd, filename)
            if action == "*** Delete":
                if path:
                    yield path, False, "", "", None
                path = None
            new = action == "*** Add"
            added, removed, hunks = [], [], []
        elif line.startswith("*** Move to: "):
            path = project_path(cwd, line.removeprefix("*** Move to: "))
            new = True
        elif line.startswith("@@") or line == "*** End of File":
            hunks.append((line, [], []))
        elif line[:1] in {" ", "+", "-"}:
            if not hunks:
                hunks.append(("@@", [], []))
            _, original, replacement = hunks[-1]
            if line[0] != "+":
                original.append(line[1:])
            if line[0] != "-":
                replacement.append(line[1:])
            if line[0] == "+":
                added.append(line[1:])
            elif line[0] == "-":
                removed.append(line[1:])
    if path:
        yield path, new, "\n".join(added), "\n".join(removed), hunks


def patch_violations(changes):
    for path, new, added, removed, _ in changes:
        count = declarations(path, added)
        role = new_file_role(path, count) if new else (
            "test" if count > declarations(path, removed) else None
        )
        if role and path not in OWNERS[role]:
            yield path, role


def editor_violations(tool, inputs, cwd):
    if tool.endswith(("__write_file", "__edit_file")):
        filename = inputs.get("path")
    elif tool.endswith("__move_file"):
        filename = inputs.get("destination")
    else:
        return
    if not isinstance(filename, str) or not filename:
        return
    path = project_path(cwd, filename)
    if not path or (ROOT / path).exists():
        return
    content = inputs.get("content")
    count = declarations(path, content) if isinstance(content, str) else 0
    role = new_file_role(path, count)
    if role and path not in OWNERS[role]:
        yield path, role


def review_kind(path):
    if path in OWNERS["test"] and declaration_pattern(path) is JS_TESTS:
        return "test case"
    if path in OWNERS["text reference"] and path.suffix.lower() in {".md", ".mdx", ".markdown"}:
        return "prose paragraph"
    return None


def markdown_paragraphs(source):
    paragraph, fence = [], ""
    for line in source.splitlines() + [""]:
        stripped = line.strip()
        delimiter = FENCE.match(stripped)
        if fence:
            if delimiter and stripped[0] == fence[0] and stripped == delimiter[0] and len(stripped) >= len(fence):
                fence = ""
            continue
        if stripped and not delimiter and not line.startswith(("    ", "\t")) and not NON_PROSE.match(stripped):
            paragraph.append(stripped)
            continue
        text = " ".join(" ".join(paragraph).split())
        if len(text) >= 160 and len(text.split()) >= 25:
            yield text
        paragraph.clear()
        if delimiter:
            fence = delimiter[0]


def static_test_cases(source):
    for match in TEST_CASE_START.finditer(source):
        indent = match[1]
        # Review complete conventional blocks only. Comparing the whole body
        # keeps a same-title case with different assertions out of the warning.
        closing = re.compile(r"(?m)^" + re.escape(indent) + r"}\);[ \t]*$")
        end = closing.search(source, match.end())
        if end and end.end() - match.start() <= 4000:
            case = source[match.start():end.end()]
            if not TEST_CASE_START.search(case, match.end() - match.start()):
                yield "\n".join(line.removeprefix(indent).rstrip() for line in case.splitlines())


def content_fingerprints(path, source):
    kind = review_kind(path)
    if not kind:
        return {}
    blocks = static_test_cases(source) if kind == "test case" else markdown_paragraphs(source)
    return dict(Counter(hashlib.sha256(block.encode()).hexdigest() for block in blocks))


def review_source(path):
    absolute = ROOT / path
    if absolute.is_file() and not absolute.is_symlink():
        try:
            with absolute.open("r", encoding="utf-8", errors="replace") as file:
                return file.read(2 * 1024 * 1024)
        except FileNotFoundError:
            pass
    return ""


def patch_review_source(source, hunks):
    """Reconstruct ordinary unified hunks when their context is unambiguous."""
    lines, cursor = source.splitlines(), 0
    for anchor, original, replacement in hunks:
        if anchor == "*** End of File":
            continue
        if anchor.startswith("@@ "):
            indices = [i + 1 for i in range(cursor, len(lines)) if lines[i] == anchor[3:]]
            if len(indices) != 1:
                return None
            cursor = indices[0]
        if not original:
            # A context-free addition is safe to review only for a new file.
            if lines:
                return None
            index = cursor
        else:
            starts = [i for i in range(cursor, len(lines) - len(original) + 1)
                      if lines[i:i + len(original)] == original]
            if len(starts) != 1:
                return None
            index = starts[0]
        lines[index:index + len(original)] = replacement
        cursor = index + len(replacement)
    return "\n".join(lines)


def duplicate_reviews(before, after):
    prose_paths = [path for path in after if review_kind(Path(path)) == "prose paragraph"]
    prose_before = Counter()
    prose_after = Counter()
    for path in prose_paths:
        prose_before.update(before.get(path, {}))
        prose_after.update(after[path])
    for filename, fingerprints in after.items():
        kind = review_kind(Path(filename))
        previous = before.get(filename, {})
        older, current = (prose_before, prose_after) if kind == "prose paragraph" else (previous, fingerprints)
        duplicates = sum(1 for block, count in fingerprints.items()
                         if count > previous.get(block, 0) and current[block] > max(1, older.get(block, 0)))
        if duplicates:
            yield f"{filename} has {duplicates} new repeated {kind}(s)"


def patch_duplicate_reviews(changes):
    reviewable = [change for change in changes if review_kind(change[0])]
    if not reviewable:
        return
    before = content_inventory()
    after = before.copy()
    for path, new, added, _, hunks in reviewable:
        original = "" if new else review_source(path)
        updated = added if new or hunks is None else patch_review_source(original, hunks)
        if updated is None:
            return
        after[str(path)] = content_fingerprints(path, updated)
    yield from duplicate_reviews(before, after)


def write_review(event, messages):
    messages = list(messages)
    if messages:
        prefix = "Review repeated content in the workstream files. Revise the existing section "
        print(json.dumps({"hookSpecificOutput": {
            "hookEventName": event,
            "additionalContext": prefix + "or reuse its coverage where it already fits: " + "; ".join(messages),
        }}))


def content_inventory():
    return {str(path): content_fingerprints(path, review_source(path))
            for path in OWNERS["test"] | OWNERS["text reference"] if review_kind(path)}


def project_paths():
    git_paths = subprocess.check_output(
        ["git", "ls-files", "--cached", "--others", "--exclude-standard", "-z"], cwd=ROOT,
    )
    candidates = {Path(os.fsdecode(name)) for name in git_paths.split(b"\0") if name}
    # The local reference pack is ignored by Git but participates in the policy.
    for directory in ("docs", "output", "sites"):
        for parent, folders, files in os.walk(ROOT / directory):
            folders[:] = [name for name in folders if name not in IGNORED_DIRECTORIES]
            if Path(parent) == ROOT / "docs/output" and ".tmp" in folders:
                folders.remove(".tmp")
            candidates.update((Path(parent) / name).relative_to(ROOT) for name in files)
    return candidates


def project_inventory():
    """Keep path roles and declaration counts only. Avoid reading receipt contents."""
    inventory = {}
    for path in project_paths():
        role = file_role(path)
        # Historical output includes copied implementations and generated JS.
        # Their filenames participate, but their contents aren't source inputs.
        source = path.parts[:2] not in {("docs", "output"), ("docs", "design")}
        pattern = declaration_pattern(path) if source and path not in OWNERS["test"] else None
        if not role and not pattern:
            continue
        absolute = ROOT / path
        if not (absolute.is_file() or absolute.is_symlink()):
            continue
        count = 0
        if pattern and not absolute.is_symlink():
            try:
                with absolute.open("r", encoding="utf-8", errors="replace") as file:
                    count = sum(1 for _ in pattern.finditer(file.read(512 * 1024)))
            except FileNotFoundError:
                continue
        inventory[str(path)] = count
    return inventory


def inventory_violations(before, after):
    for filename, count in after.items():
        path = Path(filename)
        if filename not in before:
            role = new_file_role(path, count)
        else:
            role = "test" if count > before[filename] else None
        if role and path not in OWNERS[role]:
            yield path, role


def snapshot_directory():
    state = Path(tempfile.gettempdir()) / f"jambo-finance-file-cap-{os.getuid()}"
    state.mkdir(mode=0o700, exist_ok=True)
    return state


def snapshot_path(event):
    key = json.dumps([str(ROOT), event["session_id"], event["tool_use_id"]])
    return snapshot_directory() / (hashlib.sha256(key.encode()).hexdigest() + ".json")


def discard_stale_snapshots():
    cutoff = time.time() - 86400
    for snapshot in snapshot_directory().glob("*.json"):
        try:
            if snapshot.stat().st_mtime < cutoff:
                snapshot.unlink()
        except FileNotFoundError:
            pass


def review_violations(event_name, violations):
    problems = []
    for path, role in sorted(set(violations)):
        owner = owning_file(path, role)
        problems.append(f"{path} → {owner}" if owner else f"{path} (unregistered {role})")
    if not problems:
        return False
    reason = "Use the registered workstream file: " + "; ".join(problems) + ". "
    reason += "For a distinct new workstream, register its paths and record ownership on the execution board."
    context = {"hookEventName": event_name, "additionalContext": GUIDANCE}
    response = {"hookSpecificOutput": context}
    if event_name == "PreToolUse":
        context.update(permissionDecision="deny", permissionDecisionReason=reason)
    else:
        response.update(
            decision="block",
            reason=reason + " The completed tool action is still on disk. Reconcile only your own edits.",
        )
    print(json.dumps(response))
    return True


def main():
    event = json.load(sys.stdin)
    name = event["hook_event_name"]
    if name in {"SessionStart", "UserPromptSubmit", "SubagentStart"}:
        if name == "SessionStart":
            discard_stale_snapshots()
        print(json.dumps({"hookSpecificOutput": {"hookEventName": name, "additionalContext": GUIDANCE}}))
    elif name == "PreToolUse":
        tool = event.get("tool_name", "")
        inputs = event.get("tool_input", {})
        cwd = Path(event["cwd"])
        if tool == "apply_patch":
            changes = list(patch_changes(inputs.get("command", ""), cwd))
            if not review_violations(name, patch_violations(changes)):
                write_review(name, patch_duplicate_reviews(changes))
        elif not review_violations(name, editor_violations(tool, inputs, cwd)):
            snapshot_path(event).write_text(json.dumps({
                "paths": project_inventory(), "content": content_inventory(),
            }))
    elif name == "PostToolUse":
        snapshot = snapshot_path(event)
        if snapshot.is_file():
            try:
                before = json.loads(snapshot.read_text())
                if isinstance(before, dict) and "paths" in before:
                    if not review_violations(name, inventory_violations(before["paths"], project_inventory())):
                        write_review(name, duplicate_reviews(before["content"], content_inventory()))
            finally:
                snapshot.unlink(missing_ok=True)


if __name__ == "__main__":
    main()
