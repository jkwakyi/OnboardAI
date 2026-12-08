"""POST /api/chat/ask (ON-47, steps 1 to 9) and POST /api/chat/feedback (ON-19).

The endpoint through a real HTTP client, against a throwaway database and
a fake Vector Database. The role rule belongs to Auth Check and is tested
in `test_auth_check.py`; the threshold decision belongs to the QA
Controller and is tested in `test_qa_controller.py`. What is checked here
is the endpoint's own two promises:

* **The AI path never produces an error status.** "A timeout, provider
  error or invalid output from the LLM is not an error for the employee:
  POST /api/chat/ask returns fallback: true." Every way the model and the
  retrieval path can fail comes back 200.
* **Every answer is saved, and the id it returns is real.** The Chat Page
  rates answers and escalates fallbacks by that id, so an id for a row
  that does not exist would fail in front of the employee, after they had
  already been told to ask HR.
"""

from __future__ import annotations

import ast
import sqlite3
from pathlib import Path

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import select
from sqlalchemy.exc import InvalidRequestError, OperationalError
from sqlalchemy.orm import Session

import app as app_package
from app.api.auth_check import BEARER
from app.db.models import ChatLog, Document, Feedback, Section, User
from app.db.session import get_session
from app.main import create_app
from app.services.auth import ensure_account, issue_token
from app.services.llm import PROVIDERS
from app.services.llm.gateway import HR_FALLBACK_MESSAGE, MAX_QUESTION_CHARACTERS
from app.services.llm.provider import LLMError, LLMProvider

ASK = "/api/chat/ask"
FEEDBACK = "/api/chat/feedback"

NORTH = [0.0, 1.0]
EAST = [1.0, 0.0]


class ScriptedLLM(LLMProvider):
    """A provider the tests can aim, shared through `PROVIDERS`.

    The endpoint builds its own `QAController`, which builds its own
    Gateway around `get_provider()` - that is the arrangement the Chat API
    is meant to have, so the test reaches it the way a deployment would,
    by changing which provider is registered.
    """

    output: str | None = None
    failure: Exception | None = None
    prompts: list[str] = []

    def generate(self, prompt: str) -> str:
        type(self).prompts.append(prompt)
        if type(self).failure is not None:
            raise type(self).failure
        if type(self).output is not None:
            return type(self).output
        marker = [line for line in prompt.splitlines() if line.startswith("[section:")]
        first = marker[0].split("]")[0].removeprefix("[section:") if marker else "0"
        return (
            '{"answer": "Twenty days of holiday a year.", '
            f'"citations": [{{"section_id": {first}, "heading": "Holiday"}}]}}'
        )


class ConnectionWatchingLLM(ScriptedLLM):
    """Answers as `ScriptedLLM` does, and records what was still held.

    A SQLAlchemy `Session` holds a connection from the pool for exactly
    as long as it has a transaction open, so `in_transaction()` at the
    moment the provider is called is the question "is this request still
    holding a connection while the model thinks?" asked at the one point
    where the answer matters.
    """

    session: Session | None = None
    in_transaction: list[bool] = []

    def generate(self, prompt: str) -> str:
        watched = type(self).session
        assert watched is not None, "the fixture did not supply a session"
        ConnectionWatchingLLM.in_transaction.append(watched.in_transaction())
        return super().generate(prompt)


@pytest.fixture
def scripted(monkeypatch):
    ScriptedLLM.output = None
    ScriptedLLM.failure = None
    ScriptedLLM.prompts = []
    monkeypatch.setitem(PROVIDERS, "mock", ScriptedLLM)
    return ScriptedLLM


@pytest.fixture
def watching(monkeypatch, db_session, scripted):
    """`scripted`, but watching the request's session as it answers."""
    ConnectionWatchingLLM.session = db_session
    ConnectionWatchingLLM.in_transaction = []
    monkeypatch.setitem(PROVIDERS, "mock", ConnectionWatchingLLM)
    yield ConnectionWatchingLLM
    ConnectionWatchingLLM.session = None


@pytest.fixture
def accounts(auth_env, db_session):
    for email, name, role in (
        ("employee@onboardai.example", "Alex Rivera", "employee"),
        ("hr@onboardai.example", "Jordan Blake", "hr_administrator"),
    ):
        ensure_account(
            db_session, email=email, full_name=name, role=role, password="a development password"
        )
    return {user.role: user for user in db_session.scalars(select(User)).all()}


@pytest.fixture
def handbook(db_session, accounts, collection):
    """Two sections with known vectors, in both stores."""
    document = Document(
        filename="handbook.pdf",
        content_type="pdf",
        stored_path="backend/storage/documents/handbook.pdf",
        size_bytes=2048,
        uploaded_by_id=accounts["hr_administrator"].id,
    )
    db_session.add(document)
    db_session.flush()

    rows = []
    for position, (heading, text, vector) in enumerate(
        [
            ("Holiday", "Every employee gets twenty days of holiday a year.", NORTH),
            ("The Office", "The office is on Main Street.", EAST),
        ]
    ):
        section = Section(document=document, position=position, heading=heading, text=text)
        db_session.add(section)
        db_session.flush()
        collection.upsert(
            ids=[str(section.id)],
            embeddings=[vector],
            metadatas=[{"document_id": document.id, "position": position}],
        )
        rows.append(section)
    db_session.commit()
    return rows


@pytest.fixture
def aimed_at_north(monkeypatch):
    """Every question embeds to NORTH, so the holiday section scores 1.0."""
    monkeypatch.setattr(
        "app.services.retrieval.service.embed_question",
        lambda question, provider=None, settings=None: NORTH,
    )


@pytest.fixture
def api(auth_env, db_session, accounts, collection, scripted, monkeypatch):
    """The endpoint, with both databases replaced by throwaways.

    The client is built rather than entered, the same shape as
    conftest's `client` fixture, which also does not run startup hooks.
    Entering it runs the application's startup, and startup dials the
    real Main Database and the real Vector Database to log whether they
    are up. This file has deliberately
    replaced both with throwaways, so those two connection attempts test
    nothing here and they are the difference between a suite that runs
    anywhere and one that needs `docker compose up -d` - on a machine
    where the attempt hangs rather than being refused, the difference
    between running and not running at all. `test_connections.py` is
    where reaching the real stores belongs, and it is marked
    `integration` for exactly this reason.
    """
    monkeypatch.setattr("app.services.retrieval.service.get_collection", lambda: collection)
    app = create_app()
    app.dependency_overrides[get_session] = lambda: db_session
    yield TestClient(app)


def headers_for(accounts, role: str = "employee") -> dict[str, str]:
    user = accounts[role]
    token = issue_token(user.id, email=user.email, full_name=user.full_name, role=user.role)
    return {"Authorization": f"{BEARER} {token}"}


def ask(api, accounts, question="How much holiday do I get?", role="employee"):
    return api.post(ASK, json={"question": question}, headers=headers_for(accounts, role))


# --- the answer ---------------------------------------------------------


def test_an_employee_gets_an_answer_with_citations(api, accounts, handbook, aimed_at_north):
    response = ask(api, accounts)

    assert response.status_code == 200
    body = response.json()
    assert body["answer"] == "Twenty days of holiday a year."
    assert body["fallback"] is False
    assert body["citations"][0]["section_id"] == handbook[0].id


def test_a_citation_carries_what_makes_it_followable(api, accounts, handbook, aimed_at_north):
    """The heading and document come from the retrieved section, not the model.

    ScriptedLLM sends a heading of its own and no document at all; both
    are replaced by the Gateway from what was actually retrieved, which
    is what stops a citation being mislabelled even when its id is right.
    """
    citation = ask(api, accounts).json()["citations"][0]

    assert citation["heading"] == "Holiday"
    assert citation["document"] == "handbook.pdf"


def test_an_hr_administrator_can_ask_too(api, accounts, handbook, aimed_at_north):
    """The contracts put both roles on the Chat Page."""
    assert ask(api, accounts, role="hr_administrator").status_code == 200


def test_the_question_reaches_the_model_with_the_retrieved_text(
    api, accounts, handbook, aimed_at_north, scripted
):
    ask(api, accounts, question="How much holiday do I get?")

    prompt = scripted.prompts[0]
    assert "How much holiday do I get?" in prompt
    assert "Every employee gets twenty days of holiday a year." in prompt


# --- step 9: the chat is saved ------------------------------------------


def test_the_chat_is_saved(api, accounts, db_session, handbook, aimed_at_north):
    response = ask(api, accounts)

    saved = db_session.scalars(select(ChatLog)).one()
    assert saved.question == "How much holiday do I get?"
    assert saved.answer == "Twenty days of holiday a year."
    assert saved.fallback is False
    assert saved.user_id == accounts["employee"].id
    assert response.json()["id"] == saved.id


def test_the_chat_is_recorded_against_whoever_asked(
    api, accounts, db_session, handbook, aimed_at_north
):
    """The HR administrator, who is deliberately not the first user row.

    Asserting this with the employee alone proves nothing: the employee
    is user 1, so a hard-coded `user_id=1` reads as correct. Fault
    injection pointed that out - the same shape of mistake as a fixture
    whose only document is called handbook.pdf.
    """
    ask(api, accounts, role="hr_administrator")

    administrator = accounts["hr_administrator"]
    assert administrator.id != 1, "the fixture stopped making this test meaningful"
    assert db_session.scalars(select(ChatLog)).one().user_id == administrator.id


def test_the_chat_survives_the_end_of_the_request(
    api, accounts, db_session, handbook, aimed_at_north
):
    """Committed, not merely flushed.

    The tests share one session with the endpoint, so a flushed row is
    visible to them whether or not anything committed - which is how a
    missing commit passes every other test in this file. A rollback
    afterwards is the only thing that tells the two apart, and without
    the commit the employee's answer vanishes the moment the request
    ends, taking the id they were just handed with it.
    """
    returned = ask(api, accounts).json()["id"]

    db_session.rollback()

    assert db_session.get(ChatLog, returned) is not None


def test_the_saved_citations_are_the_ones_the_gateway_accepted(
    api, accounts, db_session, handbook, aimed_at_north
):
    ask(api, accounts)

    saved = db_session.scalars(select(ChatLog)).one()
    assert saved.citations == [
        {"section_id": handbook[0].id, "heading": "Holiday", "document": "handbook.pdf"}
    ]


def test_a_fallback_is_saved_too(api, accounts, db_session, handbook, monkeypatch):
    """ON-24 counts the fallback rate off this table.

    A fallback that was not written is a fallback that did not happen as
    far as any report is concerned, which flatters the number in the one
    direction nobody would check.
    """
    monkeypatch.setattr(
        "app.services.retrieval.service.embed_question",
        lambda question, provider=None, settings=None: [-1.0, 0.0],
    )

    response = ask(api, accounts, question="What is the weather?")

    saved = db_session.scalars(select(ChatLog)).one()
    assert saved.fallback is True
    assert saved.answer == HR_FALLBACK_MESSAGE
    assert saved.citations == []
    assert response.json()["id"] == saved.id


def test_the_id_that_comes_back_is_a_row_that_exists(
    api, accounts, db_session, handbook, aimed_at_north
):
    """The Chat Page rates and escalates by this id.

    An id for a row that is not there would fail against a foreign key in
    front of the employee, after they had already been told to ask HR.
    """
    returned = ask(api, accounts).json()["id"]

    assert db_session.get(ChatLog, returned) is not None


def test_each_question_gets_its_own_row(api, accounts, db_session, handbook, aimed_at_north):
    first = ask(api, accounts, question="How much holiday do I get?").json()["id"]
    second = ask(api, accounts, question="How much holiday is there?").json()["id"]

    assert first != second
    assert len(db_session.scalars(select(ChatLog)).all()) == 2


def test_the_question_is_stored_as_asked_but_trimmed(
    api, accounts, db_session, handbook, aimed_at_north
):
    ask(api, accounts, question="  How much holiday do I get?  ")

    assert db_session.scalars(select(ChatLog)).one().question == "How much holiday do I get?"


# --- what the request holds while the model thinks (ON-77) --------------


def test_no_database_connection_is_held_while_the_model_thinks(
    api, accounts, handbook, aimed_at_north, watching
):
    """The Gateway allows the model 20 seconds. It must not cost a connection.

    Retrieval has finished reading by the time the provider is called,
    and the pool is shared with every other endpoint, so a request that
    is still holding a connection here is holding it against logins for
    as long as the model takes.
    """
    response = ask(api, accounts)

    assert response.status_code == 200
    assert watching.in_transaction == [False]


def test_step_9_still_writes_the_chat_after_the_connection_went_back(
    api, accounts, db_session, handbook, aimed_at_north, watching
):
    """Giving the connection up must not cost the chat log.

    The contracts put the save at step 9, after the answer comes back, so
    the endpoint has to take a connection again - and the row has to be
    committed on it, which the rollback here is what proves.
    """
    returned = ask(api, accounts).json()["id"]

    assert watching.in_transaction == [False]
    db_session.rollback()
    assert db_session.get(ChatLog, returned) is not None


def break_the_commit_that_releases(monkeypatch, session) -> list[str]:
    """Fail the release commit the way a real COMMIT fails.

    **What a real failure looks like, and why `Session.commit` must not be
    patched to imitate it.** By the time SQLAlchemy issues COMMIT it has
    already begun a transaction and flushed, so a COMMIT that fails leaves
    the Session *still holding its connection* and in a state that refuses
    every further statement - `InvalidRequestError`, "this session is in
    'prepared' state" - until somebody rolls it back. A fake that raises
    *instead of* committing leaves none of that: the transaction is
    untouched and the session is still perfectly usable, so step 9 goes on
    to succeed whether the endpoint rolls back or not, and the handling
    this test is named for is never put to the question. That was this
    test before, and the state it left the session in is one the
    application cannot be in.
    `test_the_injected_failure_is_what_a_real_failed_commit_does` keeps
    this one honest.

    So the failure goes in at the dialect, which is where the DBAPI's
    COMMIT is actually issued, and SQLAlchemy is left to do what it really
    does with one. It fails only while no chat log is in the session, which
    is to say only the release commit: step 9's commit is the request's own
    work and is meant to succeed.

    Returns the list it records each refused commit in, so a test can tell
    a passing release from one that was never reached.
    """
    dialect = session.get_bind().dialect
    real_do_commit = dialect.do_commit
    refused: list[str] = []

    def do_commit(dbapi_connection):
        if any(isinstance(held, ChatLog) for held in session):
            return real_do_commit(dbapi_connection)
        refused.append("release")
        raise sqlite3.OperationalError("database is locked")

    monkeypatch.setattr(dialect, "do_commit", do_commit)
    return refused


def test_the_injected_failure_is_what_a_real_failed_commit_does(db_session, monkeypatch):
    """Guards the fake, which is the thing that was wrong here before.

    This asserts about SQLAlchemy rather than about our code, on purpose:
    the test below is a test of the failure the application will really
    meet only for as long as this holds. A commit that fails at the DBAPI
    leaves the session holding its connection and refusing further SQL,
    and nothing but a rollback clears it.
    """
    break_the_commit_that_releases(monkeypatch, db_session)
    db_session.execute(select(User)).all()
    assert db_session.in_transaction()

    with pytest.raises(OperationalError):
        db_session.commit()

    assert db_session.in_transaction(), "a failed commit does not release the connection"
    with pytest.raises(InvalidRequestError):
        db_session.execute(select(User)).all()

    db_session.rollback()
    assert not db_session.in_transaction()


def test_a_failure_handing_the_connection_back_does_not_lose_the_answer(
    api, accounts, db_session, handbook, aimed_at_north, watching, monkeypatch
):
    """Releasing the connection is housekeeping, not the request.

    Nothing is pending at that point - retrieval only read - so a failure
    there loses nothing, and the rollback behind it is what makes that
    true rather than a nicety: after a real failed COMMIT the session is
    still holding its connection and refuses all further SQL, so without
    the rollback the connection would stay out for the whole of the
    model's 20 seconds and step 9 would then fail on a session it could
    not use. If the database really has gone, step 9 is where this request
    finds out, and it already has the 500 for that; a second place
    deciding the same thing would be one too many.
    """
    refused = break_the_commit_that_releases(monkeypatch, db_session)

    response = ask(api, accounts)

    assert refused == ["release"], "the release commit was never reached"
    assert response.status_code == 200
    assert response.json()["fallback"] is False
    # The answer reached the employee and the connection still went back.
    # This is read after the failure, so False here is the rollback's
    # doing and nothing else's.
    assert watching.in_transaction == [False]

    monkeypatch.undo()
    assert db_session.scalars(select(ChatLog)).one().id == response.json()["id"]


def test_the_model_is_asked_the_question_either_way(
    api, accounts, handbook, aimed_at_north, watching
):
    """Guards the watcher itself.

    `in_transaction == [False]` is also what an endpoint that never
    called the model at all would produce - an empty list fails that
    assertion, but a provider swapped out from under the test would make
    every assertion on it above vacuous in a way none of them would
    report.
    """
    ask(api, accounts)

    assert len(watching.in_transaction) == 1
    assert "How much holiday do I get?" in watching.prompts[0]


# --- the AI path never produces an error status --------------------------


def test_no_good_match_is_a_200_with_fallback_true(api, accounts, handbook, monkeypatch):
    monkeypatch.setattr(
        "app.services.retrieval.service.embed_question",
        lambda question, provider=None, settings=None: [-1.0, 0.0],
    )

    response = ask(api, accounts, question="What is the weather?")

    assert response.status_code == 200
    body = response.json()
    assert body["fallback"] is True
    assert body["answer"] == HR_FALLBACK_MESSAGE
    assert body["citations"] == []


def test_a_provider_error_is_a_200_with_fallback_true(
    api, accounts, handbook, aimed_at_north, scripted
):
    scripted.failure = LLMError("the provider is down")

    response = ask(api, accounts)

    assert response.status_code == 200
    assert response.json()["fallback"] is True


def test_output_that_is_not_json_is_a_200_with_fallback_true(
    api, accounts, handbook, aimed_at_north, scripted
):
    scripted.output = "I am afraid I cannot do that."

    response = ask(api, accounts)

    assert response.status_code == 200
    assert response.json()["fallback"] is True


def test_an_answer_citing_nothing_it_was_given_is_a_200_with_fallback_true(
    api, accounts, handbook, aimed_at_north, scripted
):
    scripted.output = '{"answer": "Forty days.", "citations": [{"section_id": 9999}]}'

    response = ask(api, accounts)

    assert response.status_code == 200
    assert response.json()["fallback"] is True
    assert response.json()["answer"] == HR_FALLBACK_MESSAGE


def test_an_embedding_failure_is_a_200_with_fallback_true(api, accounts, handbook, monkeypatch):
    """The Embedding API being down is not the employee's problem."""

    def explode(*_args, **_kwargs):
        raise RuntimeError("the Embedding API answered 429.")

    monkeypatch.setattr("app.services.retrieval.service.embed_question", explode)

    response = ask(api, accounts)

    assert response.status_code == 200
    assert response.json()["fallback"] is True


def test_an_empty_vector_database_is_a_200_with_fallback_true(
    api, accounts, aimed_at_north, scripted
):
    """Nothing uploaded yet, which is the state of a fresh deployment."""
    response = ask(api, accounts)

    assert response.status_code == 200
    assert response.json()["fallback"] is True
    assert scripted.prompts == []


def test_a_fallback_never_leaks_why_it_happened(api, accounts, handbook, aimed_at_north, scripted):
    """The reason is for the log. An employee gets the same words every time."""
    scripted.failure = LLMError("connection refused to 127.0.0.1:11434")

    body = ask(api, accounts).json()

    assert body["answer"] == HR_FALLBACK_MESSAGE
    assert "11434" not in body["answer"]


# --- what is still an error ----------------------------------------------


def test_a_blank_question_is_refused(api, accounts):
    assert api.post(ASK, json={"question": ""}, headers=headers_for(accounts)).status_code == 422


def test_a_question_of_only_spaces_is_refused(api, accounts):
    """`min_length` counts characters, and a space is a character."""
    response = api.post(ASK, json={"question": "   \n\t "}, headers=headers_for(accounts))

    assert response.status_code == 422


def test_a_question_longer_than_the_gateway_would_read_is_refused(api, accounts):
    """Rather than silently answered from the part that fitted.

    The Gateway truncates at its own limit when it builds the prompt, so
    accepting a longer one means answering a question the employee did
    not ask, with nothing to say it happened.
    """
    response = api.post(
        ASK, json={"question": "x" * (MAX_QUESTION_CHARACTERS + 1)}, headers=headers_for(accounts)
    )

    assert response.status_code == 422


def test_a_question_exactly_at_the_limit_is_accepted(api, accounts, handbook, aimed_at_north):
    response = api.post(
        ASK, json={"question": "x" * MAX_QUESTION_CHARACTERS}, headers=headers_for(accounts)
    )

    assert response.status_code == 200


def test_the_endpoint_is_behind_auth_check(api):
    assert api.post(ASK, json={"question": "How much holiday?"}).status_code == 401


def test_a_token_for_an_account_that_is_gone_is_refused(api, accounts, db_session, handbook):
    user = accounts["employee"]
    headers = headers_for(accounts)
    db_session.delete(user)
    db_session.commit()

    response = api.post(ASK, json={"question": "How much holiday?"}, headers=headers)

    assert response.status_code == 401


def test_nothing_is_saved_when_the_chat_cannot_be_recorded(
    api, accounts, handbook, aimed_at_north, monkeypatch
):
    """A database failure is a 500, not a fallback.

    Retrieval read this same database moments earlier, so a write failing
    now is a real outage rather than the AI path having a bad minute - and
    answering 200 with an id that is not there would break the Chat Page's
    "Send to HR" in front of the employee.
    """
    from app.api import chat as chat_api

    def explode(*_args, **_kwargs):
        raise OperationalError("INSERT", {}, Exception("the database went away"))

    # Patched where the endpoint looked the name up: `app.api.chat` did
    # `from app.services.logs import save_chat`, which binds the function
    # into that module at import, so patching the original would leave
    # the endpoint calling the real one.
    monkeypatch.setattr(chat_api, "save_chat", explode)

    response = ask(api, accounts)

    assert response.status_code == 500
    assert "could not be recorded" in response.json()["detail"]


def test_a_failed_recording_does_not_leave_half_a_chat(
    api, accounts, db_session, handbook, aimed_at_north, monkeypatch
):
    """The row is added and then the commit fails, which is the real shape.

    Patching `save_chat` to raise tests nothing about the rollback: it
    fails before anything is in the session, so there is nothing to undo
    and the endpoint looks correct with the rollback deleted. Failing the
    commit instead leaves a pending row that only the rollback removes.

    It is the commit *that would save the chat* that fails here, not
    simply the first one: the endpoint also commits to hand its
    connection back before the model is asked (ON-77), and failing that
    one would be testing a different outage.
    """
    real_commit = db_session.commit

    def explode():
        # `save_chat` flushes, so by the time its commit is reached the row
        # is in the session rather than pending in `session.new`.
        if any(isinstance(held, ChatLog) for held in db_session):
            raise OperationalError("COMMIT", {}, Exception("the database went away"))
        real_commit()

    monkeypatch.setattr(db_session, "commit", explode)

    response = ask(api, accounts)

    assert response.status_code == 500
    # The real commit back, so what is left in the session is what the
    # endpoint left rather than what this test is still breaking.
    monkeypatch.undo()
    assert db_session.scalars(select(ChatLog)).all() == []


# --- POST /api/chat/feedback (ON-19) -------------------------------------
#
# "Thumbs up or thumbs down on an answer, logged for manual review." The
# acceptance criteria are that the Chat Page can rate an answer and that
# the rating is saved in the Main Database with the chat it belongs to, so
# these go through the endpoint and then read the table.


def rate(api, accounts, chat_log_id, rating="up", role="employee"):
    return api.post(
        FEEDBACK,
        json={"chat_log_id": chat_log_id, "rating": rating},
        headers=headers_for(accounts, role),
    )


@pytest.fixture
def answered(api, accounts, handbook, aimed_at_north):
    """One answer on the board, asked by the employee, as its saved id."""
    return ask(api, accounts).json()["id"]


def test_an_answer_can_be_rated_up(api, accounts, db_session, answered):
    response = rate(api, accounts, answered, "up")

    assert response.status_code == 200
    saved = db_session.scalars(select(Feedback)).one()
    assert saved.chat_log_id == answered
    assert saved.user_id == accounts["employee"].id
    assert saved.rating == "up"


def test_an_answer_can_be_rated_down(api, accounts, db_session, answered):
    """Both directions through the endpoint.

    An endpoint that stored "up" whatever it was sent would pass the test
    above, and a thumbs-down that was recorded as approval is the one
    wrong answer this table cannot afford.
    """
    assert rate(api, accounts, answered, "down").status_code == 200

    assert db_session.scalars(select(Feedback)).one().rating == "down"


def test_the_rating_survives_the_end_of_the_request(api, accounts, db_session, answered):
    """Committed, not merely flushed.

    The tests share one session with the endpoint, so a flushed row is
    visible to them whether or not anything committed - which is how a
    missing commit passes every other test here. The rollback is the only
    thing that tells the two apart.
    """
    rate(api, accounts, answered, "up")

    db_session.rollback()

    assert db_session.scalars(select(Feedback)).one().rating == "up"


def test_the_response_says_what_was_recorded(api, accounts, answered):
    body = rate(api, accounts, answered, "down").json()

    assert body == {"chat_log_id": answered, "rating": "down"}


def test_changing_the_vote_changes_the_one_row(api, accounts, db_session, answered):
    """`one_rating_per_user`: "sending it again changes it".

    Two rows would be two votes from one person; a refusal would leave
    the page showing a verdict the employee has disowned.
    """
    assert rate(api, accounts, answered, "up").status_code == 200
    assert rate(api, accounts, answered, "down").status_code == 200

    assert db_session.scalars(select(Feedback)).one().rating == "down"


def test_the_same_vote_twice_is_not_an_error(api, accounts, db_session, answered):
    """The unique constraint refuses a second INSERT rather than updating,
    so an endpoint that only handled a *changed* rating would answer 500
    to an employee pressing the thumb they had already pressed."""
    assert rate(api, accounts, answered, "up").status_code == 200
    assert rate(api, accounts, answered, "up").status_code == 200

    assert db_session.scalars(select(Feedback)).one().rating == "up"


def test_an_employee_cannot_rate_somebody_elses_answer(api, accounts, db_session, answered):
    """Two users, through the endpoint. Auth Check guards routes, not rows.

    The answer belongs to the employee; the HR administrator has a token
    that reaches this endpoint - the contracts put both roles on the Chat
    Page - and still may not vote on a conversation that is not theirs.
    """
    response = rate(api, accounts, answered, "up", role="hr_administrator")

    assert response.status_code == 404
    assert db_session.scalars(select(Feedback)).all() == []


def test_an_hr_administrator_can_rate_their_own_answer(api, accounts, db_session, handbook):
    """The rule is whose answer it is, not which role asked."""
    asked = ask(api, accounts, role="hr_administrator").json()["id"]

    assert rate(api, accounts, asked, "up", role="hr_administrator").status_code == 200

    saved = db_session.scalars(select(Feedback)).one()
    assert saved.user_id == accounts["hr_administrator"].id
    assert accounts["hr_administrator"].id != 1, "the fixture stopped making this meaningful"


def test_a_fallback_can_be_rated_too(api, accounts, db_session, handbook, monkeypatch):
    """A fallback is a saved answer, and whether it was the right call is
    exactly the kind of thing manual review wants to know."""
    monkeypatch.setattr(
        "app.services.retrieval.service.embed_question",
        lambda question, provider=None, settings=None: [-1.0, 0.0],
    )
    fell_back = ask(api, accounts, question="What is the weather?")
    assert fell_back.json()["fallback"] is True

    assert rate(api, accounts, fell_back.json()["id"], "down").status_code == 200

    assert db_session.scalars(select(Feedback)).one().rating == "down"


def test_rating_an_answer_that_does_not_exist_is_a_404(api, accounts, answered):
    assert rate(api, accounts, answered + 1000).status_code == 404


def test_a_missing_answer_and_a_colleagues_answer_read_identically(api, accounts, answered):
    """Telling the two apart is telling somebody which ids are real."""
    not_yours = rate(api, accounts, answered, role="hr_administrator")
    missing = rate(api, accounts, answered + 1000, role="hr_administrator")

    assert not_yours.status_code == missing.status_code == 404
    assert not_yours.json()["detail"] == missing.json()["detail"]


def test_a_rating_that_is_not_a_thumb_is_refused(api, accounts, db_session, answered):
    response = rate(api, accounts, answered, "sideways")

    assert response.status_code == 422
    assert db_session.scalars(select(Feedback)).all() == []


def test_a_rating_of_nothing_is_refused(api, accounts, answered):
    response = api.post(FEEDBACK, json={"chat_log_id": answered}, headers=headers_for(accounts))

    assert response.status_code == 422


def test_a_rating_without_an_answer_is_refused(api, accounts, answered):
    response = api.post(FEEDBACK, json={"rating": "up"}, headers=headers_for(accounts))

    assert response.status_code == 422


def test_a_chat_log_id_of_zero_is_refused(api, accounts):
    """There is no row 0, and `gt=0` says so before the lookup."""
    response = api.post(
        FEEDBACK, json={"chat_log_id": 0, "rating": "up"}, headers=headers_for(accounts)
    )

    assert response.status_code == 422


def test_the_feedback_endpoint_is_behind_auth_check(api, accounts, answered):
    assert api.post(FEEDBACK, json={"chat_log_id": answered, "rating": "up"}).status_code == 401


def test_a_token_for_an_account_that_is_gone_cannot_rate(api, accounts, db_session, answered):
    """A token outlives the account it names (TD-19), and `feedback` has a
    foreign key to `users` that would fail far less legibly."""
    headers = headers_for(accounts)
    # The chat log is the employee's, so it goes with them.
    db_session.query(ChatLog).delete()
    db_session.delete(accounts["employee"])
    db_session.commit()

    response = api.post(FEEDBACK, json={"chat_log_id": answered, "rating": "up"}, headers=headers)

    assert response.status_code == 401


def test_nothing_is_saved_when_the_rating_cannot_be_recorded(
    api, accounts, db_session, answered, monkeypatch
):
    """A database failure is a 500, and leaves no half-written verdict.

    The row is added and then the commit fails, which is the real shape:
    patching `save_feedback` to raise would fail before anything was in
    the session, so there would be nothing to roll back and the endpoint
    would look correct with the rollback deleted.
    """
    real_commit = db_session.commit

    def explode():
        if any(isinstance(held, Feedback) for held in db_session):
            raise OperationalError("COMMIT", {}, Exception("the database went away"))
        real_commit()

    monkeypatch.setattr(db_session, "commit", explode)

    response = rate(api, accounts, answered, "up")

    assert response.status_code == 500
    assert "could not be saved" in response.json()["detail"]
    # The real commit back, so what is left is what the endpoint left.
    monkeypatch.undo()
    assert db_session.scalars(select(Feedback)).all() == []


def test_rating_an_answer_does_not_change_the_answer(api, accounts, db_session, answered):
    """The verdict is a row beside the chat log, not an edit to it.

    Somebody reading the table for manual review is reading the answer the
    employee actually saw; a rating that touched the chat log would make
    the two disagree with nothing saying why.
    """
    before = db_session.get(ChatLog, answered)
    assert before is not None
    was = (before.question, before.answer, before.citations, before.fallback)

    rate(api, accounts, answered, "down")

    after = db_session.get(ChatLog, answered)
    assert after is not None
    assert (after.question, after.answer, after.citations, after.fallback) == was


def test_no_part_of_the_ai_path_reads_the_feedback_table(api, accounts):
    """ "Logged for manual review, not used for automatic retraining."

    The contracts' own check table says it, and the thing that would
    break it is somebody letting a vote reach the relevance threshold,
    the ranking or the prompt - which would make an answer depend on who
    had voted on it, with nothing recording that it had changed.

    There is no behaviour to assert against, because the correct
    behaviour is an absence. So this reads the source of the three
    components that build an answer and fails if any of them *names*
    feedback - an import of the model or the Logging Service's writer, or
    a `.feedback` off a chat log. A comment saying the rule is kept is
    not the rule being kept.

    Names rather than text: the QA Controller's docstring quotes the
    contracts' own line about the Logging Service being "called by the
    Chat API for feedback", and a substring search over the file calls
    that a violation. Parsing is what tells prose about the rule apart
    from code that breaks it.
    """
    root = Path(app_package.__file__).parent
    ai_path = [
        root / "services" / "qa" / "controller.py",
        root / "services" / "retrieval" / "service.py",
        root / "services" / "llm" / "gateway.py",
    ]

    for module in ai_path:
        assert module.is_file(), f"{module} moved; this test is no longer reading anything"
        tree = ast.parse(module.read_text(encoding="utf-8"), filename=str(module))
        named: set[str] = set()
        for node in ast.walk(tree):
            if isinstance(node, ast.Name):
                named.add(node.id)
            elif isinstance(node, ast.Attribute):
                named.add(node.attr)
            elif isinstance(node, ast.ImportFrom):
                named.update(alias.name for alias in node.names)
                named.add(node.module or "")
            elif isinstance(node, ast.Import):
                named.update(alias.name for alias in node.names)

        reaching = sorted(name for name in named if "feedback" in name.lower())
        assert reaching == [], (
            f"{module.name} names {reaching}: a rating must not reach the AI path"
        )
