"""The GitHub templates point at files and commands that exist.

A template is read by somebody who does not yet know the project, which is
exactly when a path that goes nowhere costs the most: they cannot tell
whether they have misread the instruction or the instruction is wrong.

This is not a hypothetical. The pull request template arrived referencing
`docs/ARCHITECTURE.md` while that file was still sitting unmerged in
another branch, so for four days the checklist pointed at nothing. Nothing
failed, because no test read the templates.

These check references, not wording. Whether a checklist asks for the right
things is a judgement for the team; what a test can do is make sure every
path it names is really there and every command it tells somebody to run
really exists.
"""

import json
import re

import pytest

from app.config import REPO_ROOT

GITHUB = REPO_ROOT / ".github"

TEMPLATES = [
    GITHUB / "pull_request_template.md",
    GITHUB / "ISSUE_TEMPLATE" / "bug_report.md",
    GITHUB / "ISSUE_TEMPLATE" / "task.md",
]

# A backticked token that looks like a repository path: it has a directory
# separator or a file extension we actually keep at the top level. This is
# deliberately narrow - `EMBEDDING_PROVIDER` and `pytest` are backticked too
# and are not paths, and a test that flagged them would be noise nobody
# keeps.
RE_BACKTICKED = re.compile(r"`([^`\n]+)`")
PATH_LIKE = re.compile(r"^[\w./-]+\.(md|docx|png|drawio|toml|json|ya?ml|py|ts|tsx)$")

RE_NPM_SCRIPT = re.compile(r"npm run ([a-z:-]+)")


def _templates_that_exist() -> list:
    return [path for path in TEMPLATES if path.exists()]


def test_the_templates_are_all_present():
    """Named individually, so a deleted one is a failure rather than a skip."""
    missing = [path.name for path in TEMPLATES if not path.exists()]
    assert not missing, f"missing GitHub templates: {missing}"


@pytest.mark.parametrize("template", TEMPLATES, ids=lambda p: p.name)
def test_every_path_a_template_names_exists(template):
    unresolved = []
    for token in RE_BACKTICKED.findall(template.read_text(encoding="utf-8")):
        candidate = token.strip()
        if not PATH_LIKE.match(candidate):
            continue
        if not (REPO_ROOT / candidate).exists():
            unresolved.append(candidate)

    assert not unresolved, (
        f"{template.name} points at {unresolved}, which are not in the repository. "
        "A contributor following it would be sent to a file that is not there."
    )


@pytest.mark.parametrize("template", TEMPLATES, ids=lambda p: p.name)
def test_every_npm_script_a_template_names_exists(template):
    package = json.loads((REPO_ROOT / "frontend" / "package.json").read_text(encoding="utf-8"))
    defined = set(package.get("scripts", {}))

    named = set(RE_NPM_SCRIPT.findall(template.read_text(encoding="utf-8")))
    missing = sorted(named - defined)

    assert not missing, (
        f"{template.name} tells somebody to run {missing}, which "
        f"frontend/package.json does not define. It defines {sorted(defined)}."
    )


def test_the_scan_would_notice_a_path_that_went_missing():
    """The inverse check.

    Both tests above pass by finding nothing, which is also what they do if
    the pattern silently stops matching - so the pattern is exercised here
    against paths whose answers are known.
    """
    assert PATH_LIKE.match("docs/ARCHITECTURE.md")
    assert PATH_LIKE.match("TECHNICAL-DEBT.md")
    assert PATH_LIKE.match("docs/OnboardAI-Interface-Contracts.docx")
    # Backticked things that are not paths, and must not be treated as any.
    assert not PATH_LIKE.match("EMBEDDING_PROVIDER")
    assert not PATH_LIKE.match("pytest")
    assert not PATH_LIKE.match("cd backend && pytest")
    # And a path-shaped name that is genuinely absent is caught.
    assert PATH_LIKE.match("docs/NOT-A-REAL-FILE.md")
    assert not (REPO_ROOT / "docs/NOT-A-REAL-FILE.md").exists()


# --- CODEOWNERS ----------------------------------------------------------

CODEOWNERS = GITHUB / "CODEOWNERS"


def test_codeowners_exists_and_covers_everything():
    assert CODEOWNERS.exists(), "no .github/CODEOWNERS"
    rules = [
        line.split()
        for line in CODEOWNERS.read_text(encoding="utf-8").splitlines()
        if line.strip() and not line.lstrip().startswith("#")
    ]
    assert rules, "CODEOWNERS has no rules, so it requests nobody"

    patterns = [rule[0] for rule in rules]
    assert "*" in patterns, "CODEOWNERS covers no catch-all pattern, so most files have no owner"

    for rule in rules:
        owners = rule[1:]
        assert owners, f"the {rule[0]} rule names no owner"
        for owner in owners:
            # A bare username is silently ignored by GitHub; it needs the @.
            assert owner.startswith("@"), f"{owner!r} is not an @username or @org/team"
