"""POST /api/documents (ON-39).

The endpoint through a real HTTP client, against a throwaway database and
a throwaway File Storage directory. The role rule itself belongs to Auth
Check and is tested in `test_auth_check.py`; what is checked here is that
this endpoint sits behind it, and that a file and its row either both
exist or neither does.
"""

import io
import json
import urllib.error

import pytest
from fastapi.testclient import TestClient
from pydantic import SecretStr
from sqlalchemy import select
from sqlalchemy.exc import OperationalError

from app.api import documents as documents_api
from app.api.auth_check import BEARER, MAX_ROW_ID
from app.config import REPO_ROOT, get_settings
from app.db.models import Document, Section, User
from app.db.session import get_session
from app.main import create_app
from app.services.auth import ensure_account, issue_token
from app.services.embedding.hosted import RETRY_PAUSES_SECONDS, HostedEmbeddingClient
from app.services.retrieval import TOP_K, retrieve

DOCUMENTS = "/api/documents"

# Real handbook documents rather than a stub PDF. Since ON-40 the endpoint
# reads what it stores, so a few bytes that merely begin "%PDF-" are no
# longer a document - they are a 422, correctly.
HANDBOOK = REPO_ROOT / "data" / "handbook"
PDF_BYTES = (HANDBOOK / "pdf" / "05-benefits-and-wellbeing.pdf").read_bytes()
TXT_BYTES = (HANDBOOK / "txt" / "05-benefits-and-wellbeing.txt").read_bytes()


@pytest.fixture
def storage(tmp_path, monkeypatch):
    directory = tmp_path / "documents"
    monkeypatch.setenv("FILE_STORAGE_DIR", str(directory))
    get_settings.cache_clear()
    yield directory
    get_settings.cache_clear()


@pytest.fixture
def accounts(auth_env, db_session):
    for email, name, role in (
        ("employee@onboardai.example", "Alex Rivera", "employee"),
        ("hr@onboardai.example", "Jordan Blake", "hr_administrator"),
    ):
        ensure_account(
            db_session, email=email, full_name=name, role=role, password="a development password"
        )
    return {user.role: user for user in db_session.scalars(select(User)).all()}


@pytest.fixture
def api(auth_env, db_session, storage, accounts, mock_embedding, collection):
    """The endpoint, with U4 pointed at a fake Vector Database.

    Since ON-41 the upload embeds its sections before answering, so without
    `mock_embedding` and `collection` every test here would try to reach
    the paid Embedding API and a running ChromaDB. Tests that care about
    the vectors take the `collection` fixture too and read it directly.
    """
    app = create_app()
    app.dependency_overrides[get_session] = lambda: db_session
    with TestClient(app) as client:
        yield client


def headers_for(accounts, role: str) -> dict[str, str]:
    user = accounts[role]
    token = issue_token(user.id, email=user.email, full_name=user.full_name, role=user.role)
    return {"Authorization": f"{BEARER} {token}"}


def upload(
    api,
    accounts,
    data: bytes,
    *,
    name="handbook.pdf",
    kind="application/pdf",
    role="hr_administrator",
):
    return api.post(
        DOCUMENTS,
        files={"file": (name, io.BytesIO(data), kind)},
        headers=headers_for(accounts, role),
    )


# --- the happy path ----------------------------------------------------


def test_an_hr_administrator_can_upload_a_pdf(api, accounts, db_session, storage):
    response = upload(api, accounts, PDF_BYTES)

    assert response.status_code == 201
    body = response.json()
    assert body["filename"] == "handbook.pdf"
    assert body["content_type"] == "pdf"
    assert body["size_bytes"] == len(PDF_BYTES)
    assert body["id"] > 0

    document = db_session.scalars(select(Document)).one()
    assert document.uploaded_by_id == accounts["hr_administrator"].id


def test_the_original_file_is_in_file_storage(api, accounts, db_session, storage):
    """U2: the original is kept, byte for byte."""
    upload(api, accounts, PDF_BYTES)

    document = db_session.scalars(select(Document)).one()
    from pathlib import Path

    assert Path(document.stored_path).read_bytes() == PDF_BYTES


def test_a_text_document_can_be_uploaded_too(api, accounts):
    response = upload(api, accounts, TXT_BYTES, name="policy.txt", kind="text/plain")

    assert response.status_code == 201
    assert response.json()["content_type"] == "txt"


def test_the_response_does_not_say_where_the_file_is_on_disk(api, accounts):
    """A path in a response is a path somebody will eventually request."""
    body = upload(api, accounts, PDF_BYTES).json()

    assert set(body) == {"id", "filename", "content_type", "size_bytes", "uploaded_at"}


def test_two_uploads_are_two_documents(api, accounts, db_session):
    # Two different documents. The same one twice is one document and a
    # 409 - see the duplicate section below.
    upload(api, accounts, PDF_BYTES, name="benefits.pdf")
    upload(api, accounts, TXT_BYTES, name="benefits.txt", kind="text/plain")

    assert len(db_session.scalars(select(Document)).all()) == 2


# --- who may upload ----------------------------------------------------


def test_an_employee_cannot_upload(api, accounts, db_session):
    response = upload(api, accounts, PDF_BYTES, role="employee")

    assert response.status_code == 403
    assert db_session.scalars(select(Document)).all() == []


def test_an_upload_with_no_token_is_refused(api):
    response = api.post(
        DOCUMENTS, files={"file": ("h.pdf", io.BytesIO(PDF_BYTES), "application/pdf")}
    )

    assert response.status_code == 401


def test_a_token_naming_an_account_that_is_gone_is_refused(api, accounts, db_session, storage):
    """A token outlives the account it names (TD-19). The foreign key would
    catch it too, far less legibly and after the file was written."""
    token = issue_token(
        9999, email="ghost@onboardai.example", full_name="Ghost", role="hr_administrator"
    )

    response = api.post(
        DOCUMENTS,
        files={"file": ("handbook.pdf", io.BytesIO(PDF_BYTES), "application/pdf")},
        headers={"Authorization": f"{BEARER} {token}"},
    )

    assert response.status_code == 401
    assert db_session.scalars(select(Document)).all() == []
    assert not storage.exists() or list(storage.glob("*")) == []


# --- refusals ----------------------------------------------------------


def test_a_file_that_is_not_a_pdf_or_txt_is_a_415(api, accounts, db_session):
    response = upload(api, accounts, b"\x89PNG\r\n\x1a\n", name="logo.png", kind="image/png")

    assert response.status_code == 415
    assert "PDF and TXT" in response.json()["detail"]
    assert db_session.scalars(select(Document)).all() == []


def test_a_file_pretending_to_be_a_pdf_is_a_415(api, accounts):
    response = upload(api, accounts, b"not a pdf at all", name="handbook.pdf")

    assert response.status_code == 415
    assert "does not contain one" in response.json()["detail"]


def test_an_empty_file_is_a_400(api, accounts):
    assert upload(api, accounts, b"", name="empty.txt", kind="text/plain").status_code == 400


def test_a_file_over_the_limit_is_a_413(api, accounts, monkeypatch, db_session):
    monkeypatch.setenv("MAX_UPLOAD_BYTES", "1024")
    get_settings.cache_clear()

    response = upload(api, accounts, b"x" * 4096, name="big.txt", kind="text/plain")

    assert response.status_code == 413
    assert db_session.scalars(select(Document)).all() == []


def test_a_request_with_no_file_at_all_is_a_422(api, accounts):
    response = api.post(DOCUMENTS, headers=headers_for(accounts, "hr_administrator"))

    assert response.status_code == 422


# --- the file and the row agree ----------------------------------------


def test_a_failed_insert_takes_the_stored_file_with_it(
    api, accounts, db_session, storage, monkeypatch
):
    """Otherwise File Storage fills with documents no row points at, which
    ON-40 would never index and nobody would ever find."""

    def refuse():
        raise OperationalError("INSERT", {}, Exception("no room at the inn"))

    monkeypatch.setattr(db_session, "commit", refuse)

    response = upload(api, accounts, PDF_BYTES)

    assert response.status_code == 500
    assert list(storage.glob("*")) == []


def test_a_refused_upload_leaves_file_storage_empty(api, accounts, storage):
    upload(api, accounts, b"\x89PNG\r\n\x1a\n", name="logo.png", kind="image/png")

    assert not storage.exists() or list(storage.glob("*")) == []


# --- the name -----------------------------------------------------------


def test_the_uploaded_name_is_kept_for_display_but_not_used_as_a_path(api, accounts, db_session):
    upload(api, accounts, PDF_BYTES, name="../../etc/passwd.pdf")

    document = db_session.scalars(select(Document)).one()
    assert document.filename == "passwd.pdf"
    assert ".." not in document.stored_path


# --- the text is extracted and split (ON-40, U3) -----------------------


def test_an_uploaded_document_is_split_into_sections(api, accounts, db_session):
    """U3. Until this, an upload was a file nothing could ever cite."""
    upload(api, accounts, TXT_BYTES, name="benefits.txt", kind="text/plain")

    document = db_session.scalars(select(Document)).one()
    sections = db_session.scalars(
        select(Section).where(Section.document_id == document.id).order_by(Section.position)
    ).all()

    assert len(sections) > 1
    assert [section.position for section in sections] == list(range(len(sections)))
    assert any(section.heading and section.heading.startswith("5.") for section in sections)
    assert all(section.text.strip() for section in sections)


def test_a_pdf_is_split_too(api, accounts, db_session):
    upload(api, accounts, PDF_BYTES, name="benefits.pdf")

    document = db_session.scalars(select(Document)).one()
    sections = db_session.scalars(select(Section)).all()

    assert sections
    assert all(section.document_id == document.id for section in sections)


def test_a_pdf_with_no_readable_text_is_a_422(api, accounts, db_session, storage, tmp_path):
    """A scan. The upload fails rather than succeeding uselessly: an HR
    administrator should not be told a document is approved when nothing
    can be read from it."""
    from reportlab.pdfgen import canvas

    path = tmp_path / "scan.pdf"
    page = canvas.Canvas(str(path))
    page.rect(100, 100, 200, 200, fill=0)
    page.save()

    response = upload(api, accounts, path.read_bytes(), name="scan.pdf")

    assert response.status_code == 422
    assert "text recognition" in response.json()["detail"]


def test_a_document_that_cannot_be_read_leaves_nothing_behind(
    api, accounts, db_session, storage, tmp_path
):
    """No row, no file, no sections. A document that was stored but never
    split is one retrieval can never find and the Admin Upload Page would
    still list."""
    from reportlab.pdfgen import canvas

    path = tmp_path / "scan.pdf"
    page = canvas.Canvas(str(path))
    page.rect(100, 100, 200, 200, fill=0)
    page.save()

    upload(api, accounts, path.read_bytes(), name="scan.pdf")

    assert db_session.scalars(select(Document)).all() == []
    assert db_session.scalars(select(Section)).all() == []
    assert not storage.exists() or list(storage.glob("*")) == []


def test_a_failed_split_leaves_nothing_behind(api, accounts, db_session, storage, monkeypatch):
    """Not only the refusals: an unexpected error in indexing must undo the
    upload too, or the two halves disagree."""

    def explode(*args, **kwargs):
        raise RuntimeError("the splitter fell over")

    monkeypatch.setattr("app.api.documents.index_document", explode)

    response = upload(api, accounts, PDF_BYTES)

    assert response.status_code == 500
    assert db_session.scalars(select(Document)).all() == []
    assert list(storage.glob("*")) == []


def test_every_kind_of_refusal_has_a_status_code():
    """A fifth refusal added without a row here would become a 400 by
    default, which is the wrong answer for most of the things it could be."""
    from app.api.documents import REFUSAL_STATUS
    from app.services.documents import UploadRefused

    kinds = set()
    pending = [UploadRefused]
    while pending:
        for subclass in pending.pop().__subclasses__():
            kinds.add(subclass)
            pending.append(subclass)

    assert kinds == set(REFUSAL_STATUS)


def test_a_document_of_nothing_but_separators_is_a_422(api, accounts, db_session, storage):
    """The reachable path into "no sections": a TXT file that is not empty
    as bytes but holds no text once the rule lines are dropped."""
    response = upload(api, accounts, b"-----\n=====\n-----\n", name="rules.txt", kind="text/plain")

    assert response.status_code == 422
    assert db_session.scalars(select(Document)).all() == []
    assert db_session.scalars(select(Section)).all() == []
    assert not storage.exists() or list(storage.glob("*")) == []


# --- the sections are embedded and stored (ON-41, U4) ------------------


def test_an_uploaded_document_has_a_vector_for_every_section(api, accounts, db_session, collection):
    response = upload(api, accounts, TXT_BYTES, name="handbook.txt", kind="text/plain")
    assert response.status_code == 201

    sections = db_session.scalars(select(Section)).all()
    assert len(sections) > 1
    assert set(collection.rows) == {str(section.id) for section in sections}


def test_a_stored_vector_names_the_document_it_came_from(api, accounts, db_session, collection):
    response = upload(api, accounts, TXT_BYTES, name="handbook.txt", kind="text/plain")
    document_id = response.json()["id"]

    assert all(
        collection.metadata_for(identifier)["document_id"] == document_id
        for identifier in collection.rows
    )


def test_the_vectors_have_the_configured_width(api, accounts, collection):
    # `mock_embedding` sets EMBEDDING_DIMENSIONS to 32. A collection built
    # for one width is the reason this has to be true of every vector.
    upload(api, accounts, TXT_BYTES, name="handbook.txt", kind="text/plain")

    assert {len(vector) for vector, _metadata in collection.rows.values()} == {32}


def test_a_document_that_cannot_be_embedded_is_refused(api, accounts, db_session, collection):
    # Without this the upload would answer 201 and the Admin Upload Page
    # would list an approved document that retrieval can never return -
    # which is exactly what ON-42's success message promises it is not.
    collection.fail_with = RuntimeError("the Vector Database is unreachable")

    response = upload(api, accounts, TXT_BYTES, name="handbook.txt", kind="text/plain")

    assert response.status_code == 500
    assert "prepared for search" in response.json()["detail"]


def test_a_document_that_cannot_be_embedded_leaves_nothing_behind(
    api, accounts, db_session, storage, collection
):
    collection.fail_with = RuntimeError("the Vector Database is unreachable")

    upload(api, accounts, TXT_BYTES, name="handbook.txt", kind="text/plain")

    assert db_session.scalars(select(Document)).all() == []
    assert db_session.scalars(select(Section)).all() == []
    assert not storage.exists() or list(storage.glob("*")) == []


def test_vectors_written_before_a_later_failure_are_cleaned_up(
    api, accounts, db_session, storage, collection, monkeypatch
):
    """The half-written case, which is the one that bites.

    U4 writes outside the SQL transaction (TD-28), so a failure after some
    batches have gone up leaves vectors for sections that are about to be
    deleted. Those are what retrieval searches, so they would be found and
    then cited as nothing at all.
    """
    import app.services.embedding.store as store

    monkeypatch.setattr(store, "MAX_WRITE_BATCH", 1)
    original = collection.upsert

    def fail_after_the_first(*args, **kwargs):
        original(*args, **kwargs)
        if len(collection.upsert_calls) >= 2:
            raise RuntimeError("the Vector Database went away mid-write")

    monkeypatch.setattr(collection, "upsert", fail_after_the_first)

    response = upload(api, accounts, TXT_BYTES, name="handbook.txt", kind="text/plain")

    assert response.status_code == 500
    assert db_session.scalars(select(Document)).all() == []
    assert collection.count() == 0


def test_the_refusal_does_not_leak_what_went_wrong_inside(api, accounts, collection):
    collection.fail_with = RuntimeError("psycopg: FATAL password authentication failed")

    response = upload(api, accounts, TXT_BYTES, name="handbook.txt", kind="text/plain")

    assert "password" not in response.text


# --- the same document twice (ON-74) -----------------------------------
#
# Stored twice, one document's sections compete with their own copies for
# the top 5 the Retrieval Service returns, so the second copy crowds other
# documents out of the answer. Nothing in the system reports that, and the
# Admin Upload Page tells the HR administrator the upload worked.


def test_the_same_document_twice_is_refused(api, accounts, db_session):
    assert upload(api, accounts, PDF_BYTES).status_code == 201

    again = upload(api, accounts, PDF_BYTES)

    assert again.status_code == 409
    assert "already been uploaded" in again.json()["detail"]
    assert len(db_session.scalars(select(Document)).all()) == 1


def test_a_refused_duplicate_leaves_the_first_document_untouched(
    api, accounts, db_session, storage, collection
):
    """Row, file, sections and vectors: all of it as it was."""
    from pathlib import Path

    first = upload(api, accounts, PDF_BYTES).json()
    original = db_session.scalars(select(Document)).one()
    was = {
        "id": original.id,
        "path": original.stored_path,
        "bytes": Path(original.stored_path).read_bytes(),
        "sections": [section.id for section in db_session.scalars(select(Section)).all()],
        "vectors": dict(collection.rows),
    }

    upload(api, accounts, PDF_BYTES)

    still = db_session.scalars(select(Document)).one()
    assert still.id == was["id"] == first["id"]
    assert still.stored_path == was["path"]
    assert Path(still.stored_path).read_bytes() == was["bytes"]
    assert [section.id for section in db_session.scalars(select(Section)).all()] == was["sections"]
    assert collection.rows == was["vectors"]


def test_a_refused_duplicate_leaves_one_file_in_file_storage(api, accounts, storage):
    # The refusal happens after the upload has been written, because the
    # size it compares is counted while writing rather than taken from a
    # header the client sets. So this file has to be removed, or File
    # Storage collects a copy that no row points at.
    upload(api, accounts, PDF_BYTES)
    upload(api, accounts, PDF_BYTES)

    assert len(list(storage.glob("*"))) == 1


def test_a_changed_document_with_the_same_name_is_a_new_document(api, accounts, db_session):
    # A handbook reissued under its old name is not a duplicate, and
    # refusing it would be worse than storing it twice: the HR
    # administrator would have no way to publish the new version at all.
    upload(api, accounts, TXT_BYTES, name="handbook.txt", kind="text/plain")

    revised = upload(
        api,
        accounts,
        TXT_BYTES + b"\n\n5.9 Commuter benefit\nThe company reimburses transit passes.\n",
        name="handbook.txt",
        kind="text/plain",
    )

    assert revised.status_code == 201
    assert len(db_session.scalars(select(Document)).all()) == 2


def test_the_same_bytes_under_a_different_name_are_not_caught(api, accounts, db_session):
    """The boundary of the check, named rather than left to be found.

    Filename and size is the test ON-74 sets, and it is the one the
    `documents` table can answer with the columns it has. A copy renamed
    before it was uploaded gets through; catching that needs a content
    digest recorded at upload time, which is a schema change rather than
    something to invent here.
    """
    upload(api, accounts, PDF_BYTES, name="handbook.pdf")

    renamed = upload(api, accounts, PDF_BYTES, name="handbook-copy.pdf")

    assert renamed.status_code == 201
    assert len(db_session.scalars(select(Document)).all()) == 2


# --- a hiccup from the Embedding API (ON-74) ---------------------------
#
# The retry itself is tested in `test_embedding_hosted.py` against an
# injected transport. What is tested here is the wiring: that this
# endpoint is the caller that asks for the retrying client, because the
# first round of ON-74 put the retry inside the shared client instead and
# slowed an employee's question down with it.


class OneHiccupThenFine:
    """A transport that refuses the first batch with a 503, then works."""

    def __init__(self, width: int) -> None:
        self.width = width
        self.calls = 0

    def __call__(self, request, timeout):
        self.calls += 1
        if self.calls == 1:
            return self._hiccup(request)
        count = len(json.loads(request.data)["input"])
        data = [{"index": index, "embedding": [0.1] * self.width} for index in range(count)]
        return json.dumps({"data": data}).encode("utf-8")

    @staticmethod
    def _hiccup(request):
        raise urllib.error.HTTPError(
            request.full_url, 503, "refused", {}, io.BytesIO(b"upstream hiccup")
        )


def test_a_hiccup_from_the_embedding_api_does_not_cost_the_upload(
    api, accounts, db_session, collection, monkeypatch
):
    """The 503 is survived and the document is stored, sections and all."""
    settings = get_settings().model_copy(
        update={"embedding_api_key": SecretStr("sk-test-not-a-real-key")}
    )
    transport = OneHiccupThenFine(settings.embedding_dimensions)
    pauses: list[float] = []
    monkeypatch.setattr(
        documents_api,
        "get_provider",
        lambda *_args, **_kwargs: HostedEmbeddingClient(
            settings, send=transport, sleep=pauses.append
        ),
    )

    response = upload(api, accounts, TXT_BYTES, name="handbook.txt", kind="text/plain")

    assert response.status_code == 201
    # It paused and sent the refused batch again rather than discarding
    # the upload, and the sections that came back are in the Vector
    # Database - the document is findable, not merely stored.
    assert transport.calls >= 2
    assert pauses == [RETRY_PAUSES_SECONDS[0]]
    assert len(collection.rows) == len(db_session.scalars(select(Section)).all())


def test_an_embedding_failure_that_outlasts_the_retries_still_discards_the_upload(
    api, accounts, db_session, storage, collection, monkeypatch
):
    # The retry buys attempts, not a guarantee. When they are spent the
    # upload is still refused and still leaves nothing behind, because an
    # HR administrator told it worked would be holding a document the
    # assistant can never cite.
    settings = get_settings().model_copy(
        update={"embedding_api_key": SecretStr("sk-test-not-a-real-key")}
    )
    pauses: list[float] = []

    def always_down(request, timeout):
        raise urllib.error.HTTPError(
            request.full_url, 503, "refused", {}, io.BytesIO(b"still down")
        )

    monkeypatch.setattr(
        documents_api,
        "get_provider",
        lambda *_args, **_kwargs: HostedEmbeddingClient(
            settings, send=always_down, sleep=pauses.append
        ),
    )

    response = upload(api, accounts, TXT_BYTES, name="handbook.txt", kind="text/plain")

    assert response.status_code == 500
    assert pauses == list(RETRY_PAUSES_SECONDS)
    assert db_session.scalars(select(Document)).all() == []
    assert list(storage.glob("*")) == []
    assert collection.rows == {}


# --- GET /api/documents and DELETE /api/documents/{id} (ON-16) ----------
#
# The two endpoints the contracts define and nothing had written: an HR
# administrator could add to the knowledge base and never see what was in
# it or take anything out of it.
#
# The role rule itself belongs to Auth Check and is tested in
# `test_auth_check.py`. What is checked here is that these endpoints sit
# behind it, that the list says what the page needs, and that a deleted
# document is gone from *both* stores - which is the one that matters,
# because the Vector Database is the half retrieval searches.


OTHER_TXT_BYTES = (HANDBOOK / "txt" / "01-welcome-and-company-overview.txt").read_bytes()

# Words out of the benefits chapter's own first sections. The mock
# embedder is lexical (TD-27), so a question made of a document's own
# vocabulary really does rank that document's sections first - which is
# what makes the retrieval assertion below mean anything at all.
BENEFITS_QUESTION = (
    "open enrolment period medical and dental cover premium high deductible "
    "health savings account eligibility"
)


def listing(api, accounts, role="hr_administrator"):
    return api.get(DOCUMENTS, headers=headers_for(accounts, role))


def remove(api, accounts, document_id, role="hr_administrator"):
    return api.delete(f"{DOCUMENTS}/{document_id}", headers=headers_for(accounts, role))


def two_documents(api, accounts):
    """One document to delete, and one that must survive it."""
    doomed = upload(api, accounts, TXT_BYTES, name="benefits.txt", kind="text/plain")
    kept = upload(api, accounts, OTHER_TXT_BYTES, name="welcome.txt", kind="text/plain")
    assert (doomed.status_code, kept.status_code) == (201, 201)
    return doomed.json(), kept.json()


# --- the list ----------------------------------------------------------


def test_the_list_is_empty_before_anything_is_uploaded(api, accounts):
    response = listing(api, accounts)

    assert response.status_code == 200
    assert response.json() == []


def test_the_list_shows_an_uploaded_document(api, accounts):
    saved = upload(api, accounts, PDF_BYTES, name="benefits.pdf").json()

    listed = listing(api, accounts).json()

    assert [row["id"] for row in listed] == [saved["id"]]
    assert listed[0]["filename"] == "benefits.pdf"
    assert listed[0]["content_type"] == "pdf"
    assert listed[0]["size_bytes"] == len(PDF_BYTES)


def test_the_list_says_how_many_sections_each_document_has(api, accounts, db_session):
    """The one status the page can honestly draw: findable, or not.

    Compared against the rows rather than against a number written here,
    because how the text is split is ON-40's business and a fixed count
    would fail the day it improves.
    """
    saved = upload(api, accounts, TXT_BYTES, name="benefits.txt", kind="text/plain").json()
    sections = db_session.scalars(select(Section).where(Section.document_id == saved["id"])).all()

    listed = listing(api, accounts).json()

    assert len(sections) > 1
    assert listed[0]["section_count"] == len(sections)


def test_a_document_with_no_sections_is_still_listed(api, accounts, db_session, storage):
    """The drifted state TD-28 describes, and the reason the list is built
    on an outer join.

    An upload cannot produce this - POST discards a document whose text
    could not be split - so the row is written directly, which is also
    the only way a half-written upload would ever have left one. An inner
    join would drop exactly this row, and the page would then show a
    knowledge base that looks complete while an approved document answers
    nothing.
    """
    orphan = Document(
        filename="never-split.pdf",
        content_type="pdf",
        stored_path=str(storage / "never-split.pdf"),
        size_bytes=len(PDF_BYTES),
        uploaded_by_id=accounts["hr_administrator"].id,
    )
    db_session.add(orphan)
    db_session.commit()

    listed = listing(api, accounts).json()

    assert [row["id"] for row in listed] == [orphan.id]
    assert listed[0]["section_count"] == 0


def test_the_newest_document_is_first(api, accounts):
    """What an HR administrator does immediately before reading this list
    is upload something, so what they just added is at the top.

    Both uploads land in the same second, which is all the resolution
    SQLite's `CURRENT_TIMESTAMP` has, so this is also the test for the
    `id` tie-break: with only `uploaded_at` to go on these two rows sort
    by nothing at all.
    """
    first, second = two_documents(api, accounts)

    listed = listing(api, accounts).json()

    assert [row["id"] for row in listed] == [second["id"], first["id"]]


def test_the_list_does_not_say_where_the_files_are_on_disk(api, accounts):
    """A path in a response is a path somebody will eventually request."""
    upload(api, accounts, PDF_BYTES)

    assert set(listing(api, accounts).json()[0]) == {
        "id",
        "filename",
        "content_type",
        "size_bytes",
        "uploaded_at",
        "section_count",
    }


def test_the_list_includes_documents_somebody_else_uploaded(api, accounts, db_session):
    """The knowledge base is one shared thing. A list filtered by uploader
    would hide half of what employees are being answered from."""
    saved = upload(api, accounts, PDF_BYTES).json()
    email = "other-hr@onboardai.example"
    ensure_account(
        db_session,
        email=email,
        full_name="Rae Nakamura",
        role="hr_administrator",
        password="a development password",
    )
    db_session.commit()
    colleague = db_session.scalars(select(User).where(User.email == email)).one()
    token = issue_token(
        colleague.id,
        email=colleague.email,
        full_name=colleague.full_name,
        role=colleague.role,
    )

    listed = api.get(DOCUMENTS, headers={"Authorization": f"{BEARER} {token}"}).json()

    assert [row["id"] for row in listed] == [saved["id"]]


def test_an_employee_cannot_list_the_documents(api, accounts):
    upload(api, accounts, PDF_BYTES)

    assert listing(api, accounts, role="employee").status_code == 403


def test_listing_with_no_token_is_refused(api):
    assert api.get(DOCUMENTS).status_code == 401


def test_listing_on_a_token_naming_an_account_that_is_gone_is_refused(api, accounts):
    token = issue_token(
        9999, email="ghost@onboardai.example", full_name="Ghost", role="hr_administrator"
    )

    response = api.get(DOCUMENTS, headers={"Authorization": f"{BEARER} {token}"})

    assert response.status_code == 401


# --- deleting ----------------------------------------------------------


def test_deleting_a_document_removes_its_row(api, accounts, db_session):
    saved = upload(api, accounts, PDF_BYTES).json()

    response = remove(api, accounts, saved["id"])

    assert response.status_code == 204
    assert response.content == b""
    assert db_session.scalars(select(Document)).all() == []


def test_a_deleted_document_is_no_longer_listed(api, accounts):
    first, second = two_documents(api, accounts)

    remove(api, accounts, first["id"])

    assert [row["id"] for row in listing(api, accounts).json()] == [second["id"]]


def test_deleting_a_document_removes_its_sections(api, accounts, db_session):
    saved = upload(api, accounts, TXT_BYTES, name="benefits.txt", kind="text/plain").json()
    assert db_session.scalars(select(Section)).all() != []

    remove(api, accounts, saved["id"])

    assert db_session.scalars(select(Section)).all() == []


def test_deleting_a_document_removes_its_vectors(api, accounts, collection):
    """The half retrieval actually searches.

    A row deleted on its own leaves the withdrawn document still being
    found - and then, with no section row to read the text from, cited as
    nothing at all.
    """
    saved = upload(api, accounts, TXT_BYTES, name="benefits.txt", kind="text/plain").json()
    assert collection.count() > 1

    remove(api, accounts, saved["id"])

    assert collection.count() == 0


def test_deleting_a_document_removes_its_stored_file(api, accounts, storage):
    saved = upload(api, accounts, PDF_BYTES).json()
    assert len(list(storage.glob("*"))) == 1

    remove(api, accounts, saved["id"])

    assert list(storage.glob("*")) == []


def test_a_deleted_documents_sections_are_no_longer_retrieved(
    api, accounts, db_session, collection
):
    """The acceptance criterion, asked of the component that honours it.

    Asserted on the whole top five rather than on "nothing came back from
    the deleted document", because the Retrieval Service already drops a
    ranked id that has no section row behind it - so a document whose
    vectors were left behind would be invisible here *and* would still be
    occupying slots in the top five, crowding out the documents that are
    still approved. A full five, all from the surviving document, is what
    tells those two apart.
    """
    doomed, kept = two_documents(api, accounts)

    before = retrieve(BENEFITS_QUESTION, db_session, collection=collection)
    assert [row.document_id for row in before].count(doomed["id"]) >= 1

    assert remove(api, accounts, doomed["id"]).status_code == 204

    after = retrieve(BENEFITS_QUESTION, db_session, collection=collection)
    assert len(after) == TOP_K
    assert {row.document_id for row in after} == {kept["id"]}


def test_deleting_one_document_leaves_the_other_alone(api, accounts, db_session, collection):
    doomed, kept = two_documents(api, accounts)

    def kept_sections() -> set[int]:
        return {
            section.id
            for section in db_session.scalars(
                select(Section).where(Section.document_id == kept["id"])
            ).all()
        }

    was = kept_sections()
    assert was

    remove(api, accounts, doomed["id"])

    assert db_session.get(Document, kept["id"]) is not None
    assert kept_sections() == was
    assert set(collection.rows) == {str(section_id) for section_id in was}


def test_deleting_a_document_that_is_not_there_is_a_404(api, accounts):
    """A cheerful 204 would report a removal this request did not perform,
    and the page could not then tell an HR administrator their list is
    stale."""
    response = remove(api, accounts, 4242)

    assert response.status_code == 404
    assert "reload the list" in response.json()["detail"]


def test_deleting_the_same_document_twice_is_a_404_the_second_time(api, accounts):
    saved = upload(api, accounts, PDF_BYTES).json()

    assert remove(api, accounts, saved["id"]).status_code == 204
    assert remove(api, accounts, saved["id"]).status_code == 404


def test_an_id_that_is_not_a_number_is_a_422(api, accounts):
    response = api.delete(
        f"{DOCUMENTS}/not-a-number", headers=headers_for(accounts, "hr_administrator")
    )

    assert response.status_code == 422


@pytest.mark.parametrize(
    "document_id",
    [
        pytest.param(0, id="zero"),
        pytest.param(-2, id="negative"),
        pytest.param("1.5", id="a fraction"),
        pytest.param(MAX_ROW_ID + 1, id="larger than a row id can be"),
        pytest.param(2**63, id="larger than the driver can bind"),
    ],
)
def test_an_id_that_could_not_name_a_document_is_a_422(api, accounts, db_session, document_id):
    """Refused by the path parameter, before anything is deleted.

    Zero and the negative are what `gt=0` is for. The last two are what
    `MAX_ROW_ID` is for; `test_chat_api.py` has what each of them did
    before the bound existed, which was not the same thing - one was a 404
    and the other a 500 out of the SQLite driver.
    """
    saved = upload(api, accounts, TXT_BYTES, name="benefits.txt", kind="text/plain").json()

    response = api.delete(
        f"{DOCUMENTS}/{document_id}", headers=headers_for(accounts, "hr_administrator")
    )

    assert response.status_code == 422, response.text
    assert db_session.get(Document, saved["id"]) is not None


@pytest.mark.parametrize(
    "request_kwargs",
    [
        pytest.param(
            {"files": {"document": ("handbook.txt", io.BytesIO(TXT_BYTES), "text/plain")}},
            id="the wrong form field",
        ),
        pytest.param({"json": {"filename": "handbook.txt"}}, id="a JSON body"),
        pytest.param({"data": {"file": "handbook.txt"}}, id="the name instead of the file"),
    ],
)
def test_an_upload_that_carries_no_file_names_the_field_it_wanted(api, accounts, request_kwargs):
    """ "A PDF or TXT document in" - as multipart, under `file`.

    All three of these are a client that thinks it uploaded something.
    The 422 has to say which field was missing or the Admin Upload Page
    has nothing to show for it, so the `loc` is asserted rather than just
    the status.

    What is asserted is that the `loc` *names the field*, not one exact
    shape, because the shape legitimately differs: a body with no `file`
    part at all reports `["body", "file"]`, while a body with a `file`
    part that is not a file reports `["body", "file", 0]` - an index into
    the field. Both name it, which is what the page needs.

    The index is the price of refusing a body that carries two documents.
    Declared as a single `UploadFile`, Starlette hands the endpoint the
    *last* part of a two-part body and the upload answered 201 naming it,
    so somebody who selected two documents was told one upload succeeded
    and never learned the other was discarded. Declaring a list is what
    makes that countable. Silently keeping one of two documents is the
    worse of the two, so the index stays.

    `startswith` on a prefix, not `in`: a `loc` of `["body", "something"]`
    would satisfy "mentions file" nowhere, but a looser check like
    `"file" in str(loc)` would also pass for a field called `profile`.
    """
    response = api.post(
        DOCUMENTS, headers=headers_for(accounts, "hr_administrator"), **request_kwargs
    )

    assert response.status_code == 422, response.text
    locations = [problem["loc"] for problem in response.json()["detail"]]
    assert locations, "a 422 with no detail tells the page nothing"
    for location in locations:
        assert list(location[:2]) == ["body", "file"], location


def test_an_upload_carrying_two_documents_is_refused_rather_than_half_kept(
    api, accounts, db_session
):
    """Two parts named `file` used to answer 201, naming the second.

    Measured on 7 December 2026: taken as a single `UploadFile`, Starlette
    hands the endpoint the last part, so the first document was discarded
    and the caller was told the upload had succeeded. An HR administrator
    who selected two chapters got one, with nothing on screen to say so -
    and a knowledge base missing a chapter answers questions about it with
    the HR fallback, which looks like the assistant not knowing rather
    than like a failed upload.
    """
    before = db_session.query(Document).count()

    response = api.post(
        DOCUMENTS,
        headers=headers_for(accounts, "hr_administrator"),
        files=[
            ("file", ("first.txt", io.BytesIO(b"The first document.\n"), "text/plain")),
            ("file", ("second.txt", io.BytesIO(b"The second document.\n"), "text/plain")),
        ],
    )

    assert response.status_code == 422, response.text
    assert "one document per request" in response.json()["detail"].lower()
    assert "2" in response.json()["detail"]
    # Neither was stored: a refusal that kept one would be the same defect
    # with a different status code.
    assert db_session.query(Document).count() == before


def test_an_employee_cannot_delete_a_document(api, accounts, db_session, collection):
    saved = upload(api, accounts, TXT_BYTES, name="benefits.txt", kind="text/plain").json()
    vectors = dict(collection.rows)

    response = remove(api, accounts, saved["id"], role="employee")

    assert response.status_code == 403
    assert db_session.get(Document, saved["id"]) is not None
    assert collection.rows == vectors


def test_deleting_with_no_token_is_refused(api, accounts, db_session):
    saved = upload(api, accounts, PDF_BYTES).json()

    assert api.delete(f"{DOCUMENTS}/{saved['id']}").status_code == 401
    assert db_session.get(Document, saved["id"]) is not None


def test_deleting_on_a_token_naming_an_account_that_is_gone_is_refused(api, accounts, db_session):
    saved = upload(api, accounts, PDF_BYTES).json()
    token = issue_token(
        9999, email="ghost@onboardai.example", full_name="Ghost", role="hr_administrator"
    )

    response = api.delete(
        f"{DOCUMENTS}/{saved['id']}", headers={"Authorization": f"{BEARER} {token}"}
    )

    assert response.status_code == 401
    assert db_session.get(Document, saved["id"]) is not None


# --- when one of the two stores will not play --------------------------


class Unreachable:
    """A Vector Database that refuses to delete anything.

    Swapped in for the collection *after* the upload has used the working
    one, and swapped in at the point `store.forget_document` looks the
    collection up - so the real `forget_document` runs and really fails,
    rather than the endpoint's own call being replaced by a stub.
    """

    def delete(self, where=None, ids=None):
        raise RuntimeError("the Vector Database is unreachable")


def test_a_vector_database_that_is_down_deletes_nothing(
    api, accounts, db_session, storage, collection, monkeypatch
):
    """The vectors go first, so a Vector Database that is unreachable
    costs a refused request and a document that is still there to press
    Delete on again - rather than vectors stranded with nothing left to
    list them, retry them, or explain why retrieval keeps ranking a
    document nobody can find."""
    saved = upload(api, accounts, TXT_BYTES, name="benefits.txt", kind="text/plain").json()
    monkeypatch.setattr("app.services.embedding.store.get_collection", lambda: Unreachable())

    response = remove(api, accounts, saved["id"])

    assert response.status_code == 500
    assert db_session.get(Document, saved["id"]) is not None
    assert db_session.scalars(select(Section)).all() != []
    assert collection.count() > 1
    assert len(list(storage.glob("*"))) == 1


def test_a_vector_database_failure_does_not_leak_what_went_wrong_inside(
    api, accounts, collection, monkeypatch
):
    saved = upload(api, accounts, PDF_BYTES).json()

    class Chatty:
        def delete(self, where=None, ids=None):
            raise RuntimeError("psycopg: FATAL password authentication failed")

    monkeypatch.setattr("app.services.embedding.store.get_collection", lambda: Chatty())

    response = remove(api, accounts, saved["id"])

    assert response.status_code == 500
    assert "password" not in response.text


def test_a_row_that_will_not_delete_is_reported_rather_than_half_done(
    api, accounts, db_session, storage, collection, monkeypatch
):
    """The honest half of TD-28: two stores and no transaction between them.

    A failure here leaves the vectors gone and the row still listed, which
    is the better half to be left holding - pressing Delete again finishes
    the job, because removing vectors that are already gone is a no-op.
    What must not happen is a 204 over the top of it.
    """
    saved = upload(api, accounts, PDF_BYTES).json()

    def refuse():
        raise OperationalError("DELETE", {}, Exception("no room at the inn"))

    monkeypatch.setattr(db_session, "commit", refuse)

    response = remove(api, accounts, saved["id"])

    assert response.status_code == 500
    assert "could not be removed" in response.json()["detail"]
    # Still listed, and its original file untouched, so it can be tried
    # again. The vectors are gone, which is what the docstring on
    # `delete_document` says this window costs.
    assert db_session.get(Document, saved["id"]) is not None
    assert len(list(storage.glob("*"))) == 1
    assert collection.count() == 0


def test_a_file_that_cannot_be_removed_does_not_fail_the_request(
    api, accounts, db_session, storage, monkeypatch
):
    """The row is what decides whether a document exists, so a file left
    behind in File Storage is a tidiness problem rather than a failure to
    report to an HR administrator - whose document has, in every sense
    that the assistant can see, been removed."""
    saved = upload(api, accounts, PDF_BYTES).json()

    def refuse(_self, missing_ok=False):
        raise OSError("the file is open in another program")

    monkeypatch.setattr("pathlib.Path.unlink", refuse)

    response = remove(api, accounts, saved["id"])

    assert response.status_code == 204
    assert db_session.get(Document, saved["id"]) is None
    assert len(list(storage.glob("*"))) == 1
