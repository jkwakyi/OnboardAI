"""The escalation endpoints (ON-20 and ON-21, E1 to E3).

`POST /api/escalations` is ON-20; `GET /api/escalations` and
`PATCH /api/escalations/{id}` are ON-21. The endpoints and the Escalation
Service behind them, through a real HTTP client against a throwaway
database.

Five of these matter more than the rest, and none of them is the happy
path. The three ON-20 left, and two ON-21 adds:

* **An employee gets back their own escalations and nobody else's.** One
  endpoint serves the HR Inbox and the Chat Page, so the only thing
  between an employee and the whole company's questions to HR is which
  rows this endpoint decides to return.
* **An employee cannot resolve anything.** Replying is HR's, and a
  resolved escalation is one nobody is coming back to.

The ON-20 three:

* **The question comes from the chat log, not the request.** Otherwise
  HR's inbox fills with questions nobody asked, each one linked to a
  chat log that says something else.
* **An answer belongs to the person escalating it.** Auth Check guards
  routes, not rows (TD-21), so this is the only thing between an
  employee and a colleague's conversation - and E4 shows HR's reply
  against the chat, so escalating somebody else's question means reading
  the answer to it.
* **Only a fallback can be escalated.** The Chat Page only draws the
  button on one, but a button that is absent is not a rule.
"""

from __future__ import annotations

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import select
from sqlalchemy.exc import OperationalError

from app.api.auth_check import BEARER, MAX_ROW_ID
from app.api.escalations import MAX_HR_REPLY_CHARACTERS
from app.db.models import ChatLog, Escalation, User
from app.db.session import get_session
from app.main import create_app
from app.services.auth import ensure_account, issue_token

ESCALATIONS = "/api/escalations"

FALLBACK_ANSWER = (
    "I could not find an answer to that in the approved HR documents. "
    "You can send this question to HR."
)


@pytest.fixture
def accounts(auth_env, db_session):
    for email, name, role in (
        ("employee@onboardai.example", "Alex Rivera", "employee"),
        ("colleague@onboardai.example", "Sam Okafor", "employee"),
        ("hr@onboardai.example", "Jordan Blake", "hr_administrator"),
    ):
        ensure_account(
            db_session, email=email, full_name=name, role=role, password="a development password"
        )
    users = db_session.scalars(select(User)).all()
    return {user.email.split("@")[0]: user for user in users}


@pytest.fixture
def api(auth_env, db_session, accounts):
    """The real application, with the real Auth Check and this database.

    Not entered as a context manager, which is the one thing here worth a
    comment. Entering a `TestClient` runs the application's startup
    hooks, and one of those asks whether PostgreSQL is reachable - which
    on a machine with the dev stack down does not fail but *waits*: 260
    seconds, measured on 7 December 2026, once per test in this file.

    Nothing these endpoints read is prepared by that lifespan (it
    configures logging, makes the upload directory and logs
    connectivity), and `conftest.py`'s own `client` fixture is built this
    way deliberately for the same reason.
    """
    app = create_app()
    app.dependency_overrides[get_session] = lambda: db_session
    return TestClient(app)


def headers_for(accounts, who: str = "employee") -> dict[str, str]:
    user = accounts[who]
    token = issue_token(user.id, email=user.email, full_name=user.full_name, role=user.role)
    return {"Authorization": f"{BEARER} {token}"}


def _chat(db_session, owner: User, *, fallback: bool = True, question="Am I paid for jury duty?"):
    chat_log = ChatLog(
        user_id=owner.id,
        question=question,
        answer=FALLBACK_ANSWER if fallback else "Yes, for up to ten days.",
        citations=[] if fallback else [{"section_id": 1, "heading": "Jury", "document": "h.txt"}],
        fallback=fallback,
    )
    db_session.add(chat_log)
    db_session.commit()
    return chat_log


def send(api, accounts, chat_log_id: int, who: str = "employee"):
    return api.post(
        ESCALATIONS, json={"chat_log_id": chat_log_id}, headers=headers_for(accounts, who)
    )


def listing(api, accounts, who: str = "employee"):
    return api.get(ESCALATIONS, headers=headers_for(accounts, who))


def answer(api, accounts, escalation_id, body=None, who: str = "hr"):
    return api.patch(
        f"{ESCALATIONS}/{escalation_id}",
        json={"hr_reply": "Yes - up to ten days, paid."} if body is None else body,
        headers=headers_for(accounts, who),
    )


def escalate(
    api, accounts, db_session, who: str = "employee", question="Am I paid for jury duty?"
) -> int:
    """Send a question to HR the way the Chat Page does, and return its id.

    Through the real POST rather than a row written straight into the
    table, so what the list and the reply endpoints are read against is
    an escalation this API actually produces.
    """
    chat_log = _chat(db_session, accounts[who], question=question)
    response = send(api, accounts, chat_log.id, who)
    assert response.status_code == 201, response.text
    return response.json()["id"]


# --- the happy path ------------------------------------------------------


def test_a_fallback_question_can_be_sent_to_hr(api, accounts, db_session):
    chat_log = _chat(db_session, accounts["employee"])

    response = send(api, accounts, chat_log.id)

    assert response.status_code == 201
    body = response.json()
    assert body["question"] == "Am I paid for jury duty?"
    assert body["status"] == "open"
    assert body["chat_log_id"] == chat_log.id


def test_it_is_saved_as_an_open_escalation(api, accounts, db_session):
    """E2: open, waiting for HR, with nobody having resolved it."""
    chat_log = _chat(db_session, accounts["employee"])

    send(api, accounts, chat_log.id)

    saved = db_session.scalars(select(Escalation)).one()
    assert saved.status == "open"
    assert saved.user_id == accounts["employee"].id
    assert saved.chat_log_id == chat_log.id
    assert saved.hr_reply is None
    assert saved.resolved_by_id is None
    assert saved.resolved_at is None


def test_it_points_back_at_the_answer_it_came_from(api, accounts, db_session):
    """E4 shows HR's reply against the right message, and this is the link."""
    chat_log = _chat(db_session, accounts["employee"])

    send(api, accounts, chat_log.id)

    assert db_session.scalars(select(Escalation)).one().chat_log_id == chat_log.id


def test_an_hr_administrator_may_send_one_too(api, accounts, db_session):
    """The contracts put both roles on the Chat Page, so both can fall back."""
    chat_log = _chat(db_session, accounts["hr"])

    assert send(api, accounts, chat_log.id, who="hr").status_code == 201


# --- the question is the server's to decide --------------------------------


def test_the_question_comes_from_the_chat_log_not_the_request(api, accounts, db_session):
    """The one that matters most.

    A caller sending their own `question` must not be able to put words
    in HR's inbox. The field is not read at all, so an extra one in the
    body changes nothing.
    """
    chat_log = _chat(db_session, accounts["employee"], question="Am I paid for jury duty?")

    response = api.post(
        ESCALATIONS,
        json={"chat_log_id": chat_log.id, "question": "Please approve my 10k expense claim"},
        headers=headers_for(accounts),
    )

    assert response.status_code == 201
    assert response.json()["question"] == "Am I paid for jury duty?"
    assert db_session.scalars(select(Escalation)).one().question == "Am I paid for jury duty?"


def test_the_status_is_not_the_callers_to_set(api, accounts, db_session):
    """E2 says open. A resolved escalation nobody resolved is worse than none."""
    chat_log = _chat(db_session, accounts["employee"])

    response = api.post(
        ESCALATIONS,
        json={"chat_log_id": chat_log.id, "status": "resolved", "hr_reply": "Sorted."},
        headers=headers_for(accounts),
    )

    assert response.status_code == 201
    saved = db_session.scalars(select(Escalation)).one()
    assert saved.status == "open"
    assert saved.hr_reply is None


# --- whose answer is it ------------------------------------------------------


def test_a_colleagues_answer_cannot_be_escalated(api, accounts, db_session):
    """Auth Check guards routes, not rows (TD-21).

    And escalating somebody else's question is not only writing: E4 shows
    HR's reply against the chat it belongs to, so it is a way of reading
    the answer to a question you were never told about.
    """
    theirs = _chat(db_session, accounts["colleague"], question="Is my probation over?")

    response = send(api, accounts, theirs.id, who="employee")

    assert response.status_code == 404
    assert db_session.scalars(select(Escalation)).all() == []


def test_an_answer_that_does_not_exist_is_refused(api, accounts):
    assert send(api, accounts, 9999).status_code == 404


def test_a_missing_answer_and_somebody_elses_look_the_same(api, accounts, db_session):
    """Telling them apart is telling somebody which ids are real."""
    theirs = _chat(db_session, accounts["colleague"])

    not_mine = send(api, accounts, theirs.id)
    not_there = send(api, accounts, 9999)

    assert not_mine.status_code == not_there.status_code == 404
    assert not_mine.json()["detail"] == not_there.json()["detail"]


# --- only a fallback ----------------------------------------------------------


def test_an_answered_question_cannot_be_sent_to_hr(api, accounts, db_session):
    """ "Sends a question that got a fallback answer to HR".

    Escalating an answered one puts a solved question in front of HR with
    nothing to say it was solved.
    """
    answered = _chat(db_session, accounts["employee"], fallback=False)

    response = send(api, accounts, answered.id)

    assert response.status_code == 409
    assert db_session.scalars(select(Escalation)).all() == []


def test_the_refusal_says_why_in_words_an_employee_can_read(api, accounts, db_session):
    answered = _chat(db_session, accounts["employee"], fallback=False)

    detail = send(api, accounts, answered.id).json()["detail"]

    assert "answered" in detail.lower()
    assert "fallback" not in detail.lower(), "that is our word, not theirs"


# --- asking twice ---------------------------------------------------------------


def test_sending_the_same_question_twice_does_not_make_two(api, accounts, db_session):
    """A double click must not put the same question in HR's inbox twice."""
    chat_log = _chat(db_session, accounts["employee"])

    first = send(api, accounts, chat_log.id)
    second = send(api, accounts, chat_log.id)

    assert first.status_code == second.status_code == 201
    assert first.json()["id"] == second.json()["id"]
    assert len(db_session.scalars(select(Escalation)).all()) == 1


def test_two_different_questions_are_two_escalations(api, accounts, db_session):
    first = _chat(db_session, accounts["employee"], question="Am I paid for jury duty?")
    second = _chat(db_session, accounts["employee"], question="Is there a commuter benefit?")

    send(api, accounts, first.id)
    send(api, accounts, second.id)

    assert len(db_session.scalars(select(Escalation)).all()) == 2


# --- validation and auth ----------------------------------------------------------


def test_a_request_with_no_answer_named_is_refused(api, accounts):
    assert api.post(ESCALATIONS, json={}, headers=headers_for(accounts)).status_code == 422


def test_an_id_that_is_not_a_number_is_refused(api, accounts):
    response = api.post(
        ESCALATIONS, json={"chat_log_id": "the first one"}, headers=headers_for(accounts)
    )

    assert response.status_code == 422


def test_an_id_of_zero_is_refused_before_the_database_is_asked(api, accounts):
    assert (
        api.post(ESCALATIONS, json={"chat_log_id": 0}, headers=headers_for(accounts)).status_code
        == 422
    )


@pytest.mark.parametrize(
    "chat_log_id",
    [
        pytest.param(-1, id="negative"),
        pytest.param(None, id="null"),
        pytest.param(2.5, id="a fraction"),
        pytest.param(MAX_ROW_ID + 1, id="larger than a row id can be"),
        pytest.param(2**63, id="larger than the driver can bind"),
    ],
)
def test_an_answer_id_that_could_not_exist_is_refused(api, accounts, db_session, chat_log_id):
    """Refused by the model, so nothing is written and nothing is asked of
    the database.

    The last two are what `MAX_ROW_ID` is for; `test_chat_api.py` has what
    each of them did before the bound existed, which was not the same
    thing - one was a 404 and the other a 500 out of the SQLite driver.
    """
    response = api.post(
        ESCALATIONS, json={"chat_log_id": chat_log_id}, headers=headers_for(accounts)
    )

    assert response.status_code == 422, response.text
    assert db_session.scalars(select(Escalation)).all() == []


def test_the_endpoint_is_behind_auth_check(api):
    assert api.post(ESCALATIONS, json={"chat_log_id": 1}).status_code == 401


def test_a_token_for_an_account_that_is_gone_is_refused(api, accounts, db_session):
    """TD-19: a token outlives the account it names.

    Forged against an id that was never in the table rather than by
    deleting a user, because a user with chat logs cannot be deleted -
    the foreign key is RESTRICT, which is the schema doing its job. The
    token is signed and valid; only the account is missing.
    """
    chat_log = _chat(db_session, accounts["employee"])
    gone = issue_token(9999, email="gone@example.com", full_name="Gone", role="employee")

    response = api.post(
        ESCALATIONS,
        json={"chat_log_id": chat_log.id},
        headers={"Authorization": f"{BEARER} {gone}"},
    )

    assert response.status_code == 401
    assert db_session.scalars(select(Escalation)).all() == []


# --- failure -----------------------------------------------------------------------


def test_nothing_is_left_behind_when_it_cannot_be_saved(api, accounts, db_session, monkeypatch):
    chat_log = _chat(db_session, accounts["employee"])

    def explode():
        raise OperationalError("COMMIT", {}, Exception("the database went away"))

    monkeypatch.setattr(db_session, "commit", explode)

    response = send(api, accounts, chat_log.id)

    assert response.status_code == 500
    monkeypatch.undo()
    assert db_session.scalars(select(Escalation)).all() == []


# --- what the endpoint gives back -----------------------------------------------------


def test_the_response_does_not_carry_fields_that_are_always_empty(api, accounts, db_session):
    """A field that is always null is a field somebody writes code against."""
    chat_log = _chat(db_session, accounts["employee"])

    body = send(api, accounts, chat_log.id).json()

    assert set(body) == {"id", "chat_log_id", "question", "status", "created_at"}


def test_the_contracts_three_escalation_endpoints_are_the_three_that_exist(api, accounts):
    """Three, and no fourth invented alongside them.

    An endpoint the contracts do not define is one three people have to
    maintain and one the design never agreed to. 405 everywhere means the
    path is routed and the method is not.
    """
    hr = headers_for(accounts, "hr")

    assert api.delete(f"{ESCALATIONS}/1", headers=hr).status_code == 405
    assert api.post(f"{ESCALATIONS}/1", json={}, headers=hr).status_code == 405
    # No endpoint for one escalation on its own: the Chat Page reads the
    # list (E4, ON-22), so there is nothing for this to be for.
    assert api.get(f"{ESCALATIONS}/1", headers=hr).status_code == 405


# --- GET: the HR Inbox's half (E3) ------------------------------------------


def test_hr_sees_the_questions_employees_have_sent(api, accounts, db_session):
    """E3: "the HR administrator sees it in the HR Inbox"."""
    escalate(api, accounts, db_session, question="Am I paid for jury duty?")
    escalate(api, accounts, db_session, who="colleague", question="Is my probation over?")

    response = listing(api, accounts, "hr")

    assert response.status_code == 200
    assert sorted(row["question"] for row in response.json()) == [
        "Am I paid for jury duty?",
        "Is my probation over?",
    ]


def test_hr_is_told_who_asked(api, accounts, db_session):
    """Half the questions in an inbox cannot be answered without it.

    Asserted with the colleague, who is not the first row in `users`, so
    a hard-coded id or the wrong join cannot read as correct.
    """
    escalate(api, accounts, db_session, who="colleague", question="Is my probation over?")

    asked_by = listing(api, accounts, "hr").json()[0]["employee"]

    assert asked_by == {"id": accounts["colleague"].id, "full_name": "Sam Okafor"}


def test_the_inbox_does_not_carry_the_employees_email_address(api, accounts, db_session):
    """HR replies through this endpoint and the employee reads it in the
    chat page, so an address here is contact detail published for no use
    the flow has."""
    escalate(api, accounts, db_session, who="colleague")

    assert accounts["colleague"].email not in listing(api, accounts, "hr").text


def test_answered_questions_sink_below_the_ones_still_waiting(api, accounts, db_session):
    """The inbox is a queue of people waiting for an answer."""
    answered = escalate(api, accounts, db_session, question="Am I paid for jury duty?")
    waiting = escalate(api, accounts, db_session, question="Is there a commuter benefit?")
    assert answer(api, accounts, answered).status_code == 200

    assert [row["id"] for row in listing(api, accounts, "hr").json()] == [waiting, answered]


# --- GET: the employee's half, which is the security property --------------


def test_an_employee_gets_their_own_escalations_and_nobody_elses(api, accounts, db_session):
    """The sharpest rule in the ticket, from the endpoint.

    One endpoint serves both pages, and Auth Check guards routes rather
    than rows (TD-21) - so if this endpoint does not filter, every
    employee reads every question anybody has ever sent to HR.
    """
    mine = escalate(api, accounts, db_session, question="Am I paid for jury duty?")
    escalate(api, accounts, db_session, who="colleague", question="Is my probation over?")

    response = listing(api, accounts, "employee")

    assert response.status_code == 200
    assert [row["id"] for row in response.json()] == [mine]
    assert "probation" not in response.text


def test_the_role_that_decides_is_the_one_in_the_table(api, accounts, db_session):
    """A token is a snapshot taken at login; a role can change inside its
    lifetime (TD-19 says the same of the account itself). An employee
    holding a token that claims otherwise still gets their own rows."""
    escalate(api, accounts, db_session, question="Am I paid for jury duty?")
    escalate(api, accounts, db_session, who="colleague", question="Is my probation over?")
    employee = accounts["employee"]
    claims_to_be_hr = issue_token(
        employee.id,
        email=employee.email,
        full_name=employee.full_name,
        role="hr_administrator",
    )

    response = api.get(ESCALATIONS, headers={"Authorization": f"{BEARER} {claims_to_be_hr}"})

    assert response.status_code == 200
    assert [row["question"] for row in response.json()] == ["Am I paid for jury duty?"]


def test_somebody_who_has_sent_nothing_gets_an_empty_list(api, accounts, db_session):
    escalate(api, accounts, db_session, who="colleague")

    response = listing(api, accounts, "employee")

    assert response.status_code == 200
    assert response.json() == []


def test_the_list_is_behind_auth_check(api):
    assert api.get(ESCALATIONS).status_code == 401


def test_the_list_refuses_a_token_for_an_account_that_is_gone(api, accounts):
    """TD-19 again, and it decides which rows come back - so an account
    that is gone must not be treated as anything at all."""
    gone = issue_token(9999, email="gone@example.com", full_name="Gone", role="hr_administrator")

    response = api.get(ESCALATIONS, headers={"Authorization": f"{BEARER} {gone}"})

    assert response.status_code == 401


# --- what a listed escalation carries ---------------------------------------


def test_a_listed_escalation_carries_what_both_pages_need(api, accounts, db_session):
    """`hr_reply` and `resolved_at` arrive with this endpoint, as the POST
    response's docstring said they would: they are null while an
    escalation is open, which is a state rather than an always-empty
    field."""
    escalate(api, accounts, db_session)

    row = listing(api, accounts, "employee").json()[0]

    assert set(row) == {
        "id",
        "chat_log_id",
        "question",
        "status",
        "hr_reply",
        "created_at",
        "resolved_at",
        "employee",
    }


def test_an_open_escalation_has_no_reply_and_no_resolved_time(api, accounts, db_session):
    escalate(api, accounts, db_session)

    row = listing(api, accounts, "employee").json()[0]

    assert row["status"] == "open"
    assert row["hr_reply"] is None
    assert row["resolved_at"] is None


# --- PATCH: HR replies and the escalation is closed (E3) --------------------


def test_hr_can_reply_and_mark_it_resolved(api, accounts, db_session):
    """The ticket's second acceptance criterion, in one request."""
    escalation_id = escalate(api, accounts, db_session)

    response = answer(api, accounts, escalation_id)

    assert response.status_code == 200
    body = response.json()
    assert body["status"] == "resolved"
    assert body["hr_reply"] == "Yes - up to ten days, paid."
    assert body["resolved_at"] is not None


def test_the_reply_reaches_the_employee_who_asked(api, accounts, db_session):
    """E3 into E4: what HR writes is what the employee reads back.

    Not an assertion about the page - that is ON-22 - but about the only
    route the reply can travel to reach it.
    """
    escalation_id = escalate(api, accounts, db_session)

    answer(api, accounts, escalation_id)
    mine = listing(api, accounts, "employee").json()[0]

    assert mine["id"] == escalation_id
    assert mine["hr_reply"] == "Yes - up to ten days, paid."
    assert mine["status"] == "resolved"


def test_it_records_which_administrator_replied(api, accounts, db_session):
    escalation_id = escalate(api, accounts, db_session)

    answer(api, accounts, escalation_id)

    saved = db_session.scalars(select(Escalation)).one()
    assert saved.resolved_by_id == accounts["hr"].id
    assert saved.resolved_at is not None


def test_the_reply_is_saved_without_the_space_around_it(api, accounts, db_session):
    escalation_id = escalate(api, accounts, db_session)

    body = answer(api, accounts, escalation_id, {"hr_reply": "  Yes, ten days.\n\n"}).json()

    assert body["hr_reply"] == "Yes, ten days."


def test_the_status_is_not_the_callers_to_set_either(api, accounts, db_session):
    """Replying resolves it. A caller sending `status` does not get to
    reply and leave it open, which would be a question HR has answered
    sitting in the queue forever."""
    escalation_id = escalate(api, accounts, db_session)

    body = answer(api, accounts, escalation_id, {"hr_reply": "Yes.", "status": "open"}).json()

    assert body["status"] == "resolved"
    assert db_session.scalars(select(Escalation)).one().status == "resolved"


# --- PATCH: who may, and what is refused ------------------------------------


def test_an_employee_may_not_reply_to_their_own_escalation(api, accounts, db_session):
    """HR-only, which Auth Check enforces from its own table. Tested
    against the employee's *own* escalation, because "it is mine" is the
    most plausible reason somebody would expect this to be allowed."""
    escalation_id = escalate(api, accounts, db_session)

    response = answer(api, accounts, escalation_id, who="employee")

    assert response.status_code == 403
    unchanged = db_session.scalars(select(Escalation)).one()
    assert unchanged.status == "open"
    assert unchanged.hr_reply is None


def test_an_employee_may_not_reply_to_a_colleagues_escalation(api, accounts, db_session):
    escalation_id = escalate(api, accounts, db_session, who="colleague")

    assert answer(api, accounts, escalation_id, who="employee").status_code == 403
    assert db_session.scalars(select(Escalation)).one().hr_reply is None


def test_a_blank_reply_is_refused(api, accounts, db_session):
    """A resolved escalation with nothing in it looks, to the employee
    waiting in the chat page, exactly like one still waiting."""
    escalation_id = escalate(api, accounts, db_session)

    for blank in ("", "   ", "\n\t"):
        assert answer(api, accounts, escalation_id, {"hr_reply": blank}).status_code == 422

    assert db_session.scalars(select(Escalation)).one().status == "open"


def test_a_reply_longer_than_the_limit_is_refused(api, accounts, db_session):
    """This field had no maximum at all. A 2 MB reply was accepted and
    stored whole, measured on 7 December 2026 - `hr_reply` is a `Text`
    column, so the database imposes nothing and the endpoint was the only
    place a limit could live.

    The number is a product limit, not a storage one: the longest reply
    the HR Inbox should let anybody write. Both sides of it are checked,
    because a maximum that refuses a reply somebody would really send is
    its own kind of defect.
    """
    escalation_id = escalate(api, accounts, db_session)

    at_the_limit = "a" * MAX_HR_REPLY_CHARACTERS
    assert answer(api, accounts, escalation_id, {"hr_reply": at_the_limit}).status_code == 200

    escalation_id = escalate(api, accounts, db_session, question="And for a second one?")
    over = "a" * (MAX_HR_REPLY_CHARACTERS + 1)
    assert answer(api, accounts, escalation_id, {"hr_reply": over}).status_code == 422
    # Refused, and nothing written: a reply that was stored truncated
    # would be a reply the employee reads as finished when it is not.
    still_open = db_session.scalars(select(Escalation).where(Escalation.id == escalation_id)).one()
    assert still_open.status == "open"
    assert still_open.hr_reply is None


def test_a_request_with_no_reply_in_it_is_refused(api, accounts, db_session):
    escalation_id = escalate(api, accounts, db_session)

    assert answer(api, accounts, escalation_id, {}).status_code == 422


def test_an_escalation_that_does_not_exist_cannot_be_answered(api, accounts):
    assert answer(api, accounts, 9999).status_code == 404


def test_an_escalation_id_of_zero_is_refused_before_the_database_is_asked(api, accounts):
    assert answer(api, accounts, 0).status_code == 422


@pytest.mark.parametrize(
    "escalation_id",
    [
        pytest.param(-4, id="negative"),
        pytest.param("latest", id="words"),
        pytest.param(MAX_ROW_ID + 1, id="larger than a row id can be"),
        pytest.param(2**63, id="larger than the driver can bind"),
    ],
)
def test_a_path_id_that_could_not_name_an_escalation_is_refused(api, accounts, escalation_id):
    """The path parameter is validated like a body field, by the same layer.

    The last two are what `MAX_ROW_ID` is for; `test_chat_api.py` has what
    each of them did before the bound existed, which was not the same
    thing - one was a 404 and the other a 500 out of the SQLite driver.
    """
    assert answer(api, accounts, escalation_id).status_code == 422


@pytest.mark.parametrize(
    "reply",
    [pytest.param(None, id="null"), pytest.param(7, id="a number"), pytest.param([], id="a list")],
)
def test_a_reply_that_is_not_text_is_refused(api, accounts, db_session, reply):
    escalation_id = escalate(api, accounts, db_session)

    assert answer(api, accounts, escalation_id, {"hr_reply": reply}).status_code == 422
    assert db_session.scalars(select(Escalation)).one().status == "open"


def test_answering_the_same_question_twice_is_refused(api, accounts, db_session):
    """Two administrators in the inbox at once, or one pressing twice.

    The employee has already read the first reply, so the second must not
    quietly replace it.
    """
    escalation_id = escalate(api, accounts, db_session)

    first = answer(api, accounts, escalation_id)
    second = answer(api, accounts, escalation_id, {"hr_reply": "Actually, ask your manager."})

    assert first.status_code == 200
    assert second.status_code == 409
    assert db_session.scalars(select(Escalation)).one().hr_reply == "Yes - up to ten days, paid."


def test_a_question_can_be_sent_again_once_hr_has_answered_it(api, accounts, db_session):
    """Nothing re-opens an escalation; this is the way back instead.

    The reply the employee read stays where it was, and the new question
    arrives in the inbox as a new row rather than as an edit to the old
    one.
    """
    chat_log = _chat(db_session, accounts["employee"])
    first = send(api, accounts, chat_log.id).json()["id"]
    answer(api, accounts, first)

    again = send(api, accounts, chat_log.id)

    assert again.status_code == 201
    assert again.json()["id"] != first
    assert [row["status"] for row in listing(api, accounts, "hr").json()] == ["open", "resolved"]


def test_the_reply_endpoint_is_behind_auth_check(api, accounts, db_session):
    escalation_id = escalate(api, accounts, db_session)

    assert api.patch(f"{ESCALATIONS}/{escalation_id}", json={"hr_reply": "Yes."}).status_code == 401


def test_replying_with_a_token_for_an_account_that_is_gone_is_refused(api, accounts, db_session):
    """TD-19: the token is signed and valid, and `resolved_by_id` points
    at `users` - a reply from an account that is gone would fail on the
    foreign key, far less legibly than this."""
    escalation_id = escalate(api, accounts, db_session)
    gone = issue_token(9999, email="gone@example.com", full_name="Gone", role="hr_administrator")

    response = api.patch(
        f"{ESCALATIONS}/{escalation_id}",
        json={"hr_reply": "Yes."},
        headers={"Authorization": f"{BEARER} {gone}"},
    )

    assert response.status_code == 401
    assert db_session.scalars(select(Escalation)).one().status == "open"


def test_nothing_is_saved_when_the_reply_cannot_be_committed(
    api, accounts, db_session, monkeypatch
):
    escalation_id = escalate(api, accounts, db_session)

    def explode():
        raise OperationalError("COMMIT", {}, Exception("the database went away"))

    monkeypatch.setattr(db_session, "commit", explode)

    response = answer(api, accounts, escalation_id)

    assert response.status_code == 500
    monkeypatch.undo()
    unchanged = db_session.scalars(select(Escalation)).one()
    assert unchanged.status == "open"
    assert unchanged.hr_reply is None
