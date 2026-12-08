"""The API as a whole: nine endpoints, who may reach them, what a refusal looks like (ON-25).

The per-endpoint files check what each endpoint does. This one checks the
properties that are about the API rather than about any one endpoint, and
all of them against the **real application** - `create_app()`, the real
router, the real Auth Check - because that is where the failures these
tests exist to catch actually live.

Why not in `test_auth_check.py`
-------------------------------
That file mounts a stand-in at each of the nine contract paths and drives
Auth Check against it, which is the right way to test the dependency: the
rules arrived before the endpoints did. But a stand-in is built *from*
`ENDPOINT_ROLES`, so its paths agree with the table by construction. The
two mistakes it therefore cannot see are:

* **A route whose template is not the table's key.** `ENDPOINT_ROLES` is
  keyed on the route template, so a route declared as `/{document_id}`
  rather than `/{id}` has no rule - and Auth Check fails closed, which
  means 403 for everybody, HR included. Both `documents.py` and
  `escalations.py` carry a comment warning about this, which is how close
  it has come.
* **A 403 that is the wrong 403.** The no-rule refusal and the wrong-role
  refusal are both 403, so `assert response.status_code == 403` passes
  just as happily when an endpoint is unreachable by everyone as when it
  is correctly closed to one role.

Both failures look like "the role rule works" from an employee's side.
They are visible only from HR's side, or from the sentence in the body, so
these tests read both.
"""

from __future__ import annotations

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import select

from app.api.auth_check import (
    BEARER,
    BOTH_ROLES,
    EMPLOYEE,
    ENDPOINT_ROLES,
    HR,
    HR_ONLY,
    MISSING_TOKEN,
    NO_RULE,
    PUBLIC,
    WRONG_ROLE,
)
from app.db.models import User
from app.db.session import get_session
from app.main import create_app
from app.services.auth import ensure_account, issue_token

# From test_app.py rather than written again here, as `test_auth_check.py`
# does, so there is one list of the nine and one way of reading the routes
# off the application.
from tests.test_app import CONTRACT_ENDPOINTS, _api_routes

# Every method a client could send at a path that exists. The contracts use
# four of them; PUT is here because it is the obvious fifth and a route
# added with it would be a tenth endpoint.
EVERY_METHOD = ("GET", "POST", "PATCH", "PUT", "DELETE")

PROTECTED = sorted(key for key, roles in ENDPOINT_ROLES.items() if roles != PUBLIC)
SHARED = sorted(key for key, roles in ENDPOINT_ROLES.items() if roles == BOTH_ROLES)
HR_ENDPOINTS = sorted(key for key, roles in ENDPOINT_ROLES.items() if roles == HR_ONLY)

# A body for each endpoint that is not a 403: the emptiest thing each one
# will look at. These tests are about the door, so what the endpoint
# answers once the request is through it does not matter here.
MINIMAL_BODY: dict[tuple[str, str], dict | None] = {
    ("POST", "/api/auth/login"): {},
    ("POST", "/api/documents"): None,
    ("GET", "/api/documents"): None,
    ("DELETE", "/api/documents/{id}"): None,
    ("POST", "/api/chat/ask"): {},
    ("POST", "/api/chat/feedback"): {},
    ("POST", "/api/escalations"): {},
    ("GET", "/api/escalations"): None,
    ("PATCH", "/api/escalations/{id}"): {},
}


def url(path: str) -> str:
    """A route template as a URL a client can send: `{id}` becomes 1."""
    return path.replace("{id}", "1")


@pytest.fixture
def accounts(auth_env, db_session):
    """One of each role, really in the table.

    Really there because every endpoint looks its caller up before doing
    anything (TD-19): a token naming an account that is missing is a 401,
    which would make a test for a 403 pass for the wrong reason.
    """
    for email, name, role in (
        ("employee@onboardai.example", "Alex Rivera", EMPLOYEE),
        ("hr@onboardai.example", "Jordan Blake", HR),
    ):
        ensure_account(
            db_session, email=email, full_name=name, role=role, password="a development password"
        )
    return {user.role: user for user in db_session.scalars(select(User)).all()}


@pytest.fixture
def api(auth_env, db_session, accounts, collection, mock_embedding, tmp_path, monkeypatch):
    """The real application, this database, and neither real store reached.

    Not entered as a context manager: entering a `TestClient` runs the
    application's startup, which dials the real PostgreSQL and ChromaDB to
    log whether they are up. Nothing here needs them - every request in
    this file is refused at the door or by request validation - and
    `conftest.py`'s own `client` fixture is built the same way.
    """
    monkeypatch.setenv("FILE_STORAGE_DIR", str(tmp_path / "documents"))
    monkeypatch.setattr("app.services.retrieval.service.get_collection", lambda: collection)
    app = create_app()
    app.dependency_overrides[get_session] = lambda: db_session
    return TestClient(app)


def headers_for(accounts, role: str = EMPLOYEE) -> dict[str, str]:
    user = accounts[role]
    token = issue_token(user.id, email=user.email, full_name=user.full_name, role=user.role)
    return {"Authorization": f"{BEARER} {token}"}


def send(api, method: str, path: str, *, headers=None, body=None):
    """One request at a route template, with `{id}` filled in."""
    return api.request(method, url(path), json=body, headers=headers or {})


def detail_of(response):
    """The `detail` field, which is the only error shape this API has."""
    body = response.json()
    assert isinstance(body, dict), f"an error body is an object; got {type(body).__name__}"
    assert "detail" in body, f"an error body carries detail; got {sorted(body)}"
    return body["detail"]


# --- the nine are the nine, and each one has a rule ----------------------


def test_every_served_endpoint_has_a_role_rule():
    """The routes the application serves and the rows in the role table are
    the same set.

    Not "every rule has a route" and not "every route has a rule" - both,
    as one equality, because the two failures are different and neither is
    visible from the other side. A route with no rule is refused for
    everybody (Auth Check fails closed); a rule with no route is a rule
    tested against nothing, which is where a mis-templated path hides.

    `test_auth_check.py` compares the table with the contracts' list and
    `test_app.py` compares the served routes with it. Neither compares the
    two things that have to agree at runtime.
    """
    assert _api_routes(create_app()) == set(ENDPOINT_ROLES)


def test_the_role_table_is_still_the_contracts_nine():
    """Guards the test above against being satisfied by agreeing on the
    wrong set: both sides would drift together if an endpoint were added to
    the router and the table at once."""
    assert set(ENDPOINT_ROLES) == CONTRACT_ENDPOINTS
    assert len(CONTRACT_ENDPOINTS) == 9


# The "Used by" column of the Interface Contracts, read as roles: a page
# marked "(HR administrator)" is HR-only, a row naming the Chat Page is
# open to both, and the one row naming no page behind a login is public.
#
# Written out rather than derived from `ENDPOINT_ROLES`, which is the whole
# point of it: every other test in this file reads that table, so each of
# them follows a rule that is widened rather than failing. Injecting
# `HR_ONLY` -> `BOTH_ROLES` on `GET /api/documents` proved exactly that -
# the parametrised cases moved with the table and only the per-endpoint
# tests in `test_documents_api.py` noticed.
CONTRACT_ROLES: dict[tuple[str, str], set[str]] = {
    # Login Page.
    ("POST", "/api/auth/login"): set(),
    # Admin Upload Page (HR administrator).
    ("POST", "/api/documents"): {HR},
    ("GET", "/api/documents"): {HR},
    ("DELETE", "/api/documents/{id}"): {HR},
    # Chat Page, which both roles have.
    ("POST", "/api/chat/ask"): {EMPLOYEE, HR},
    ("POST", "/api/chat/feedback"): {EMPLOYEE, HR},
    # Chat Page ("Send to HR" button).
    ("POST", "/api/escalations"): {EMPLOYEE, HR},
    # HR Inbox Page, Chat Page.
    ("GET", "/api/escalations"): {EMPLOYEE, HR},
    # HR Inbox Page (HR administrator).
    ("PATCH", "/api/escalations/{id}"): {HR},
}


def test_each_rule_is_the_role_the_contracts_name_for_that_endpoint():
    """Four HR-only, four for both roles, one public - and which is which.

    `test_auth_check.py` checks that every endpoint *has* a rule and that
    exactly one is public. This checks what each rule says, against the
    contracts' own column rather than against the table being tested, so a
    rule quietly widened to let employees read the document list fails
    here instead of being inherited by every test that reads the table.
    """
    assert {endpoint: set(roles) for endpoint, roles in ENDPOINT_ROLES.items()} == CONTRACT_ROLES

    hr_only = [endpoint for endpoint, roles in CONTRACT_ROLES.items() if roles == {HR}]
    public = [endpoint for endpoint, roles in CONTRACT_ROLES.items() if not roles]
    assert len(hr_only) == 4, hr_only
    assert len(public) == 1, public


# --- authorization, endpoint by endpoint, on the real application --------


@pytest.mark.parametrize(("method", "path"), PROTECTED)
def test_no_endpoint_is_reachable_without_a_token(api, method, path):
    response = send(api, method, path, body=MINIMAL_BODY[method, path])

    assert response.status_code == 401
    assert detail_of(response) == MISSING_TOKEN
    # So a client knows what kind of credential is wanted (RFC 6750).
    assert response.headers["WWW-Authenticate"] == BEARER


@pytest.mark.parametrize(("method", "path"), HR_ENDPOINTS)
def test_an_employee_is_refused_the_hr_endpoints_by_the_role_rule(api, accounts, method, path):
    """403, and the 403 that means "not your role".

    The `detail` is the point of this test. A route whose template had
    drifted from the table's key would answer 403 here too - from the
    fail-closed branch, for everybody - and an assertion on the status code
    alone would call that a pass.
    """
    response = send(
        api, method, path, headers=headers_for(accounts), body=MINIMAL_BODY[method, path]
    )

    assert response.status_code == 403
    assert detail_of(response) == WRONG_ROLE


@pytest.mark.parametrize(("method", "path"), sorted(ENDPOINT_ROLES))
def test_every_endpoint_is_reachable_by_a_role_its_rule_allows(api, accounts, method, path):
    """Nothing in the nine is closed to everyone.

    The counterpart to the test above, and the half that catches the
    mis-templated route: an endpoint with no rule refuses HR as well, so
    reaching every endpoint with a role the table allows is what says the
    routes and the rules line up in practice rather than on paper.

    What each endpoint then answers is its own file's business - a 422 for
    an empty body is a pass here. The assertion is that the request got
    past the door.
    """
    roles = ENDPOINT_ROLES[method, path]
    headers = {} if roles == PUBLIC else headers_for(accounts, sorted(roles)[0])

    response = send(api, method, path, headers=headers, body=MINIMAL_BODY[method, path])

    assert response.status_code != 403, f"{method} {path}: {response.text}"
    if response.status_code >= 400:
        assert detail_of(response) != NO_RULE


@pytest.mark.parametrize(("method", "path"), SHARED)
def test_both_roles_reach_the_endpoints_the_contracts_give_both(api, accounts, method, path):
    """ "Chat Page" with no role in brackets, and "HR Inbox Page, Chat Page".

    An HR administrator asking a question, rating an answer, sending one to
    HR or reading the inbox is not an error: the contracts put them on the
    chat page and the app shell gives them the page.
    """
    for role in sorted(ENDPOINT_ROLES[method, path]):
        response = send(
            api, method, path, headers=headers_for(accounts, role), body=MINIMAL_BODY[method, path]
        )

        assert response.status_code != 403, f"{method} {path} as {role}: {response.text}"


# --- no tenth endpoint ---------------------------------------------------

UNALLOWED = sorted(
    (method, path)
    for path in {path for _method, path in ENDPOINT_ROLES}
    for method in EVERY_METHOD
    if (method, path) not in ENDPOINT_ROLES
)


@pytest.mark.parametrize(("method", "path"), UNALLOWED)
def test_a_method_the_contracts_do_not_define_is_not_allowed(api, accounts, method, path):
    """405 on every method and path pair that is not one of the nine.

    Derived from the role table rather than listed by hand, so an endpoint
    added to the application turns up here as a case that has stopped
    answering 405 and there is nothing to remember to add. 405 says the
    path is routed and the method is not, which is the honest answer to a
    PUT at a path that only answers GET.
    """
    response = send(api, method, path, headers=headers_for(accounts, HR))

    assert response.status_code == 405, response.text
    assert detail_of(response) == "Method Not Allowed"


@pytest.mark.parametrize(
    "path",
    [
        pytest.param("/api/not-an-endpoint", id="outside every group"),
        # Under a group that does exist, because that is where a path
        # nobody wrote stops being a 404: a route declared `/{id:path}`
        # (an upload's download link, say) swallows everything beneath it,
        # and what the caller then gets is the fail-closed 403 - which
        # reads as a permissions problem rather than as a routing one.
        pytest.param("/api/documents/42/download", id="under one that does"),
        pytest.param("/api/chat/ask/again", id="under an endpoint"),
    ],
)
def test_a_path_nobody_wrote_is_a_404(api, accounts, path):
    """And not the 403 Auth Check gives a routed path with no rule.

    A 404 says the API does not serve this; the fail-closed 403 says it
    does and nobody may use it. Telling them apart is how the next person
    to add a route finds out which mistake they made.
    """
    response = api.get(path, headers=headers_for(accounts))

    assert response.status_code == 404, response.text
    assert detail_of(response) == "Not Found"


@pytest.mark.parametrize(
    "path", ["/api/not-an-endpoint", "/api/documents/42/download", "/api/chat/ask/again"]
)
def test_an_unknown_path_is_a_404_without_a_token_too(api, path):
    """Starlette matches the route before any dependency runs, so these
    never reach Auth Check. Worth pinning rather than assuming, because it
    is the reason the 404 above is not a 401 - and because a route added
    under one of the groups would turn these into the fail-closed 403,
    which looks like a credentials problem to whoever hits it."""
    assert api.get(path).status_code == 404


# --- the two error shapes, and only those two ----------------------------

MALFORMED = [
    # Every endpoint that takes a body, given one it cannot accept.
    ("POST", "/api/auth/login", None, {}),
    ("POST", "/api/chat/ask", EMPLOYEE, {}),
    ("POST", "/api/chat/feedback", EMPLOYEE, {"chat_log_id": 0, "rating": "up"}),
    ("POST", "/api/escalations", EMPLOYEE, {"chat_log_id": "not a number"}),
    ("PATCH", "/api/escalations/{id}", HR, {"hr_reply": "   "}),
    # And the one that takes a file, given none.
    ("POST", "/api/documents", HR, None),
]


@pytest.mark.parametrize(("method", "path", "role", "body"), MALFORMED)
def test_request_validation_answers_the_shape_fastapi_defines(
    api, accounts, method, path, role, body
):
    """ "Request validation: the FastAPI layer validates requests."

    The contracts fix no error body of their own, so the shape is
    FastAPI's, and the job of this test is to say what that shape is and
    that every endpoint taking input really produces it: 422, with `detail`
    a *list* of objects, each naming where the problem is and what it was.

    Written because the alternative was assuming. A page cannot show
    somebody which field they got wrong without `loc`, and the Login Page
    and the Admin Upload Page both read these bodies.
    """
    headers = {} if role is None else headers_for(accounts, role)

    response = send(api, method, path, headers=headers, body=body)

    assert response.status_code == 422, response.text
    problems = detail_of(response)
    assert isinstance(problems, list) and problems
    for problem in problems:
        assert set(problem) >= {"loc", "msg", "type"}, problem
        assert isinstance(problem["loc"], list)


def test_a_refusal_the_endpoint_raises_is_one_sentence(api, accounts):
    """The other shape, and there are only these two.

    Request validation answers `detail` as a list of problems; everything
    an endpoint refuses itself answers `detail` as a string meant to be
    read by a person. A client that has to guess which of the two it
    received guesses wrong in front of somebody.
    """
    employee = headers_for(accounts)
    hr = headers_for(accounts, HR)
    refusals = [
        api.post("/api/chat/ask", json={"question": "hi"}),
        api.get("/api/documents", headers=employee),
        api.delete("/api/documents/9999", headers=hr),
        api.patch("/api/escalations/9999", json={"hr_reply": "Yes."}, headers=hr),
        api.post("/api/escalations", json={"chat_log_id": 9999}, headers=employee),
        api.post(
            "/api/chat/feedback", json={"chat_log_id": 9999, "rating": "up"}, headers=employee
        ),
        api.post("/api/auth/login", json={"email": "nobody@onboardai.example", "password": "x"}),
    ]

    for response in refusals:
        assert 400 <= response.status_code < 500, response.text
        detail = detail_of(response)
        assert isinstance(detail, str), f"{response.url}: {detail!r}"
        assert detail.strip().endswith((".", "!")), detail


def test_a_refusal_never_carries_a_traceback_or_a_statement(api, accounts):
    """What an error body says is for the person reading it.

    Not the module it came from, not the statement that failed, not the
    class of the exception. Any of those in a response is a map of the
    inside of the server, drawn for whoever is probing it.
    """
    responses = [
        api.post(
            "/api/chat/feedback",
            json={"chat_log_id": 9999, "rating": "up"},
            headers=headers_for(accounts),
        ),
        api.delete("/api/documents/9999", headers=headers_for(accounts, HR)),
        api.post("/api/auth/login", json={"email": "nobody@onboardai.example", "password": "x"}),
    ]

    for response in responses:
        text = response.text.lower()
        for leak in ("traceback", "sqlalchemy", "select ", "app/", "app\\", ".py"):
            assert leak not in text, f"{response.url} leaked {leak!r}: {response.text}"
