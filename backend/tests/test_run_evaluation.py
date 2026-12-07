"""The ON-24 evaluation runner behaves, without a network.

The runner's job is to produce a number somebody will ship, so what is
tested here is every step between a retrieval score and that number:

* the threshold comparison, asserted against `QAController.ask` itself
  rather than against a copy of its wording - the boundary between `<`
  and `<=` is one question's worth of error in every figure the script
  prints;
* the sweep and the selection rule, over fixed scores whose right answer
  can be worked out by hand;
* the citation match, which is the difference between "retrieval found
  the right section" and "the model used it";
* what the Vector Database is asked for and how many sections reach the
  prompt - `--retrieval-depth` has to arrive, and the contracts' top five
  is what the model may be given however deep the query went;
* and that importing the script neither reads a `.env` nor calls a
  provider.

Nothing here calls OpenAI or Ollama. The measurement itself cannot be
tested from here - it needs an indexed knowledge base, a key and a local
model, which is why it is a script and not a test.
"""

from __future__ import annotations

import importlib.util
import json
import subprocess
import sys

import pytest

from app.config import REPO_ROOT
from app.services.llm.gateway import Citation, GatewayResult
from app.services.qa.controller import QAController
from app.services.retrieval import TOP_K, RetrievedSection

SCRIPT_PATH = REPO_ROOT / "scripts" / "run_evaluation.py"


def _load_script():
    """Import the developer script by path; scripts/ is not a package."""
    spec = importlib.util.spec_from_file_location("run_evaluation", SCRIPT_PATH)
    module = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = module
    spec.loader.exec_module(module)
    return module


runner = _load_script()


# --- importing it must be harmless --------------------------------------

#: Imports the script in a fresh interpreter and reports what the import
#: did to the environment. Two signals, because neither alone is enough:
#:
#: * `dotenv_calls` - `dotenv.load_dotenv` called while the module body
#:   runs. This is the defect itself, and it shows up whether or not the
#:   machine has a `.env` to read.
#: * `names_added_or_changed` - what the import actually put into
#:   `os.environ`. This is the symptom eleven other tests saw, and it is
#:   live only where a `.env` exists, which is why it is the second
#:   assertion and not the only one.
#:
#: It reports variable NAMES and never values: a leaked `.env` carries
#: `AUTH_SECRET_KEY`, `EMBEDDING_API_KEY` and the seed passwords, and a
#: failing test prints its output.
_IMPORT_PROBE = """
import importlib.util, json, os, sys

calls = []
try:
    import dotenv
except ImportError:
    importable = False
else:
    importable = True
    _real = dotenv.load_dotenv

    def _recording_load(*args, **kwargs):
        calls.append(True)
        return _real(*args, **kwargs)

    dotenv.load_dotenv = _recording_load

before = dict(os.environ)
spec = importlib.util.spec_from_file_location("run_evaluation_probe", sys.argv[1])
module = importlib.util.module_from_spec(spec)
sys.modules[spec.name] = module
spec.loader.exec_module(module)
after = dict(os.environ)

print(json.dumps({
    "dotenv_importable": importable,
    "dotenv_calls": len(calls),
    "names_added_or_changed": sorted(n for n in after if before.get(n) != after[n]),
    "names_removed": sorted(n for n in before if n not in after),
}))
"""

#: The child gets only what an interpreter needs to start, so nothing a
#: `.env` would set is already in its environment. `load_dotenv` defaults
#: to `override=False`, so a variable the parent already holds is left
#: alone - which is exactly how the first version of this test came to
#: pass with the bug in place.
_PROBE_ENV_NAMES = (
    "PATH",
    "SYSTEMROOT",
    "SystemRoot",
    "WINDIR",
    "COMSPEC",
    "TEMP",
    "TMP",
    "HOME",
    "LANG",
)


def _import_in_a_fresh_interpreter() -> dict:
    import os

    env = {name: os.environ[name] for name in _PROBE_ENV_NAMES if name in os.environ}
    env["PYTHONIOENCODING"] = "utf-8"
    env["PYTHONDONTWRITEBYTECODE"] = "1"
    finished = subprocess.run(
        [sys.executable, "-I", "-c", _IMPORT_PROBE, str(SCRIPT_PATH)],
        capture_output=True,
        text=True,
        env=env,
        timeout=120,
    )
    assert finished.returncode == 0, (
        f"importing the script failed outright:\n{finished.stdout}\n{finished.stderr}"
    )
    return json.loads(finished.stdout.strip().splitlines()[-1])


def test_importing_the_script_reads_no_env_file():
    """The regression test for the bug `alpha_smoke_test.py` records.

    That script's first version called `load_dotenv` at module scope, so
    importing it from a test copied `.env` into `os.environ` for every
    other test in the process and eleven of them failed - on configured
    machines only. This one keeps `load_dotenv` inside a function, and
    this is what holds it there.

    The import happens in a child interpreter with a bare environment,
    and that is the whole point. Checking it in this process cannot work:
    this module imports the script at its own top, before any test runs,
    so a second import finds `.env`'s variables already set and
    `load_dotenv`, which does not override by default, changes nothing. A
    guard written that way holds with the bug restored, which was
    measured rather than supposed.
    """
    probe = _import_in_a_fresh_interpreter()

    assert probe["dotenv_calls"] == 0, (
        "importing the script called load_dotenv; it belongs in load_environment, called from main"
    )
    assert probe["names_added_or_changed"] == []
    assert probe["names_removed"] == []
    # If this is ever False the first assertion above is vacuous, and the
    # defect would instead surface as an ImportError from the probe.
    assert probe["dotenv_importable"] is True


def test_the_script_holds_no_settings_read_at_import_time():
    assert not any(
        name
        for name, value in vars(runner).items()
        if type(value).__name__ == "Settings" and not name.startswith("__")
    )


# --- the threshold comparison, against the QA Controller ----------------


class _StubGateway:
    """Records whether it was asked anything at all."""

    def __init__(self) -> None:
        self.asked: list[str] = []

    def answer(self, question, sections):
        self.asked.append(question)
        return GatewayResult(answer="an answer", citations=[], fallback=False)


def _section(score: float, *, heading: str = "4.1 PAID TIME OFF", document: str = "04.pdf"):
    return RetrievedSection(
        section_id=1,
        document_id=1,
        document=document,
        heading=heading,
        position=1,
        text="a section",
        score=score,
        distance=1.0 - score,
    )


@pytest.mark.parametrize(
    ("score", "threshold"),
    [
        (0.420, 0.420),  # exactly on it: the Controller asks
        (0.4199999, 0.420),  # a hair below: it does not
        (0.419, 0.420),
        (0.421, 0.420),
        (0.0, 0.0),
        (-0.1, 0.0),
        (1.0, 0.420),
        (0.1, 0.420),
    ],
)
def test_routed_to_the_model_matches_the_qa_controller(monkeypatch, score, threshold):
    """The script's own comparison must be the Controller's, boundary included.

    This is the test that keeps the measurement honest. The script
    replays one run at every candidate threshold instead of re-running
    thirty questions per candidate, which is only valid while its
    comparison is the same comparison the shipped system makes. A `<=`
    here and a `<` there would shift every figure in the results document
    by one question, and nothing else in the suite would notice.
    """
    monkeypatch.setattr(
        "app.services.qa.controller.retrieve",
        lambda question, session, limit=5: [_section(score)],
    )
    gateway = _StubGateway()
    controller = QAController(gateway=gateway, threshold=threshold)

    answer = controller.ask("a question", session=None)

    asked_by_the_controller = bool(gateway.asked)
    assert asked_by_the_controller is not answer.fallback
    assert runner.routed_to_the_model(score, threshold) is asked_by_the_controller


def test_nothing_retrieved_is_a_fallback_at_every_threshold(monkeypatch):
    """The Controller's other early return, which the sweep must agree with."""
    monkeypatch.setattr("app.services.qa.controller.retrieve", lambda question, session: [])
    gateway = _StubGateway()

    answer = QAController(gateway=gateway, threshold=-1.0).ask("a question", session=None)

    assert answer.fallback is True
    assert gateway.asked == []
    assert runner.routed_to_the_model(None, -1.0) is False
    assert runner.routed_to_the_model(None, 0.0) is False


# --- matching a citation to a section -----------------------------------


@pytest.mark.parametrize(
    ("heading", "expected"),
    [
        ("4.1 PAID TIME OFF", "4.1"),
        ("  7.7 REPORTING AN INCIDENT", "7.7"),
        ("8.10 SOMETHING", "8.10"),
        ("1.2.3 DEEPER", "1.2.3"),
        ("LARKFIELD SYSTEMS EMPLOYEE HANDBOOK", None),
        ("", None),
        (None, None),
    ],
)
def test_section_number_reads_the_leading_number(heading, expected):
    assert runner.section_number(heading) == expected


@pytest.mark.parametrize(
    ("cited", "expected", "same"),
    [
        ("04-time-off-and-leave.pdf", "04-time-off-and-leave.txt", True),
        ("04-TIME-OFF-AND-LEAVE.PDF", "04-time-off-and-leave.txt", True),
        ("04-time-off-and-leave.txt", "04-time-off-and-leave.txt", True),
        ("05-benefits-and-wellbeing.pdf", "04-time-off-and-leave.txt", False),
        (None, "04-time-off-and-leave.txt", False),
        ("04-time-off-and-leave.pdf", None, False),
    ],
)
def test_same_document_compares_stems(cited, expected, same):
    """The question set names the TXT sources; the PDFs were uploaded."""
    assert runner.same_document(cited, expected) is same


def test_a_section_ref_needs_both_the_number_and_the_document():
    ref = runner.SectionRef("4.1 PAID TIME OFF", "04-time-off-and-leave.pdf")
    assert ref.names("4.1", "04-time-off-and-leave.txt") is True
    # The right number in the wrong document is not the right section:
    # every handbook document numbers its own sections.
    assert ref.names("4.1", "05-benefits-and-wellbeing.txt") is False
    assert ref.names("4.2", "04-time-off-and-leave.txt") is False


def test_rank_of_expected_is_one_based_and_none_when_absent():
    retrieved = [
        runner.SectionRef("5.3 RETIREMENT", "05-benefits-and-wellbeing.pdf", 0.6),
        runner.SectionRef("4.1 PAID TIME OFF", "04-time-off-and-leave.pdf", 0.5),
    ]
    assert runner.rank_of_expected(retrieved, "4.1", "04-time-off-and-leave.txt") == 2
    assert runner.rank_of_expected(retrieved, "5.3", "05-benefits-and-wellbeing.txt") == 1
    assert runner.rank_of_expected(retrieved, "4.4", "04-time-off-and-leave.txt") is None
    assert runner.rank_of_expected(retrieved, None, None) is None


# --- the sweep and the selection rule -----------------------------------


def _result(name: str, score: float | None, answerable: bool, **kwargs) -> object:
    return runner.Result(
        id=name,
        question=f"{name}?",
        answerable=answerable,
        top_score=score,
        **kwargs,
    )


#: Two distributions that separate cleanly, so the expected answer is
#: arithmetic rather than a reading of the code. The answerable questions
#: sit at 0.50 and 0.60, the unanswerable at 0.20 and 0.30, so every
#: threshold in [0.305, 0.500] on the 0.005 grid routes all four
#: correctly: 40 values, and the middle one - index 20 of 0, ..., 39 - is
#: 0.405.
SEPARABLE = [
    _result("A1", 0.50, True),
    _result("A2", 0.60, True),
    _result("U1", 0.20, False),
    _result("U2", 0.30, False),
]


def test_sweep_counts_only_the_threshold_decision():
    rows = {row.threshold: row for row in runner.sweep(SEPARABLE)}
    at = rows[0.400]
    assert (at.answerable_routed, at.answerable_total) == (2, 2)
    assert (at.unanswerable_refused, at.unanswerable_total) == (2, 2)
    assert at.correct == 4
    assert at.total == 4

    # Raising the threshold past a score refuses that question: at 0.600
    # A1 (0.50) is already out and A2 (0.60) is exactly on it, so still in.
    assert rows[0.600].answerable_routed == 1
    assert rows[0.600].answerable_refused == 1
    assert rows[0.605].answerable_routed == 0


def test_sweep_includes_thresholds_either_side_of_every_score():
    rows = runner.sweep(SEPARABLE)
    assert rows[0].answerable_routed == 2
    assert rows[0].unanswerable_refused == 0
    assert rows[-1].answerable_routed == 0
    assert rows[-1].unanswerable_refused == 2


def test_breakpoints_collapse_the_sweep_without_losing_a_verdict():
    rows = runner.sweep(SEPARABLE)
    collapsed = runner.breakpoints(rows)
    assert len(collapsed) < len(rows)
    # Every row of the full sweep is covered by exactly one range, with
    # the same verdict.
    for row in rows:
        covering = [
            entry for entry in collapsed if entry[0] - 1e-9 <= row.threshold <= entry[1] + 1e-9
        ]
        assert len(covering) == 1
        assert covering[0][2].answerable_routed == row.answerable_routed
        assert covering[0][2].unanswerable_refused == row.unanswerable_refused


def test_distributions_separate_says_so_when_they_do():
    assert runner.distributions_separate(SEPARABLE) is True


def test_distributions_overlap_is_reported_rather_than_smoothed_over():
    overlapping = [
        _result("A1", 0.40, True),
        _result("A2", 0.60, True),
        _result("U1", 0.50, False),
    ]
    assert runner.distributions_separate(overlapping) is False
    choice = runner.choose_threshold(overlapping)
    assert choice.separable is False


def test_choose_threshold_refuses_no_answerable_question():
    choice = runner.choose_threshold(SEPARABLE)
    assert choice.row.answerable_refused == 0
    assert choice.row.answerable_routed == 2
    assert choice.row.unanswerable_refused == 2
    assert choice.refuses_an_answerable_question is False


def test_choose_threshold_sits_in_the_middle_of_the_band_not_on_a_score():
    """The chosen value must not be an observed score.

    The top of the band is the lowest answerable score itself, which has
    no margin at all: the next question phrased slightly differently
    scores slightly lower and gets refused. So the rule takes the middle.
    """
    choice = runner.choose_threshold(SEPARABLE)
    assert 0.30 < choice.threshold < 0.50
    assert choice.threshold not in {0.20, 0.30, 0.50, 0.60}
    assert choice.threshold == pytest.approx(0.405)


def test_choose_threshold_reports_what_the_rule_costs():
    """Where a stricter value would route more, the output has to say so.

    A1 at 0.40 scores below U1 at 0.50, so no threshold keeps every
    answerable question and refuses every unanswerable one. Keeping both
    answerable questions means letting U1 through: 2 of 3. A threshold
    above 0.50 refuses U1 and A1 both: also 2 of 3. The rule prefers the
    first, and the second must appear in the Choice so the trade is
    visible rather than asserted.
    """
    overlapping = [
        _result("A1", 0.40, True),
        _result("A2", 0.60, True),
        _result("U1", 0.50, False),
    ]
    choice = runner.choose_threshold(overlapping)
    assert choice.row.answerable_refused == 0
    assert choice.row.unanswerable_refused == 0
    assert choice.best_correct >= choice.row.correct
    assert choice.best_correct_row.answerable_refused >= 1


def test_choose_threshold_reports_the_fully_inverted_case_honestly():
    """The worst case: the answerable question scores below the unanswerable one.

    A1 at 0.10 and U1 at 0.80. Routing A1 to the model needs a threshold
    at or below 0.10; refusing U1 needs one above 0.80. The two are
    disjoint, so **no threshold gets both** - one of two is the ceiling,
    and the output has to say so rather than present its pick as a
    separation. The rule still keeps A1, because the Gateway is the second
    defence on U1's side and there is none on A1's.
    """
    inverted = [
        _result("A1", 0.10, True),
        _result("U1", 0.80, False),
    ]
    choice = runner.choose_threshold(inverted)

    assert choice.row.answerable_refused == 0
    assert choice.row.unanswerable_refused == 0
    assert choice.row.correct == 1
    assert choice.best_correct == 1, "no threshold can get both of these right"
    assert choice.best_correct_row.answerable_refused == 1
    assert choice.separable is False


def test_choose_threshold_reports_the_nearest_score_either_side():
    choice = runner.choose_threshold(SEPARABLE)
    assert choice.nearest_below == ("U2", 0.30)
    assert choice.nearest_above == ("A1", 0.50)


def test_choose_threshold_has_nothing_to_say_about_an_empty_run():
    assert runner.choose_threshold([]) is None
    assert runner.sweep([]) == []


def test_a_score_of_none_never_reaches_the_model_and_is_still_counted():
    """A question retrieval failed on must not look like a refused one.

    It counts as not routed at every threshold - which is what the QA
    Controller does - but the run reports an error for it, so the sweep
    is marked incomplete rather than quietly one question short.
    """
    results = [*SEPARABLE, _result("A3", None, True, error="retrieval failed: boom")]
    rows = {row.threshold: row for row in runner.sweep(results)}
    assert rows[0.400].answerable_routed == 2
    assert rows[0.400].answerable_total == 3
    assert rows[0.400].answerable_refused == 1


# --- outcomes -----------------------------------------------------------


def test_outcome_separates_the_two_kinds_of_fallback():
    """Below the threshold and the Gateway declining are different facts.

    The employee sees the same message either way, which is the design.
    The measurement must not: one says the handbook does not cover the
    question, the other says the model was asked and its answer did not
    survive.
    """
    below = _result("U1", 0.10, False, gateway_fallback=False)
    assert runner.outcome_at(below, 0.42) == "below_threshold"

    declined = _result("U2", 0.50, False, gateway_fallback=True, gateway_reason="no citation")
    assert runner.outcome_at(declined, 0.42) == "gateway_fallback"

    answered = _result("A1", 0.50, True, gateway_fallback=False)
    assert runner.outcome_at(answered, 0.42) == "answered"

    not_asked = _result("A2", 0.50, True)
    assert runner.outcome_at(not_asked, 0.42) == "model_not_asked"


# --- the measured record ------------------------------------------------


def test_measure_one_records_retrieval_and_the_citation_separately(monkeypatch):
    """The two judgements the ticket says to keep apart.

    Retrieval put the expected section second; the model cited only the
    first. So `expected_rank` is 2 and `citation_correct` is False, and a
    run that collapsed them would report this as a retrieval failure.
    """
    sections = [
        _section(0.61, heading="5.3 RETIREMENT", document="05-benefits-and-wellbeing.pdf"),
        _section(0.55, heading="4.1 PAID TIME OFF", document="04-time-off-and-leave.pdf"),
    ]
    monkeypatch.setattr(
        "app.services.retrieval.retrieve",
        lambda question, session, limit=5: sections,
    )

    class _Gateway:
        def __init__(self, provider):
            self.provider = provider

        def answer(self, question, prompt_sections):
            assert [s.heading for s in prompt_sections] == [
                "5.3 RETIREMENT",
                "4.1 PAID TIME OFF",
            ]
            return GatewayResult(
                answer="Twenty days.",
                citations=[Citation(1, "5.3 RETIREMENT", "05-benefits-and-wellbeing.pdf")],
                fallback=False,
            )

    monkeypatch.setattr("app.services.llm.gateway.LLMGateway", _Gateway)
    monkeypatch.setattr("app.services.llm.get_provider", lambda *a, **k: object())

    result = runner.measure_one(
        {
            "id": "EVAL-07",
            "question": "How many days of paid time off?",
            "answerable": True,
            "source_section": "4.1",
            "source_document": "04-time-off-and-leave.txt",
        },
        session=None,
        ask_the_model=True,
    )

    assert result.top_score == pytest.approx(0.61)
    assert result.expected_rank == 2
    assert result.citation_correct is False
    assert result.gateway_fallback is False
    assert result.answer == "Twenty days."


def test_measure_one_records_a_correct_citation_as_correct(monkeypatch):
    sections = [_section(0.61, heading="4.1 PAID TIME OFF", document="04-time-off-and-leave.pdf")]
    monkeypatch.setattr(
        "app.services.retrieval.retrieve",
        lambda question, session, limit=5: sections,
    )

    class _Gateway:
        def __init__(self, provider):
            pass

        def answer(self, question, prompt_sections):
            return GatewayResult(
                answer="Twenty days.",
                citations=[Citation(1, "4.1 PAID TIME OFF", "04-time-off-and-leave.pdf")],
                fallback=False,
            )

    monkeypatch.setattr("app.services.llm.gateway.LLMGateway", _Gateway)
    monkeypatch.setattr("app.services.llm.get_provider", lambda *a, **k: object())

    result = runner.measure_one(
        {
            "id": "EVAL-07",
            "question": "How many days of paid time off?",
            "answerable": True,
            "source_section": "4.1",
            "source_document": "04-time-off-and-leave.txt",
        },
        session=None,
        ask_the_model=True,
    )
    assert result.expected_rank == 1
    assert result.citation_correct is True


# --- what the Vector Database is asked for, and what reaches the prompt --


class _RecordingRetrieve:
    """Stands in for `retrieve` and keeps what it was asked for.

    It honours `limit` the way the real Retrieval Service does - the
    Vector Database is asked for that many vectors and cannot return more
    - because a stub that ignores `limit` makes the script's own `[:TOP_K]`
    unreachable, and a slice that never cuts anything cannot be tested.
    """

    def __init__(self, sections):
        self.sections = list(sections)
        self.limits: list[int | None] = []

    def __call__(self, question, session, limit=None):
        self.limits.append(limit)
        return self.sections if limit is None else self.sections[:limit]


def _ten_sections() -> list:
    """Ten retrievable sections, descending, all in one document.

    More than `TOP_K`, so what the script keeps is visible: the headings
    are 6.1 to 6.10 in order, and the scores fall, so both the count and
    the identity of the five that survive can be asserted.
    """
    return [
        _section(
            0.90 - index * 0.01,
            heading=f"6.{index + 1} SECTION {index + 1}",
            document="06-code-of-conduct.pdf",
        )
        for index in range(10)
    ]


class _CountingGateway:
    """Records how many sections each prompt carried."""

    last_prompt_headings: list[str] = []

    def __init__(self, provider):
        pass

    def answer(self, question, prompt_sections):
        type(self).last_prompt_headings = [s.heading for s in prompt_sections]
        return GatewayResult(answer="an answer", citations=[], fallback=False)


def _measure_with(monkeypatch, retrieve, *, depth=None):
    monkeypatch.setattr("app.services.retrieval.retrieve", retrieve)
    monkeypatch.setattr("app.services.llm.gateway.LLMGateway", _CountingGateway)
    monkeypatch.setattr("app.services.llm.get_provider", lambda *a, **k: object())
    _CountingGateway.last_prompt_headings = []
    return runner.measure_one(
        {
            "id": "EVAL-13",
            "question": "What counts as a conflict of interest?",
            "answerable": True,
            "source_section": "6.6",
            "source_document": "06-code-of-conduct.txt",
        },
        session=None,
        ask_the_model=True,
        depth=depth,
    )


def test_the_contracts_fix_retrieval_at_five():
    """The number the two tests below are about, named once."""
    assert TOP_K == 5


def test_measure_one_asks_for_the_contractual_five_when_no_depth_is_given(monkeypatch):
    """No `--retrieval-depth` must mean the query the shipped system makes.

    The script's default is the contractual depth, so an ordinary
    measurement run measures the system rather than a deeper variant of
    it. Nothing else in the suite looks at the argument `retrieve` is
    given, so this is the only thing standing between "the default is
    five" and a silent change to it.
    """
    retrieve = _RecordingRetrieve(_ten_sections())

    result = _measure_with(monkeypatch, retrieve)

    assert retrieve.limits == [TOP_K]
    assert len(result.retrieved) == TOP_K
    assert len(_CountingGateway.last_prompt_headings) == TOP_K


def test_retrieval_depth_queries_deeper_and_still_keeps_only_the_top_five(monkeypatch):
    """`--retrieval-depth 10` changes the query, never the prompt's size.

    Two separate things, and each has defeated a test here: the depth has
    to reach `retrieve`, and the ten sections it can then return have to
    be cut back to the contractual five before the prompt is built. A
    measurement that fed ten sections to the model would not be measuring
    the shipped pipeline at all.
    """
    retrieve = _RecordingRetrieve(_ten_sections())

    result = _measure_with(monkeypatch, retrieve, depth=10)

    assert retrieve.limits == [10], "the depth never reached the Retrieval Service"
    assert [ref.heading for ref in result.retrieved] == [
        "6.1 SECTION 1",
        "6.2 SECTION 2",
        "6.3 SECTION 3",
        "6.4 SECTION 4",
        "6.5 SECTION 5",
    ]
    assert _CountingGateway.last_prompt_headings == [
        "6.1 SECTION 1",
        "6.2 SECTION 2",
        "6.3 SECTION 3",
        "6.4 SECTION 4",
        "6.5 SECTION 5",
    ]
    assert result.top_score == pytest.approx(0.90)
    # The expected section was retrieved sixth and then cut, which is a
    # retrieval miss and must be recorded as one rather than as a rank.
    assert result.expected_rank is None


def test_measure_one_never_asks_the_model_in_retrieval_only_mode(monkeypatch):
    sections = [_section(0.61)]
    monkeypatch.setattr(
        "app.services.retrieval.retrieve",
        lambda question, session, limit=5: sections,
    )

    def _never(*args, **kwargs):
        raise AssertionError("the model must not be asked in retrieval-only mode")

    monkeypatch.setattr("app.services.llm.gateway.LLMGateway", _never)
    monkeypatch.setattr("app.services.llm.get_provider", _never)

    result = runner.measure_one(
        {"id": "EVAL-01", "question": "When?", "answerable": True, "source_section": "1.2"},
        session=None,
        ask_the_model=False,
    )
    assert result.top_score == pytest.approx(0.61)
    assert result.gateway_fallback is None
    assert result.citation_correct is None


def test_measure_one_records_a_retrieval_failure_rather_than_raising(monkeypatch):
    def _boom(question, session, limit=5):
        raise RuntimeError("the Embedding API is down")

    monkeypatch.setattr("app.services.retrieval.retrieve", _boom)

    result = runner.measure_one(
        {"id": "EVAL-01", "question": "When?", "answerable": True},
        session=None,
        ask_the_model=True,
    )
    assert result.error is not None
    assert "the Embedding API is down" in result.error
    assert result.top_score is None


# --- round-tripping a run -----------------------------------------------


def test_a_result_survives_json_so_a_sweep_can_be_replayed():
    original = runner.Result(
        id="EVAL-07",
        question="How many days?",
        answerable=True,
        expected_section="4.1",
        expected_document="04-time-off-and-leave.txt",
        top_score=0.679,
        retrieved=[runner.SectionRef("4.1 PAID TIME OFF", "04-time-off-and-leave.pdf", 0.679)],
        expected_rank=1,
        gateway_fallback=False,
        cited=[runner.SectionRef("4.1 PAID TIME OFF", "04-time-off-and-leave.pdf")],
        citation_correct=True,
        answer="Twenty days.",
        seconds=4.2,
    )
    restored = runner.result_from_json(json.loads(json.dumps(original.as_json())))

    assert restored.as_json() == original.as_json()
    assert runner.outcome_at(restored, 0.42) == "answered"
    assert runner.rank_of_expected(restored.retrieved, "4.1", "04-time-off-and-leave.txt") == 1


# --- the question set the script runs -----------------------------------


def test_the_shipped_question_set_loads_with_its_thirty_questions():
    questions = runner.load_questions()
    assert len(questions) == 30
    assert sum(1 for q in questions if q["answerable"]) == 20
    assert sum(1 for q in questions if not q["answerable"]) == 10


def test_main_can_sweep_a_recorded_run_without_touching_a_provider(tmp_path, capsys):
    """`--replay` is what makes the results document reproducible.

    It also proves the printing path works on real shapes: a run that
    cannot be replayed is a run whose figures nobody can check.
    """
    payload = {
        "questions": "fixtures",
        "configured_threshold": 0.22,
        "results": [result.as_json() for result in SEPARABLE],
    }
    recorded = tmp_path / "results.json"
    recorded.write_text(json.dumps(payload), encoding="utf-8")

    exit_code = runner.main(["--replay", str(recorded)])

    assert exit_code == 0
    printed = capsys.readouterr().out
    assert "recommended threshold: 0.405" in printed
    assert "(shipped: 0.220)" in printed
    assert "the model was not asked" in printed


def test_a_replay_with_a_failed_question_reports_a_non_zero_exit(tmp_path, capsys):
    payload = {
        "questions": "fixtures",
        "configured_threshold": 0.22,
        "results": [
            *[result.as_json() for result in SEPARABLE],
            _result("A3", None, True, error="retrieval failed: boom").as_json(),
        ],
    }
    recorded = tmp_path / "results.json"
    recorded.write_text(json.dumps(payload), encoding="utf-8")

    assert runner.main(["--replay", str(recorded)]) == 1
    assert "the sweep above is incomplete" in capsys.readouterr().out
