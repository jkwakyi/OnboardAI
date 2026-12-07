"""Run the evaluation question set and tune the relevance threshold (ON-24).

    python scripts/run_evaluation.py

Asks all thirty questions in `data/evaluation/questions.json` through the
real pipeline - the Embedding API, the Vector Database, the Retrieval
Service and the LLM Gateway - and prints, per question, the top retrieval
score, whether the pipeline answered or fell back, and whether the
citation names the section the question set says answers it.

Then it sweeps the relevance threshold over those scores and reports what
each value would cost. The threshold is the QA Controller's one decision:
below it the LLM is skipped entirely and the employee gets the HR
fallback.

Two things this script is careful about
---------------------------------------
**The LLM is asked regardless of the threshold.** The scores do not depend
on the threshold, and neither does the Gateway's own verdict once it has
the five retrieved sections, so one run can be replayed at every candidate
value. That is why the sweep is arithmetic over recorded results rather
than thirty runs per candidate. The consequence is that this script makes
the threshold comparison itself, in `routed_to_the_model`, instead of
calling the QA Controller - and `test_run_evaluation.py` asserts that
comparison still matches `QAController.ask`, boundary included, because an
off-by-one at `<` versus `<=` would make every number here wrong by one
question.

**Retrieval and generation are judged separately.** `rank_of_expected`
says retrieval found the right section and at what position; `cited` says
the model then used it. The threshold is only about the first. A real
local model can be handed the right section and still answer poorly, and
tuning a retrieval threshold to fix that would be tuning the wrong knob.

What it needs
-------------
A configured `.env` with `EMBEDDING_API_KEY`, PostgreSQL and ChromaDB up,
the handbook uploaded and indexed, and - for the real provider - Ollama
serving `LLM_MODEL`. It reads the databases and calls the two providers;
it writes nothing to either store.

    python scripts/run_evaluation.py --json results.json

`--env` points at the `.env` to read, which must be the one belonging to
the knowledge base being measured - the credentials and the indexed
corpus go together. `--retrieval-only` skips the model, which costs one
embedding call per question and is enough to re-check the score
distribution. `--replay` sweeps a previous run's `--json` output without
asking anything. `--threshold` overrides the value outcomes are reported
at.
"""

from __future__ import annotations

import argparse
import json
import re
import sys
import time
from collections import Counter
from dataclasses import dataclass, field
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(REPO_ROOT / "backend"))

QUESTIONS_PATH = REPO_ROOT / "data" / "evaluation" / "questions.json"

# The sweep step. 0.005 is the step the provisional threshold was chosen
# with (TD-30), kept so the two measurements are comparable.
SWEEP_STEP = 0.005

# A cosine similarity cannot leave this range, so neither can a useful
# threshold; `Settings._relevance_threshold_must_be_reachable` refuses one
# that does.
SCORE_FLOOR = -1.0
SCORE_CEILING = 1.0


def load_environment(env_file: Path | None = None) -> None:
    """Read a `.env` into the environment.

    A function called from `main`, never module scope. The lesson is
    recorded in `scripts/alpha_smoke_test.py`: its first version called
    `load_dotenv` at import time, so merely importing it from a test put
    `LLM_PROVIDER`, `AUTH_SECRET_KEY` and the seed passwords into
    `os.environ` for every other test in the process, and eleven of them
    failed - but only on a machine that had configured `.env`.

    `env_file` is `--env`, and defaults to this checkout's own. It exists
    because the knowledge base and the credentials live together: to
    measure a checkout other than the one holding this script, point it
    at that checkout's `.env`. Values already in the environment win, as
    `load_dotenv` always has it.
    """
    from dotenv import load_dotenv

    load_dotenv(env_file or (REPO_ROOT / ".env"))


# --- reading the question set ------------------------------------------


def load_questions(path: Path = QUESTIONS_PATH) -> list[dict]:
    """The evaluation questions, in file order.

    `backend/tests/test_evaluation_questions.py` already checks this file
    against the handbook itself - that every source section exists, every
    quoted sentence appears and every figure in an expected answer is in
    that document - so nothing here re-validates it.
    """
    data = json.loads(path.read_text(encoding="utf-8"))
    return list(data["questions"])


# --- matching a citation to the section the question set names ---------

#: A handbook section heading opens with its own number, as in
#: "4.1 PAID TIME OFF". Anything that does not (the title block at the top
#: of each document) has no number to match.
_HEADING_NUMBER = re.compile(r"^\s*(\d+(?:\.\d+)*)\b")


def section_number(heading: str | None) -> str | None:
    """The leading section number in `heading`, or None.

    The question set names sections the way the handbook does - "4.1" -
    while a citation carries the whole heading, so one of the two has to
    be reduced to the other.
    """
    if not heading:
        return None
    found = _HEADING_NUMBER.match(heading)
    return found.group(1) if found else None


def same_document(cited: str | None, expected: str | None) -> bool:
    """True if two filenames name the same handbook document.

    The question set names the TXT sources; what was uploaded and indexed
    is the generated PDF of the same document, so the extensions differ
    and only the stem can be compared.
    """
    if not cited or not expected:
        return False
    return Path(cited).stem.lower() == Path(expected).stem.lower()


@dataclass(frozen=True)
class SectionRef:
    """One retrieved or cited section, reduced to what is compared here."""

    heading: str | None
    document: str | None
    score: float | None = None

    @property
    def number(self) -> str | None:
        return section_number(self.heading)

    def names(self, section: str | None, document: str | None) -> bool:
        return self.number == section and same_document(self.document, document)


def rank_of_expected(
    retrieved: list[SectionRef],
    section: str | None,
    document: str | None,
) -> int | None:
    """Where the expected section came in the ranking, 1-based, or None.

    This is the retrieval judgement, and it is deliberately not the
    citation judgement: a section can be retrieved first and never cited.
    """
    if section is None:
        return None
    for position, candidate in enumerate(retrieved, start=1):
        if candidate.names(section, document):
            return position
    return None


# --- one question's result ---------------------------------------------


@dataclass
class Result:
    """What one question produced. Serialised to JSON by `--json`."""

    id: str
    question: str
    answerable: bool
    expected_section: str | None = None
    expected_document: str | None = None
    #: The best retrieval score. None only if retrieval returned nothing.
    top_score: float | None = None
    retrieved: list[SectionRef] = field(default_factory=list)
    #: 1-based rank of the expected section among the retrieved, or None.
    expected_rank: int | None = None
    #: True if the LLM Gateway declined - timeout, provider error, invalid
    #: JSON, or an answer whose citations it could not verify. None if the
    #: model was not asked (`--retrieval-only`).
    gateway_fallback: bool | None = None
    gateway_reason: str | None = None
    cited: list[SectionRef] = field(default_factory=list)
    #: True if a citation names the expected section. Generation, not
    #: retrieval - see the module docstring.
    citation_correct: bool | None = None
    answer: str | None = None
    seconds: float | None = None
    error: str | None = None

    def as_json(self) -> dict:
        return {
            "id": self.id,
            "question": self.question,
            "answerable": self.answerable,
            "expected_section": self.expected_section,
            "expected_document": self.expected_document,
            "top_score": self.top_score,
            "retrieved": [
                {"heading": r.heading, "document": r.document, "score": r.score}
                for r in self.retrieved
            ],
            "expected_rank": self.expected_rank,
            "gateway_fallback": self.gateway_fallback,
            "gateway_reason": self.gateway_reason,
            "cited": [{"heading": c.heading, "document": c.document} for c in self.cited],
            "citation_correct": self.citation_correct,
            "answer": self.answer,
            "seconds": self.seconds,
            "error": self.error,
        }


def result_from_json(raw: dict) -> Result:
    """Rebuild a `Result` from `--json` output, so a sweep can be replayed."""
    return Result(
        id=raw["id"],
        question=raw["question"],
        answerable=raw["answerable"],
        expected_section=raw.get("expected_section"),
        expected_document=raw.get("expected_document"),
        top_score=raw.get("top_score"),
        retrieved=[
            SectionRef(r.get("heading"), r.get("document"), r.get("score"))
            for r in raw.get("retrieved", [])
        ],
        expected_rank=raw.get("expected_rank"),
        gateway_fallback=raw.get("gateway_fallback"),
        gateway_reason=raw.get("gateway_reason"),
        cited=[SectionRef(c.get("heading"), c.get("document")) for c in raw.get("cited", [])],
        citation_correct=raw.get("citation_correct"),
        answer=raw.get("answer"),
        seconds=raw.get("seconds"),
        error=raw.get("error"),
    )


# --- the threshold decision, replayed ----------------------------------


def routed_to_the_model(top_score: float | None, threshold: float) -> bool:
    """True if the QA Controller would ask the LLM about this question.

    The same comparison `QAController.ask` makes - `best < threshold`
    skips the model - and the boundary matters: a question scoring exactly
    the threshold is asked. `test_run_evaluation.py` asserts this against
    the Controller itself rather than against a copy of this sentence.

    Nothing retrieved is a fallback at every threshold, which is the
    Controller's other early return.
    """
    if top_score is None:
        return False
    return top_score >= threshold


def outcome_at(result: Result, threshold: float) -> str:
    """How the pipeline ends for one question at `threshold`.

    Three outcomes, and the difference between the last two is the point
    of recording them separately: "below_threshold" is the QA Controller
    refusing to ask, "gateway_fallback" is the model having been asked and
    its answer not surviving the Gateway's checks.
    """
    if not routed_to_the_model(result.top_score, threshold):
        return "below_threshold"
    if result.gateway_fallback is None:
        return "model_not_asked"
    return "gateway_fallback" if result.gateway_fallback else "answered"


# --- sweeping the threshold --------------------------------------------


@dataclass(frozen=True)
class SweepRow:
    """What one candidate threshold would do to the question set.

    Counted on the scores alone. Whether the model then answered well is
    a different judgement and is not mixed in here: the threshold decides
    only whether the model is asked.
    """

    threshold: float
    #: Answerable questions that reach the model. The ones that do not are
    #: real questions refused.
    answerable_routed: int
    #: Unanswerable questions the threshold refuses on its own.
    unanswerable_refused: int
    answerable_total: int
    unanswerable_total: int

    @property
    def answerable_refused(self) -> int:
        return self.answerable_total - self.answerable_routed

    @property
    def unanswerable_routed(self) -> int:
        return self.unanswerable_total - self.unanswerable_refused

    @property
    def correct(self) -> int:
        """Correctly routed questions, out of the whole set."""
        return self.answerable_routed + self.unanswerable_refused

    @property
    def total(self) -> int:
        return self.answerable_total + self.unanswerable_total


def sweep(results: list[Result], step: float = SWEEP_STEP) -> list[SweepRow]:
    """Every candidate threshold on the `step` grid, over the whole range.

    The grid runs across the observed scores rather than the whole of
    [-1, 1]: a threshold below every score routes everything and one above
    every score refuses everything, and both ends are included so the
    table shows those two degenerate cases rather than implying the best
    value is at an edge of the window.
    """
    scores = [r.top_score for r in results if r.top_score is not None]
    if not scores:
        return []

    answerable = [r for r in results if r.answerable]
    unanswerable = [r for r in results if not r.answerable]

    low = max(SCORE_FLOOR, _floor_to(min(scores), step) - step)
    high = min(SCORE_CEILING, _ceil_to(max(scores), step) + step)

    rows: list[SweepRow] = []
    steps = int(round((high - low) / step))
    for index in range(steps + 1):
        threshold = round(low + index * step, 10)
        rows.append(
            SweepRow(
                threshold=threshold,
                answerable_routed=sum(
                    1 for r in answerable if routed_to_the_model(r.top_score, threshold)
                ),
                unanswerable_refused=sum(
                    1 for r in unanswerable if not routed_to_the_model(r.top_score, threshold)
                ),
                answerable_total=len(answerable),
                unanswerable_total=len(unanswerable),
            )
        )
    return rows


def _floor_to(value: float, step: float) -> float:
    return round(step * (value // step), 10)


def _ceil_to(value: float, step: float) -> float:
    return round(step * -((-value) // step), 10)


def breakpoints(rows: list[SweepRow]) -> list[tuple[float, float, SweepRow]]:
    """Collapse the sweep into the ranges where its verdict is constant.

    Two hundred rows that differ in four places is a table nobody reads.
    Each entry is (lowest threshold, highest threshold, the row), so the
    width of a range is also how much slack the chosen value has.
    """
    collapsed: list[tuple[float, float, SweepRow]] = []
    for row in rows:
        key = (row.answerable_routed, row.unanswerable_refused)
        if (
            collapsed
            and (
                collapsed[-1][2].answerable_routed,
                collapsed[-1][2].unanswerable_refused,
            )
            == key
        ):
            start, _, first = collapsed[-1]
            collapsed[-1] = (start, row.threshold, first)
        else:
            collapsed.append((row.threshold, row.threshold, row))
    return collapsed


@dataclass(frozen=True)
class Choice:
    """A recommended threshold and the evidence for it."""

    threshold: float
    row: SweepRow
    #: The best routing any threshold achieves, and where.
    best_correct: int
    best_correct_threshold: float
    best_correct_row: SweepRow
    #: The two scores the chosen value sits between: the lowest score at
    #: or above it, and the highest score below it. How close it sits to
    #: either is how fragile it is.
    nearest_above: tuple[str, float] | None
    nearest_below: tuple[str, float] | None
    separable: bool

    @property
    def refuses_an_answerable_question(self) -> bool:
        return self.row.answerable_refused > 0


def distributions_separate(results: list[Result]) -> bool:
    """True if some threshold routes every answerable and refuses every other.

    Which is to say: the lowest answerable score is above the highest
    unanswerable one. When this is False no threshold can do the job
    alone, and saying so with the numbers is a better result than a value
    that looks tidy.
    """
    answerable = [r.top_score for r in results if r.answerable and r.top_score is not None]
    unanswerable = [r.top_score for r in results if not r.answerable and r.top_score is not None]
    if not answerable or not unanswerable:
        return False
    return min(answerable) > max(unanswerable)


def choose_threshold(results: list[Result], step: float = SWEEP_STEP) -> Choice | None:
    """Recommend a threshold, and carry the figures that argue for it.

    The rule, stated so the next person can disagree with it rather than
    reverse-engineer it:

    1. Keep only the grid values that refuse **no answerable question**.
    2. Of those, keep the ones that refuse the most unanswerable ones.
    3. Take the **middle** of that band, not its edge.

    Those two filters leave a band that is contiguous on the grid, and
    that is arithmetic rather than luck: raising a threshold can only
    refuse more questions, so `answerable_refused == 0` holds over a
    prefix of the grid and `unanswerable_refused == max` over a suffix of
    that prefix. The overlap of a prefix and a suffix is one stretch.

    Step 1, rather than simply maximising correct routing, because the two
    sides of this decision do not cost the same. A refused answerable
    question is an employee told to ask HR about something the handbook
    answers, with nothing downstream to recover it. An unanswerable
    question that gets through still has to survive the LLM Gateway, which
    drops a citation naming a section it did not supply and treats an
    answer with no surviving citation as a fallback. The threshold is the
    only defence on one side and the first of two on the other. The value
    that routes the most questions correctly overall is returned alongside,
    so the cost of this rule is a figure in the output rather than a claim
    in this docstring.

    Step 3 because the top of the band is, by construction, the lowest
    answerable score itself - a value with zero margin, which the next
    question phrased slightly differently would fall below. The middle of
    the band is the same verdict with slack on both sides, and the band's
    width is how much slack there is.

    If no value can keep every answerable question - which happens when an
    answerable question scores below an unanswerable one, and there is
    nothing a threshold can do about that - this falls back to the best
    routing available and says so through `refuses_an_answerable_question`.
    """
    rows = sweep(results, step=step)
    if not rows:
        return None

    best = max(rows, key=lambda row: (row.correct, row.threshold))

    keeping_every_answerable = [row for row in rows if row.answerable_refused == 0]
    if keeping_every_answerable:
        most_refused = max(row.unanswerable_refused for row in keeping_every_answerable)
        band = [row for row in keeping_every_answerable if row.unanswerable_refused == most_refused]
        chosen = band[len(band) // 2]
    else:
        chosen = best

    scored = [(r.id, r.top_score) for r in results if r.top_score is not None]
    at_or_above = [pair for pair in scored if pair[1] >= chosen.threshold]
    below = [pair for pair in scored if pair[1] < chosen.threshold]

    return Choice(
        threshold=chosen.threshold,
        row=chosen,
        best_correct=best.correct,
        best_correct_threshold=best.threshold,
        best_correct_row=best,
        nearest_above=min(at_or_above, key=lambda pair: pair[1]) if at_or_above else None,
        nearest_below=max(below, key=lambda pair: pair[1]) if below else None,
        separable=distributions_separate(results),
    )


# --- running the pipeline ----------------------------------------------


def measure_one(
    question: dict,
    session,
    *,
    ask_the_model: bool,
    depth: int | None = None,
) -> Result:
    """Retrieve for one question, and optionally ask the model.

    Builds the prompt sections with the QA Controller's own converter and
    calls the Gateway the Controller would call, so the only part of the
    Controller this script replaces is the threshold comparison - which is
    the thing being measured.

    `depth` is `--retrieval-depth`, and it is a workaround for a drifted
    index rather than a thing to tune. Retrieval asks the Vector Database
    for its nearest `depth` vectors and then drops any with no row in the
    Main Database (TD-28), so in a checkout carrying orphan vectors the
    contractual five sections arrive as two or three and the prompt is
    short. Querying deeper and keeping the first `TOP_K` survivors
    recovers five real sections without writing to either store. It
    defaults to `TOP_K`, where it does nothing at all: the shipped
    behaviour is the contractual one and a measurement run says so by
    having to ask for anything else.
    """
    from app.services.llm import get_provider
    from app.services.llm.gateway import LLMGateway
    from app.services.qa.controller import to_prompt_sections
    from app.services.retrieval import TOP_K, retrieve

    expected_section = question.get("source_section")
    expected_document = question.get("source_document")
    result = Result(
        id=question["id"],
        question=question["question"],
        answerable=bool(question["answerable"]),
        expected_section=expected_section,
        expected_document=expected_document,
    )

    started = time.monotonic()
    try:
        sections = retrieve(question["question"], session, limit=depth or TOP_K)[:TOP_K]
    except Exception as failure:  # noqa: BLE001 - recorded, not raised
        result.error = f"retrieval failed: {type(failure).__name__}: {failure}"
        result.seconds = time.monotonic() - started
        return result

    result.retrieved = [
        SectionRef(section.heading, section.document, section.score) for section in sections
    ]
    result.top_score = sections[0].score if sections else None
    result.expected_rank = rank_of_expected(result.retrieved, expected_section, expected_document)

    if not sections or not ask_the_model:
        result.seconds = time.monotonic() - started
        return result

    gateway = LLMGateway(get_provider())
    try:
        verdict = gateway.answer(question["question"], to_prompt_sections(sections))
    except Exception as failure:  # noqa: BLE001 - the Gateway should not, but record it
        result.error = f"the Gateway raised: {type(failure).__name__}: {failure}"
        result.seconds = time.monotonic() - started
        return result

    result.gateway_fallback = verdict.fallback
    result.gateway_reason = verdict.reason
    result.cited = [SectionRef(c.heading, c.document) for c in verdict.citations]
    result.answer = verdict.answer
    if result.answerable:
        result.citation_correct = any(
            cited.names(expected_section, expected_document) for cited in result.cited
        )
    result.seconds = time.monotonic() - started
    return result


def measure(
    questions: list[dict],
    *,
    ask_the_model: bool = True,
    depth: int | None = None,
) -> list[Result]:
    """Run every question. One database session for the lot; writes nothing."""
    from app.db.session import SessionLocal

    results: list[Result] = []
    session = SessionLocal()
    try:
        for question in questions:
            result = measure_one(question, session, ask_the_model=ask_the_model, depth=depth)
            results.append(result)
            print(_progress_line(result), flush=True)
    finally:
        session.close()
    return results


def _progress_line(result: Result) -> str:
    score = "   none" if result.top_score is None else f"{result.top_score:7.3f}"
    sections = f"{len(result.retrieved)} section(s)"
    if result.error:
        verdict = f"ERROR {result.error}"
    elif result.gateway_fallback is None:
        verdict = "retrieval only"
    elif result.gateway_fallback:
        verdict = f"gateway fallback ({result.gateway_reason})"
    else:
        verdict = "answered"
    kind = "answerable  " if result.answerable else "unanswerable"
    return f"  {result.id}  {kind}  top {score}  {sections}  {verdict}"


# --- printing ----------------------------------------------------------


def section(title: str) -> None:
    print(f"\n{title}\n{'-' * len(title)}", flush=True)


def print_per_question(results: list[Result], threshold: float) -> None:
    """The per-question table the acceptance criteria ask for."""
    header = (
        f"{'id':<9}{'kind':<14}{'top':>8}  {'rank':<5}{'outcome':<17}"
        f"{'cited':<7}{'secs':>6}  reason"
    )
    print(header)
    print("-" * len(header))
    for result in results:
        score = "    none" if result.top_score is None else f"{result.top_score:8.3f}"
        rank = "-" if result.expected_rank is None else str(result.expected_rank)
        cited = {True: "yes", False: "NO", None: "-"}[result.citation_correct]
        seconds = "     -" if result.seconds is None else f"{result.seconds:6.1f}"
        reason = result.error or result.gateway_reason or ""
        print(
            f"{result.id:<9}{'answerable' if result.answerable else 'unanswerable':<14}"
            f"{score}  {rank:<5}{outcome_at(result, threshold):<17}{cited:<7}{seconds}  "
            f"{reason[:60]}"
        )


def print_distributions(results: list[Result]) -> None:
    answerable = sorted(r.top_score for r in results if r.answerable and r.top_score is not None)
    unanswerable = sorted(
        r.top_score for r in results if not r.answerable and r.top_score is not None
    )
    for label, scores in (("answerable", answerable), ("unanswerable", unanswerable)):
        if not scores:
            print(f"{label:<14} no scores")
            continue
        median = scores[len(scores) // 2]
        print(
            f"{label:<14} n={len(scores):<3} min {scores[0]:.3f}  "
            f"median {median:.3f}  max {scores[-1]:.3f}"
        )
    if answerable and unanswerable:
        if min(answerable) > max(unanswerable):
            print(
                f"\nThe two distributions separate: the lowest answerable score "
                f"({min(answerable):.3f}) is above the highest unanswerable one "
                f"({max(unanswerable):.3f})."
            )
        else:
            overlapping = [s for s in unanswerable if s >= min(answerable)]
            print(
                f"\nThe two distributions OVERLAP: {len(overlapping)} unanswerable "
                f"question(s) score at or above the lowest answerable score "
                f"({min(answerable):.3f}), the highest at {max(unanswerable):.3f}. "
                f"No threshold separates them."
            )


def print_sweep(results: list[Result]) -> None:
    rows = breakpoints(sweep(results))
    if not rows:
        print("no scores to sweep")
        return
    print(f"{'threshold':<22}{'answerable routed':>19}{'unanswerable refused':>23}{'correct':>10}")
    print("-" * 74)
    for low, high, row in rows:
        span = f"{low:.3f}" if low == high else f"{low:.3f} - {high:.3f}"
        print(
            f"{span:<22}{row.answerable_routed:>12} / {row.answerable_total:<4}"
            f"{row.unanswerable_refused:>16} / {row.unanswerable_total:<4}"
            f"{row.correct:>6} / {row.total}"
        )


def print_choice(choice: Choice | None, shipped: float) -> None:
    if choice is None:
        print("nothing was scored, so there is nothing to choose from")
        return
    row = choice.row
    print(f"recommended threshold: {choice.threshold:.3f}   (shipped: {shipped:.3f})")
    print(
        f"  at {choice.threshold:.3f}: {row.answerable_routed} of {row.answerable_total} "
        f"answerable questions reach the model, "
        f"{row.unanswerable_refused} of {row.unanswerable_total} unanswerable ones are "
        f"refused - {row.correct} of {row.total} routed correctly"
    )
    if choice.nearest_below is not None:
        name, score = choice.nearest_below
        print(f"  nearest score below it: {score:.3f} ({name})")
    if choice.nearest_above is not None:
        name, score = choice.nearest_above
        print(f"  nearest score at or above it: {score:.3f} ({name})")
    if choice.best_correct > row.correct:
        best = choice.best_correct_row
        print(
            f"  the best routing any threshold achieves is {choice.best_correct} of "
            f"{best.total} at {choice.best_correct_threshold:.3f}, which refuses "
            f"{best.answerable_refused} answerable question(s). That is the cost of "
            f"preferring not to refuse a real question."
        )
    else:
        print(
            f"  no threshold routes more correctly: {choice.best_correct} of {row.total} "
            f"is the best available."
        )
    if not choice.separable:
        print(
            "  the two score distributions overlap, so this value is the best "
            "compromise rather than a clean separation; the LLM Gateway's "
            "citation check is what handles the rest."
        )


def print_prompt_sizes(results: list[Result]) -> None:
    """How many sections each question's prompt actually carried.

    The contracts fix retrieval at the top five, so anything less is a
    fact about the index rather than about the design, and it belongs
    beside the figures it affects: a short prompt is a different
    generation measurement, though not a different threshold one. The
    cause is TD-28 - vectors with no row in the Main Database are ranked,
    then dropped - and `--retrieval-depth` works around it.
    """
    counts = Counter(len(result.retrieved) for result in results if not result.error)
    if not counts:
        print("nothing was retrieved")
        return
    for size in sorted(counts):
        print(f"  {size} section(s): {counts[size]} question(s)")
    short = sum(count for size, count in counts.items() if size < 5)
    if short:
        print(
            f"\n  {short} question(s) reached the model with fewer than the "
            f"contractual five sections. That is the index rather than the "
            f"design: orphan vectors fill the top five and are then dropped "
            f"(TD-28). It changes what the generation figures were measured on - "
            f"a shorter prompt than the system would normally build. Whether it "
            f"also moves the scores depends on what the orphans are, and that "
            f"has to be checked rather than assumed. Re-run with "
            f"--retrieval-depth 10 to recover five real sections."
        )


def print_generation(results: list[Result], threshold: float) -> None:
    """Retrieval and generation, reported apart from one another.

    The threshold is a retrieval decision. An answerable question can be
    retrieved perfectly and still get a poor answer out of a real local
    model, and reading one as the other is how a retrieval threshold ends
    up tuned to fix a generation problem. So this prints two findings and
    never a combined score.

    "Asked" counts only questions the model was actually given, which is
    not the same as questions that cleared the threshold: under
    `--retrieval-only` nothing was asked at all, and a line reading "0 of
    20 produced an answer" would be a false accusation against the model.
    """
    answerable = [r for r in results if r.answerable]
    retrieved_right = [r for r in answerable if r.expected_rank is not None]
    first = [r for r in answerable if r.expected_rank == 1]
    print(
        f"retrieval: the expected section was retrieved for "
        f"{len(retrieved_right)} of {len(answerable)} answerable questions, "
        f"ranked first for {len(first)}"
    )

    asked = [r for r in answerable if r.gateway_fallback is not None]
    if not asked:
        print("generation: the model was not asked, so there is nothing to report")
        return

    cleared = [r for r in asked if outcome_at(r, threshold) != "below_threshold"]
    answered = [r for r in cleared if r.gateway_fallback is False]
    cited_right = [r for r in cleared if r.citation_correct]
    print(
        f"generation: of the {len(cleared)} answerable question(s) that clear "
        f"{threshold:.3f} and were asked, {len(answered)} produced an answer and "
        f"{len(cited_right)} cited the expected section"
    )
    if len(asked) > len(cleared):
        print(
            f"  ({len(asked) - len(cleared)} more were asked during the run but "
            f"would be refused at {threshold:.3f}, so they are left out above)"
        )

    unanswerable = [r for r in results if not r.answerable and r.gateway_fallback is not None]
    reached = [r for r in unanswerable if outcome_at(r, threshold) != "below_threshold"]
    stopped = [r for r in reached if r.gateway_fallback]
    print(
        f"the Gateway's second defence: of the {len(reached)} unanswerable question(s) "
        f"that clear {threshold:.3f}, it declined {len(stopped)}"
    )


# --- entry point -------------------------------------------------------


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument(
        "--questions",
        type=Path,
        default=QUESTIONS_PATH,
        help="the question set to run (default: data/evaluation/questions.json)",
    )
    parser.add_argument(
        "--json",
        type=Path,
        default=None,
        help="write the raw per-question results here, so a sweep can be replayed",
    )
    parser.add_argument(
        "--replay",
        type=Path,
        default=None,
        help="sweep a previous run's --json output instead of asking anything",
    )
    parser.add_argument(
        "--env",
        type=Path,
        default=None,
        help="the .env to read (default: this checkout's); it must match the "
        "knowledge base being measured",
    )
    parser.add_argument(
        "--retrieval-only",
        action="store_true",
        help="skip the model; one embedding call per question, scores only",
    )
    parser.add_argument(
        "--retrieval-depth",
        type=int,
        default=None,
        help="ask the Vector Database for this many vectors and keep the top 5 "
        "sections that survive; only useful against an index carrying orphan "
        "vectors (TD-28). Default: the contractual 5.",
    )
    parser.add_argument(
        "--threshold",
        type=float,
        default=None,
        help="the threshold to report outcomes at (default: the configured one)",
    )
    return parser.parse_args(argv)


def main(argv: list[str] | None = None) -> int:
    args = parse_args(argv)

    if args.replay is not None:
        raw = json.loads(args.replay.read_text(encoding="utf-8"))
        results = [result_from_json(entry) for entry in raw["results"]]
        shipped = raw.get("configured_threshold", 0.0)
    else:
        load_environment(args.env)
        from app.config import get_settings

        settings = get_settings()
        shipped = settings.relevance_threshold
        section("Configuration")
        print(f"  embedding provider  {settings.embedding_provider} / {settings.embedding_model}")
        print(f"  embedding dimensions {settings.embedding_dimensions}")
        print(f"  llm provider        {settings.llm_provider} / {settings.llm_model}")
        print(f"  configured threshold {shipped}")
        if settings.embedding_provider.strip().lower() == "mock":
            print(
                "\n  WARNING: EMBEDDING_PROVIDER=mock. The mock embedder is lexical, "
                "\n  so a threshold measured here says nothing about the hosted model "
                "\n  (TD-30). Set EMBEDDING_PROVIDER=openai for a real measurement."
            )

        questions = load_questions(args.questions)
        section(f"Asking {len(questions)} questions")
        results = measure(
            questions,
            ask_the_model=not args.retrieval_only,
            depth=args.retrieval_depth,
        )

    threshold = args.threshold if args.threshold is not None else shipped

    section("How many sections reached the prompt")
    print_prompt_sizes(results)

    section("Per question")
    print_per_question(results, threshold)

    section("Score distributions")
    print_distributions(results)

    section("Threshold sweep")
    print_sweep(results)

    section("Recommendation")
    choice = choose_threshold(results)
    print_choice(choice, shipped)

    section("Retrieval and generation, separately")
    print_generation(results, threshold)

    if args.json is not None:
        payload = {
            "questions": str(args.questions),
            "configured_threshold": shipped,
            "recommended_threshold": None if choice is None else choice.threshold,
            "results": [result.as_json() for result in results],
        }
        args.json.write_text(json.dumps(payload, indent=2), encoding="utf-8")
        print(f"\nwrote {args.json}")

    failures = [r for r in results if r.error]
    if failures:
        print(f"\n{len(failures)} question(s) failed to run; the sweep above is incomplete.")
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
