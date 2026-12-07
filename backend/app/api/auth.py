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
from typing import Annotated, NamedTuple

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

# Three counters on the same request, and only one of them is tight:
#
# * the pair - one client guessing at one address. The TIGHT limit.
# * the client - one machine, whatever address it is aiming at. A ceiling.
# * the address - every client at once. A ceiling.
#
# A successful login forgets two of the three - the pair, and the address
# ceiling - and leaves the client's ceiling standing. Why forgiving an
# aggregate counter is safe here, and why forgiving the client's would not
# be, is at the end of `login`.
#
# Which counter gets the tight limit is decided by who a lockout hurts.
# Spending a pair's allowance refuses that one machine at that one address
# and nobody else, so it can be tight. Spending an aggregate counter's
# allowance refuses people who did nothing - every client at one address,
# or every employee behind one office address - so a stranger must not be
# able to reach one cheaply, which is what makes it a ceiling rather than a
# limit. A tight per-address limit is how this endpoint originally let ten
# wrong guesses from anybody at all keep the HR administrator out of their
# own system for a quarter of an hour.
#
# The pair counter matters because of what a success clears, below. The
# first attempt at this ticket dropped it, reasoning that a pair's
# failures can never outnumber its client's - true only of counters that
# nobody resets. A successful login used to reset the client's, every
# employee has an account, and the attacker chooses when to succeed: nine
# wrong guesses at hr@, one real login to their own account to hand the
# client counter back, eleven times round. That put the full hundred
# failures on HR's address from a single machine and HR's own password
# came back 429.
#
# What the pair counter does is cap one client's contribution to the
# address ceiling at the tight limit, and it can only do that because
# nothing the attacker controls clears it: clearing pair (client, address)
# takes a successful login at that address, which is the password they do
# not have.
login_limiter = AttemptLimiter(
    limit=_settings.login_max_attempts,
    window_seconds=_settings.login_attempt_window_seconds,
)

# How much looser the two aggregate ceilings are than the tight per-pair
# limit: ten tight allowances, so 100 failures in 15 minutes at the shipped
# settings.
#
# On the address that is ten clients' worth, and because the pair counter
# caps each client at the tight limit it takes ten distinct source
# addresses to reach rather than one. On the client it is ten accounts'
# worth: one machine gets at most ten guesses at any single address, and at
# most a hundred failures in total per window however many addresses it
# spreads them over.
#
# Both of those hold only as far as `_client_key` can tell one machine from
# another, which is a peer address and nothing stronger. Ten source
# addresses are cheap for anybody with an IPv6 /64 or a cloud account, and
# behind a reverse proxy there is one client as far as this file is
# concerned - so these are limits that slow guessing down, not limits that
# make it impossible. `_client_key` has what that costs, case by case. The
# counters are also in process and bounded in number, so a restart, a
# second worker or enough unrelated traffic to cycle `AttemptLimiter`'s
# table forgets them; the limiter's own docstring has that.
#
# A multiplier rather than a setting of its own, because a number that has
# to stay above LOGIN_MAX_ATTEMPTS to mean anything is better derived from
# it than configured next to it.
CEILING_MULTIPLIER = 10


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

    Which makes every limit keyed on it best-effort, and it is worth
    saying what that costs rather than assuming it:

    * **Behind a reverse proxy this cannot tell clients apart at all**, and
      two of the three counters stop meaning what they are named. Every
      request appears to come from the proxy, so the pair counter becomes
      one tight counter shared by everybody - which is this ticket's own
      lockout, scoped to one address: ten wrong guesses at hr@ from
      anywhere would refuse HR too. The client ceiling becomes a
      deployment-wide one, so a hundred failures from anywhere refuse
      everybody. Only the address ceiling, which already counted every
      client, still means what it says. Nothing in this file can detect
      that deployment; telling the hops apart means a configured trusted
      proxy, which is a deployment question to ask rather than a header to
      believe.
    * Several employees behind one office address are one client here, so
      they share the client ceiling - a hundred failures between them in
      the window refuses the next one for all of them - and they share each
      pair counter, so ten failures at one address refuses that address for
      all of them.
    * An attacker with many source addresses - a botnet, a cloud range, any
      IPv6 /64 - gets a fresh pair and client allowance per address, so the
      ten distinct addresses the address ceiling costs them are cheap. The
      ceiling slows distributed guessing; it does not stop somebody who can
      pay for addresses.
    """
    return f"client:{request.client.host if request.client else 'unknown'}"


class _Counters(NamedTuple):
    """The counters one login attempt is measured against.

    `checked` is all of them with the limit each is held to, most specific
    first, so a caller who has spent their own allowance at this address is
    told so by their own counter rather than by one that strangers share.

    `forgiven` is the subset a successful login clears: the pair and the
    address ceiling, but never the client's ceiling - see `login` for why
    each one falls where it does.
    """

    pair: tuple[str, int]
    client: tuple[str, int]
    address: tuple[str, int]

    @property
    def checked(self) -> tuple[tuple[str, int], ...]:
        return (self.pair, self.client, self.address)

    @property
    def forgiven(self) -> tuple[str, ...]:
        return (self.pair[0], self.address[0])


def _counters_for(request: Request, email: str) -> _Counters:
    """This request's counters: the pair tightly, the aggregates loosely."""
    address = normalise_email(email)
    client = _client_key(request)
    tight = _settings.login_max_attempts
    ceiling = tight * CEILING_MULTIPLIER
    # The host in a client key comes from the socket, so it never contains
    # the separator and a pair key cannot be spelled by any other pair.
    return _Counters(
        pair=(f"pair:{client}|{address}", tight),
        client=(client, ceiling),
        address=(f"address:{address}", ceiling),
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
    counters = _counters_for(request, credentials.email)

    # Before any hashing. A limit checked afterwards still spends a quarter
    # of a second of one core on every refused request, which is the second
    # half of what this limit is for.
    for key, limit in counters.checked:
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
        for key, _ in counters.checked:
            login_limiter.record_failure(key)
        # The address is logged; the password is not, here or anywhere.
        logger.info("rejected a login for %s", normalise_email(credentials.email))
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail=CREDENTIALS_REJECTED,
        )

    # Two of the three counters are forgiven: this pair, and the address's
    # own ceiling. Holding this address's password says the failures at
    # this address from this machine were typos, and it says the same about
    # the address's ceiling - the owner is at the keyboard, so whatever
    # failed there before either was noise or was a guesser who never got
    # in.
    #
    # Forgiving an aggregate counter wants justifying rather than
    # asserting, so: clearing the address ceiling cannot widen the attack
    # this ticket is about. It subtracts from a counter whose only job is
    # to refuse strangers, and it takes the address's password, which is
    # the thing a guesser does not have. It leaves every pair counter
    # standing, so each client that was already at the tight limit stays
    # refused and gains nothing from the owner signing in. And it is out of
    # reach exactly when the lockout has happened: once the ceiling is
    # spent the owner's own login is refused by it before the password is
    # ever checked, so this clear helps the owner below the ceiling and
    # does nothing at all above it. What stops the ceiling being reached is
    # the pair counter capping each client, not this clear.
    #
    # The client's ceiling is NOT forgiven. A success at one address says
    # nothing about the failures this machine aimed at other addresses, and
    # the attacker is the one who decides when to succeed - clearing it is
    # the reset that let one machine walk the address ceiling up nine
    # failures at a time.
    for key in counters.forgiven:
        login_limiter.clear(key)
    logger.info("issued a login token to user %s (%s)", user.id, user.role)
    return LoginResponse(token=token_for(user))
