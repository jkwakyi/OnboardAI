"""Saving a chat and its rating to the Main Database (ON-47, ON-19).

The Logging Service. The contracts give it one line - "Saves chats and
feedback for manual review" - and have it "called by the Chat API for
feedback and by the QA Controller to save the chat (step 9)". Both halves
are here: `save_chat` is step 9, `save_feedback` is ON-19.

Feedback is not a training signal
---------------------------------
The contracts' own check table says it: "Feedback - logged for manual
review, not used for automatic retraining." Nothing in this module reads a
rating back, and nothing anywhere else may: a thumbs-down that quietly
moved the relevance threshold, reordered retrieval or changed the prompt
would make the assistant's answers depend on who had voted on them, with
no record of why it changed. The table is read by a person.

Why a saved chat matters more than an audit trail
-------------------------------------------------
Three things downstream need the row, not just the record of it:

* **Escalation.** "When an employee gets a fallback answer, they can
  click Send to HR", and `Escalation.chat_log_id` points at the answer
  they clicked on, so HR sees the reply against the right message (E4).
  No row, no escalation.
* **Feedback.** `Feedback.chat_log_id` is the answer being rated, one
  verdict per person per answer.
* **ON-24's measurement.** The fallback rate is counted off this table.
  A chat that was not written is a fallback that did not happen as far
  as any report is concerned, which flatters the number in the one
  direction nobody would notice.

What is stored, and what is not
-------------------------------
The question, the answer the employee actually saw, the citations the
Gateway accepted, and whether it was a fallback. Not the retrieved
sections, not the prompt, not the score: the Main Database already holds
every section, and a prompt is reconstructible from the sections and the
question. Storing a copy of the text per question would make this table
the largest in the system within a week of real use, for a copy that can
drift from the approved one.

The `reason` is not stored either, and that is a deliberate gap recorded
as TD-31. It is the one thing that distinguishes a below-threshold
refusal from a model that timed out, and ON-24 will want it.
"""

from __future__ import annotations

import logging
from typing import Any

from sqlalchemy import select
from sqlalchemy.orm import Session

from app.db.models import RATINGS, ChatLog, Feedback
from app.services.llm.gateway import Citation

logger = logging.getLogger(__name__)


class NoSuchAnswer(LookupError):
    """No chat log with that id belongs to this person.

    One error for "it does not exist" and "it is not yours" on purpose.
    Telling the difference apart is telling somebody which ids are real.

    The Escalation Service raises a class of the same name for the same
    reason, and the two are deliberately separate rather than shared: the
    contracts have components talk only through their own interfaces, and
    the Logging Service importing the Escalation Service's errors would be
    a dependency between two services that have nothing else to say to
    each other.
    """


class UnknownRating(ValueError):
    """A rating that is neither thumbs up nor thumbs down.

    The column refuses a third value too - `RATINGS` is a check
    constraint - but that refusal arrives as a database integrity error
    at flush time, which is a 500 rather than the 422 a bad field
    deserves. This is the same rule, stated where a caller can act on it.
    """


def citation_rows(citations: list[Citation]) -> list[dict[str, Any]]:
    """The citations as plain JSON, in the order the Gateway accepted them.

    Written out by hand rather than with `dataclasses.asdict`, so that a
    field added to `Citation` for some internal purpose does not silently
    start being written into every chat log and served to every browser.
    """
    return [
        {
            "section_id": citation.section_id,
            "heading": citation.heading,
            "document": citation.document,
        }
        for citation in citations
    ]


def save_chat(
    session: Session,
    user_id: int,
    question: str,
    answer: str,
    citations: list[Citation],
    fallback: bool,
) -> ChatLog:
    """Write one question and answer, and return the saved row.

    Flushes rather than commits. The caller owns the transaction: the
    endpoint that asked for this is in the middle of a request and is the
    only thing that knows whether the whole of it succeeded. Committing
    here would also mean the row's id came back from a transaction the
    caller could no longer roll back, which is the kind of thing that
    reads fine and leaves a chat log for a request that failed.
    """
    chat_log = ChatLog(
        user_id=user_id,
        question=question,
        answer=answer,
        citations=citation_rows(citations),
        fallback=fallback,
    )
    session.add(chat_log)
    session.flush()

    logger.info(
        "saved chat %s for user %s (fallback=%s, %d citation(s))",
        chat_log.id,
        user_id,
        fallback,
        len(citations),
    )
    return chat_log


def save_feedback(session: Session, user_id: int, chat_log_id: int, rating: str) -> Feedback:
    """Record one person's verdict on one answer, and return the saved row (ON-19).

    Flushes rather than commits, for the reason `save_chat` gives: the
    endpoint that asked for this owns the transaction.

    Sending a rating again changes it
    ---------------------------------
    `feedback` carries a unique constraint on `(chat_log_id, user_id)`
    named `one_rating_per_user`, whose comment reads "One verdict per
    person per answer; sending it again changes it." So a second rating
    updates the first rather than being refused or stored twice - an
    employee who pressed the wrong thumb and corrected it has one verdict
    on record, which is the number of opinions they have.

    Whose answer it is
    ------------------
    Auth Check guards routes, not rows (TD-21), so whether this answer
    belongs to the person rating it is this layer's question. Without it
    anybody could vote on a colleague's conversation, and the one person
    whose opinion of an answer is worth reading is the person who asked
    the question.

    Nothing here feeds back into the assistant
    ------------------------------------------
    The row is written and never read by the system - see the module
    docstring. If a future change wants a rating to influence retrieval,
    the prompt or the threshold, that is a change to what the contracts
    say this table is for, and it is not a refactor.
    """
    if rating not in RATINGS:
        raise UnknownRating(f"A rating is one of {', '.join(RATINGS)}.")

    chat_log = session.get(ChatLog, chat_log_id)
    if chat_log is None or chat_log.user_id != user_id:
        logger.info("user %s tried to rate chat log %s", user_id, chat_log_id)
        raise NoSuchAnswer("That answer could not be found.")

    existing = session.scalars(
        select(Feedback).where(
            Feedback.chat_log_id == chat_log_id,
            Feedback.user_id == user_id,
        )
    ).one_or_none()

    if existing is not None:
        # Assigned whether or not it differs. Skipping an unchanged write
        # would save nothing a caller can measure and would make "the same
        # thumb twice" a different path from "the other thumb", which is
        # one more path than this has behaviour for.
        existing.rating = rating
        session.flush()
        logger.info(
            "feedback %s on chat log %s by user %s is now %s",
            existing.id,
            chat_log_id,
            user_id,
            rating,
        )
        return existing

    feedback = Feedback(chat_log_id=chat_log_id, user_id=user_id, rating=rating)
    session.add(feedback)
    session.flush()

    logger.info(
        "saved feedback %s on chat log %s by user %s (%s)",
        feedback.id,
        chat_log_id,
        user_id,
        rating,
    )
    return feedback


__all__ = [
    "NoSuchAnswer",
    "UnknownRating",
    "citation_rows",
    "save_chat",
    "save_feedback",
]
