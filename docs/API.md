# OnboardAI API reference

The backend is a single FastAPI application. Every endpoint is under
`/api`, takes and returns JSON (except document upload, which is a file
upload), and needs a login token except `POST /api/auth/login`.

- **Base URL (local):** `http://localhost:8000/api`
- **Interactive docs:** while the backend is running, open
  <http://localhost:8000/docs>. FastAPI generates this page from the code,
  so it always matches what is deployed. Use **Authorize** at the top to
  paste a login token, then try any endpoint from the browser.
- **Machine-readable spec:** <http://localhost:8000/openapi.json> (OpenAPI 3).
- **Design source:** the endpoint list comes from
  [`OnboardAI-Interface-Contracts.docx`](OnboardAI-Interface-Contracts.docx).
  This page documents what is actually built.

## Endpoint summary

| Method | Path | Who can call it | Status |
| --- | --- | --- | --- |
| `POST` | `/api/auth/login` | Anyone | Built |
| `POST` | `/api/documents` | HR administrator | Built |
| `GET` | `/api/documents` | HR administrator | Built |
| `DELETE` | `/api/documents/{id}` | HR administrator | Built |
| `POST` | `/api/chat/ask` | Employee, HR administrator | Built |
| `POST` | `/api/escalations` | Employee, HR administrator | Built |
| `POST` | `/api/chat/feedback` | Employee, HR administrator | Not built yet |
| `GET` | `/api/escalations` | Employee, HR administrator | Not built yet |
| `PATCH` | `/api/escalations/{id}` | HR administrator | Not built yet |

The three unbuilt endpoints are in the contracts and in Auth Check's rules,
but have no handler yet, so calling them returns 404 or 405.

## Authentication

1. Call `POST /api/auth/login` with an email address and password.
2. Send the token it returns on every other request:

   ```
   Authorization: Bearer <token>
   ```

Tokens are signed JWTs that last **12 hours** (`AUTH_TOKEN_TTL_MINUTES`,
default 720). The token carries the user's id, name, email and role
(`employee` or `hr_administrator`).

Before any endpoint runs, **Auth Check** verifies the token and the role
against a fixed table of the nine endpoints. An endpoint missing from that
table is refused rather than left open.

## Errors

Every error is JSON with a `detail` field written to be shown to a person:

```json
{ "detail": "The email address or password is incorrect." }
```

| Status | Meaning |
| --- | --- |
| `401` | No token, an invalid or expired token, a token for an account that no longer exists, or a wrong password at login. The response has a `WWW-Authenticate: Bearer` header. |
| `403` | The token is valid, but the role cannot use this endpoint. |
| `404` | The thing named in the path or body does not exist (or, for an escalation, is not yours). |
| `422` | The request body failed validation. For validation errors, `detail` is FastAPI's list of field errors rather than a sentence. |
| `429` | Too many failed login attempts. The `Retry-After` header says how many seconds to wait. |
| `500` / `503` | Something failed on the server. The message never includes internal details. |

---

## `POST /api/auth/login`

Exchange an email address and password for a login token.

**Request**

```json
{ "email": "employee@onboardai.example", "password": "onboardai-employee" }
```

| Field | Type | Rules |
| --- | --- | --- |
| `email` | string | 3 to 320 characters. Not case-sensitive. |
| `password` | string | Required. |

Any other field (for example `"role"`) is rejected with 422.

**Response `200`**

```json
{ "token": "eyJhbGciOiJIUzI1NiIs..." }
```

**Errors:** `401` wrong email or password (the message is the same for
both, so it does not reveal which accounts exist); `429` after 10 failed
attempts within 15 minutes, counted per email address and per client.

---

## `POST /api/documents`

Upload a PDF or TXT document. HR administrator only.

The server saves the original file, extracts its text, splits it into
sections and turns each section into a search vector, **all before
responding**. If any step fails, the whole upload is discarded, so a
document that comes back `201` is one employees' questions can find.

**Request:** `multipart/form-data` with one field, `file`.

```bash
curl -X POST http://localhost:8000/api/documents \
  -H "Authorization: Bearer $TOKEN" \
  -F "file=@data/handbook/pdf/04-time-off-and-leave.pdf"
```

**Response `201`**

```json
{
  "id": 3,
  "filename": "04-time-off-and-leave.pdf",
  "content_type": "pdf",
  "size_bytes": 4821,
  "uploaded_at": "2026-12-05T01:20:00Z"
}
```

`content_type` is `pdf` or `txt`, decided from the file's own bytes rather
than what the browser claimed. Where the file is stored on disk is never
returned.

**Errors**

| Status | When |
| --- | --- |
| `400` | The file is empty or has no name. |
| `413` | The file is larger than 10 MB (`MAX_UPLOAD_BYTES`). |
| `415` | Not a PDF or TXT, or a file named `.pdf` that isn't one. |
| `422` | No readable text, such as a scanned PDF. |
| `500` | The file could not be saved, read, or prepared for search. Nothing is kept. |

---

## `GET /api/documents`

List every uploaded document, newest first. HR administrator only.

**Response `200`:** an array of the same objects `POST /api/documents`
returns.

```json
[
  {
    "id": 3,
    "filename": "04-time-off-and-leave.pdf",
    "content_type": "pdf",
    "size_bytes": 4821,
    "uploaded_at": "2026-12-05T01:20:00Z"
  }
]
```

An empty array means nothing has been uploaded yet.

---

## `DELETE /api/documents/{id}`

Delete a document everywhere it lives. HR administrator only.

The steps run in this order:

1. Its vectors are removed from the Vector Database. If this fails, nothing
   is deleted and the response is `503`, so a withdrawn document can never
   stay searchable.
2. Its row and sections are removed from the Main Database.
3. Its original file is removed from File Storage.

**Response `204`:** no body.

**Errors**

| Status | When |
| --- | --- |
| `404` | No document has this id (it may already have been deleted). |
| `503` | The Vector Database could not be reached. Nothing was deleted. |
| `500` | The database delete failed. The document is no longer searchable; deleting it again finishes the job. |

---

## `POST /api/chat/ask`

Ask a question and get an answer built only from the uploaded documents,
with citations. Employee or HR administrator.

**Request**

```json
{ "question": "How much paid time off do I get?" }
```

| Field | Type | Rules |
| --- | --- | --- |
| `question` | string | 1 to 2,000 characters, and not only spaces. |

**Response `200`, answered**

```json
{
  "id": 41,
  "answer": "Full-time employees accrue 15 days of PTO per year in years 1 and 2...",
  "citations": [
    { "section_id": 112, "heading": "4.1 PAID TIME OFF", "document": "04-time-off-and-leave.pdf" }
  ],
  "fallback": false
}
```

**Response `200`, HR fallback**

```json
{
  "id": 42,
  "answer": "I could not find an answer to that in the approved HR documents. Please send the question to HR and someone will reply to you here.",
  "citations": [],
  "fallback": true
}
```

| Field | Meaning |
| --- | --- |
| `id` | The saved chat log. Pass it to `POST /api/escalations` to send a fallback question to HR. |
| `answer` | The answer text, or the HR fallback message. |
| `citations` | The sections the answer drew on. Empty on a fallback. |
| `fallback` | `true` when the system declined to answer. |

**How the answer is produced (steps 3 to 9 of the architecture diagram):**
the question is turned into a vector, the five closest sections are
retrieved, and if the best match is below the relevance threshold
(`RELEVANCE_THRESHOLD`, default 0.22) the LLM is skipped and the fallback is
returned. Otherwise the LLM Gateway asks the model to answer from those
sections only, with a **20-second timeout**, and checks that the reply is
valid JSON citing only sections it was given. A timeout, a model error or
invalid output also returns the fallback, as a normal `200` rather than an
error. Every question and answer is saved before the response is sent.

**Errors:** `422` blank or too-long question; `500` the chat could not be
saved.

---

## `POST /api/escalations`

Send a question that got the HR fallback to HR. Employee or HR
administrator.

Only the chat log's id is sent. The server reads the question from that
chat log, so the question HR sees is exactly what the employee asked.

**Request**

```json
{ "chat_log_id": 42 }
```

**Response `201`**

```json
{
  "id": 7,
  "chat_log_id": 42,
  "question": "Can I bring my dog to the office?",
  "status": "open",
  "created_at": "2026-12-05T01:25:00Z"
}
```

Sending the same chat log again returns the escalation that already exists
instead of creating a second one.

**Errors**

| Status | When |
| --- | --- |
| `404` | No chat log has that id, or it belongs to someone else. The message is the same for both. |
| `409` | That question was answered (it was not a fallback), so there is nothing to send. |
| `422` | `chat_log_id` is missing or not a positive integer. |

HR cannot read escalations in the app yet: `GET` and `PATCH
/api/escalations` and the HR Inbox page are not built.
