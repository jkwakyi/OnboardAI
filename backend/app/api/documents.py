"""Documents API.

Contract: POST /api/documents, GET /api/documents,
DELETE /api/documents/{id} - all three "Admin Upload Page (HR
administrator)", which Auth Check (ON-14) enforces from its own table
before any of this runs.

POST is the whole of U1 to U4 now: the original file is saved (ON-39, U2),
the text is extracted and split into sections (ON-40, U3), and the sections
are embedded and stored in the Vector Database (ON-41, U4). All four happen
before the response, because the contracts draw them as one flow and
because an HR administrator who is told the upload worked should be told at
the same moment if it did not. GET and DELETE are ON-43.
"""

from __future__ import annotations

import logging
from datetime import datetime
from pathlib import Path
from typing import Annotated

from fastapi import APIRouter, Depends, File, HTTPException, Request, UploadFile, status
from pydantic import BaseModel, ConfigDict
from sqlalchemy import select
from sqlalchemy.exc import SQLAlchemyError
from sqlalchemy.orm import Session

from app.api.auth_check import current_claims
from app.config import get_settings
from app.db.models import Document, User
from app.db.session import get_session
from app.services.auth import TokenClaims
from app.services.documents import (
    DocumentTooLarge,
    StoredFile,
    UnreadableDocument,
    UnsupportedDocument,
    UnusableDocument,
    UploadRefused,
    delete_stored_file,
    index_document,
    save_upload,
)
from app.services.embedding import embed_document_sections, forget_document, get_provider
from app.services.embedding.hosted import retrying_for_upload

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/documents", tags=["documents"])

# Which refusal is which status code. The wording belongs to the service -
# it is what an HR administrator reads - and the code belongs here, because
# a status code is part of the HTTP contract rather than part of a message.
REFUSAL_STATUS: dict[type[UploadRefused], int] = {
    DocumentTooLarge: status.HTTP_413_CONTENT_TOO_LARGE,
    UnusableDocument: status.HTTP_400_BAD_REQUEST,
    UnsupportedDocument: status.HTTP_415_UNSUPPORTED_MEDIA_TYPE,
    # A valid PDF with no text in it. The request was well formed and
    # the file is what it says it is; there is simply nothing in it to
    # answer questions from, which is what 422 is for.
    UnreadableDocument: status.HTTP_422_UNPROCESSABLE_CONTENT,
}


class DocumentResponse(BaseModel):
    """An uploaded document, as the Admin Upload Page lists it.

    Built from the columns ON-11 defined, minus `stored_path`: where a file
    sits on the server's disk is the server's business, and a path in a
    response is a path somebody will eventually try to request.
    """

    model_config = ConfigDict(from_attributes=True)

    id: int
    filename: str
    content_type: str
    size_bytes: int
    uploaded_at: datetime


@router.post(
    "",
    response_model=DocumentResponse,
    status_code=status.HTTP_201_CREATED,
    summary="Upload a PDF or TXT document",
    responses={
        status.HTTP_400_BAD_REQUEST: {"description": "The file was empty or unnamed."},
        status.HTTP_409_CONFLICT: {"description": "That document is already uploaded."},
        status.HTTP_413_CONTENT_TOO_LARGE: {"description": "The file is too large."},
        status.HTTP_415_UNSUPPORTED_MEDIA_TYPE: {"description": "Only PDF and TXT."},
        status.HTTP_422_UNPROCESSABLE_CONTENT: {
            "description": "No readable text, for example a scanned PDF."
        },
    },
)
def upload_document(
    request: Request,
    session: Annotated[Session, Depends(get_session)],
    claims: Annotated[TokenClaims, Depends(current_claims)],
    file: Annotated[UploadFile, File(description="The PDF or TXT document to upload.")],
) -> Document:
    """Save an uploaded document's original file and record it (U1, U2)."""
    settings = get_settings()

    # The token says who this is; the table says whether they still exist.
    # A token outlives the account it names (TD-19), and the documents row
    # has a foreign key that would fail far less legibly than this.
    uploader = session.get(User, claims.user_id)
    if uploader is None:
        logger.warning("token for user %s names an account that is gone", claims.user_id)
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="This account no longer exists.",
            headers={"WWW-Authenticate": "Bearer"},
        )

    try:
        stored = save_upload(
            file.file,
            filename=file.filename,
            declared_content_type=file.content_type,
            directory=settings.storage_path,
            max_bytes=settings.max_upload_bytes,
        )
    except UploadRefused as refused:
        code = REFUSAL_STATUS.get(type(refused), status.HTTP_400_BAD_REQUEST)
        raise HTTPException(status_code=code, detail=str(refused)) from refused

    _refuse_a_duplicate(session, stored)

    document = Document(
        filename=stored.filename,
        content_type=stored.content_type,
        stored_path=str(stored.path),
        size_bytes=stored.size_bytes,
        uploaded_by_id=uploader.id,
    )
    try:
        session.add(document)
        session.commit()
    except SQLAlchemyError:
        # The file is already on disk. Without this the two halves disagree
        # and File Storage slowly fills with documents no row points at -
        # which ON-40 would never index and nobody would ever find.
        session.rollback()
        delete_stored_file(stored.path)
        logger.exception("could not record %s; its stored file was removed", stored.filename)
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail="The document could not be saved. Please try again.",
        ) from None

    # U3: the text is extracted, split into sections and saved. Done here
    # rather than in the background because the contracts show U1 to U4 as
    # one flow, and because an HR administrator who is told the upload
    # worked should be told at the same moment if it cannot be read.
    try:
        sections = index_document(session, document)
    except UploadRefused as refused:
        _discard(session, document, stored.path)
        code = REFUSAL_STATUS.get(type(refused), status.HTTP_400_BAD_REQUEST)
        raise HTTPException(status_code=code, detail=str(refused)) from refused
    except Exception:
        _discard(session, document, stored.path)
        logger.exception("could not index %s; the upload was discarded", stored.filename)
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail="The document could not be read. Please try again.",
        ) from None

    # U4: the sections are turned into vectors and stored in the Vector
    # Database, which is the step that makes the document findable at all.
    # Discarded on failure for the same reason as U3, and it is the same
    # reason twice: an HR administrator told the upload worked, holding a
    # document the assistant will never cite, has no way to find that out.
    #
    # The provider is chosen here, rather than left to default, only so
    # that this one call site can ask for the retrying version (ON-74): a
    # hiccup from the Embedding API part way through a long handbook then
    # costs a short pause rather than the whole upload, for as long as it
    # clears within the attempts the client allows a batch. An outage
    # that outlasts them still discards the upload, below.
    #
    # Asked for here and nowhere else because the same client embeds an
    # employee's question (step 2), and the LLM Gateway gives that flow
    # 20 seconds in total - a retry there would only make an employee
    # wait longer for the same HR fallback.
    try:
        embedded = embed_document_sections(
            sections, provider=retrying_for_upload(get_provider(settings))
        )
    except Exception:
        _discard(session, document, stored.path)
        logger.exception("could not embed %s; the upload was discarded", stored.filename)
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail="The document could not be prepared for search. Please try again.",
        ) from None

    logger.info(
        "user %s uploaded document %s (%s, %d bytes, %d sections, %d vectors)",
        uploader.id,
        document.id,
        document.content_type,
        document.size_bytes,
        len(sections),
        embedded,
    )
    return document


def _refuse_a_duplicate(session: Session, stored: StoredFile) -> None:
    """Refuse a document that is already uploaded (ON-74).

    Stored twice, it is not two documents: it is one document whose
    sections compete with their own copies for the top 5 the Retrieval
    Service returns, so a second copy crowds other documents out of the
    answer. The assistant gets *worse* the more carefully an HR
    administrator uploads, which is the opposite of what the page tells
    them, and nothing in the system would report it.

    Same name and same size is the test. Checked here and after
    `save_upload` rather than before it, because both halves of that test
    are the server's own facts: `save_upload` settles the stored filename
    (an uploader's `../../etc/passwd.pdf` becomes `passwd.pdf`) and
    counts the bytes as it writes them, while the only size available
    beforehand is the Content-Length header the client sets. The cost is
    one file written and immediately removed, which is the cheaper
    mistake: trusting the header would let the same document in twice by
    declaring a different length.

    409 rather than a new error shape: the Escalations API already
    answers 409 with a `detail` sentence when an action conflicts with
    what is already recorded, and this is the same kind of refusal.
    """
    duplicate = session.scalars(
        select(Document)
        .where(Document.filename == stored.filename)
        .where(Document.size_bytes == stored.size_bytes)
    ).first()
    if duplicate is None:
        return

    # The row that is already there is the one that keeps its file. This
    # upload's file is removed, or File Storage collects a copy that no
    # row points at - the same disagreement the insert path guards.
    delete_stored_file(stored.path)
    logger.info(
        "refused %s: already uploaded as document %s (%d bytes)",
        stored.filename,
        duplicate.id,
        stored.size_bytes,
    )
    raise HTTPException(
        status_code=status.HTTP_409_CONFLICT,
        detail=(
            f'"{stored.filename}" has already been uploaded, so it was not stored again. '
            "The copy that is already there has not been changed."
        ),
    )


def _discard(session: Session, document: Document, path: Path) -> None:
    """Undo a half-finished upload: no row, no file, no sections, no vectors.

    A document that was stored but never split is one retrieval can never
    find and the Admin Upload Page would still list - an HR administrator
    would see an approved document that cannot answer a single question.
    Better that the upload failed and they know it.
    """
    # Read before the rollback, which detaches the instance and would make
    # this a refresh against a row that is about to be deleted.
    document_id = document.id
    filename = document.filename

    session.rollback()
    try:
        session.delete(document)
        session.commit()
    except SQLAlchemyError:
        session.rollback()
        logger.exception("could not remove the record for %s", filename)
    delete_stored_file(path)

    # U4 writes outside the SQL transaction, so a failure part way through
    # can leave vectors behind for sections that no longer exist (TD-28).
    # Those are what retrieval searches, so they would be found and then
    # cited as nothing at all. A document that never reached U4 has none
    # and this is a no-op.
    if document_id is not None:
        try:
            forget_document(document_id)
        except Exception:
            # The upload is already being refused; the Vector Database
            # being unreachable as well must not replace that refusal with
            # a different one.
            logger.exception("could not remove the vectors for document %s", document_id)
