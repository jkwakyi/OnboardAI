"""The Logging Service (ON-47 step 9, and ON-19's feedback).

Small, and worth testing on its own rather than only through the
endpoint, because three later features read what it writes: escalation
points at a chat log, feedback rates one, and ON-24 counts fallbacks off
the table. A column written wrongly here is a feature that fails much
later, somewhere that looks unrelated.
"""

from __future__ import annotations

from dataclasses import dataclass

import pytest
from sqlalchemy import select

from app.db.models import ChatLog, Feedback, User
from app.services.llm.gateway import Citation
from app.services.logs import citation_rows, save_chat
from app.services.logs.chat import NoSuchAnswer, UnknownRating, save_feedback


@pytest.fixture
def employee(db_session) -> User:
    user = User(
        email="alex@example.com",
        full_name="Alex Rivera",
        password_hash="scrypt:not-a-real-hash",
        role="employee",
    )
    db_session.add(user)
    db_session.commit()
    return user


def _save(db_session, employee, **overrides):
    defaults = {
        "question": "How much holiday do I get?",
        "answer": "Twenty days.",
        "citations": [Citation(section_id=7, heading="Holiday", document="handbook.pdf")],
        "fallback": False,
    }
    return save_chat(db_session, user_id=employee.id, **(defaults | overrides))


# --- what gets written ---------------------------------------------------


def test_the_question_and_the_answer_are_saved(db_session, employee):
    _save(db_session, employee)
    db_session.commit()

    saved = db_session.scalars(select(ChatLog)).one()
    assert saved.question == "How much holiday do I get?"
    assert saved.answer == "Twenty days."
    assert saved.user_id == employee.id


def test_citations_are_saved_as_plain_json(db_session, employee):
    _save(db_session, employee)
    db_session.commit()

    assert db_session.scalars(select(ChatLog)).one().citations == [
        {"section_id": 7, "heading": "Holiday", "document": "handbook.pdf"}
    ]


def test_the_order_of_the_citations_is_kept(db_session, employee):
    """The Gateway accepted them in the order the model used them."""
    _save(
        db_session,
        employee,
        citations=[
            Citation(section_id=9, heading="Nine"),
            Citation(section_id=3, heading="Three"),
            Citation(section_id=5, heading="Five"),
        ],
    )
    db_session.commit()

    saved = db_session.scalars(select(ChatLog)).one()
    assert [row["section_id"] for row in saved.citations] == [9, 3, 5]


def test_a_fallback_is_recorded_as_one(db_session, employee):
    _save(db_session, employee, fallback=True, citations=[])
    db_session.commit()

    saved = db_session.scalars(select(ChatLog)).one()
    assert saved.fallback is True
    assert saved.citations == []


def test_an_answer_is_not_recorded_as_a_fallback(db_session, employee):
    _save(db_session, employee)
    db_session.commit()

    assert db_session.scalars(select(ChatLog)).one().fallback is False


def test_the_saved_row_comes_back_with_its_id(db_session, employee):
    """The caller needs it for the response; the Chat Page escalates by it."""
    chat_log = _save(db_session, employee)

    assert chat_log.id is not None
    assert chat_log.id > 0


# --- the shape of a citation row -----------------------------------------


def test_a_citation_row_holds_exactly_three_fields():
    rows = citation_rows([Citation(section_id=1, heading="Holiday", document="handbook.pdf")])

    assert rows == [{"section_id": 1, "heading": "Holiday", "document": "handbook.pdf"}]


def test_a_citation_with_no_heading_keeps_none_rather_than_inventing_one():
    assert citation_rows([Citation(section_id=1, heading=None)]) == [
        {"section_id": 1, "heading": None, "document": None}
    ]


def test_no_citations_is_an_empty_list_not_null():
    """The column is JSON and the Chat Page iterates it."""
    assert citation_rows([]) == []


def test_a_field_added_to_citation_is_not_written_out_by_accident():
    """Spelled out by hand rather than with `asdict`, and this is why.

    A field added to `Citation` for some internal purpose - a score, a
    distance, a prompt offset - would otherwise start appearing in every
    chat log row and in every response to every browser, with nothing
    anywhere deciding that it should.
    """

    @dataclass(frozen=True)
    class CitationWithExtra:
        section_id: int
        heading: str | None = None
        document: str | None = None
        internal_note: str = "not for the browser"

    rows = citation_rows([CitationWithExtra(section_id=1)])

    assert rows == [{"section_id": 1, "heading": None, "document": None}]
    assert "internal_note" not in rows[0]


# --- the transaction belongs to the caller --------------------------------


def test_the_write_is_not_committed_here(db_session, employee):
    """The endpoint is mid-request and is the only thing that knows if it worked.

    Committing here would also hand back an id from a transaction the
    caller can no longer roll back, which reads fine and leaves a chat log
    for a request that failed.
    """
    _save(db_session, employee)
    db_session.rollback()

    assert db_session.scalars(select(ChatLog)).all() == []


# --- feedback (ON-19) -----------------------------------------------------


@pytest.fixture
def colleague(db_session) -> User:
    """Somebody else, for the rule that a verdict is on your own answer."""
    user = User(
        email="sam@example.com",
        full_name="Sam Okafor",
        password_hash="scrypt:not-a-real-hash",
        role="employee",
    )
    db_session.add(user)
    db_session.commit()
    return user


@pytest.fixture
def answer(db_session, employee) -> ChatLog:
    """One saved answer belonging to `employee`, to be rated."""
    chat_log = _save(db_session, employee)
    db_session.commit()
    return chat_log


def test_a_rating_is_saved_against_the_answer_and_the_person(db_session, employee, answer):
    save_feedback(db_session, user_id=employee.id, chat_log_id=answer.id, rating="up")
    db_session.commit()

    saved = db_session.scalars(select(Feedback)).one()
    assert saved.chat_log_id == answer.id
    assert saved.user_id == employee.id
    assert saved.rating == "up"


def test_a_thumbs_down_is_saved_as_one(db_session, employee, answer):
    """Both directions, because a function that stored "up" whatever it was
    given would pass the test above."""
    save_feedback(db_session, user_id=employee.id, chat_log_id=answer.id, rating="down")
    db_session.commit()

    assert db_session.scalars(select(Feedback)).one().rating == "down"


def test_changing_your_mind_changes_the_verdict_rather_than_adding_one(
    db_session, employee, answer
):
    """`one_rating_per_user`: "sending it again changes it".

    An employee who pressed the wrong thumb and corrected it has one
    opinion, so the table has one row - and it is the second one. Stored
    twice it would be two votes from one person; refused, the correction
    would be lost and the page would be showing a verdict the person has
    disowned.
    """
    first = save_feedback(db_session, user_id=employee.id, chat_log_id=answer.id, rating="up")
    second = save_feedback(db_session, user_id=employee.id, chat_log_id=answer.id, rating="down")
    db_session.commit()

    assert second.id == first.id
    saved = db_session.scalars(select(Feedback)).one()
    assert saved.rating == "down"


def test_the_same_thumb_twice_is_still_one_row(db_session, employee, answer):
    """The other direction of the same rule.

    A unique constraint refuses the second INSERT rather than updating,
    so an implementation that only handled "a different rating" would
    raise here - and the employee pressing the thumb they had already
    pressed would see the server break.
    """
    save_feedback(db_session, user_id=employee.id, chat_log_id=answer.id, rating="up")
    save_feedback(db_session, user_id=employee.id, chat_log_id=answer.id, rating="up")
    db_session.commit()

    assert db_session.scalars(select(Feedback)).one().rating == "up"


def test_two_answers_by_the_same_person_are_rated_separately(db_session, employee, answer):
    """The constraint is on the pair, not on the person.

    Treating one verdict per person as one verdict overall would mean
    rating a second answer overwrote the first.
    """
    other = _save(db_session, employee, question="Where is the office?")
    db_session.commit()

    save_feedback(db_session, user_id=employee.id, chat_log_id=answer.id, rating="up")
    save_feedback(db_session, user_id=employee.id, chat_log_id=other.id, rating="down")
    db_session.commit()

    rows = db_session.scalars(select(Feedback)).all()
    assert {(row.chat_log_id, row.rating) for row in rows} == {
        (answer.id, "up"),
        (other.id, "down"),
    }


def test_rating_somebody_elses_answer_is_refused(db_session, colleague, answer):
    """Auth Check guards routes, not rows (TD-21).

    The one person whose opinion of an answer is worth reading is the
    person who asked the question.
    """
    with pytest.raises(NoSuchAnswer):
        save_feedback(db_session, user_id=colleague.id, chat_log_id=answer.id, rating="up")

    assert db_session.scalars(select(Feedback)).all() == []


def test_rating_an_answer_that_does_not_exist_is_refused(db_session, employee, answer):
    with pytest.raises(NoSuchAnswer):
        save_feedback(db_session, user_id=employee.id, chat_log_id=answer.id + 1000, rating="up")


def test_a_missing_answer_and_a_colleagues_answer_read_identically(
    db_session, employee, colleague, answer
):
    """Telling the two apart is telling somebody which ids are real."""
    with pytest.raises(NoSuchAnswer) as refused_other:
        save_feedback(db_session, user_id=colleague.id, chat_log_id=answer.id, rating="up")
    with pytest.raises(NoSuchAnswer) as refused_missing:
        save_feedback(db_session, user_id=colleague.id, chat_log_id=answer.id + 1000, rating="up")

    assert str(refused_other.value) == str(refused_missing.value)


def test_a_rating_that_is_not_a_thumb_is_refused_before_the_database_sees_it(
    db_session, employee, answer
):
    """The column refuses it too, as an integrity error at flush time.

    That arrives at the caller as "the server broke" rather than "that is
    not a rating", so the rule is stated here where a caller can act on
    it - and nothing is left in the session either way.
    """
    with pytest.raises(UnknownRating):
        save_feedback(db_session, user_id=employee.id, chat_log_id=answer.id, rating="sideways")

    assert db_session.scalars(select(Feedback)).all() == []


def test_a_rating_is_not_committed_here(db_session, employee, answer):
    """The caller owns the transaction, as with a chat log."""
    save_feedback(db_session, user_id=employee.id, chat_log_id=answer.id, rating="up")
    db_session.rollback()

    assert db_session.scalars(select(Feedback)).all() == []


def test_the_saved_rating_comes_back_with_its_row(db_session, employee, answer):
    saved = save_feedback(db_session, user_id=employee.id, chat_log_id=answer.id, rating="up")

    assert saved.id is not None
    assert saved.rating == "up"
