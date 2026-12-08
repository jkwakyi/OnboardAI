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
the same moment if it did not.

GET and DELETE are ON-16, and they are the other half of the same promise.
Until they existed an HR administrator could add to the knowledge base and
never see what was in it or take anything out of it, so a document uploaded
by mistake stayed answerable for good.

Deleting removes a document from both stores
--------------------------------------------
"Removes one document" is two removals, because a document lives in two
places: its row and sections in the Main Database, and its section vectors
in the Vector Database. The vectors are the half retrieval actually
searches, so a row deleted on its own would leave the withdrawn policy
still being found - and then, with no section row to read the text from,
cited as nothing at all. `delete_document` below therefore goes to the
Vector Database first and refuses the whole request if that fails; the
reasoning for that order is on the function.
"""

from __future__ import annotations

import logging
from datetime import datetime
from pathlib import Path
from typing import Annotated

from fastapi import APIRouter, Depends, File, HTTPException, Request, UploadFile, status
from fastapi import Path as PathParam
from pydantic import BaseModel, ConfigDict
from sqlalchemy import func, select
from sqlalchemy.exc import SQLAlchemyError
from sqlalchemy.orm import Session

from app.api.auth_check import MAX_ROW_ID, current_claims
from app.config import get_settings
from app.db.models import Document, Section, User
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


class DocumentListItem(DocumentResponse):
    """A document as `GET /api/documents` lists it.

    Everything `DocumentResponse` carries, plus how many sections the
    document was split into.

    Why `section_count` and not a status
    ------------------------------------
    The Admin Upload Page shows a status beside each document, and the
    honest thing to put there is whether the document is findable at all.
    The contracts define no status field for a document - the endpoint is
    specified as "The uploaded documents" and the only document-shaped
    data contract is "A PDF or TXT file uploaded by the HR administrator"
    - so inventing a vocabulary of processing states the backend never
    reports would be inventing a field, which the working agreement for
    this repository rules out.

    A section count is not that. Sections are a data contract of their
    own ("A piece of a document's extracted text") and the Main Database
    already holds them; this is a count of rows that exist, which the page
    can turn into the one distinction it can honestly draw: a document
    with sections can be retrieved, a document with none cannot.

    It should always be positive, because POST discards an upload whose
    text could not be split (U3) or embedded (U4) before it answers. Zero
    means the two halves have drifted apart - which is what TD-28 says can
    happen - and that is exactly the case worth being able to see on the
    page rather than in a log nobody is reading.

    Subclassed rather than added to `DocumentResponse` so POST's response
    keeps the shape it has had since ON-39. The upload has just counted its
    own sections and says so in the log; a field that only the list needs
    belongs only on the list.
    """

    section_count: int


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
    files: Annotated[
        list[UploadFile], File(alias="file", description="The PDF or TXT document to upload.")
    ],
) -> Document:
    """Save an uploaded document's original file and record it (U1, U2).

    One file per request. Declared as a list only so a body carrying two
    can be refused: taken as a single `UploadFile`, Starlette hands over
    the *last* part and the endpoint answered 201 naming it, so somebody
    who selected two documents was told one upload succeeded and never
    learned the other had been discarded. Measured on 7 December 2026 with
    two text parts both named `file`.

    The Admin Upload Page sends one part per request and the file input
    does not accept a multiple selection, so nothing this project ships
    reaches the refusal - it is here for the caller that is not the page.
    """
    settings = get_settings()

    if len(files) != 1:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail=(
                f"Send one document per request. This request carried {len(files)}. "
                "Upload them one at a time."
            ),
        )
    file = files[0]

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


@router.get(
    "",
    response_model=list[DocumentListItem],
    summary="The uploaded documents",
    responses={
        status.HTTP_401_UNAUTHORIZED: {"description": "No token, or the account is gone."},
        status.HTTP_403_FORBIDDEN: {"description": "Only an HR administrator may list them."},
    },
)
def list_documents(
    session: Annotated[Session, Depends(get_session)],
    claims: Annotated[TokenClaims, Depends(current_claims)],
) -> list[DocumentListItem]:
    """Every uploaded document, newest first.

    A bare array rather than an object wrapping one, for the reason the
    Escalations API gives: the contracts describe this endpoint as "The
    uploaded documents" and name no count, no page and no cursor, so an
    envelope would have nothing to carry and inventing one would be
    inventing a field.

    **Newest first**, because the thing an HR administrator does
    immediately before reading this list is upload something, and the
    document they just added is the one they are looking for. `id`
    descending is the tie-break rather than decoration: `uploaded_at`
    defaults to the database's own clock, and SQLite - which the test
    suite runs on - gives `CURRENT_TIMESTAMP` only to the second, so two
    uploads inside the same second would otherwise come back in whatever
    order the planner felt like and the newest would not reliably be at
    the top.

    **Not filtered by uploader.** The knowledge base is one shared thing:
    an HR administrator deleting a document their colleague uploaded is
    the point of the page, not an accident, and a list that showed only
    your own would hide half of what employees are being answered from.
    """
    # The token says who this is; the table says whether they still
    # exist. See `upload_document` for why that is worth asking (TD-19).
    reader = session.get(User, claims.user_id)
    if reader is None:
        logger.warning("token for user %s names an account that is gone", claims.user_id)
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="This account no longer exists.",
            headers={"WWW-Authenticate": "Bearer"},
        )

    # One query, not one per document: an outer join so a document with no
    # sections at all is still listed - that is the state the page most
    # needs to be able to show (see `DocumentListItem`), and an inner join
    # would silently drop exactly those rows.
    rows = session.execute(
        select(Document, func.count(Section.id))
        .outerjoin(Section, Section.document_id == Document.id)
        .group_by(Document.id)
        .order_by(Document.uploaded_at.desc(), Document.id.desc())
    ).all()

    logger.info("listed %d document(s) for user %s", len(rows), reader.id)
    return [
        DocumentListItem(
            id=document.id,
            filename=document.filename,
            content_type=document.content_type,
            size_bytes=document.size_bytes,
            uploaded_at=document.uploaded_at,
            section_count=section_count,
        )
        for document, section_count in rows
    ]


@router.delete(
    # `{id}`, because that is the path the Interface Contracts name and the
    # path Auth Check's role table is keyed on. The route template is what
    # it matches, so `{document_id}` here would be an endpoint with no
    # access rule - which Auth Check refuses outright, fail-closed.
    "/{id}",
    status_code=status.HTTP_204_NO_CONTENT,
    summary="Remove one document",
    responses={
        status.HTTP_401_UNAUTHORIZED: {"description": "No token, or the account is gone."},
        status.HTTP_403_FORBIDDEN: {"description": "Only an HR administrator may remove one."},
        status.HTTP_404_NOT_FOUND: {"description": "No such document; it may already be gone."},
    },
)
def delete_document(
    session: Annotated[Session, Depends(get_session)],
    claims: Annotated[TokenClaims, Depends(current_claims)],
    document_id: Annotated[
        int,
        # `PathParam` because `pathlib.Path` holds the plain name in this
        # module, and a filesystem path is the other thing this file is
        # full of - the two being one word apart is how they get confused.
        PathParam(alias="id", gt=0, le=MAX_ROW_ID, description="The document to remove."),
    ],
) -> None:
    """Remove a document from both stores, or change nothing.

    The order is the whole of this function's design.

    **The vectors go first.** If the row were deleted first and the Vector
    Database were then unreachable, the vectors would be stranded for
    good: nothing lists them, nothing can retry them, and retrieval goes
    on ranking them into its top 5 - where each one costs a slot and is
    then dropped for having no section row behind it (the Retrieval
    Service logs exactly this). Done this way round, a Vector Database
    that is down costs a refused request and a document that is still
    listed, which an HR administrator can press Delete on again.

    **It is still two stores and one of them has no transaction** (TD-28).
    A failure between the two leaves a document whose vectors are gone and
    whose row is not: listed, but no longer answering questions. That is
    the better half of the two to be left holding, and pressing Delete
    again finishes the job, because removing vectors that are already gone
    is a no-op. It is not atomicity, and this docstring is not claiming it.

    **404 for a document that is not there**, rather than a cheerful 204.
    An HR administrator pressing Delete on a row somebody else removed a
    minute ago has a stale list, and the page can only say so and reload
    if the server tells it. A 204 would report a removal that this request
    did not perform.
    """
    # The token says who this is; the table says whether they still
    # exist. See `upload_document` for why that is worth asking (TD-19).
    remover = session.get(User, claims.user_id)
    if remover is None:
        logger.warning("token for user %s names an account that is gone", claims.user_id)
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="This account no longer exists.",
            headers={"WWW-Authenticate": "Bearer"},
        )

    document = session.get(Document, document_id)
    if document is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=(
                f"There is no document {document_id}. It may already have been removed - "
                "reload the list to see what is there now."
            ),
        )

    # Read now, while the row is still readable: it is gone by the time
    # there is anything to log about it, and `stored_path` is the only
    # record of where the original file is.
    filename = document.filename
    stored_path = Path(document.stored_path)
    section_count = (
        session.scalar(select(func.count(Section.id)).where(Section.document_id == document_id))
        or 0
    )

    try:
        forget_document(document_id)
    except Exception:
        logger.exception(
            "could not remove the vectors for document %s; nothing was deleted", document_id
        )
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail="The document could not be removed from the search index. Please try again.",
        ) from None

    try:
        # The sections go with it: `Section.document_id` is `ON DELETE
        # CASCADE` and the relationship is `passive_deletes`, so the
        # database removes them. Retrieval must not be able to cite text
        # an HR administrator has withdrawn.
        session.delete(document)
        session.commit()
    except SQLAlchemyError:
        session.rollback()
        logger.exception("could not remove the record for document %s", document_id)
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail="The document could not be removed. Please try again.",
        ) from None

    # Last, and best effort: the row is what decides whether a document
    # exists, so a file left behind is a tidiness problem rather than a
    # failed request. `delete_stored_file` logs it and does not raise.
    delete_stored_file(stored_path)

    logger.info(
        "user %s removed document %s (%s, %d sections)",
        remover.id,
        document_id,
        filename,
        section_count,
    )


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
