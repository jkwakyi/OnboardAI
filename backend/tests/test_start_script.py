"""The one-click launcher's decisions (scripts/start.py).

The launcher itself drives Docker, pip and npm, which a unit test cannot.
What is tested here is everything it decides before running anything: how
it reads and writes `.env`, which Python and Node versions it accepts, and
when it skips an install. Those are the parts that would silently do the
wrong thing on someone else's machine.

Only the standard library is imported, and the module is loaded by path,
the same way `test_alpha_smoke_test.py` loads its script.
"""

import importlib.util
import sys
from pathlib import Path

import pytest

REPO_ROOT = Path(__file__).resolve().parents[2]
SCRIPT_PATH = REPO_ROOT / "scripts" / "start.py"


def _load_script():
    spec = importlib.util.spec_from_file_location("onboardai_start", SCRIPT_PATH)
    module = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = module
    spec.loader.exec_module(module)
    return module


start = _load_script()


def write_example(repo: Path, text: str) -> None:
    (repo / ".env.example").write_text(text, encoding="utf-8")


def env_lines(repo: Path) -> list[str]:
    return (repo / ".env").read_text(encoding="utf-8").splitlines()


# --- reading and writing .env lines ----------------------------------------


def test_a_value_is_read_from_its_line():
    assert start.env_value(["A=1", "B=two"], "B") == "two"


def test_a_commented_line_does_not_count():
    assert start.env_value(["# EMBEDDING_API_KEY=sk-123"], "EMBEDDING_API_KEY") is None


def test_a_key_that_is_a_prefix_of_another_is_not_confused():
    assert start.env_value(["LLM_PROVIDER_X=1"], "LLM_PROVIDER") is None


def test_setting_a_value_replaces_its_line_in_place():
    lines = ["# comment", "A=old", "B=keep"]

    assert start.set_env_value(lines, "A", "new") == ["# comment", "A=new", "B=keep"]


def test_setting_a_missing_value_appends_it():
    assert start.set_env_value(["A=1"], "B", "2") == ["A=1", "B=2"]


# --- preparing .env ---------------------------------------------------------


def test_a_missing_env_is_created_from_the_example(tmp_path):
    write_example(tmp_path, "ONBOARDAI_ENV=development\nSEED_HR_PASSWORD=\n")

    notes = start.prepare_env(tmp_path)

    assert "ONBOARDAI_ENV=development" in env_lines(tmp_path)
    assert any("Created .env" in note for note in notes)


def test_blank_demo_passwords_are_filled_in(tmp_path):
    write_example(tmp_path, "SEED_EMPLOYEE_PASSWORD=\nSEED_HR_PASSWORD=\n")

    start.prepare_env(tmp_path)

    lines = env_lines(tmp_path)
    assert "SEED_EMPLOYEE_PASSWORD=onboardai-employee" in lines
    assert "SEED_HR_PASSWORD=onboardai-hr" in lines


def test_a_new_env_without_a_key_uses_the_mock_embedder(tmp_path):
    write_example(tmp_path, "EMBEDDING_PROVIDER=openai\n# EMBEDDING_API_KEY=\n")

    notes = start.prepare_env(tmp_path)

    assert "EMBEDDING_PROVIDER=mock" in env_lines(tmp_path)
    assert any("mock" in note for note in notes)


def test_a_new_env_with_a_key_keeps_the_real_embedder(tmp_path):
    write_example(tmp_path, "EMBEDDING_PROVIDER=openai\nEMBEDDING_API_KEY=sk-test\n")

    start.prepare_env(tmp_path)

    assert "EMBEDDING_PROVIDER=openai" in env_lines(tmp_path)


def test_an_existing_env_keeps_its_passwords(tmp_path):
    write_example(tmp_path, "SEED_HR_PASSWORD=\n")
    (tmp_path / ".env").write_text("SEED_HR_PASSWORD=my-own\n", encoding="utf-8")

    start.prepare_env(tmp_path)

    assert "SEED_HR_PASSWORD=my-own" in env_lines(tmp_path)


def test_an_existing_env_keeps_its_provider_choice_but_is_warned(tmp_path):
    """Someone's own .env is theirs: the launcher warns rather than rewriting it."""
    (tmp_path / ".env").write_text(
        "EMBEDDING_PROVIDER=openai\nSEED_EMPLOYEE_PASSWORD=a\nSEED_HR_PASSWORD=b\n",
        encoding="utf-8",
    )

    notes = start.prepare_env(tmp_path)

    assert "EMBEDDING_PROVIDER=openai" in env_lines(tmp_path)
    assert any(note.startswith("WARNING") for note in notes)


def test_an_existing_env_with_everything_set_is_left_alone(tmp_path):
    original = "EMBEDDING_PROVIDER=mock\nSEED_EMPLOYEE_PASSWORD=a\nSEED_HR_PASSWORD=b\n"
    (tmp_path / ".env").write_text(original, encoding="utf-8")

    notes = start.prepare_env(tmp_path)

    assert (tmp_path / ".env").read_text(encoding="utf-8") == original
    assert notes == []


def test_no_example_and_no_env_is_a_clear_error(tmp_path):
    with pytest.raises(start.StartError, match=".env.example is missing"):
        start.prepare_env(tmp_path)


def test_the_real_example_file_produces_a_working_env(tmp_path):
    """Run against the repository's actual .env.example, so a change to its
    format that the launcher cannot read fails here rather than on a
    teammate's machine."""
    write_example(tmp_path, (REPO_ROOT / ".env.example").read_text(encoding="utf-8"))

    start.prepare_env(tmp_path)

    lines = env_lines(tmp_path)
    assert start.env_value(lines, "SEED_EMPLOYEE_PASSWORD") == "onboardai-employee"
    assert start.env_value(lines, "SEED_HR_PASSWORD") == "onboardai-hr"
    assert start.env_value(lines, "EMBEDDING_PROVIDER") == "mock"
    assert start.env_value(lines, "LLM_PROVIDER") == "mock"


# --- versions -----------------------------------------------------------------


@pytest.mark.parametrize(
    ("text", "expected"),
    [
        ("Python 3.12.7", (3, 12, 7)),
        ("v22.19.0", (22, 19, 0)),
        ("Python 3.13", (3, 13)),
        ("no version here", ()),
    ],
)
def test_versions_are_read_from_tool_output(text, expected):
    assert start.parse_version(text) == expected


@pytest.mark.parametrize(
    ("version", "supported"),
    [
        ((3, 12, 7), True),
        ((3, 13, 1), True),
        ((3, 11, 9), False),
        ((3, 14, 0), False),
        ((3, 15, 2), False),
        ((), False),
    ],
)
def test_only_the_pythons_the_backend_supports_are_accepted(version, supported):
    assert start.is_supported_python(version) is supported


def test_the_minimum_node_matches_the_readme():
    assert start.MIN_NODE == (22, 19)


# --- skipping installs ---------------------------------------------------------


def test_an_install_is_needed_when_there_is_no_marker(tmp_path):
    source = tmp_path / "pyproject.toml"
    source.write_text("one", encoding="utf-8")

    assert start.needs_install(tmp_path / "marker", source) is True


def test_an_install_is_skipped_when_the_marker_matches(tmp_path):
    source = tmp_path / "pyproject.toml"
    source.write_text("one", encoding="utf-8")
    marker = tmp_path / "marker"
    marker.write_text(start.file_hash(source), encoding="utf-8")

    assert start.needs_install(marker, source) is False


def test_an_install_is_needed_again_when_the_source_changes(tmp_path):
    source = tmp_path / "pyproject.toml"
    source.write_text("one", encoding="utf-8")
    marker = tmp_path / "marker"
    marker.write_text(start.file_hash(source), encoding="utf-8")

    source.write_text("two", encoding="utf-8")

    assert start.needs_install(marker, source) is True


def test_the_virtual_environment_python_is_where_the_platform_puts_it(monkeypatch):
    venv = Path("backend") / ".venv"

    monkeypatch.setattr(start, "WINDOWS", True)
    assert start.venv_python(venv) == venv / "Scripts/python.exe"

    monkeypatch.setattr(start, "WINDOWS", False)
    assert start.venv_python(venv) == venv / "bin/python"


def test_the_launchers_run_this_script():
    windows = (REPO_ROOT / "Start OnboardAI (Windows).bat").read_text(encoding="utf-8")
    mac = (REPO_ROOT / "Start OnboardAI (Mac).command").read_text(encoding="utf-8")

    assert r"scripts\start.py" in windows
    assert "scripts/start.py" in mac
