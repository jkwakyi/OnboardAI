"""The Escalation Service (ON-20 and ON-21, E1 to E3).

The contracts give it one line — "Called by the Escalations API; saves
the question as an open escalation in the Main Database (E2)" — and the
flow around it: "When an employee gets a fallback answer, they can click
Send to HR. The question is saved as an open escalation (E1, E2), the HR
administrator sees it in the HR Inbox, replies and marks it resolved
(E3), and the employee sees HR's reply in the chat page (E4)."

Four operations, in that flow's order: `open_escalation` is E2,
`inbox` and `escalations_of` are the two halves of E3 and E4's reading,
and `resolve_escalation` is E3's writing.

The question is not taken from the request
------------------------------------------
It is read out of the chat log the escalation points at. The caller
names which answer they are escalating; the server decides what was
asked. Those are the same thing when the page behaves, and they stop
being the same thing the moment anybody sends their own JSON — at which
point HR's inbox fills with questions nobody asked, each one looking
exactly like a real one, and the chat log it links to says something
else entirely.

Only a fallback can be escalated
--------------------------------
"Sends a question that got a fallback answer to HR". An answered
question has an answer already; escalating it would put a solved
question in front of HR with no indication that it was solved. The Chat
Page only draws the button on a fallback, but a button that is absent is
not a rule — this is.

Asking twice is not two escalations
-----------------------------------
A double click, a retried request, an impatient second press: all of
them arrive as a second POST for the same chat log. Rather than two rows
in HR's inbox saying the same thing, the existing open escalation comes
back. See TD-35 for what that does and does not guarantee.

A reply is the end of it
------------------------
"HR replies and marks the escalation resolved" is one act, not two: a
resolved escalation with nothing in it looks, to the employee waiting on
E4, exactly like one still waiting - and HR has no way to tell that it
was answered either. So `resolve_escalation` writes the reply and the
status together, and refuses an escalation that already has both.

Re-opening is not a state this service has. The employee's way back is
the way they came: the same question falls back again, "Send to HR"
opens a *new* escalation (`open_escalation` only reuses an *open* one),
and HR's first reply stays where the employee read it rather than being
quietly rewritten underneath them.
"""

from __future__ import annotations

import logging
from dataclasses import dataclass
from datetime import UTC, datetime

from sqlalchemy import case, select
from sqlalchemy.orm import Session

from app.db.models import ChatLog, Escalation, User

logger = logging.getLogger(__name__)


class EscalationRefused(Exception):
    """The escalation cannot be created, and why in words for the employee."""


class NoSuchAnswer(EscalationRefused):
    """No chat log with that id belongs to this person.

    One error for "it does not exist" and "it is not yours" on purpose.
    Telling the difference apart is telling somebody which ids are real.
    """


class NotAFallback(EscalationRefused):
    """The answer being escalated is an answer."""


class NoSuchEscalation(EscalationRefused):
    """No escalation has that id.

    Unlike `NoSuchAnswer` this does not also mean "it is not yours": only
    an HR administrator can reach the endpoint that raises it, and every
    escalation in the table is one that was sent to HR.
    """


class AlreadyAnswered(EscalationRefused):
    """It has been replied to, and a reply is not rewritten."""


def open_escalation(session: Session, user_id: int, chat_log_id: int) -> Escalation:
    """Save the question behind `chat_log_id` as an open escalation (E2).

    Flushes rather than commits: the caller is mid-request and is the
    only thing that knows whether the whole of it succeeded.
    """
    chat_log = session.get(ChatLog, chat_log_id)

    # Auth Check guards routes, not rows (TD-21), so whether this answer
    # belongs to the person asking is this layer's question. Without it an
    # employee could escalate a colleague's conversation - and would see
    # HR's reply to it, since E4 shows a reply against the chat it
    # belongs to.
    if chat_log is None or chat_log.user_id != user_id:
        logger.info("user %s tried to escalate chat log %s", user_id, chat_log_id)
        raise NoSuchAnswer("That answer could not be found.")

    if not chat_log.fallback:
        raise NotAFallback("That question was answered, so there is nothing to send to HR.")

    existing = session.scalars(
        select(Escalation).where(
            Escalation.chat_log_id == chat_log_id,
            Escalation.user_id == user_id,
            Escalation.status == "open",
        )
    ).first()
    if existing is not None:
        logger.info("chat log %s is already with HR as escalation %s", chat_log_id, existing.id)
        return existing

    escalation = Escalation(
        user_id=user_id,
        chat_log_id=chat_log_id,
        # The question as it was asked, not as the caller describes it.
        question=chat_log.question,
        status="open",
    )
    session.add(escalation)
    session.flush()

    logger.info(
        "escalation %s opened by user %s for chat log %s", escalation.id, user_id, chat_log_id
    )
    return escalation


@dataclass(frozen=True)
class AskedEscalation:
    """An escalation and the employee who asked it.

    They travel together because HR cannot do the job with the question
    alone: "Is my probation over?" is unanswerable without knowing whose
    probation. `Escalation` carries `user_id` and no relationship to
    `users` (ON-11), so the two are joined here, once, rather than a
    lookup per row at the caller - which is how a list of twenty
    escalations becomes twenty-one queries.
    """

    escalation: Escalation
    asked_by: User


# Open ones first. The inbox is a queue of people waiting for an answer;
# a resolved escalation is a record, and a record above a question nobody
# has answered yet is the wrong way round.
#
# A CASE rather than ordering by the status column itself, which would
# work today only because "open" happens to sort before "resolved" in the
# alphabet - and would silently invert if a third status were ever added.
_OPEN_FIRST = case((Escalation.status == "open", 0), else_=1)

# Oldest first within each group: the person who has waited longest is
# the next one to answer. `id` breaks ties because `created_at` is the
# database's own clock and SQLite's resolves to the second, so rows
# written in the same moment would otherwise come back in any order.
_QUEUE_ORDER = (_OPEN_FIRST, Escalation.created_at, Escalation.id)


def _asked_escalations(session: Session, *conditions) -> list[AskedEscalation]:
    """Escalations matching `conditions`, each with the employee who asked."""
    statement = (
        select(Escalation, User)
        # An inner join: an escalation whose employee is gone would be a
        # question with nobody to answer. The foreign key is RESTRICT, so
        # there is no such row - and if one ever appeared, leaving it out
        # of the inbox is better than an inbox that cannot be read.
        .join(User, User.id == Escalation.user_id)
        .where(*conditions)
        .order_by(*_QUEUE_ORDER)
    )
    return [
        AskedEscalation(escalation=escalation, asked_by=asked_by)
        for escalation, asked_by in session.execute(statement).all()
    ]


def inbox(session: Session) -> list[AskedEscalation]:
    """Every question employees have sent to HR (E3).

    All of them, resolved ones included: an inbox that hid what was
    already answered would give an HR administrator no way to see their
    own reply, and no way to tell a question they have dealt with from
    one that never arrived.
    """
    return _asked_escalations(session)


def escalations_of(session: Session, user_id: int) -> list[AskedEscalation]:
    """One person's own escalations, and nobody else's (E4).

    The `where` clause is the whole of that promise. Auth Check guards
    routes, not rows (TD-21), and `GET /api/escalations` is open to both
    roles - so an employee reading a colleague's question would be this
    line, missing.
    """
    return _asked_escalations(session, Escalation.user_id == user_id)


def resolve_escalation(
    session: Session, *, escalation_id: int, hr_reply: str, resolved_by_id: int
) -> AskedEscalation:
    """Save HR's reply and mark the escalation resolved (E3).

    Flushes rather than commits, like `open_escalation`: the caller is
    mid-request and is the only thing that knows whether the whole of it
    succeeded.

    `hr_reply` is expected to carry something an employee can read; the
    endpoint refuses a blank one before it gets here, so there is no
    second check for it in this function. One guard for one rule - two
    means deleting the one that matters leaves every test passing.
    """
    found = _asked_escalations(session, Escalation.id == escalation_id)
    if not found:
        logger.info("escalation %s was asked for and does not exist", escalation_id)
        raise NoSuchEscalation("That escalation could not be found.")

    row = found[0]
    escalation = row.escalation

    if escalation.status != "open":
        # Two administrators in the inbox at once, or one pressing twice.
        # The first reply is the one the employee has already read (E4),
        # so the second must not overwrite it silently.
        logger.info("escalation %s was already resolved", escalation.id)
        raise AlreadyAnswered(
            "That question has already been answered, and a reply cannot be changed."
        )

    escalation.hr_reply = hr_reply
    escalation.status = "resolved"
    escalation.resolved_by_id = resolved_by_id
    escalation.resolved_at = datetime.now(UTC)
    session.flush()

    logger.info("escalation %s resolved by user %s", escalation.id, resolved_by_id)
    return row


__all__ = [
    "AlreadyAnswered",
    "AskedEscalation",
    "EscalationRefused",
    "NoSuchAnswer",
    "NoSuchEscalation",
    "NotAFallback",
    "escalations_of",
    "inbox",
    "open_escalation",
    "resolve_escalation",
]
