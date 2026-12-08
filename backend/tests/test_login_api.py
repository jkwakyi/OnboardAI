"""POST /api/auth/login (ON-37).

The endpoint through a real HTTP client, against a throwaway database. What
is being checked is the contract as a caller meets it: credentials in, a
login token out, one message for every way it can fail, and a limit on how
often it can be asked.
"""

import hashlib

import pytest
from fastapi.testclient import TestClient

from app.api.auth import CEILING_MULTIPLIER, CREDENTIALS_REJECTED, login_limiter
from app.db.session import get_session
from app.main import create_app
from app.services.auth import MAX_PASSWORD_BYTES, ensure_account, read_token

EMPLOYEE_EMAIL = "employee@onboardai.example"
EMPLOYEE_PASSWORD = "a development password"
HR_EMAIL = "hr@onboardai.example"
HR_PASSWORD = "another development password"

LOGIN = "/api/auth/login"

# The shipped LOGIN_MAX_ATTEMPTS, which is the tight limit on one client
# guessing at one address, and the looser ceiling the endpoint derives from
# it for its two aggregate counters. Derived here rather than written out,
# so these loops follow the multiplier if it ever changes; the numbers
# themselves are pinned by the tests below that count to them.
TIGHT = 10
CEILING = TIGHT * CEILING_MULTIPLIER


def client_from(application, host: str = "testclient") -> TestClient:
    """A client reaching the application from one particular machine.

    `host` is what the attempt limiter counts as the client: Starlette puts
    it in `request.client`, and two clients built with different hosts are
    two machines as far as the login is concerned. That distinction is the
    whole of what the lockout fix turns on, so the tests need to be able to
    make it.

    Not entered as a context manager, which is deliberate rather than
    sloppy: that runs the application's lifespan, and the lifespan asks the
    Main Database and the Vector Database whether they are reachable. The
    login endpoint touches neither - its session is overridden to the
    throwaway SQLite one - and on a machine with nothing listening on 5432
    that check blocks for minutes, once per test. A login test that needs
    PostgreSQL running is a login test nobody runs.
    """
    return TestClient(application, client=(host, 50000))


@pytest.fixture
def api_app(auth_env, db_session):
    """The application, talking to the test database, with no history."""
    ensure_account(
        db_session,
        email=EMPLOYEE_EMAIL,
        full_name="Alex Rivera",
        role="employee",
        password=EMPLOYEE_PASSWORD,
    )
    ensure_account(
        db_session,
        email=HR_EMAIL,
        full_name="Jordan Blake",
        role="hr_administrator",
        password=HR_PASSWORD,
    )

    application = create_app()
    application.dependency_overrides[get_session] = lambda: db_session
    # The limiter is one object for the process, so a test that fills it
    # would otherwise lock out the next one.
    login_limiter.reset()
    yield application
    login_limiter.reset()


@pytest.fixture
def api(api_app):
    """One client, from one machine. What most of these tests need."""
    return client_from(api_app)


# --- credentials in, token out -----------------------------------------


def test_logging_in_returns_a_login_token(api):
    response = api.post(LOGIN, json={"email": EMPLOYEE_EMAIL, "password": EMPLOYEE_PASSWORD})

    assert response.status_code == 200
    assert read_token(response.json()["token"]).email == EMPLOYEE_EMAIL


def test_the_token_carries_the_role_that_was_stored(api):
    """Not a role the caller asked for: the one the database holds."""
    for email, password, role in (
        (EMPLOYEE_EMAIL, EMPLOYEE_PASSWORD, "employee"),
        (HR_EMAIL, HR_PASSWORD, "hr_administrator"),
    ):
        token = api.post(LOGIN, json={"email": email, "password": password}).json()["token"]

        assert read_token(token).role == role


def test_the_response_is_the_token_and_nothing_else(api):
    """The contracts say "login token out". A name or a role in the body
    would be a field they do not define - both are in the token already."""
    response = api.post(LOGIN, json={"email": EMPLOYEE_EMAIL, "password": EMPLOYEE_PASSWORD})

    assert set(response.json()) == {"token"}


def test_the_address_is_accepted_however_it_is_typed(api):
    response = api.post(
        LOGIN, json={"email": "  EMPLOYEE@OnboardAI.Example  ", "password": EMPLOYEE_PASSWORD}
    )

    assert response.status_code == 200


# --- the ways it fails -------------------------------------------------


@pytest.mark.parametrize(
    ("email", "password"),
    [
        (EMPLOYEE_EMAIL, "the wrong password"),
        (EMPLOYEE_EMAIL, HR_PASSWORD),
        ("nobody@onboardai.example", EMPLOYEE_PASSWORD),
    ],
)
def test_bad_credentials_are_a_401(api, email, password):
    response = api.post(LOGIN, json={"email": email, "password": password})

    assert response.status_code == 401
    assert response.json()["detail"] == CREDENTIALS_REJECTED


def test_every_failure_says_the_same_thing(api):
    """A different message for "no such account" would turn the login form
    into a way to ask who works here."""
    unknown = api.post(LOGIN, json={"email": "nobody@onboardai.example", "password": "x"})
    wrong = api.post(LOGIN, json={"email": EMPLOYEE_EMAIL, "password": "x"})

    assert unknown.status_code == wrong.status_code
    assert unknown.json() == wrong.json()


def test_a_failed_login_returns_no_token(api):
    response = api.post(LOGIN, json={"email": EMPLOYEE_EMAIL, "password": "wrong"})

    assert "token" not in response.text


@pytest.mark.parametrize(
    "body",
    [
        {},
        {"email": EMPLOYEE_EMAIL},
        {"password": EMPLOYEE_PASSWORD},
        {"email": EMPLOYEE_EMAIL, "password": ""},
        {"email": "", "password": EMPLOYEE_PASSWORD},
        {"email": EMPLOYEE_EMAIL, "password": "x" * 2000},
        {"email": "x" * 400, "password": EMPLOYEE_PASSWORD},
        {"email": None, "password": EMPLOYEE_PASSWORD},
        {"email": EMPLOYEE_EMAIL, "password": 12345},
    ],
)
def test_a_malformed_body_is_a_422(api, body):
    """ "The FastAPI layer validates requests" - Interface Contracts."""
    assert api.post(LOGIN, json=body).status_code == 422


def test_an_extra_field_is_refused_rather_than_ignored(api):
    """A client sending a role and getting a 200 back would have every
    reason to think it had been honoured."""
    response = api.post(
        LOGIN,
        json={
            "email": EMPLOYEE_EMAIL,
            "password": EMPLOYEE_PASSWORD,
            "role": "hr_administrator",
        },
    )

    assert response.status_code == 422


def test_a_get_is_not_allowed(api):
    assert api.get(LOGIN).status_code == 405


@pytest.mark.parametrize(
    "request_kwargs",
    [
        pytest.param(
            {"data": {"email": EMPLOYEE_EMAIL, "password": EMPLOYEE_PASSWORD}},
            id="form-encoded",
        ),
        pytest.param({"json": [EMPLOYEE_EMAIL, EMPLOYEE_PASSWORD]}, id="an array"),
        pytest.param({"json": "credentials"}, id="a bare string"),
    ],
)
def test_a_body_that_is_not_a_json_object_is_a_422(api, request_kwargs):
    """ "Format: HTTP/JSON between the API Client and the Backend API."

    A 422 and specifically not a 401: the form-encoded case carries the
    *correct* password, and answering "the email address or password is
    incorrect" to a caller who got the content type wrong is an afternoon
    spent checking a password that was right all along.
    """
    response = api.post(LOGIN, **request_kwargs)

    assert response.status_code == 422, response.text


def test_a_malformed_body_does_not_spend_anybodys_allowance(api):
    """Request validation runs before the attempt limit, so a client that
    cannot form a request cannot lock an address out.

    The limit is keyed on the address in the body (TD-20), and a malformed
    body has no address to key on - so the check has to be after
    validation, and it is. If it ever moves in front of it, a stranger
    sending the HR administrator's address with no password at all would
    spend their allowance a hundred times over.
    """
    for _ in range(CEILING + 1):
        assert api.post(LOGIN, json={"email": HR_EMAIL}).status_code == 422

    assert api.post(LOGIN, json={"email": HR_EMAIL, "password": HR_PASSWORD}).status_code == 200


# --- the attempt limit (TD-20) -----------------------------------------


def test_repeated_failures_are_eventually_refused(api):
    for _ in range(10):
        assert (
            api.post(LOGIN, json={"email": EMPLOYEE_EMAIL, "password": "wrong"}).status_code == 401
        )

    refused = api.post(LOGIN, json={"email": EMPLOYEE_EMAIL, "password": "wrong"})

    assert refused.status_code == 429
    assert int(refused.headers["Retry-After"]) >= 1


def test_the_right_password_is_refused_too_once_the_limit_is_reached(api):
    """The point of the limit. If the correct password still worked, a
    guesser would simply keep going until they found it."""
    for _ in range(10):
        api.post(LOGIN, json={"email": EMPLOYEE_EMAIL, "password": "wrong"})

    response = api.post(LOGIN, json={"email": EMPLOYEE_EMAIL, "password": EMPLOYEE_PASSWORD})

    assert response.status_code == 429


def test_a_successful_login_clears_the_count(api):
    for _ in range(9):
        api.post(LOGIN, json={"email": EMPLOYEE_EMAIL, "password": "wrong"})

    assert (
        api.post(LOGIN, json={"email": EMPLOYEE_EMAIL, "password": EMPLOYEE_PASSWORD}).status_code
        == 200
    )

    # The nine previous failures are forgotten, so there is a full
    # allowance again rather than the one attempt that was left.
    for _ in range(10):
        assert (
            api.post(LOGIN, json={"email": EMPLOYEE_EMAIL, "password": "wrong"}).status_code == 401
        )


def test_the_limit_counts_a_varied_address_against_the_client_too(api):
    """Otherwise a limit per address is no limit at all: an attacker works
    through a list of addresses and never trips it.

    What the client is held to is a ceiling rather than the tight limit
    (ON-73), because spending it refuses every employee behind an office
    address - so it is a hundred failures at the shipped settings and not
    ten. It is a hard hundred: nothing the caller does resets it.
    """
    for index in range(CEILING):
        assert (
            api.post(
                LOGIN, json={"email": f"nobody-{index}@onboardai.example", "password": "wrong"}
            ).status_code
            == 401
        )

    refused = api.post(LOGIN, json={"email": "nobody-last@onboardai.example", "password": "wrong"})

    assert refused.status_code == 429


def test_a_forged_forwarded_header_does_not_buy_a_fresh_allowance(api):
    """Anyone can set X-Forwarded-For, so it is not what the client limit
    is keyed on."""
    for index in range(CEILING):
        api.post(
            LOGIN,
            json={"email": f"nobody-{index}@onboardai.example", "password": "wrong"},
            headers={"X-Forwarded-For": f"10.0.{index // 256}.{index % 256}"},
        )

    refused = api.post(
        LOGIN,
        json={"email": "nobody-last@onboardai.example", "password": "wrong"},
        headers={"X-Forwarded-For": "10.0.255.255"},
    )

    assert refused.status_code == 429


def test_the_limit_is_checked_before_any_password_is_hashed(api, monkeypatch):
    """A limit applied afterwards still spends a quarter of a second of one
    core on every refused request, which is the other half of what it is
    for."""
    for _ in range(10):
        api.post(LOGIN, json={"email": EMPLOYEE_EMAIL, "password": "wrong"})

    def must_not_be_called(*args, **kwargs):
        raise AssertionError("the request reached the Auth Service past the limit")

    monkeypatch.setattr("app.api.auth.authenticate", must_not_be_called)

    assert api.post(LOGIN, json={"email": EMPLOYEE_EMAIL, "password": "wrong"}).status_code == 429


# --- whose failures count (ON-73) --------------------------------------

# Addresses from the ranges RFC 5737 reserves for documentation, so no test
# here can be read as naming a real machine.
STRANGER = "203.0.113.7"
HR_MACHINE = "198.51.100.4"


def guess(client: TestClient, email: str, times: int = 1) -> int:
    """Fail `times` logins and return the status of the last one."""
    status = 0
    for _ in range(times):
        status = client.post(LOGIN, json={"email": email, "password": "wrong"}).status_code
    return status


def test_a_stranger_cannot_lock_the_hr_administrator_out(api_app):
    """The lockout this replaces, and the reason it mattered.

    Ten wrong guesses used to lock the *address* for fifteen minutes, from
    whoever sent them. The HR administrator's address is the one address an
    attacker can be sure exists, so forty requests an hour kept HR out of
    their own system and the limiter was the attack rather than the
    defence. The stranger now spends their own allowance instead.
    """
    stranger = client_from(api_app, STRANGER)

    assert guess(stranger, HR_EMAIL, times=10) == 401
    assert guess(stranger, HR_EMAIL) == 429

    hr = client_from(api_app, HR_MACHINE)
    signed_in = hr.post(LOGIN, json={"email": HR_EMAIL, "password": HR_PASSWORD})

    assert signed_in.status_code == 200


def test_another_client_still_gets_its_own_allowance_at_that_address(api_app):
    """Not just the right password: the next client is not pre-punished.

    If one stranger's failures ate the allowance, HR mistyping their
    password once would be refused rather than told it was wrong.
    """
    guess(client_from(api_app, STRANGER), HR_EMAIL, times=10)

    hr = client_from(api_app, HR_MACHINE)

    assert guess(hr, HR_EMAIL, times=9) == 401
    assert hr.post(LOGIN, json={"email": HR_EMAIL, "password": HR_PASSWORD}).status_code == 200


def test_one_client_cannot_lock_an_address_out_by_logging_in_between(api_app):
    """The hole the first attempt at this left open.

    A success forgets failures, and the attacker chooses when to succeed.
    With nothing counting a client *and* an address together, one source
    address walks the ceiling up nine failures at a time: nine wrong
    guesses at HR, then one real login to the attacker's own account, which
    hands their client counter back. Eleven rounds put ninety-nine failures
    on HR's address without the client counter ever reaching its limit, and
    the hundredth locks HR out of their own system from one machine.

    Every employee has an account, so "an account of their own" is not an
    assumption about the attacker worth making.
    """
    attacker = client_from(api_app, STRANGER)

    for _ in range(11):
        guess(attacker, HR_EMAIL, times=9)
        assert (
            attacker.post(
                LOGIN, json={"email": EMPLOYEE_EMAIL, "password": EMPLOYEE_PASSWORD}
            ).status_code
            == 200
        )
    guess(attacker, HR_EMAIL)

    hr = client_from(api_app, HR_MACHINE)

    assert hr.post(LOGIN, json={"email": HR_EMAIL, "password": HR_PASSWORD}).status_code == 200


def test_the_ceiling_on_one_address_is_far_above_one_clients_limit(api_app):
    """Nine machines' worth of failures is not yet a lockout.

    The point of the ceiling being ten allowances rather than one: a
    handful of hosts cannot deny HR their login, which is what made the
    tight per-address limit a weapon.
    """
    for index in range(9):
        guess(client_from(api_app, f"203.0.113.{index}"), HR_EMAIL, times=10)

    hr = client_from(api_app, HR_MACHINE)

    assert hr.post(LOGIN, json={"email": HR_EMAIL, "password": HR_PASSWORD}).status_code == 200


def test_distributed_guessing_at_one_address_is_still_refused(api_app):
    """The other half: the ceiling is a ceiling, not an exemption.

    Ten clients spending ten failures each is a hundred guesses at one
    account inside the window, which is guessing rather than a typo, and it
    is refused. That it also refuses the account's owner until the window
    slides is the residual cost of the trade and is deliberate: it now
    takes ten source addresses and a hundred requests a quarter of an hour
    rather than ten requests from one.
    """
    for index in range(10):
        assert guess(client_from(api_app, f"203.0.113.{index}"), HR_EMAIL, times=10) == 401

    eleventh = client_from(api_app, "203.0.113.200")
    refused = eleventh.post(LOGIN, json={"email": HR_EMAIL, "password": "wrong"})

    assert refused.status_code == 429
    assert int(refused.headers["Retry-After"]) >= 1


def test_a_success_does_not_hand_a_client_back_its_own_ceiling(api_app):
    """What a successful login must *not* forget (ON-73).

    The client's ceiling is the only counter bounding how many addresses
    one machine may fail against - per-pair counting alone would give an
    attacker ten guesses at every address in the company - and a success
    proves nothing about any address except the one it was at. Forgetting
    it on success is the reset the attacker owns, because they decide when
    to log in to their own account.

    So a real login halfway up the ceiling buys nothing: the failure after
    the hundredth is still refused.
    """
    spraying = client_from(api_app, STRANGER)
    half = CEILING // 2

    for index in range(half):
        assert guess(spraying, f"nobody-{index}@onboardai.example") == 401

    assert (
        spraying.post(
            LOGIN, json={"email": EMPLOYEE_EMAIL, "password": EMPLOYEE_PASSWORD}
        ).status_code
        == 200
    )

    for index in range(half, CEILING):
        assert guess(spraying, f"nobody-{index}@onboardai.example") == 401

    assert guess(spraying, "nobody-last@onboardai.example") == 429


def test_the_owner_logging_in_clears_the_ceiling_on_their_address(api_app):
    """And what a successful login should forget.

    The address ceiling is there to slow strangers, and the one person it
    must never refuse is whoever holds the password. A success at an
    address is proof the owner is there, so the failures piled up at it
    stop counting - and that cannot be a lever for anybody, because
    clearing it takes the password.

    Ninety failures from nine machines, HR signs in, then ten more from a
    tenth machine. That is a hundred failures inside the window and HR is
    still not locked out, because the first ninety stopped counting the
    moment HR proved who they were.
    """
    for index in range(9):
        assert guess(client_from(api_app, f"203.0.113.{index}"), HR_EMAIL, times=TIGHT) == 401

    hr = client_from(api_app, HR_MACHINE)
    assert hr.post(LOGIN, json={"email": HR_EMAIL, "password": HR_PASSWORD}).status_code == 200

    assert guess(client_from(api_app, "203.0.113.90"), HR_EMAIL, times=TIGHT) == 401

    assert hr.post(LOGIN, json={"email": HR_EMAIL, "password": HR_PASSWORD}).status_code == 200


def test_the_owners_login_does_not_hand_a_stranger_a_fresh_allowance(api_app):
    """Forgiving the address ceiling is not an exemption for the guesser.

    This is the half that makes clearing an aggregate counter defensible.
    A success forgets the address's ceiling and the pair that proved it,
    and it leaves the pair counters of every *other* client at that
    address standing - so a stranger who has already spent their ten
    guesses at hr@ is still refused after HR signs in. The thing that caps
    one client's contribution to the ceiling survives the clear, which is
    why the clear cannot widen the lockout it exists to prevent.
    """
    stranger = client_from(api_app, STRANGER)

    assert guess(stranger, HR_EMAIL, times=TIGHT) == 401
    assert guess(stranger, HR_EMAIL) == 429

    hr = client_from(api_app, HR_MACHINE)
    assert hr.post(LOGIN, json={"email": HR_EMAIL, "password": HR_PASSWORD}).status_code == 200

    assert guess(stranger, HR_EMAIL) == 429


# --- what a refused password costs (ON-73) -----------------------------


def test_an_oversized_password_costs_a_hash_whether_the_address_exists(api_app, monkeypatch):
    """The timing oracle, through the endpoint that exposed it.

    800 accented characters are 1600 bytes in UTF-8: inside the body's
    `max_length`, which counts characters, and past MAX_PASSWORD_BYTES,
    which counts bytes. So FastAPI accepts this request and the Auth
    Service has to refuse it - and it used to refuse it without hashing for
    an address that has an account, while an address that has none had
    already spent a derivation in `spend_verification_time`. Both are a 401
    and the 401s now cost the same.
    """
    api = client_from(api_app)
    oversized = "é" * 800
    assert len(oversized) <= MAX_PASSWORD_BYTES < len(oversized.encode("utf-8"))

    derivations: list[int] = []
    real = hashlib.scrypt

    def counting(*args, **kwargs):
        derivations.append(1)
        return real(*args, **kwargs)

    monkeypatch.setattr("app.services.auth.passwords.hashlib.scrypt", counting)

    known = api.post(LOGIN, json={"email": EMPLOYEE_EMAIL, "password": oversized})
    for_a_known_address = len(derivations)
    unknown = api.post(LOGIN, json={"email": "nobody@onboardai.example", "password": oversized})
    for_an_unknown_address = len(derivations) - for_a_known_address

    assert (known.status_code, unknown.status_code) == (401, 401)
    assert (for_a_known_address, for_an_unknown_address) == (1, 1)


# --- what gets written down --------------------------------------------


def test_the_password_is_never_logged(api, caplog):
    with caplog.at_level("DEBUG"):
        api.post(LOGIN, json={"email": EMPLOYEE_EMAIL, "password": EMPLOYEE_PASSWORD})
        api.post(LOGIN, json={"email": EMPLOYEE_EMAIL, "password": "a wrong one"})

    assert EMPLOYEE_PASSWORD not in caplog.text
    assert "a wrong one" not in caplog.text


def test_the_token_is_not_logged(api, caplog):
    """A log line with a token in it is a log line that can be signed in
    with."""
    with caplog.at_level("DEBUG"):
        token = api.post(
            LOGIN, json={"email": EMPLOYEE_EMAIL, "password": EMPLOYEE_PASSWORD}
        ).json()["token"]

    assert token not in caplog.text
