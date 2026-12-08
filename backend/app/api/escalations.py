"""Escalations API.

Contract: POST /api/escalations, GET /api/escalations,
PATCH /api/escalations/{id}.

POST is ON-20 — E1 to E2, the "Send to HR" button on a fallback answer.
GET and PATCH are ON-21: the HR Inbox reads the questions sent to HR and
replies to them (E3). The employee's own view of those replies in the
chat page (E4) is ON-22, and reads the same GET.

What POST does not accept
-------------------------
The question. The caller says which answer they are escalating and the
server reads what was asked out of the chat log, which is the only way
the question in HR's inbox is the question the employee actually asked.
The Escalation Service owns that rule and the two others worth having -
that the answer belongs to the person escalating it, and that it was a
fallback.

One GET, two readers
--------------------
The contracts put the HR Inbox Page and the Chat Page on the same
endpoint: "The HR Inbox lists the questions sent to HR (E3), and the
employee sees HR's reply in the chat page (E4)." So the *rows* depend on
who is asking - every escalation for an HR administrator, only their own
for an employee - while the shape does not, because a page that has to
guess which of two shapes it received is a page that gets it wrong.

Which way that decision goes is read from the `users` table and not from
the token. A token is a snapshot taken at login and a role can change
inside its lifetime (TD-19 is the same point about the account itself);
somebody whose administrator role was taken away this morning must not
still be reading everybody's escalations this afternoon. Auth Check
still decides who may *reach* the endpoint, from the token, as it does
for all nine - this is the row question, which its own docstring leaves
to the endpoint that reads the rows.
"""

from __future__ import annotations

import logging
from datetime import datetime
from typing import Annotated

from fastapi import APIRouter, Depends, HTTPException, Path, status
from pydantic import BaseModel, ConfigDict, Field, field_validator
from sqlalchemy.exc import SQLAlchemyError
from sqlalchemy.orm import Session

from app.api.auth_check import HR, MAX_ROW_ID, current_claims
from app.db.models import Escalation, User
from app.db.session import get_session
from app.services.auth import TokenClaims

# From the module rather than the package: `app.services.escalations`
# re-exports ON-20's three names and adding ON-21's to that list means
# editing a file this ticket does not own. Nothing else about the import
# changes - it is the same objects.
from app.services.escalations.service import (
    AlreadyAnswered,
    AskedEscalation,
    NoSuchAnswer,
    NoSuchEscalation,
    NotAFallback,
    escalations_of,
    inbox,
    open_escalation,
    resolve_escalation,
)

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/escalations", tags=["escalations"])

# The longest reply HR may send. A product limit, not a database one: the
# column is `Text` and has none, which is how this field came to accept a
# 2 MB reply. See `EscalationReply.hr_reply` for why this number.
MAX_HR_REPLY_CHARACTERS = 10_000


class EscalationRequest(BaseModel):
    """Which answer is being sent to HR.

    One field. The question comes from the chat log named here - see the
    module docstring - and the status is always `open`, because E2 says
    so and an employee does not get to open a resolved one.
    """

    chat_log_id: int = Field(
        gt=0,
        # Bounded above as well as below: an id larger than a row id can be
        # names nothing. See `MAX_ROW_ID`.
        le=MAX_ROW_ID,
        description="The id from POST /api/chat/ask of the fallback answer being escalated.",
    )


class EscalationResponse(BaseModel):
    """An escalation, as the Chat Page sees it after sending.

    `hr_reply` and `resolved_at` are deliberately absent: a just-opened
    escalation has neither, and a field that is always null is a field
    somebody writes code against. They arrive with the endpoints that can
    fill them (ON-21, ON-22).
    """

    model_config = ConfigDict(from_attributes=True)

    id: int
    chat_log_id: int | None
    question: str
    status: str
    created_at: datetime


class EscalationAsker(BaseModel):
    """Who sent the question in, as a reader of the list sees them.

    The name and nothing else. An HR administrator needs to know whose
    question this is - half of them cannot be answered otherwise, and two
    open escalations can read identically - and the id distinguishes two
    employees who share a name.

    What is deliberately not here is the employee's email address. HR
    replies through this endpoint and the reply reaches the employee in
    the chat page (E4), so an address would be contact details published
    to the inbox for no use that the flow has.
    """

    model_config = ConfigDict(from_attributes=True)

    id: int
    full_name: str


class EscalationDetail(BaseModel):
    """An escalation as the HR Inbox and the employee's own list read it.

    The same shape for both readers, which is why `employee` is here even
    for an employee reading their own (it is themselves): one shape means
    a page never has to work out which of two it received.

    `hr_reply` and `resolved_at` arrive with this model, as
    `EscalationResponse` said they would. They are null while an
    escalation is open - which is a state, not an always-empty field -
    and they are filled together by the PATCH below, so a reply without a
    resolved time or the other way round is not a thing a reader has to
    handle.
    """

    model_config = ConfigDict(from_attributes=True)

    id: int
    chat_log_id: int | None
    question: str
    status: str
    hr_reply: str | None
    created_at: datetime
    resolved_at: datetime | None
    employee: EscalationAsker


class EscalationReply(BaseModel):
    """HR's reply, which is also what resolves the escalation.

    One field, and no `status`. "HR replies and marks the escalation
    resolved (E3)" is one act: a resolved escalation with an empty reply
    is indistinguishable, to the employee waiting in the chat page, from
    one still waiting - so this endpoint cannot produce one.
    """

    hr_reply: str = Field(
        # No `min_length=1` beside this, for the reason AskRequest gives
        # at length: the validator below already refuses an empty string,
        # and the redundant guard is what hides the loss of the one that
        # catches a reply of three spaces.
        #
        # `max_length`, though, because without one this field was
        # unbounded: a 2 MB reply was accepted and stored whole, measured
        # on 7 December 2026. The number is the longest reply the HR Inbox
        # should let anybody write, not a database limit - `hr_reply` is a
        # `Text` column and has none. Ten thousand characters is around
        # fifteen hundred words, far more than any reply to one question
        # needs, and five times what an employee may write in a question
        # (`MAX_QUESTION_CHARACTERS`, 2000). It is declared here rather
        # than only on the textarea so the server does not depend on the
        # page to enforce it.
        max_length=MAX_HR_REPLY_CHARACTERS,
        description="What HR wants the employee to read. Resolves the escalation.",
    )

    @field_validator("hr_reply")
    @classmethod
    def _must_say_something(cls, value: str) -> str:
        """`min_length` counts characters, and a space is a character."""
        if not value.strip():
            raise ValueError("The reply cannot be blank.")
        return value


def _detail(row: AskedEscalation) -> EscalationDetail:
    """One row of the list, built from the escalation and its asker."""
    return EscalationDetail(
        id=row.escalation.id,
        chat_log_id=row.escalation.chat_log_id,
        question=row.escalation.question,
        status=row.escalation.status,
        hr_reply=row.escalation.hr_reply,
        created_at=row.escalation.created_at,
        resolved_at=row.escalation.resolved_at,
        employee=EscalationAsker(id=row.asked_by.id, full_name=row.asked_by.full_name),
    )


@router.post(
    "",
    response_model=EscalationResponse,
    status_code=status.HTTP_201_CREATED,
    summary="Send a question that got a fallback answer to HR",
    responses={
        status.HTTP_404_NOT_FOUND: {"description": "No such answer, or it is not yours."},
        status.HTTP_409_CONFLICT: {"description": "That question was answered."},
    },
)
def send_to_hr(
    body: EscalationRequest,
    session: Annotated[Session, Depends(get_session)],
    claims: Annotated[TokenClaims, Depends(current_claims)],
) -> Escalation:
    """Save a fallback question as an open escalation (E1, E2)."""
    # The token says who this is; the table says whether they still exist.
    # A token outlives the account it names (TD-19), and `escalations` has
    # a foreign key to `users` that would fail far less legibly than this.
    asker = session.get(User, claims.user_id)
    if asker is None:
        logger.warning("token for user %s names an account that is gone", claims.user_id)
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="This account no longer exists.",
            headers={"WWW-Authenticate": "Bearer"},
        )

    try:
        escalation = open_escalation(session, user_id=asker.id, chat_log_id=body.chat_log_id)
        session.commit()
    except NoSuchAnswer as missing:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=str(missing)) from missing
    except NotAFallback as answered:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT, detail=str(answered)
        ) from answered
    except SQLAlchemyError:
        session.rollback()
        logger.exception("could not save the escalation for user %s", asker.id)
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail="The question could not be sent to HR. Please try again.",
        ) from None

    return escalation


@router.get(
    "",
    response_model=list[EscalationDetail],
    summary="The questions sent to HR: all of them for HR, your own as an employee",
    responses={
        status.HTTP_401_UNAUTHORIZED: {"description": "No token, or the account is gone."},
    },
)
def list_escalations(
    session: Annotated[Session, Depends(get_session)],
    claims: Annotated[TokenClaims, Depends(current_claims)],
) -> list[EscalationDetail]:
    """List escalations for whoever is asking (E3 for HR, E4's half for an employee).

    A bare array rather than an object wrapping one. The contracts
    describe the endpoint as the questions sent to HR and name no count,
    no page and no cursor, so there is nothing else for an envelope to
    carry and inventing one would be inventing a field.
    """
    # The token says who this is; the table says whether they still exist
    # - and, here, what role they hold now rather than at login. See the
    # module docstring: the row set follows the table.
    reader = session.get(User, claims.user_id)
    if reader is None:
        logger.warning("token for user %s names an account that is gone", claims.user_id)
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="This account no longer exists.",
            headers={"WWW-Authenticate": "Bearer"},
        )

    rows = inbox(session) if reader.role == HR else escalations_of(session, reader.id)

    logger.info("listed %d escalation(s) for user %s (%s)", len(rows), reader.id, reader.role)
    return [_detail(row) for row in rows]


@router.patch(
    # `{id}` because that is the path the Interface Contracts name and the
    # path Auth Check's role table is keyed on; the route template is what
    # it matches, so `{escalation_id}` here would be an endpoint with no
    # access rule, which it refuses outright.
    "/{id}",
    response_model=EscalationDetail,
    summary="Reply to an escalation and mark it resolved (HR only)",
    responses={
        status.HTTP_401_UNAUTHORIZED: {"description": "No token, or the account is gone."},
        status.HTTP_403_FORBIDDEN: {"description": "Only an HR administrator may reply."},
        status.HTTP_404_NOT_FOUND: {"description": "No such escalation."},
        status.HTTP_409_CONFLICT: {"description": "It has been answered already."},
        status.HTTP_422_UNPROCESSABLE_CONTENT: {"description": "The reply was blank."},
    },
)
def reply_to_escalation(
    body: EscalationReply,
    session: Annotated[Session, Depends(get_session)],
    claims: Annotated[TokenClaims, Depends(current_claims)],
    escalation_id: Annotated[
        int,
        Path(alias="id", gt=0, le=MAX_ROW_ID, description="The escalation being answered."),
    ],
) -> EscalationDetail:
    """Answer one escalation and close it (E3).

    HR only, which Auth Check enforces from its own table before this
    runs - there is no role check here, because a second one would be a
    second authorisation mechanism and the two would eventually disagree.
    """
    # The token says who this is; the table says whether they still exist.
    # A token outlives the account it names (TD-19), and `resolved_by_id`
    # has a foreign key to `users` that would fail far less legibly.
    resolver = session.get(User, claims.user_id)
    if resolver is None:
        logger.warning("token for user %s names an account that is gone", claims.user_id)
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="This account no longer exists.",
            headers={"WWW-Authenticate": "Bearer"},
        )

    try:
        answered = resolve_escalation(
            session,
            escalation_id=escalation_id,
            # Stripped, like a question is: trailing whitespace from a
            # textarea is not part of what HR wrote.
            hr_reply=body.hr_reply.strip(),
            resolved_by_id=resolver.id,
        )
        session.commit()
    except NoSuchEscalation as missing:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=str(missing)) from missing
    except AlreadyAnswered as done:
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail=str(done)) from done
    except SQLAlchemyError:
        session.rollback()
        logger.exception("could not save the reply to escalation %s", escalation_id)
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail="The reply could not be saved. Please try again.",
        ) from None

    return _detail(answered)
