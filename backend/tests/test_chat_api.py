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
import threading
from pathlib import Path

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import select
from sqlalchemy.exc import InvalidRequestError, OperationalError
from sqlalchemy.orm import Session

import app as app_package
from app.api import chat as chat_api
from app.api.auth_check import BEARER, MAX_ROW_ID
from app.db.models import ChatLog, Document, Feedback, Section, User
from app.db.session import get_session
from app.main import create_app
from app.services.auth import ensure_account, issue_token
from app.services.llm import PROVIDERS
from app.services.llm.gateway import (
    HR_FALLBACK_MESSAGE,
    MAX_QUESTION_CHARACTERS,
    TIMEOUT_SECONDS,
)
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


class BlockingLLM(LLMProvider):
    """A provider that does not answer until the test lets it (ON-25).

    How the 20-second timeout is reached without waiting 20 seconds. The
    provider really blocks, on a real thread, so the Gateway's own
    `_generate_within_timeout` runs for real - what the test shortens is
    the limit, not the mechanism.

    `returned` is the assertion that matters: it is still False while this
    is blocked, so a test can say the endpoint answered *without* this
    provider having finished. An endpoint that quietly waited for the
    provider anyway would have `returned` True by the time it replied.
    """

    entered = threading.Event()
    release = threading.Event()
    returned = False

    # Long enough that nothing in a passing test reaches it, short enough
    # that a blocked thread cannot outlive the suite by much. The fixture
    # releases it; this is the floor if something goes wrong.
    GIVE_UP_SECONDS = 5.0

    @classmethod
    def reset(cls) -> None:
        cls.entered = threading.Event()
        cls.release = threading.Event()
        cls.returned = False

    def generate(self, prompt: str) -> str:
        type(self).entered.set()
        type(self).release.wait(timeout=type(self).GIVE_UP_SECONDS)
        type(self).returned = True
        return '{"answer": "Twenty days.", "citations": [{"section_id": 1}]}'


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


def gives_up_after(seconds: float) -> type[chat_api._ReleasesTheConnection]:
    """The endpoint's own Gateway, with the contractual limit shortened.

    The contracts fix 20 seconds and a test cannot wait it out, so this
    replaces the class the endpoint builds with one that passes the
    override the Gateway's constructor already carries for exactly this
    purpose. Everything else about the Gateway is the real thing, and
    `test_the_endpoints_gateway_keeps_the_contractual_twenty_seconds`
    asserts separately that the shipped value is still 20.
    """

    class GivesUpQuickly(chat_api._ReleasesTheConnection):
        def __init__(self, provider, session):
            super().__init__(provider, session)
            self.timeout_seconds = seconds

    return GivesUpQuickly


@pytest.fixture
def times_out(monkeypatch, request):
    """A provider that will not answer, in front of a Gateway that gives up.

    Returns `BlockingLLM` so a test can read whether it was entered and
    whether it had finished. The release is in a finalizer rather than
    after a yield so it runs even when the test fails: a thread left
    blocked would hold the fake provider past the end of the test.
    """
    BlockingLLM.reset()
    request.addfinalizer(lambda: BlockingLLM.release.set())
    monkeypatch.setitem(PROVIDERS, "mock", BlockingLLM)
    monkeypatch.setattr(chat_api, "_ReleasesTheConnection", gives_up_after(0.2))
    return BlockingLLM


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
def colleague(auth_env, db_session, accounts):
    """A second employee, for the rules that are about rows rather than roles.

    Deliberately not in `accounts`, which is keyed by role and would
    silently replace the first employee with this one - every test in this
    file reads it, so the one that noticed would be far from the cause.
    """
    ensure_account(
        db_session,
        email="colleague@onboardai.example",
        full_name="Sam Okafor",
        role="employee",
        password="a development password",
    )
    return db_session.scalars(select(User).where(User.email == "colleague@onboardai.example")).one()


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


def token_for(user: User) -> str:
    """A token for one account, for the cases where two accounts share a role."""
    return issue_token(user.id, email=user.email, full_name=user.full_name, role=user.role)


def headers_for(accounts, role: str = "employee") -> dict[str, str]:
    return {"Authorization": f"{BEARER} {token_for(accounts[role])}"}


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


def test_no_good_match_is_a_200_with_fallback_true(api, accounts, handbook, monkeypatch, scripted):
    """And the LLM is not asked at all.

    "Below the relevance threshold, the QA Controller skips the LLM and
    returns fallback: true" - the contracts say *skips*, so an endpoint
    that asked the model anyway and threw the answer away would be a
    different design with the same response body. `prompts` is the only
    thing that can tell the two apart from out here.
    """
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
    assert scripted.prompts == []


def _below_the_threshold(monkeypatch, scripted):
    monkeypatch.setattr(
        "app.services.retrieval.service.embed_question",
        lambda question, provider=None, settings=None: [-1.0, 0.0],
    )


def _the_provider_errors(monkeypatch, scripted):
    scripted.failure = LLMError("the provider is down")


def _the_output_is_not_json(monkeypatch, scripted):
    scripted.output = "I am afraid I cannot do that."


def _the_model_never_answers(monkeypatch, scripted):
    BlockingLLM.reset()
    monkeypatch.setitem(PROVIDERS, "mock", BlockingLLM)
    monkeypatch.setattr(chat_api, "_ReleasesTheConnection", gives_up_after(0.2))


@pytest.mark.parametrize(
    ("aim", "asks_the_model"),
    [
        pytest.param(_below_the_threshold, False, id="below the relevance threshold"),
        pytest.param(_the_model_never_answers, True, id="the LLM times out"),
        pytest.param(_the_provider_errors, True, id="the provider returns an error"),
        pytest.param(_the_output_is_not_json, True, id="the output fails the JSON check"),
    ],
)
def test_every_condition_the_contracts_name_is_the_same_fallback_and_is_logged(
    api,
    accounts,
    db_session,
    handbook,
    aimed_at_north,
    scripted,
    monkeypatch,
    request,
    aim,
    asks_the_model,
):
    """The four rows of the contracts' own error table, through the endpoint.

    "A failure in the AI path returns the HR fallback instead of an error,
    so employees never see an invented policy": below the relevance
    threshold, a timeout, a provider error, and output that fails the JSON
    check. `test_llm_gateway.py` checks the three the Gateway decides at
    the Gateway; this is what the browser receives, which is a different
    question - the endpoint could receive a fallback and still answer 500,
    lose the citations rule, or forget to write the log.

    All four of the same five things, in one table rather than four
    near-copies, because every one of them is "the employee sees the same
    thing whatever went wrong":

    * 200, never an error status;
    * `fallback: true`;
    * the HR message, identical in all four, so nothing about which
      failure happened reaches the page;
    * no citations - an answer that cites nothing is not an answer;
    * **a chat log, saved, marked as a fallback.** ON-24 counts the
      fallback rate off that table, and a fallback that was never written
      is a fallback that did not happen as far as any report is concerned
      - which flatters the number in the one direction nobody checks.

    `asks_the_model` guards the table against a case that passes
    vacuously: three of these four have to reach the provider to be the
    condition they claim, and a test that silently stopped reaching it
    would go on passing because the below-threshold fallback is
    indistinguishable from out here.
    """
    # Before `aim`, because `BlockingLLM` keeps its state on the class: a
    # row that did not reset it would read "the model was asked" from
    # whichever earlier test blocked it.
    BlockingLLM.reset()
    request.addfinalizer(lambda: BlockingLLM.release.set())
    aim(monkeypatch, scripted)

    response = ask(api, accounts)

    assert response.status_code == 200, response.text
    body = response.json()
    assert body["fallback"] is True
    assert body["answer"] == HR_FALLBACK_MESSAGE
    assert body["citations"] == []

    saved = db_session.scalars(select(ChatLog)).one()
    assert saved.id == body["id"]
    assert saved.fallback is True
    assert saved.answer == HR_FALLBACK_MESSAGE
    assert saved.citations == []

    asked = bool(scripted.prompts) or BlockingLLM.entered.is_set()
    assert asked is asks_the_model


def test_a_timeout_does_not_wait_for_the_provider(
    api, accounts, db_session, handbook, aimed_at_north, times_out
):
    """The limit is the point: the employee stops waiting.

    The table above says a timeout produces the fallback. It cannot say
    that the fallback came back *before* the provider did, and a Gateway
    that joined the thread it had given up on would satisfy every
    assertion in it while making the 20 seconds mean nothing - which has
    happened here once already, and is why the Gateway uses a bare daemon
    thread rather than a pool (see `_generate_within_timeout`).

    So: the provider was entered, the response arrived, and the provider
    still has not returned.
    """
    response = ask(api, accounts)

    assert response.status_code == 200
    assert response.json()["fallback"] is True
    assert times_out.entered.is_set(), "the model was never asked, so nothing timed out"
    assert times_out.returned is False, "the endpoint waited for the provider after all"


def test_the_endpoints_gateway_keeps_the_contractual_twenty_seconds(db_session, scripted):
    """The endpoint builds its own Gateway, so the 20 seconds is only the
    contracts' 20 seconds if this one passes no override.

    `test_llm_gateway.py` asserts the shipped default; nothing asserted
    that the wrapper the Chat API actually uses inherits it, and a
    `timeout_seconds=120` added here to make a slow local model work would
    be a different design that no test would mention.
    """
    gateway = chat_api._ReleasesTheConnection(scripted(), db_session)

    assert gateway.timeout_seconds == TIMEOUT_SECONDS
    assert TIMEOUT_SECONDS == 20.0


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
    api, accounts, db_session, aimed_at_north, scripted
):
    """Nothing uploaded yet, which is the state of a fresh deployment.

    The fifth condition, and the Gateway treats it separately: with
    nothing retrieved there is no best score to compare with the
    threshold, so the model is not asked and the question is still logged.
    """
    response = ask(api, accounts)

    assert response.status_code == 200
    assert response.json()["fallback"] is True
    assert scripted.prompts == []
    assert db_session.scalars(select(ChatLog)).one().fallback is True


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


@pytest.mark.parametrize(
    "body",
    [
        pytest.param({}, id="no question at all"),
        pytest.param({"question": None}, id="null"),
        pytest.param({"question": 42}, id="a number"),
        pytest.param({"question": ["How much holiday?"]}, id="a list"),
        pytest.param({"question": {"text": "How much holiday?"}}, id="an object"),
        pytest.param({"query": "How much holiday?"}, id="the wrong field name"),
    ],
)
def test_a_body_that_is_not_a_question_is_refused(api, accounts, db_session, body):
    """ "Request validation: the FastAPI layer validates requests."

    None of these reaches retrieval, the Embedding API or the model, and
    none of them writes a chat log - which is the half worth asserting,
    because a malformed request that still cost an embedding call and a
    row would be a 422 with a bill attached.
    """
    response = api.post(ASK, json=body, headers=headers_for(accounts))

    assert response.status_code == 422, response.text
    assert db_session.scalars(select(ChatLog)).all() == []


def test_a_field_the_request_does_not_define_is_ignored_not_honoured(
    api, accounts, handbook, monkeypatch
):
    """A caller cannot send `fallback: false` and be told its question was
    answered.

    The question is below the threshold, so the honest answer is the
    fallback. The extra field is ignored - `AskRequest` does not forbid
    extras, unlike the login body, because there is nothing here a client
    could set that the server reads - and what comes back is the server's
    own verdict either way.
    """
    monkeypatch.setattr(
        "app.services.retrieval.service.embed_question",
        lambda question, provider=None, settings=None: [-1.0, 0.0],
    )

    response = api.post(
        ASK,
        json={"question": "What is the weather?", "fallback": False, "citations": [{"a": 1}]},
        headers=headers_for(accounts),
    )

    assert response.status_code == 200
    assert response.json()["fallback"] is True
    assert response.json()["citations"] == []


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


def test_a_colleague_on_the_same_role_cannot_rate_it_either(
    api, accounts, colleague, db_session, answered
):
    """The sharper version of the test above: another *employee*.

    An HR administrator being refused could be the role rule doing it -
    it is not, the contracts put both roles on this endpoint, but a reader
    cannot tell from the status code. A second employee has exactly the
    same rights as the first, so the only thing that can refuse them is
    the endpoint filtering on who the chat log belongs to.

    Two users and two answers, because one of each cannot tell a correct
    filter from no filter: with only the colleague's vote on the board, an
    endpoint that ignored the owner entirely would store a row and this
    test would have to read it to notice.
    """
    headers = {"Authorization": f"{BEARER} {token_for(colleague)}"}
    theirs = api.post(ASK, json={"question": "Is my probation over?"}, headers=headers)
    assert theirs.status_code == 200

    response = api.post(FEEDBACK, json={"chat_log_id": answered, "rating": "down"}, headers=headers)

    assert response.status_code == 404
    # Their own answer is theirs to rate, so the refusal above is about
    # whose row it is rather than about this account.
    assert (
        api.post(
            FEEDBACK, json={"chat_log_id": theirs.json()["id"], "rating": "down"}, headers=headers
        ).status_code
        == 200
    )
    votes = db_session.scalars(select(Feedback)).all()
    assert [(vote.user_id, vote.chat_log_id) for vote in votes] == [
        (colleague.id, theirs.json()["id"])
    ]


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


@pytest.mark.parametrize(
    "chat_log_id",
    [
        pytest.param(-1, id="negative"),
        pytest.param(1.5, id="a fraction"),
        pytest.param("the first one", id="words"),
        pytest.param(None, id="null"),
        pytest.param(MAX_ROW_ID + 1, id="larger than a row id can be"),
        pytest.param(2**63, id="larger than the driver can bind"),
    ],
)
def test_an_id_that_could_not_name_a_row_is_refused(api, accounts, db_session, chat_log_id):
    """Each of these is refused by the model, before the database is asked.

    The last two are why `MAX_ROW_ID` exists, and they were not the same
    failure - measured on 7 December 2026, with the bound taken off:

    * `MAX_ROW_ID + 1` was a plain 404 on both databases. A row id is a
      four-byte `Integer` column, so that number names nothing; the only
      cost was answering "no such answer" where "that is not an id" is
      what is true.
    * `2**63` reached no handler at all. SQLite raised `OverflowError:
      Python int too large to convert to SQLite INTEGER` from inside the
      driver, and an `OverflowError` is not a `SQLAlchemyError`, so
      nothing caught it: a 500 from a running server, and an exception
      straight out of `TestClient`. PostgreSQL 16 answered 404 for the
      same request, which is why the suite was the only place this was
      visible.
    """
    response = api.post(
        FEEDBACK, json={"chat_log_id": chat_log_id, "rating": "up"}, headers=headers_for(accounts)
    )

    assert response.status_code == 422, response.text
    assert db_session.scalars(select(Feedback)).all() == []


def test_the_thumbs_are_spelled_exactly(api, accounts, db_session, answered):
    """ "up", not "UP". The column's own constraint is spelled in lower
    case and the Logging Service compares against it, so accepting the
    other would store a value the database refuses - a 500 where a 422
    belongs."""
    response = rate(api, accounts, answered, "UP")

    assert response.status_code == 422
    assert db_session.scalars(select(Feedback)).all() == []


def test_an_id_sent_as_a_string_of_digits_is_read_as_the_number(
    api, accounts, db_session, answered
):
    """FastAPI's default, kept deliberately rather than tightened.

    pydantic reads `"3"` into an `int` field, so a client that puts an id
    in a string still rates the answer it meant. The value is used as an
    integer either way and the bounds above still apply to it, so there is
    nothing a stricter field would protect - and refusing it would break a
    caller for a difference that makes none. Written down because that is
    a decision, not an accident.
    """
    response = api.post(
        FEEDBACK, json={"chat_log_id": str(answered), "rating": "up"}, headers=headers_for(accounts)
    )

    assert response.status_code == 200
    assert db_session.scalars(select(Feedback)).one().chat_log_id == answered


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
