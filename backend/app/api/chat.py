"""Chat API.

Contract: POST /api/chat/ask, POST /api/chat/feedback. Both are the Chat
Page, both roles - Auth Check (ON-14) enforces that from its own table
before any of this runs.

`ask` is steps 1 to 9: the question arrives (step 1), Auth Check has
already run (step 2), the QA Controller takes it from there (steps 3 to
8), and the chat is saved through the Logging Service (step 9) before the
answer goes back.

`feedback` is ON-19: "thumbs up or thumbs down on an answer, logged for
manual review". It goes through the Logging Service too, because that is
the component the contracts put between this API and the `feedback`
table - "called by the Chat API for feedback". A rating is never read
back by anything in this system; the contracts' check table says
"logged for manual review, not used for automatic retraining", and
nothing here or downstream of here may let a vote reach retrieval, the
prompt or the relevance threshold.

The one rule this endpoint exists to keep
-----------------------------------------
"A timeout, provider error or invalid output from the LLM is not an error
for the employee: POST /api/chat/ask returns fallback: true with a message
directing the employee to HR." So the AI path never produces a 4xx or a
5xx here. Everything it can do wrong - no good match, nothing retrieved,
the Embedding API down, the model timing out, output that fails the JSON
check - comes back as a 200 carrying `fallback: true`, and the QA
Controller has already made that translation.

What is still an error
----------------------
A question that is not a question (422), a token that is not valid (401),
and the Main Database refusing to record the chat (500). None of those is
the AI path. The last one is the arguable case and the reasoning is in
`ask` itself.

Rating somebody else's answer is an error too (404), and that is not the
AI path either: the rule about never showing the employee an error is
about the model, not about a request for a row that is not theirs.

What the request is holding while it waits
------------------------------------------
Steps 4 to 6 read the Main Database; step 7 waits on a model for up to
the Gateway's contractual 20 seconds and does not touch it at all; step 9
writes to it again. Holding one pooled connection across all three means
a question spends almost all of its connection time not using it, against
every other request that wants one - a login included. So the connection
goes back to the pool at the moment retrieval is finished with it, which
is `_ReleasesTheConnection` below.
"""

from __future__ import annotations

import logging
from typing import Annotated

from fastapi import APIRouter, Depends, HTTPException, status
from pydantic import BaseModel, Field, field_validator
from sqlalchemy.exc import SQLAlchemyError
from sqlalchemy.orm import Session

from app.api.auth_check import MAX_ROW_ID, current_claims
from app.db.models import RATINGS, User
from app.db.session import get_session
from app.services.auth import TokenClaims
from app.services.llm import get_provider
from app.services.llm.gateway import (
    MAX_QUESTION_CHARACTERS,
    GatewayResult,
    LLMGateway,
    PromptSection,
)
from app.services.llm.provider import LLMProvider
from app.services.logs import citation_rows, save_chat

# From the module rather than the package, as the Escalations API does for
# the same reason: `app.services.logs` re-exports ON-47's two names, and
# adding ON-19's to that list means editing a file this ticket does not
# own. It is the same objects either way.
from app.services.logs.chat import NoSuchAnswer, UnknownRating, save_feedback
from app.services.qa import QAController

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/chat", tags=["chat"])


class _ReleasesTheConnection(LLMGateway):
    """An LLM Gateway that hands the database back before it asks the model.

    The QA Controller calls its Gateway at exactly one point: once
    retrieval has returned sections and the best of them has cleared the
    relevance threshold. That is the moment the request has finished with
    the Main Database and starts waiting on something that may take the
    Gateway's full 20 seconds, so it is the moment to give the connection
    up. Ending the transaction here releases it; the chat log write after
    the answer comes back takes a connection again, which is what step 9
    needs and all it needs.

    Why a wrapper, and why here
    ---------------------------
    The QA Controller has no business knowing that a connection pool
    exists - it ranks, decides and asks - and the Retrieval Service has
    no business ending a transaction it did not open. The endpoint is
    where the request's session comes from, so the endpoint is where its
    lifetime is decided, and the Controller's own `gateway` argument is
    the seam that lets it be decided from out here without the Controller
    being told anything.

    `commit`, not `rollback`
    ------------------------
    Both release the connection. Retrieval only reads, so there is
    nothing to save either way - but this session belongs to the request
    rather than to this function, and a rollback would throw away
    anything a caller had pending. Committing a read is the honest way to
    say "finished with it".
    """

    def __init__(self, provider: LLMProvider, session: Session) -> None:
        super().__init__(provider)
        self._session = session

    def answer(self, question: str, sections: list[PromptSection]) -> GatewayResult:
        try:
            self._session.commit()
        except SQLAlchemyError:
            # The rollback is not tidiness, it is the only way out. A
            # COMMIT that fails has already begun and flushed, so it
            # leaves this session still holding its connection and
            # refusing every further statement until it is rolled back -
            # which would mean holding the connection across the model's
            # 20 seconds and then failing step 9 on a session it could
            # not use. Nothing was pending, so the rollback loses
            # nothing. If the database really is gone, step 9 below is
            # where this request finds out, and it already has the 500
            # for it - two places deciding that would be one too many.
            logger.warning("could not end the retrieval transaction cleanly", exc_info=True)
            self._session.rollback()
        return super().answer(question, sections)


class AskRequest(BaseModel):
    """An employee's question.

    Bounded by the LLM Gateway's own limit rather than a number of this
    endpoint's own, so the two cannot drift apart. The Gateway truncates
    anything longer when it builds the prompt; a question that was
    silently answered from its first two thousand characters is a worse
    outcome than one that was refused, because the employee has no way to
    tell it happened.
    """

    question: str = Field(
        # No `min_length=1` beside this. The validator below already
        # refuses an empty string, since "".strip() is falsy, so the two
        # overlapped - and a redundant guard is worse than no guard when
        # it hides the loss of the one that matters: with both in place,
        # deleting the validator still left empty questions refused and
        # every test passing, while a question of three spaces would
        # have gone through to the model.
        max_length=MAX_QUESTION_CHARACTERS,
        description="The employee's question, in their own words.",
    )

    @field_validator("question")
    @classmethod
    def _must_say_something(cls, value: str) -> str:
        """`min_length` counts characters, and a space is a character."""
        if not value.strip():
            raise ValueError("The question cannot be blank.")
        return value


class CitationResponse(BaseModel):
    """A section an answer drew on, as the Chat Page shows it.

    `section_id` is what makes a citation followable - it is the only
    thing that still identifies a section after the text has been through
    a model - and the heading and document are what a person reads.
    """

    section_id: int
    heading: str | None = None
    document: str | None = None


class AskResponse(BaseModel):
    """The answer with its citations, or the HR fallback.

    `id` is the saved chat log. The Chat Page needs it for two things the
    contracts describe: rating the answer, and clicking "Send to HR" on a
    fallback so HR's reply comes back against the right message (E4). It
    is always a real row - see `ask`.
    """

    id: int
    answer: str
    citations: list[CitationResponse] = []
    fallback: bool


@router.post(
    "/ask",
    response_model=AskResponse,
    summary="Ask a question and get an answer with citations",
    responses={
        status.HTTP_422_UNPROCESSABLE_CONTENT: {
            "description": "The question was blank or too long."
        },
        status.HTTP_500_INTERNAL_SERVER_ERROR: {"description": "The chat could not be recorded."},
    },
)
def ask(
    body: AskRequest,
    session: Annotated[Session, Depends(get_session)],
    claims: Annotated[TokenClaims, Depends(current_claims)],
) -> AskResponse:
    """Answer an employee's question from the approved documents (steps 1 to 9)."""
    # The token says who this is; the table says whether they still exist.
    # A token outlives the account it names (TD-19), and `chat_logs` has a
    # foreign key to `users` that would fail far less legibly than this.
    asker = session.get(User, claims.user_id)
    if asker is None:
        logger.warning("token for user %s names an account that is gone", claims.user_id)
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="This account no longer exists.",
            headers={"WWW-Authenticate": "Bearer"},
        )

    # Read now, while the row is certainly loaded. The Gateway wrapper
    # ends this session's transaction partway through the call below, and
    # the only thing wanted from `asker` afterwards is its id.
    asker_id = asker.id
    question = body.question.strip()

    # Steps 3 to 8. The session goes in because retrieval reads the
    # sections out of it (steps 4 to 6); the Gateway wrapper gives the
    # connection back before step 7 waits on the model.
    controller = QAController(gateway=_ReleasesTheConnection(get_provider(), session))
    answer = controller.ask(question, session)

    # Step 9. On a connection checked out again: the one retrieval used
    # went back to the pool before the model was asked, so this first
    # statement begins a new transaction on whichever connection the pool
    # hands over - the same one, very likely, since the pool keeps them.
    # What it is not is a connection held while the model thought.
    #
    # Saved before the answer goes back, and inside the request
    # rather than after it, because the response carries the row's id and
    # an id for a row that does not exist is worse than no id: the Chat
    # Page would offer "Send to HR" on a fallback and the escalation would
    # fail against a missing foreign key, in front of the employee, after
    # they had already been told to ask HR.
    #
    # So a failure here is a 500 and not a fallback. It is not the AI path
    # - retrieval read this same database successfully moments earlier, so
    # a write failing now is a real outage - and the contracts' rule about
    # never showing the employee an error is about the model, not about
    # the database being gone.
    try:
        chat_log = save_chat(
            session,
            user_id=asker_id,
            question=question,
            answer=answer.answer,
            citations=answer.citations,
            fallback=answer.fallback,
        )
        session.commit()
    except SQLAlchemyError:
        session.rollback()
        logger.exception("could not record the chat for user %s", asker_id)
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail="The answer could not be recorded. Please try again.",
        ) from None

    logger.info(
        "answered a question for user %s: fallback=%s, best score %s, %d section(s) retrieved",
        asker_id,
        answer.fallback,
        f"{answer.best_score:.3f}" if answer.best_score is not None else "none",
        answer.retrieved,
    )

    return AskResponse(
        id=chat_log.id,
        answer=answer.answer,
        citations=[CitationResponse(**row) for row in citation_rows(answer.citations)],
        fallback=answer.fallback,
    )


class FeedbackRequest(BaseModel):
    """A thumbs up or a thumbs down on one answer (ON-19).

    Two fields: which answer, and which way. The person is not one of
    them - that comes from the token, so there is no way to file a verdict
    under somebody else's name and no way for a caller to forget not to.
    """

    chat_log_id: int = Field(
        gt=0,
        # Bounded above as well as below, because an id is only a row id:
        # see `MAX_ROW_ID`. Declared here rather than checked in the
        # endpoint body so it is stated once and appears in the generated
        # schema.
        le=MAX_ROW_ID,
        description="The id from POST /api/chat/ask of the answer being rated.",
    )
    rating: str = Field(
        # Documentation, not a check. The Logging Service refuses a third
        # value - see `UnknownRating` - and a validator here would be a
        # second refusal of the same thing, which is the redundancy
        # `AskRequest` above describes at length: with both in place,
        # deleting either leaves every test passing and the one that
        # matters can go missing unnoticed. Fault injection proved exactly
        # that here before this comment replaced the validator.
        #
        # The list is read from the model's own tuple rather than written
        # out, so the documented values and the column's own constraint
        # cannot drift apart.
        json_schema_extra={"enum": list(RATINGS)},
        description="`up` or `down`.",
    )


class FeedbackResponse(BaseModel):
    """What was recorded, and against which answer.

    No `id`. The row's id identifies a verdict whose only reader is a
    person running a report, and the Chat Page has no use for it: the
    thumb it draws as pressed is the one it just sent, for the chat log it
    sent it against. A field served because it exists is a field somebody
    writes code against.
    """

    chat_log_id: int
    rating: str


@router.post(
    "/feedback",
    response_model=FeedbackResponse,
    summary="Rate an answer thumbs up or thumbs down",
    responses={
        status.HTTP_401_UNAUTHORIZED: {"description": "No token, or the account is gone."},
        status.HTTP_404_NOT_FOUND: {"description": "No such answer, or it is not yours."},
        status.HTTP_422_UNPROCESSABLE_CONTENT: {"description": "That is not a rating."},
        status.HTTP_500_INTERNAL_SERVER_ERROR: {"description": "The rating could not be saved."},
    },
)
def feedback(
    body: FeedbackRequest,
    session: Annotated[Session, Depends(get_session)],
    claims: Annotated[TokenClaims, Depends(current_claims)],
) -> FeedbackResponse:
    """Save one person's verdict on one answer, for manual review (ON-19).

    200 rather than 201, both the first time and afterwards. "One verdict
    per person per answer; sending it again changes it" means a second
    rating creates nothing, so a 201 every time would claim a row was
    created when one was updated - and answering 201 once and 200
    thereafter would make the Chat Page's "did that save?" depend on
    whether anybody had voted before.

    Nothing here is a training signal. See the module docstring: the
    contracts log feedback for manual review and explicitly not for
    automatic retraining, so a later change that lets a rating reach
    retrieval, the prompt or the relevance threshold is a change to what
    this table is for rather than a refactor of it.
    """
    # The token says who this is; the table says whether they still exist.
    # A token outlives the account it names (TD-19), and `feedback` has a
    # foreign key to `users` that would fail far less legibly than this.
    rater = session.get(User, claims.user_id)
    if rater is None:
        logger.warning("token for user %s names an account that is gone", claims.user_id)
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="This account no longer exists.",
            headers={"WWW-Authenticate": "Bearer"},
        )

    try:
        saved = save_feedback(
            session,
            user_id=rater.id,
            chat_log_id=body.chat_log_id,
            rating=body.rating,
        )
        session.commit()
    except NoSuchAnswer as missing:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=str(missing)) from missing
    except UnknownRating as wrong:
        # The only thing that refuses a third value before the database
        # does, so this is the live path rather than a safety net: the
        # column's check constraint would refuse it too, but as an
        # integrity error at flush time, which a caller reads as "the
        # server broke" rather than "that is not a rating".
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_CONTENT, detail=str(wrong)
        ) from wrong
    except SQLAlchemyError:
        session.rollback()
        logger.exception("could not save feedback from user %s", rater.id)
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail="The rating could not be saved. Please try again.",
        ) from None

    return FeedbackResponse(chat_log_id=saved.chat_log_id, rating=saved.rating)
