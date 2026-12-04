# OnboardAI architecture

This page explains the system architecture diagram
([`OnboardAI-System-Architecture.png`](OnboardAI-System-Architecture.png),
editable as [`.drawio`](OnboardAI-System-Architecture.drawio)) in words,
maps each part of it to the code, and says which parts are built.

![OnboardAI system architecture diagram](OnboardAI-System-Architecture.png)

## The shape of the system

OnboardAI is a **modular monolith**: one FastAPI application, divided into
modules that talk to each other only through small interfaces. The React
frontend talks only to the API, never to the databases or the model. All
of the AI work lives in one module, the **AI Chatbot Module**, which the
rest of the system reaches only through the QA Controller.

The diagram reads left to right:

| Layer | Contains | Responsibility |
| --- | --- | --- |
| Frontend (React) | Login, Chat, Admin Upload and HR Inbox pages, plus the API Client | What people see. The API Client attaches the login token to every request. |
| Backend API (FastAPI) | Auth Check and one router per area | Checks the token and role, validates the request, and hands it to one service. |
| Core Services | Document Upload, Auth, Logging and Escalation services | The business logic for each area. |
| AI Chatbot Module (RAG) | QA Controller, Retrieval Service, Embedding Client, LLM Gateway, LLM providers | Finds matching document sections and writes a cited answer. |
| Databases / Storage | File Storage, Main Database (PostgreSQL), Vector Database (ChromaDB) | Original files, relational records, and section embeddings. |
| External Services | Embedding API, LLM | Turning text into vectors, and generating answers. |

## Where each component lives in the code

| Diagram component | Code |
| --- | --- |
| Login, Chat, Admin Upload pages | `frontend/src/shell/LoginPage.tsx`, `ChatPage.tsx`, `DocumentsPage.tsx` |
| HR Inbox page | Not built: the route shows `NotAvailableYet.tsx` |
| API Client | `frontend/src/api/client.ts` |
| Auth Check | `backend/app/api/auth_check.py` (one table of every endpoint and the roles allowed) |
| Login, Documents, Chat, Escalations APIs | `backend/app/api/auth.py`, `documents.py`, `chat.py`, `escalations.py` |
| Auth Service | `backend/app/services/auth/` (password hashing, tokens, accounts) |
| Document Upload Service | `backend/app/services/documents/` (storage, extraction, indexing) |
| Logging Service | `backend/app/services/logs/` |
| Escalation Service | `backend/app/services/escalations/` |
| QA Controller | `backend/app/services/qa/controller.py` |
| Retrieval Service | `backend/app/services/retrieval/` |
| Embedding Client | `backend/app/services/embedding/` (hosted OpenAI client, mock embedder, vector store writes) |
| LLM Gateway | `backend/app/services/llm/gateway.py` |
| `LLMProvider` interface, Real LLM Client, Mock LLM | `backend/app/services/llm/provider.py`, `real.py`, `mock.py` |
| Main Database | `backend/app/db/models.py`, with migrations in `backend/migrations/` |
| Vector Database | `backend/app/vectorstore/chroma.py` |
| Evaluation tests | `data/evaluation/questions.json` and `backend/tests/test_evaluation_questions.py` |

## The three flows

The numbered circles on the diagram mark three flows.

### Asking a question (steps 1 to 9)

1. The employee types a question on the Chat Page.
2. The API Client sends it to `POST /api/chat/ask` with the login token, and
   Auth Check verifies the token and role.
3. The Chat API passes the question to the QA Controller.
4. The QA Controller asks the Retrieval Service for matching sections.
5. The Embedding Client turns the question into a vector.
6. The Vector Database returns the 5 closest sections.
7. If the best match is below the relevance threshold, the QA Controller
   **skips the LLM** and returns the HR fallback. Otherwise the LLM Gateway
   builds a prompt from those sections only.
8. The LLM writes the answer as JSON with citations. The Gateway enforces a
   20-second timeout and rejects output that isn't valid JSON or cites
   sections it wasn't given. Either failure also becomes the HR fallback.
9. The Logging Service saves the question and answer, and the answer goes
   back to the employee.

### Uploading a document (U1 to U4)

1. **U1:** an HR administrator uploads a PDF or TXT file.
2. **U2:** the original file is saved to File Storage.
3. **U3:** its text is extracted and split into sections by its headings,
   which are saved in the Main Database.
4. **U4:** each section is turned into a vector and saved in the Vector
   Database.

All four steps finish before the API responds. If any fails, the whole
upload is undone, so a document that appears in the list is always
searchable. Deleting a document reverses all of it, removing the vectors
first so a withdrawn document can't remain searchable.

### Escalating to a human (E1 to E4)

1. **E1:** on a fallback answer, the employee presses **Send to HR**.
2. **E2:** the question is saved as an open escalation. The server copies the
   question from the saved chat log rather than trusting the browser.
3. **E3:** an HR administrator sees it in the HR Inbox, replies, and marks it
   resolved. *Not built yet.*
4. **E4:** the employee sees HR's reply in the chat. *Not built yet.*

## Key design decisions

- **One application, not microservices.** A three-person team on an
  eight-week schedule gets one codebase, one deployment and simpler
  debugging. Because modules only talk through interfaces, the AI module
  could later be split into its own service.
- **Retrieval-augmented generation (RAG).** The model answers only from
  retrieved sections of approved documents, and every answer carries
  citations, so answers can be checked rather than trusted.
- **The fallback is the safety mechanism.** Weak matches, timeouts, model
  errors and invalid output all produce the same honest "ask HR" message
  instead of an error or a guess.
- **A swappable model.** The LLM Gateway depends only on the `LLMProvider`
  interface (`generate(prompt)`). The Mock LLM implements it for tests,
  CI and anyone without the model, and the Real LLM Client for real answers.
- **Each fact is stored once.** Section text lives only in the Main
  Database; the Vector Database stores only embeddings and ids. That way
  the two stores can never disagree about what a citation says.

## Where the code differs from the diagram

The diagram is the design. These are the places the current code doesn't
match it yet, or differs on purpose:

| Diagram | Code today |
| --- | --- |
| Real LLM Client calls a **Hosted LLM API** over HTTPS with an API key | It calls a **local** model, `qwen3:8b` through Ollama on `127.0.0.1:11434`. No key is needed and handbook text never leaves the machine. The Mock LLM is the default. |
| Chat Page has thumbs up and down; Chat API has `POST /api/chat/feedback` | Not built yet. |
| HR Inbox Page, `GET /api/escalations`, `PATCH /api/escalations/{id}` (E3, E4) | Not built yet. The escalations are saved, but there's no screen to read them. |
| Evaluation tests run 30 questions against the assistant | The 30-question set exists and is checked against the handbook text, but isn't yet run against the live assistant. |

The open items are tracked in [TECHNICAL-DEBT.md](../TECHNICAL-DEBT.md).
