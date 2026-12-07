"""Login API (ON-37).

Contract: POST /api/auth/login - "Login credentials in, login token out.
Passwords are stored hashed."

The endpoint does three things and no more: it limits how often a caller
may fail, it asks the Auth Service whether these credentials belong to
somebody, and it returns that person's login token. Everything about how a
password is checked or a token is signed is behind `app.services.auth`
(ON-36), which is why this file has no cryptography in it.

What comes back is the token and nothing else, because that is what the
contracts say comes back. The token's claims already carry the holder's
name and role - the Login Page reads them from there to decide where to go
and what to show, and Auth Check (ON-14) is what actually enforces the
role on every later request. Returning them a second time in the body
would be a field the contracts do not define.
"""

import logging
from typing import Annotated

from fastapi import APIRouter, Depends, HTTPException, Request, status
from pydantic import BaseModel, ConfigDict, Field
from sqlalchemy.orm import Session

from app.api.throttle import AttemptLimiter, TooManyAttempts
from app.config import get_settings
from app.db.session import get_session
from app.services.auth import MAX_PASSWORD_BYTES, authenticate, normalise_email, token_for

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/auth", tags=["auth"])

# One message for every way a login can fail. "No such account" and "wrong
# password" are the same answer here for the same reason they are the same
# answer inside the Auth Service: telling them apart turns the login form
# into a way to ask who works here.
CREDENTIALS_REJECTED = "The email address or password is incorrect."

_settings = get_settings()

# Two counters on the same request, and they are not allowed the same
# number of failures:
#
# * the client - one machine, whatever it is guessing at. The tight limit,
#   and the one that stops both a word list against one account and a walk
#   through a list of addresses.
# * the address - every client at once. A ceiling, not a limit.
#
# The address used to be tight too, and that made the limiter the attack
# rather than the defence: ten wrong guesses from anybody at all locked an
# address for the whole window, and the HR administrator's address is the
# one address an attacker can be sure exists. Ten requests a quarter of an
# hour kept HR out of their own system.
#
# What fixes that is where the tight limit is spent. Against the client, a
# lockout costs the attacker their own allowance and leaves the account's
# owner, at their own machine, with a full one. The ceiling is what keeps
# that from being a free pass: at the tight per-client limit alone, a
# thousand machines would each get ten guesses at one account.
#
# There is deliberately no third counter for client-and-address together.
# A pair's failures can never outnumber its client's, so at one tight limit
# for both it could not refuse a request the client counter had not already
# refused - a counter that cannot fire, and a dictionary entry per request
# to maintain it. It would start doing work the moment the client limit was
# loosened to accommodate an office behind one address, which is the
# deployment question in `_client_key` rather than a default to pick here.
login_limiter = AttemptLimiter(
    limit=_settings.login_max_attempts,
    window_seconds=_settings.login_attempt_window_seconds,
)

# How much looser the ceiling on one address is than one client's limit:
# ten clients' worth, so 100 failures in 15 minutes at the shipped
# settings. High enough that locking somebody out costs ten source
# addresses rather than one, and low enough that a hundred guesses at one
# account inside the window is still refused. A multiplier rather than a
# setting of its own, because a number that has to stay above
# LOGIN_MAX_ATTEMPTS to mean anything is a number better derived from it
# than configured next to it.
ADDRESS_CEILING_MULTIPLIER = 10


class LoginRequest(BaseModel):
    """Login credentials in.

    `extra="forbid"` so a body carrying anything else is a 422 rather than
    silently ignored - a client sending `"role": "hr_administrator"` and
    getting a 200 back would have every reason to think it had worked.
    """

    model_config = ConfigDict(extra="forbid")

    email: str = Field(min_length=3, max_length=320)
    # Bounded so an unauthenticated caller cannot hand the server an
    # arbitrarily large body to read and normalise. The lower bound is 1
    # because an empty password is a malformed request, not a wrong guess.
    password: str = Field(min_length=1, max_length=MAX_PASSWORD_BYTES)


class LoginResponse(BaseModel):
    """Login token out."""

    token: str


def _client_key(request: Request) -> str:
    """Which machine this request came from.

    The peer address of the connection, and deliberately not
    X-Forwarded-For. Any caller can set that header, so trusting it would
    let an attacker hand themselves a fresh allowance on every request and
    turn the per-client limit into decoration - and this application has no
    proxy configuration to say which hop, if any, could be believed.

    What that costs, stated rather than assumed:

    * Behind a proxy every request appears to come from the proxy, so the
      per-client counters become one shared counter. The address ceiling is
      what still holds in that case, and keyed-to-the-proxy counters are
      why the ceiling cannot be tight.
    * Several employees behind one office address share a client counter,
      so ten failures between them refuse the eleventh for all of them
      until the window slides.
    * An attacker with many source addresses - a botnet, a cloud range, any
      IPv6 /64 - gets a fresh allowance per address. They have to spend ten
      of them to reach the ceiling on one account.

    Fixing the first two means trusting a configured proxy hop, which is a
    deployment question to ask rather than a header to believe.
    """
    return f"client:{request.client.host if request.client else 'unknown'}"


def _attempt_keys(request: Request, email: str) -> tuple[tuple[str, int], ...]:
    """The counters this request is measured against, each with its limit.

    The client, tightly, and the address it is aiming at, loosely. Checked
    and recorded in this order, so a caller who has spent their own
    allowance is told so by their own counter rather than by the address's.
    """
    address = normalise_email(email)
    client = _client_key(request)
    tight = _settings.login_max_attempts
    return (
        (client, tight),
        (f"address:{address}", tight * ADDRESS_CEILING_MULTIPLIER),
    )


@router.post(
    "/login",
    response_model=LoginResponse,
    summary="Log in and receive a login token",
    responses={
        status.HTTP_401_UNAUTHORIZED: {"description": CREDENTIALS_REJECTED},
        status.HTTP_429_TOO_MANY_REQUESTS: {"description": "Too many failed attempts."},
    },
)
def login(
    credentials: LoginRequest,
    request: Request,
    session: Annotated[Session, Depends(get_session)],
) -> LoginResponse:
    """Check credentials and issue a login token."""
    attempts = _attempt_keys(request, credentials.email)

    # Before any hashing. A limit checked afterwards still spends a quarter
    # of a second of one core on every refused request, which is the second
    # half of what this limit is for.
    for key, limit in attempts:
        try:
            login_limiter.check(key, limit=limit)
        except TooManyAttempts as refused:
            logger.warning("login refused by the attempt limit for %s", key)
            raise HTTPException(
                status_code=status.HTTP_429_TOO_MANY_REQUESTS,
                detail="Too many failed sign-in attempts. Please wait and try again.",
                headers={"Retry-After": str(refused.retry_after_seconds)},
            ) from refused

    user = authenticate(session, credentials.email, credentials.password)
    if user is None:
        for key, _ in attempts:
            login_limiter.record_failure(key)
        # The address is logged; the password is not, here or anywhere.
        logger.info("rejected a login for %s", normalise_email(credentials.email))
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail=CREDENTIALS_REJECTED,
        )

    for key, _ in attempts:
        login_limiter.clear(key)
    logger.info("issued a login token to user %s (%s)", user.id, user.role)
    return LoginResponse(token=token_for(user))
