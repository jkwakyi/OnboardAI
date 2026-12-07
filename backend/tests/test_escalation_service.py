"""The Escalation Service on its own (ON-20 and ON-21, E1 to E3).

`test_escalations_api.py` drives this through HTTP, which is the right
way to test the endpoint and the wrong way to test the service: the
endpoint commits, and a commit flushes, so a service that forgot to
flush or committed on its caller's behalf behaves identically from out
there. Fault injection said so — four faults survived a full pass
through the API and die here.

The transaction boundary is the point. The service flushes and the
caller commits, because the caller is mid-request and is the only thing
that knows whether the whole of it succeeded.

ON-21 adds reading and resolving. Two things about those are invisible
from the endpoint as well: the order the queue comes back in, which HTTP
tests would only ever see with a handful of rows written in the same
second, and that a refused second reply leaves the first one exactly
where it was.
"""

from __future__ import annotations

from datetime import UTC, datetime, timedelta

import pytest
from sqlalchemy import event, select

from app.db.models import ChatLog, Escalation, User
from app.services.escalations.service import (
    AlreadyAnswered,
    NoSuchAnswer,
    NoSuchEscalation,
    NotAFallback,
    escalations_of,
    inbox,
    open_escalation,
    resolve_escalation,
)

FALLBACK_ANSWER = "I could not find an answer to that in the approved HR documents."


@pytest.fixture
def people(db_session) -> dict[str, User]:
    users = {}
    for key, email, role in (
        ("employee", "alex@example.com", "employee"),
        ("colleague", "sam@example.com", "employee"),
        # Third, so `resolved_by_id` is never the first row in the table
        # and a hard-coded 1 cannot read as correct.
        ("hr", "jordan@example.com", "hr_administrator"),
    ):
        user = User(
            email=email,
            full_name=key.title(),
            password_hash="scrypt:not-a-real-hash",
            role=role,
        )
        db_session.add(user)
        db_session.flush()
        users[key] = user
    db_session.commit()
    return users


def _chat(db_session, owner: User, *, fallback=True, question="Am I paid for jury duty?"):
    chat_log = ChatLog(
        user_id=owner.id,
        question=question,
        answer=FALLBACK_ANSWER if fallback else "Yes.",
        citations=[],
        fallback=fallback,
    )
    db_session.add(chat_log)
    db_session.commit()
    return chat_log


# --- the transaction belongs to the caller -------------------------------


def test_the_write_is_not_committed_here(db_session, people):
    """The endpoint is mid-request and may still fail after this returns.

    Committing here would also mean the row's id came back from a
    transaction the caller can no longer roll back, which reads fine and
    leaves an escalation in HR's inbox for a request that failed.
    """
    chat_log = _chat(db_session, people["employee"])

    open_escalation(db_session, user_id=people["employee"].id, chat_log_id=chat_log.id)
    db_session.rollback()

    assert db_session.scalars(select(Escalation)).all() == []


def test_the_row_comes_back_with_its_id_before_any_commit(db_session, people):
    """Flushed, so the caller has an id to put in its response.

    Through the endpoint this is invisible - its commit flushes anyway -
    which is exactly why it is tested here.
    """
    chat_log = _chat(db_session, people["employee"])

    escalation = open_escalation(db_session, user_id=people["employee"].id, chat_log_id=chat_log.id)

    assert escalation.id is not None
    assert escalation.id > 0


# --- asking twice ----------------------------------------------------------


def test_the_same_question_twice_returns_the_same_escalation(db_session, people):
    chat_log = _chat(db_session, people["employee"])

    first = open_escalation(db_session, user_id=people["employee"].id, chat_log_id=chat_log.id)
    second = open_escalation(db_session, user_id=people["employee"].id, chat_log_id=chat_log.id)

    assert first.id == second.id
    assert len(db_session.scalars(select(Escalation)).all()) == 1


def test_a_resolved_escalation_is_not_handed_back(db_session, people):
    """HR has already answered this one; asking again is a new question.

    Returning the resolved row would show the employee a reply to a
    question they have just asked afresh, and HR would never see the new
    one. Only an *open* escalation counts as the same question still
    waiting.
    """
    chat_log = _chat(db_session, people["employee"])
    done = Escalation(
        user_id=people["employee"].id,
        chat_log_id=chat_log.id,
        question=chat_log.question,
        status="resolved",
        hr_reply="Yes, up to ten days.",
    )
    db_session.add(done)
    db_session.commit()

    fresh = open_escalation(db_session, user_id=people["employee"].id, chat_log_id=chat_log.id)
    db_session.commit()

    assert fresh.id != done.id
    assert fresh.status == "open"
    assert len(db_session.scalars(select(Escalation)).all()) == 2


def test_an_escalation_belonging_to_somebody_else_is_not_handed_back(db_session, people):
    """Defensive, against a row this API cannot create.

    Ownership is already checked before the lookup runs, so a colleague's
    escalation against this employee's chat log can only come from a data
    error - seeded directly here, because that is the only way it
    happens. Without the `user_id` filter the service would hand one
    person another person's escalation, and E4 shows HR's reply against
    it.
    """
    chat_log = _chat(db_session, people["employee"])
    theirs = Escalation(
        user_id=people["colleague"].id,
        chat_log_id=chat_log.id,
        question=chat_log.question,
        status="open",
    )
    db_session.add(theirs)
    db_session.commit()

    mine = open_escalation(db_session, user_id=people["employee"].id, chat_log_id=chat_log.id)
    db_session.commit()

    assert mine.id != theirs.id
    assert mine.user_id == people["employee"].id


# --- the rules ---------------------------------------------------------------


def test_the_question_is_read_from_the_chat_log(db_session, people):
    chat_log = _chat(db_session, people["employee"], question="Is there a commuter benefit?")

    escalation = open_escalation(db_session, user_id=people["employee"].id, chat_log_id=chat_log.id)

    assert escalation.question == "Is there a commuter benefit?"


def test_it_is_recorded_against_whoever_escalated_it(db_session, people):
    """The colleague, who is deliberately not the first user row.

    Asserting this with the first employee proves nothing: they are user
    1, so a hard-coded `user_id=1` reads as correct. Fault injection has
    now caught this same shape of mistake three times in this project.
    """
    chat_log = _chat(db_session, people["colleague"])

    escalation = open_escalation(
        db_session, user_id=people["colleague"].id, chat_log_id=chat_log.id
    )

    assert people["colleague"].id != 1, "the fixture stopped making this test meaningful"
    assert escalation.user_id == people["colleague"].id


def test_a_colleagues_answer_cannot_be_escalated(db_session, people):
    theirs = _chat(db_session, people["colleague"])

    with pytest.raises(NoSuchAnswer):
        open_escalation(db_session, user_id=people["employee"].id, chat_log_id=theirs.id)


def test_an_answer_that_does_not_exist_is_refused(db_session, people):
    with pytest.raises(NoSuchAnswer):
        open_escalation(db_session, user_id=people["employee"].id, chat_log_id=9999)


def test_an_answered_question_is_refused(db_session, people):
    answered = _chat(db_session, people["employee"], fallback=False)

    with pytest.raises(NotAFallback):
        open_escalation(db_session, user_id=people["employee"].id, chat_log_id=answered.id)


def test_nothing_is_written_when_it_is_refused(db_session, people):
    answered = _chat(db_session, people["employee"], fallback=False)

    with pytest.raises(NotAFallback):
        open_escalation(db_session, user_id=people["employee"].id, chat_log_id=answered.id)

    assert db_session.scalars(select(Escalation)).all() == []


# --- reading: who gets which rows (ON-21 and ON-22, E3 and E4) --------------


def _escalation(
    db_session,
    owner: User,
    *,
    question: str = "Am I paid for jury duty?",
    status: str = "open",
    hr_reply: str | None = None,
    minutes_ago: int = 0,
    escalation_id: int | None = None,
    created_at: datetime | None = None,
) -> Escalation:
    """An escalation straight into the table.

    `created_at` is written explicitly rather than left to the database:
    its default is the server's clock, SQLite resolves that to the
    second, and rows written inside one test would all share a timestamp
    - so an ordering test would pass whatever the service ordered by.

    `escalation_id` and `created_at` are for the one test that needs two
    rows sharing a timestamp, with ids that disagree with the order they
    were written in. Everything else lets the database assign the id and
    dates the row by `minutes_ago`.
    """
    escalation = Escalation(
        id=escalation_id,
        user_id=owner.id,
        question=question,
        status=status,
        hr_reply=hr_reply,
        created_at=created_at or datetime.now(UTC) - timedelta(minutes=minutes_ago),
    )
    db_session.add(escalation)
    db_session.commit()
    return escalation


def test_the_inbox_holds_every_employees_questions(db_session, people):
    """E3: "the HR administrator sees it in the HR Inbox"."""
    _escalation(db_session, people["employee"], question="Am I paid for jury duty?")
    _escalation(db_session, people["colleague"], question="Is my probation over?")

    questions = [row.escalation.question for row in inbox(db_session)]

    assert sorted(questions) == ["Am I paid for jury duty?", "Is my probation over?"]


def test_the_inbox_says_who_asked(db_session, people):
    """Asserted with the colleague, who is not the first row in `users`.

    Half the questions in an inbox cannot be answered without knowing
    whose they are, and a service that returned the wrong person's name
    would be worse than one that returned none.
    """
    _escalation(db_session, people["colleague"], question="Is my probation over?")

    row = inbox(db_session)[0]

    assert people["colleague"].id != 1, "the fixture stopped making this test meaningful"
    assert row.asked_by.id == people["colleague"].id
    assert row.asked_by.full_name == people["colleague"].full_name


def test_the_inbox_keeps_the_ones_hr_has_already_answered(db_session, people):
    """An inbox that hid them would hide HR's own replies from HR."""
    _escalation(db_session, people["employee"], status="resolved", hr_reply="Yes, ten days.")

    rows = inbox(db_session)

    assert [row.escalation.status for row in rows] == ["resolved"]
    assert rows[0].escalation.hr_reply == "Yes, ten days."


def test_one_person_gets_their_own_escalations_only(db_session, people):
    """The sharpest rule in ON-21, at the layer that enforces it.

    Auth Check guards routes and not rows (TD-21), and the GET is open to
    both roles, so this `where` clause is the whole of the promise that
    an employee never reads a colleague's question.
    """
    mine = _escalation(db_session, people["employee"], question="Am I paid for jury duty?")
    _escalation(db_session, people["colleague"], question="Is my probation over?")

    rows = escalations_of(db_session, people["employee"].id)

    assert [row.escalation.id for row in rows] == [mine.id]
    assert "Is my probation over?" not in [row.escalation.question for row in rows]


def test_somebody_with_nothing_sent_gets_nothing(db_session, people):
    _escalation(db_session, people["colleague"])

    assert escalations_of(db_session, people["employee"].id) == []


def test_open_questions_come_before_answered_ones(db_session, people):
    """The inbox is a queue of people waiting, not a filing cabinet.

    The resolved row is written *first* and dated *oldest*, so an
    implementation that ordered by date alone, or by insertion, would put
    it at the top.
    """
    answered = _escalation(
        db_session, people["employee"], status="resolved", hr_reply="Yes.", minutes_ago=90
    )
    waiting = _escalation(db_session, people["employee"], minutes_ago=5)

    assert [row.escalation.id for row in inbox(db_session)] == [waiting.id, answered.id]


def test_the_longest_wait_is_at_the_top(db_session, people):
    """Oldest first within the open ones: whoever has waited longest is
    the next question to answer. Written newest-first, so insertion order
    is the wrong answer."""
    newest = _escalation(db_session, people["employee"], minutes_ago=1)
    oldest = _escalation(db_session, people["employee"], minutes_ago=120)
    middle = _escalation(db_session, people["employee"], minutes_ago=60)

    assert [row.escalation.id for row in inbox(db_session)] == [oldest.id, middle.id, newest.id]


def test_rows_written_in_the_same_moment_come_back_by_id(db_session, people):
    """Two rows with one timestamp: the id is all that is left to order by.

    `created_at` is the database's own clock by default and SQLite
    resolves `CURRENT_TIMESTAMP` to the second, so a burst of escalations
    really does share a timestamp in production.

    This one cannot fail on SQLite, and it is kept anyway because it says
    what the behaviour is meant to be - the test below it is the one that
    catches the tiebreaker going missing. SQLite scans a table in rowid
    order, which is id order, so these rows come back sorted by id
    whether the query asks for it or not. Two attempts at making this
    test behavioural both passed against an ORDER BY with the id taken
    out of it.
    """
    same_moment = datetime.now(UTC)
    _escalation(
        db_session,
        people["employee"],
        escalation_id=99,
        question="Written first",
        created_at=same_moment,
    )
    _escalation(
        db_session,
        people["employee"],
        escalation_id=5,
        question="Written second",
        created_at=same_moment,
    )

    assert [row.escalation.id for row in inbox(db_session)] == [5, 99]


def test_the_query_names_the_id_in_its_order_by(db_session, people):
    """The tiebreaker, asserted against the SQL the service really ran.

    White-box, and the only thing here that can catch its loss: SQLite's
    rowid habit hides it, and PostgreSQL - which is what the product runs
    on - has no such habit. There, two escalations sharing a timestamp
    come back in whatever order the plan produced, so the inbox would
    reshuffle between two requests and HR would lose their place.
    """
    _escalation(db_session, people["employee"])
    statements: list[str] = []

    def record(_conn, _cursor, statement, _parameters, _context, _executemany):
        statements.append(statement)

    event.listen(db_session.bind, "before_cursor_execute", record)
    try:
        inbox(db_session)
    finally:
        event.remove(db_session.bind, "before_cursor_execute", record)

    ordered = [statement for statement in statements if "ORDER BY" in statement]
    assert len(ordered) == 1, f"expected one ordered query, got {statements}"
    assert "escalations.id" in ordered[0].split("ORDER BY")[1]


# --- resolving (ON-21, E3) -------------------------------------------------


def test_a_reply_resolves_the_escalation(db_session, people):
    waiting = _escalation(db_session, people["employee"])

    answered = resolve_escalation(
        db_session,
        escalation_id=waiting.id,
        hr_reply="Yes - up to ten days, paid.",
        resolved_by_id=people["hr"].id,
    )
    db_session.commit()

    assert answered.escalation.status == "resolved"
    assert answered.escalation.hr_reply == "Yes - up to ten days, paid."
    assert answered.escalation.resolved_at is not None


def test_it_records_which_administrator_answered(db_session, people):
    """Not the first row in `users`, so a hard-coded 1 fails here."""
    waiting = _escalation(db_session, people["employee"])

    resolve_escalation(
        db_session, escalation_id=waiting.id, hr_reply="Yes.", resolved_by_id=people["hr"].id
    )
    db_session.commit()

    assert people["hr"].id != 1, "the fixture stopped making this test meaningful"
    assert db_session.scalars(select(Escalation)).one().resolved_by_id == people["hr"].id


def test_the_resolved_time_carries_its_time_zone(db_session, people):
    """A naive timestamp here is a time that means something different on
    every machine that reads it, and the column was declared with a zone
    for exactly that reason."""
    waiting = _escalation(db_session, people["employee"])

    answered = resolve_escalation(
        db_session, escalation_id=waiting.id, hr_reply="Yes.", resolved_by_id=people["hr"].id
    )

    assert answered.escalation.resolved_at is not None
    assert answered.escalation.resolved_at.tzinfo is not None


def test_the_reply_comes_back_with_the_employee_who_asked(db_session, people):
    """So the endpoint can answer with the same shape the list has."""
    waiting = _escalation(db_session, people["colleague"])

    answered = resolve_escalation(
        db_session, escalation_id=waiting.id, hr_reply="Yes.", resolved_by_id=people["hr"].id
    )

    assert answered.asked_by.id == people["colleague"].id


def test_the_reply_is_not_committed_here(db_session, people):
    """Same boundary as `open_escalation`: the caller is mid-request."""
    waiting = _escalation(db_session, people["employee"])

    resolve_escalation(
        db_session, escalation_id=waiting.id, hr_reply="Yes.", resolved_by_id=people["hr"].id
    )
    db_session.rollback()

    unchanged = db_session.scalars(select(Escalation)).one()
    assert unchanged.status == "open"
    assert unchanged.hr_reply is None


def test_an_escalation_that_does_not_exist_cannot_be_answered(db_session, people):
    with pytest.raises(NoSuchEscalation):
        resolve_escalation(
            db_session, escalation_id=9999, hr_reply="Yes.", resolved_by_id=people["hr"].id
        )


def test_an_answered_question_is_not_answered_twice(db_session, people):
    """Two administrators in the inbox at once, or one pressing twice.

    The employee has already read the first reply (E4), so the second
    must not quietly replace it.
    """
    waiting = _escalation(db_session, people["employee"])
    resolve_escalation(
        db_session,
        escalation_id=waiting.id,
        hr_reply="Yes - up to ten days, paid.",
        resolved_by_id=people["hr"].id,
    )
    db_session.commit()

    with pytest.raises(AlreadyAnswered):
        resolve_escalation(
            db_session,
            escalation_id=waiting.id,
            hr_reply="Actually, ask your manager.",
            resolved_by_id=people["hr"].id,
        )

    assert db_session.scalars(select(Escalation)).one().hr_reply == "Yes - up to ten days, paid."


def test_nothing_is_written_when_a_reply_is_refused(db_session, people):
    answered = _escalation(
        db_session, people["employee"], status="resolved", hr_reply="Yes, ten days."
    )

    with pytest.raises(AlreadyAnswered):
        resolve_escalation(
            db_session,
            escalation_id=answered.id,
            hr_reply="Something else entirely.",
            resolved_by_id=people["hr"].id,
        )
    db_session.commit()

    saved = db_session.scalars(select(Escalation)).one()
    assert saved.hr_reply == "Yes, ten days."
    assert saved.resolved_by_id is None


def test_the_same_question_can_be_sent_again_after_it_was_answered(db_session, people):
    """The way back for an employee, since nothing re-opens an escalation.

    The first reply stays where it was read; the new question is a new
    row in the inbox rather than an edit to the old one.
    """
    chat_log = _chat(db_session, people["employee"])
    first = open_escalation(db_session, user_id=people["employee"].id, chat_log_id=chat_log.id)
    db_session.commit()
    resolve_escalation(
        db_session, escalation_id=first.id, hr_reply="Yes.", resolved_by_id=people["hr"].id
    )
    db_session.commit()

    again = open_escalation(db_session, user_id=people["employee"].id, chat_log_id=chat_log.id)
    db_session.commit()

    assert again.id != first.id
    assert again.status == "open"
    assert [row.escalation.status for row in inbox(db_session)] == ["open", "resolved"]
