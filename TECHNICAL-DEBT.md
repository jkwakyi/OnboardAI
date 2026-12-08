# Technical debt log

Every shortcut and temporary solution taken while building OnboardAI, with
what it costs us and how we plan to pay it back.

This is kept honestly. An entry here is not an admission of carelessness —
most of these were the right call under the alpha deadline. What would be
careless is taking a shortcut and not writing it down, because then nobody
knows the bill exists.

It is the source for the Refinement Report and the Unit 8 position paper.

**Add an entry in the same pull request as the shortcut**, not afterwards.
See [How to add an entry](#how-to-add-an-entry).

## Index

| ID | Debt | Area | Status |
| --- | --- | --- | --- |
| [TD-01](#td-01--the-mock-llm-is-the-default-provider) | The Mock LLM is the default provider | AI Chatbot Module | Open |
| [TD-02](#td-02--no-ci-pipeline) | No CI pipeline | Build | Mitigated |
| [TD-03](#td-03--no-health-or-readiness-endpoint) | No health or readiness endpoint | Backend API | Accepted |
| [TD-04](#td-04--the-integration-tests-are-opt-in) | The integration tests are opt-in | Testing | Mitigated |
| [TD-05](#td-05--generated-pdfs-are-committed) | Generated PDFs are committed | Data | Accepted |
| [TD-06](#td-06--the-chroma-client-and-server-versions-are-coupled-by-hand) | The Chroma client and server versions are coupled by hand | Storage | Open |
| [TD-07](#td-07--python-314-is-not-supported) | Python 3.14 is not supported | Build | Open |
| [TD-08](#td-08--lint-configuration-sits-under-backend-but-covers-the-repository) | Lint configuration sits under `backend/` but covers the repository | Build | Open |
| [TD-09](#td-09--the-frontend-is-a-placeholder) | The frontend is a placeholder | Frontend | Open |
| [TD-10](#td-10--no-migration-tooling-for-the-main-database) | No migration tooling for the Main Database | Storage | Mitigated |
| [TD-11](#td-11--the-watcher-parses-test-output-with-regular-expressions) | The watcher parses test output with regular expressions | Tooling | Accepted |
| [TD-12](#td-12--the-jira-board-snapshot-is-only-as-fresh-as-the-last-sync) | The Jira board snapshot is only as fresh as the last sync | Tooling | Accepted |
| [TD-13](#td-13--nothing-automated-proves-the-embedding-api-still-answers) | Nothing automated proves the Embedding API still answers | AI Chatbot Module | Open |
| [TD-14](#td-14--the-token-gallery-is-kept-out-of-the-build-by-convention) | The token gallery is kept out of the build by convention | Frontend | Mitigated |
| [TD-15](#td-15--the-pipeline-has-no-deployment-stage) | The pipeline has no deployment stage | Build | Accepted |
| [TD-16](#td-16--every-components-css-ships-used-or-not) | Every component's CSS ships, used or not | Frontend | Accepted |
| [TD-17](#td-17--citationchip-is-a-button-that-does-nothing-yet) | CitationChip is a button that does nothing yet | Frontend | Mitigated |
| [TD-18](#td-18--the-session-is-a-development-stub-and-a-refresh-signs-you-out) | The session is a development stub and a refresh signs you out | Frontend | Mitigated |
| [TD-19](#td-19--a-login-token-cannot-be-withdrawn-once-issued) | A login token cannot be withdrawn once issued | Backend API | Accepted |
| [TD-20](#td-20--nothing-limits-failed-login-attempts) | Nothing limits failed login attempts | Backend API | Mitigated |
| [TD-21](#td-21--auth-check-guards-routes-not-rows) | Auth Check guards routes, not rows | Backend API | Open |
| [TD-22](#td-22--nothing-inspects-what-is-inside-an-uploaded-document) | Nothing inspects what is inside an uploaded document | Backend API | Mitigated |
| [TD-23](#td-23--the-20-second-timeout-stops-the-wait-not-the-call) | The 20-second timeout stops the wait, not the call | AI Chatbot Module | Accepted |
| [TD-24](#td-24--the-login-token-is-readable-by-script-on-the-page) | The login token is readable by script on the page | Frontend | Accepted |
| [TD-25](#td-25--the-admin-upload-page-uses-one-of-its-three-endpoints) | The Admin Upload Page uses one of its three endpoints | Frontend | Open |
| [TD-26](#td-26--an-upload-cannot-be-cancelled) | An upload cannot be cancelled | Frontend | Open |
| [TD-27](#td-27--the-mock-embedder-is-lexical-not-semantic) | The Mock Embedder is lexical, not semantic | Backend | Open |
| [TD-28](#td-28--vectors-are-written-outside-the-sql-transaction) | Vectors are written outside the SQL transaction | Backend | Open |
| [TD-29](#td-29--an-existing-chromadb-collection-cannot-be-moved-to-cosine) | An existing ChromaDB collection cannot be moved to cosine | Storage | Accepted |
| [TD-30](#td-30--the-relevance-threshold-is-tuned-against-the-wrong-embedding-model) | The relevance threshold is tuned against the wrong embedding model | AI Chatbot Module | Open |
| [TD-31](#td-31--a-chat-log-does-not-record-why-it-fell-back) | A chat log does not record why it fell back | Backend API | Open |
| [TD-32](#td-32--the-most-expensive-endpoint-has-no-rate-limit) | The most expensive endpoint has no rate limit | Backend API | Open |
| [TD-33](#td-33--a-refresh-loses-the-conversation) | A refresh loses the conversation | Frontend | Open |
| [TD-34](#td-34--the-question-length-limit-is-written-down-twice) | The question length limit is written down twice | Frontend | Open |
| [TD-35](#td-35--one-escalation-per-question-is-a-convention-not-a-constraint) | One escalation per question is a convention, not a constraint | Storage | Open |
| [TD-36](#td-36--a-cold-model-load-outlasts-the-gateways-timeout) | A cold model load outlasts the Gateway's timeout | AI Chatbot Module | Open |
| [TD-37](#td-37--the-alpha-smoke-test-is-not-run-by-ci) | The alpha smoke test is not run by CI | Testing | Open |
| [TD-38](#td-38--the-90-day-chat-retention-is-stated-but-not-enforced) | The 90-day chat retention is stated but not enforced | Logging | Open |
| [TD-39](#td-39--the-refusal-backstop-is-matched-on-wording) | The refusal backstop is matched on wording | AI Chatbot Module | Accepted |
| [TD-40](#td-40--a-duplicate-upload-is-caught-by-name-and-size-rather-than-content) | A duplicate upload is caught by name and size rather than content | Document Upload | Open |
| [TD-41](#td-41--retrying-an-embedding-batch-lengthens-the-worst-upload-wait) | Retrying an embedding batch lengthens the worst upload wait | Document Upload | Accepted |
| [TD-42](#td-42--the-content-security-policy-cannot-carry-frame-ancestors-or-reporting) | The content security policy cannot carry frame-ancestors or reporting | Frontend | Open |
| [TD-43](#td-43--the-connection-pool-size-is-a-starting-point-and-not-a-measurement) | The connection pool size is a starting point and not a measurement | Storage | Open |
| [TD-44](#td-44--releasing-the-retrieval-connection-leans-on-how-the-qa-controller-calls-the-gateway) | Releasing the retrieval connection leans on how the QA Controller calls the Gateway | Backend API | Accepted |
| [TD-45](#td-45--the-browser-timeout-releases-the-caller-without-aborting-the-request) | The browser timeout releases the caller without aborting the request | Frontend | Accepted |
| [TD-46](#td-46--several-api-test-modules-no-longer-run-the-application-lifespan) | Several API test modules no longer run the application lifespan | Testing | Accepted |
| [TD-47](#td-47--no-threshold-separates-the-evaluation-set) | No threshold separates the evaluation set | AI Chatbot Module | Open |
| [TD-48](#td-48--the-evaluation-cannot-be-re-run-by-ci) | The evaluation cannot be re-run by CI | Testing | Accepted |
| [TD-49](#td-49--the-feedback-upsert-has-only-run-against-sqlite) | The feedback upsert has only run against SQLite | Storage | Open |
| [TD-50](#td-50--an-escalation-row-is-shape-checked-in-the-page-not-in-the-api-client) | An escalation row is shape-checked in the page, not in the API client | Frontend | Open |
| [TD-51](#td-51--the-row-id-bound-sits-in-auth-check-rather-than-beside-its-columns) | The row id bound sits in Auth Check rather than beside its columns | Backend API | Accepted |
| [TD-52](#td-52--one-refused-request-draws-an-error-in-every-tile-it-feeds) | One refused request draws an error in every tile it feeds | Frontend | Accepted |
| [TD-53](#td-53--the-chat-transcript-is-not-its-own-scrollport) | The chat transcript is not its own scrollport | Frontend | Open |
| [TD-54](#td-54--a-recovered-dashboard-tile-drops-the-keyboard) | A recovered dashboard tile drops the keyboard | Frontend | Open |
| [TD-55](#td-55--the-rails-identity-block-sits-outside-a-landmark) | The rail's identity block sits outside a landmark | Frontend | Accepted |

Status is **Open** (we intend to pay it back), **Accepted** (we have decided
to live with it, and the entry says why), or **Mitigated** (paid back; kept
for the record, with what fixed it).

---

### TD-01 — The Mock LLM is the default provider

**Taken:** 11 November 2026, in ON-9 · **Status:** Open · **Ticket:** ON-18

**What.** `LLM_PROVIDER` defaults to `mock`. No real language model is
wired in. *Updated 14 November 2026, ON-44:* the `LLMProvider` interface
now exists with the `generate(prompt)` the contracts fix, and the Mock LLM
implements it — so the shape of the seam is settled and only the production
implementation behind it is missing. `"real"` is deliberately not a
selectable name until ON-18 lands, because a name that resolves to nothing
is better than one that resolves to a stub nobody notices.

**Why.** Backend and frontend work could not wait for a model to be chosen,
and the design requires that the Mock LLM stays selectable so CI and
teammates without the model can still run the system.

**Impact.** Nothing exercises the real `generate(prompt)` path, and answer
quality is entirely unmeasured — no claim about it is supportable.

The second half of this used to read that the Gateway's timeout, JSON check
and provider-error handling were untested against anything that could
actually fail. ON-44 changed that: the Mock LLM can be told to be slow, to
raise, or to return something that is not JSON, which are exactly the three
conditions the contracts say produce the HR fallback. They are testable
now. What remains untested is how a *real* model fails, which is rarely how
a mock does.

**Mitigation.** ON-18 selects a real provider and wires it behind the same
interface; the Mock LLM remains selectable by configuration. ON-24 then
measures answer quality against the evaluation set. Until then, no claim
about answer quality is supportable.

---

### TD-02 — No CI pipeline

**Taken:** 11 November 2026, in ON-9 · **Status:** Mitigated · **Ticket:** ON-49

**What.** Tests and lint run only on developer machines. Nothing runs
automatically on a pull request.

**Why.** ON-49 builds the pipeline and was blocked by the scaffold in ON-9.

**Impact.** A pull request can merge with failing tests; nobody would know.
The board rule that a ticket is Done when "CI is green" currently degrades to
"the author ran the tests". Development happens on Windows while CI will run
Linux, so a Windows-only assumption could reach `main` unnoticed — the kind
of thing that surfaces at the worst moment.

**Mitigation.** Paid back in ON-49. `.github/workflows/ci.yml` runs on every
push and every pull request: a backend job (ruff, ruff format, the unit
tests), a frontend job (oxlint, vitest, `tsc -b && vite build`) and an
integration job with PostgreSQL and ChromaDB service containers. Both jobs
run on Linux, which is the point — development happens on Windows.

**Left over.** Nothing enforces that the checks have actually run before a
merge. Branch protection requiring the three jobs is a repository setting,
not a file in the repository, so it is Jared's to turn on; until he does, the
pipeline reports but does not block. See also TD-15: there is no deployment
stage.

---

### TD-03 — No health or readiness endpoint

**Taken:** 11 November 2026, in ON-9 · **Status:** Accepted

**What.** Whether the backend can reach PostgreSQL and ChromaDB is reported
in the startup log and asserted by integration tests. It is not exposed over
HTTP.

**Why.** The Interface Contracts define exactly nine endpoints and no health
route. Inventing one would have broken the rule that the contracts are the
source of truth, for a convenience rather than a requirement.

**Impact.** There is no HTTP readiness probe. Checking that a running backend
is healthy means reading its log or running the integration tests. If we ever
containerise the backend or put it behind a load balancer, we will want one.

**Mitigation.** Accepted for the alpha. If ON-49 or deployment needs a probe,
raise it as a contracts change with the team rather than adding an endpoint
quietly.

---

### TD-04 — The integration tests are opt-in

**Taken:** 11 November 2026, in ON-9 · **Status:** Mitigated · **Ticket:** ON-49

**What.** `backend/pyproject.toml` sets `addopts = "-m 'not integration'"`, so
the tests that talk to PostgreSQL and ChromaDB are deselected by default. They
run only with `pytest -m integration`.

**Why.** It keeps the default suite fast and lets a teammate run the tests
without Docker running.

**Impact.** The only tests that prove the backend can reach its stores do not
run unless someone remembers the flag. They can break and stay broken without
anyone noticing, which is the worst property a test can have.

**Mitigation.** Paid back in ON-49. The `integration` job in
`.github/workflows/ci.yml` starts PostgreSQL and ChromaDB as service
containers on the image versions `docker-compose.yml` pins, applies the
migration with `alembic upgrade head`, and runs `pytest -m integration`. They
stay deselected locally, so the fast suite is still fast and Docker is still
optional on a developer machine, but they can no longer break unnoticed.

---

### TD-05 — Generated PDFs are committed

**Taken:** 11 November 2026, in ON-12 · **Status:** Accepted

**What.** `data/handbook/pdf/*.pdf` are build output from
`scripts/build_handbook_pdfs.py`, committed to the repository.

**Why.** The contracts accept PDF and TXT, and the alpha smoke test needs real
PDFs to upload. Generating them at test time would put `reportlab` on the
critical path of every checkout.

**Impact.** Binary files in the history, and an edit to a TXT without
rerunning the script leaves the PDFs stale.

**Mitigation.** `test_pdf_is_readable_and_matches_its_source` fails if the two
drift, so staleness is caught rather than shipped. If CI gains a build step,
generate them there and stop committing them.

---

### TD-06 — The Chroma client and server versions are coupled by hand

**Taken:** 11 November 2026, in ON-9 · **Status:** Open

**What.** `backend/pyproject.toml` pins `chromadb>=1.5,<2` and
`docker-compose.yml` pins `chromadb/chroma:1.5.9`. The two must be upgraded
together.

**Why.** A 1.x client speaks `/api/v2` and cannot talk to an 0.6.x server. We
found this by pinning them independently and watching the connection fail.

**Impact.** Upgrading one without the other breaks every retrieval path, with
an error that does not obviously point at a version mismatch.

**Mitigation.** A comment in `docker-compose.yml` records the constraint. A CI
integration job (TD-04, ON-49) would catch a mismatch automatically, which is
the real fix.

---

### TD-07 — Python 3.14 is not supported

**Taken:** 11 November 2026, in ON-9 · **Status:** Open

**What.** `requires-python = ">=3.12,<3.14"`.

**Why.** Not every dependency publishes 3.14 wheels yet, and 3.14 is the
default interpreter on at least one developer machine — so the cap is load
bearing, not theoretical.

**Impact.** Contributors must install an older Python. A teammate who misses
this gets a confusing build failure during `pip install` rather than a clear
message.

**Mitigation.** The README states the supported versions. Lift the cap once
the dependencies publish 3.14 wheels, and remove this entry when we do.

---

### TD-08 — Lint configuration sits under `backend/` but covers the repository

**Taken:** 11 November 2026, in ON-12 · **Status:** Open

**What.** The `ruff` configuration lives in `backend/pyproject.toml`, but
there is Python in `scripts/` and `tools/` too. Linting those requires
`ruff check --config backend/pyproject.toml scripts tools`.

**Why.** The backend was the only Python in the repository when the config was
written. Moving it was out of scope for the tickets that added the other
directories.

**Impact.** It is easy to run `ruff check .` from `backend/` and believe the
repository is clean when two directories were never looked at. CI will have to
know the flag as well, which is a thing to get wrong once.

Worse, the two invocations disagree. Running from `backend/`, ruff treats
`app` as first-party and the import blocks in `backend/tests/` are correctly
sorted; running from the root with `--config backend/pyproject.toml`, it does
not, and reports those same files as unsorted. So there is currently **no
single command that lints the whole repository cleanly** — which is an
unpleasant thing to discover while writing a CI job.

**Mitigation.** Move the `ruff` configuration to a root `pyproject.toml` or
`ruff.toml` so a bare `ruff check .` covers everything. Small; no ticket yet.

---

### TD-09 — The frontend is a placeholder

**Taken:** 11 November 2026, in ON-9 · **Status:** Open · **Ticket:** ON-62

**What.** Every page is a placeholder. As of ON-65 the frontend has design
tokens, a component library, an application shell, routing and role guards —
but no page does anything, because none of them exists yet and there is no
API client to talk to the backend with.

*Updated 12 November 2026.* When this entry was written in ON-9 it said
"no routing, no API client, no design tokens and no styling beyond a base
font". Three of those four have landed; the API client has not, and that is
the one the sentence below about an unproven path depends on.

**Why.** ON-9 was scaffolding only. The interface is epic ON-62, which builds
tokens (ON-63), then shared components (ON-64), then the app shell (ON-65),
then the pages — deliberately in that order.

**Impact.** Nothing has yet gone from a click in the browser to a row in the
Main Database. The API client (ON-38) does not exist, so no page can talk to
the backend, and the whole frontend-to-backend path is unproven — including
the error shapes the contracts define, which no page has ever had to render.
A production build of the frontend currently has no way to sign in at all,
since the only sign-in is the development stub (see TD-18).

**Mitigation.** ON-38 next, which brings the login page and the API client
together and proves one path end to end, then the remaining pages. The
placeholder each route renders names the ticket that replaces it, and the
quality rule is that placeholder content goes as soon as the real thing
exists.

---

### TD-10 — No migration tooling for the Main Database

**Taken:** 11 November 2026, in ON-9 · **Status:** Mitigated · **Ticket:** ON-11

**What.** `backend/app/db/session.py` creates a SQLAlchemy engine, a session
factory and a declarative `Base`. There are no models, and no decision has
been made about how schema changes will be applied.

**Why.** The schema is ON-11, which was blocked by the scaffold. Choosing
migration tooling before there was a single table would have been guessing.

**Impact.** This is the entry most likely to bite after the alpha. The first
schema change against a database holding data has no upgrade path, and
"recreate the database" stops being acceptable the moment anyone has
uploaded documents they care about.

**Mitigation.** Paid back in ON-11, in the same pull request that created the
schema rather than in a later one. Alembic owns the tables: `alembic upgrade
head` is the setup step, `backend/migrations/versions/` is the history, and
every revision has a working `downgrade`. A test fails if the models and the
migrations disagree, so the gap this entry warned about — a schema that
exists in code and not in the database — is now a failing test rather than a
discovery in production.

**Left over.** Nothing enforces that a migration is *safe* on a table that
already holds rows: adding a `NOT NULL` column without a default still locks
and fails. That is a review question until there is data worth protecting.

---

### TD-11 — The watcher parses test output with regular expressions

**Taken:** 11 November 2026, in the development watcher · **Status:** Accepted

**What.** `tools/watch/run.py` extracts progress and pass/fail counts by
matching patterns against pytest and vitest console output.

**Why.** It works with any command and needs no plugin wired into either test
runner. A structured reporter would have meant per-tool integration for a
development convenience.

**Impact.** A change to pytest's or vitest's output format silently stops
progress updating. A command the patterns do not recognise shows no
percentage.

**Mitigation.** Accepted. It degrades honestly: an unrecognised command still
shows its state, elapsed time, exit code and full output, so the watcher is
never wrong, only less detailed. Switch to pytest's JSON report if this
becomes a nuisance.

---

### TD-12 — The Jira board snapshot is only as fresh as the last sync

**Taken:** 11 November 2026, in the development watcher · **Status:** Accepted

**What.** The watcher's board panel reads `.watch/board.json`, which the
assistant writes as it reads Jira. With no credentials configured, nothing
else updates it.

**Why.** The alternative is a Jira API token on disk by default, which is a
real cost for a convenience.

**Impact.** The board panel can be stale when nobody is working, and a stale
board read as current would be worse than no board at all.

**Mitigation.** The panel header always shows how long ago it synced, so
staleness is visible rather than silent. Setting `JIRA_EMAIL` and
`JIRA_API_TOKEN` in `.env` turns on live polling for anyone who wants it.

---

### TD-13 — Nothing automated proves the Embedding API still answers

**Taken:** 11 November 2026, in ON-10 · **Status:** Open

**What.** `scripts/check_embedding_api.py` is the only thing that makes a
real request to the Embedding API, and a person has to run it by hand.
`backend/tests/test_embedding_api_check.py` covers every branch of the
script with the transport replaced, so the suite never leaves the machine.

**Why.** A real embedding request needs a paid key. Putting one in CI means
a repository secret and a bill that grows with every push, and putting one
in the default test run means teammates without a key see failures that say
nothing about their change.

**Impact.** A revoked key, a renamed model or a provider breaking change
will not show up until somebody runs the script or until the Embedding
Client (ON-41) fails at upload time with a less obvious error. The 1536
dimension width is also asserted only against our own setting, not against
what the provider actually returns, unless the script is run.

**Mitigation.** The script exists, is one command, and is named in the
README and in `.env.example` next to the key. When ON-49 builds the
pipeline, add a job that runs it only when an `EMBEDDING_API_KEY` secret is
present, so forks and teammates are unaffected and the main repository
still gets the signal.

---

## How to add an entry

Add it in the same pull request as the shortcut. An entry written later is an
entry that does not get written.

1. Take the next `TD-<n>`.
2. Add a row to the index and a section below, in ID order.
3. Fill in all four fields. They are the point of the log:

   - **What** — what was actually done, naming the file or setting, so a
     reader can find it.
   - **Why** — the pressure that made it the right call at the time. Not an
     apology; the reasoning.
   - **Impact** — what it costs us, concretely. "This is not ideal" is not an
     impact. "The only tests that prove X do not run unless someone remembers
     a flag" is.
   - **Mitigation** — what pays it back, and the ticket if there is one.

4. Set the status: `Open`, `Accepted` or `Mitigated`.

When a debt is paid, set the status to `Mitigated` and say what fixed it —
rather than deleting the entry. The Refinement Report needs the history, not
just the current state.

`backend/tests/test_technical_debt_log.py` checks the structure: every entry
has all four fields, the index and the sections agree, IDs are unique and in
order, and statuses are valid. It does not check that entries are honest —
only we can do that.

---

### TD-14 — The token gallery is kept out of the build by convention

**Taken:** 11 November 2026, in ON-63 · **Status:** Mitigated · **Ticket:** ON-49

**What.** The development token gallery is excluded from the production
bundle by two source-level conventions rather than by a check on the build
output: the guard in `App.tsx` must be written as the literal
`import.meta.env.DEV && ...`, and `TokenGallery.tsx` must import its
stylesheet with `?inline`. Tests assert both strings are present in the
source. Nothing inspects `dist/`.

**Why.** Running `vite build` inside the unit test suite would add several
seconds to every `npm test`, and the frontend has no CI job yet (ON-49) where
a slower, build-level check would be free.

**Impact.** The tests prove the two conventions are still written down, not
that the bundle is clean. A third way to leak the gallery — a new import of
it from shipped code, say — would pass every test. The leak is small (about
2 kB of CSS and 4 kB of JavaScript) and is a development page, not a
security boundary, but it is dead weight in a build that is meant to be the
alpha.

**Verified by hand on 11 November 2026:** after `npm run build`, neither
`gallery-swatch` nor any gallery string appears in `dist/assets/*.js` or
`dist/assets/*.css`, and the stylesheet dropped from 6.25 kB to 4.18 kB once
the `?inline` import replaced the plain one.

**Mitigation.** Paid back in ON-49, one ticket later. The frontend job builds
and then greps `dist/` for `gallery-swatch`, failing the run if it is there.
That is a check on the artefact that actually ships, so it catches a third
way of leaking the gallery as well as the two the source-level tests know
about.

---

### TD-15 — The pipeline has no deployment stage

**Taken:** 11 November 2026, in ON-49 · **Status:** Accepted · **Ticket:** ON-49

**What.** ON-49 asks for build, automated tests and deployment. The pipeline
does the first two. It ends by uploading the built frontend as a run
artefact; nothing is deployed anywhere.

**Why.** There is no environment to deploy to. The alpha is run locally from
the README, the backend needs PostgreSQL and ChromaDB, and no hosting has
been chosen or paid for. A deploy step pointing at nothing would be a green
check that means nothing, which is worse than an absent one.

**Impact.** "CD" in the pipeline's name is aspirational. Nobody can install
the alpha from a URL; a reviewer follows the README. The build artefact is
the closest thing to a release and expires after 7 days.

**Mitigation.** Accepted for the alpha. If a host is chosen later, the
frontend job already produces the artefact a deploy step would publish, and
the backend would need a container image, which does not exist yet either.

---

### TD-16 — Every component's CSS ships, used or not

**Taken:** 12 November 2026, in ON-64 · **Status:** Accepted · **Ticket:** ON-65

**What.** Each component imports its own stylesheet for the side effect
(`import './Button.css'`). Rollup has to keep a side-effect import even when
it drops the module that made it, so a component's CSS is in the bundle from
the moment the component exists — whether or not any page renders it. Right
now no page does: the shell is ON-65 and the pages come after it, so the
alpha build carries about 11 kB of CSS for components nothing uses yet.

**Why.** The alternative is the `?inline` trick the development galleries
use, which turns the stylesheet into a string the component injects into a
`<style>` tag. That works for one development page rendered once. For a
library it means every instance of a component carrying its own stylesheet
into the DOM, styles arriving after first paint, and no single stylesheet
for the browser to cache — a worse trade for a saving that disappears as
soon as the pages exist.

**Impact.** Small and temporary while the pages are built. The lasting part
is that a component which is *never* used keeps its CSS in the bundle for
good, and nothing says so: the size test checks what is in a stylesheet, not
whether anyone needs it.

**Mitigation.** Self-resolving as ON-65 and the page tickets consume the
library. If a component turns out to be unused once the pages are done, the
honest fix is to delete it rather than to tune the bundler. The CI job
already greps `dist/`, so a check for a component class that appears in the
CSS and nowhere in the JavaScript could be added there cheaply if this ever
matters.

---

### TD-17 — CitationChip is a button that does nothing yet

**Taken:** 12 November 2026, in ON-64 · **Status:** Mitigated · **Ticket:** ON-48

**Closed 17 November 2026, in ON-48 — but not as predicted.** The
mitigation below assumed the chat page would supply the handler. It
cannot: opening a section needs an endpoint that reads one, and the
Interface Contracts define exactly nine endpoints, none of which does.
So the chat page renders each chip `disabled` instead. That removes the
harm this entry actually describes — a disabled button is not a focus
stop, so there is no longer a keystroke that leads nowhere — and keeps
the chip a button for whenever a tenth endpoint is agreed. Turning it
into plain text, the other option offered below, would have thrown away
the affordance for the same result.

**What.** ON-64 asks for the citation chip to be focusable. It is rendered
as a `<button>` with an optional `onClick`, and until the chat page wires
that handler, a keyboard user can tab to it, press it, and get nothing.

**Why.** The alternative was a `<span tabindex="0">`, which is worse: it
takes the same keystroke and announces nothing about what it is. A button at
least says it is pressable, and the chip is going to become pressable — ON-48
hangs "show me that section" off it.

**Impact.** One focus stop per citation that leads nowhere, in the window
between this ticket and ON-48. Up to five of them under an answer, since
retrieval returns the top five sections.

**Mitigation.** ON-48 supplies the handler. If that slips past the alpha,
the chip should stop being a button and become plain text until it does
something, which is a one-line change in `CitationChip.tsx`.

---

### TD-18 — The session is a development stub and a refresh signs you out

**Taken:** 12 November 2026, in ON-65 · **Status:** Mitigated · **Ticket:** ON-38

**What.** There is no real sign-in. The login page offers two buttons —
Continue as Employee, Continue as HR administrator — that put a made-up
session into React state, and the shell reads the role from there. The
session is in memory only, so a page refresh signs you out. In a production
build the buttons are gone and there is no way in at all.

**Why.** The epic's build order puts the shell before the pages, and the
shell is a role-based layout: it cannot be built, looked at or tested
without a role to drive it. The alternative was to block ON-65 on ON-36 and
ON-38, which would have stalled the whole UI sequence behind the Auth
Service. The ticket itself says to use a stubbed session context until
ON-38 lands.

Keeping the session in memory is the other half of the same decision. Where
a token is kept, and for how long, is ON-38's call; writing a second answer
here would mean either changing it later or quietly keeping both.

**Impact.** Anyone trying the alpha from a build cannot sign in. In
development, a refresh during a long session costs you your place. The guards
are real but they guard a fiction: until ON-38, nothing has ever checked a
password, and until Auth Check sees a token, nothing has enforced a role
anywhere that matters.

**Mitigation.** *14 November 2026, ON-38:* paid back, and not quite the way
this entry predicted.

The real form is in, against `POST /api/auth/login`. The two development
buttons were **deleted** rather than left behind the `import.meta.env.DEV`
literal: a password-free way in that only works in development is still a
password-free way in that somebody eventually ships, and there is now a real
Auth Service to sign in against. The CI grep for `"Continue as Employee"`
went with them, and the test that asserted the literal was present now
asserts the opposite — that nothing in the login page skips the password.

The refresh is fixed too, by `sessionStorage` rather than by the in-memory
session this entry described. What that costs is **TD-24**.

One prediction here was wrong and worth noting: this entry said ON-38 would
map the login response onto "the same `Session`". It did not. The endpoint
returns the token and nothing else, so the session is now *derived* from the
token rather than stored next to it — one piece of state instead of two,
because two can disagree, and the way they disagree is an interface showing
somebody as signed in while the header carries a token the server has
stopped accepting.

---

### TD-19 — A login token cannot be withdrawn once issued

**Taken:** 12 November 2026, in ON-36 · **Status:** Accepted · **Ticket:** ON-14

**What.** Login tokens are signed JWTs carrying the user id, email, name and
role. The server keeps no record of them, so there is no list to remove one
from: a token is valid until it expires, even if the account it names is
deleted, has its role changed, or has its password reset.

**Why.** The Interface Contracts say the Main Database holds six things —
users, documents, sections, chat logs, feedback and escalations — and a
sessions table is not one of them. Storing issued tokens would mean adding a
concept the design does not name, and `docs/` is the source of truth. A
stateless token also lets Auth Check answer "who is this and may they" from
the request alone, with no database round trip on every call, which is what
the architecture diagram shows at step 2.

**Impact.** A leaked token works until it expires. Revoking access in a
hurry means rotating `AUTH_SECRET_KEY`, which signs every holder out at
once, not just the one. A role change does not take effect until the person
next logs in — relevant because the role in the token is what Auth Check
reads, so somebody promoted to HR administrator keeps seeing the Employee
navigation until their token expires.

**Mitigation.** The token's life is the only limit, so it is short:
`AUTH_TOKEN_TTL_MINUTES` defaults to 720, one working day. The signing key
is server-side only, never reaches the browser bundle, and has no committed
default — in production the backend refuses to start without one. Rotating
it is the break-glass revocation, and it is one environment variable. If
per-token revocation turns out to be needed after the alpha, the smallest
honest version is a `jti` claim and a short deny list, which is a change to
ask about rather than to make quietly.

---

### TD-20 — Nothing limits failed login attempts

**Taken:** 12 November 2026, in ON-36 · **Status:** Mitigated · **Ticket:** ON-37

**What.** As first written, the Auth Service would check as many passwords
as it was asked to: no attempt counter, no lockout, no delay that grows,
and no rate limit in front of the endpoint. ON-37 added one the same day —
see the mitigation, which also says what the limit does *not* cover.

**Why.** ON-36 builds the Auth Service and ON-37 the endpoint; a rate limit
belongs at the edge, in front of the route, and neither the architecture
diagram nor the Interface Contracts name a component that does it. Inventing
one here would have meant inventing an endpoint's behaviour inside a service
ticket.

**Impact.** An attacker who can reach the API can guess passwords as fast as
the server will hash them. scrypt is what makes that expensive rather than
free — roughly a quarter of a second of one core per attempt, so a few
hundred guesses a minute per core rather than millions — but expensive is
not prevented, and the same cost is also a way to exhaust the server's CPU
by asking it to hash.

**Mitigation.** *12 November 2026, ON-37:* `POST /api/auth/login` now
limits failures to ten per address and ten per client in a fifteen-minute
sliding window, checked **before** any password is hashed — so a refused
request costs about 3 ms instead of 370 ms, which answers the second half
of the impact above as well as the first. A success clears both counts. The
number of keys tracked is capped, because a limiter that grows a dictionary
per attempted address is itself a way to exhaust the server's memory.

Three things it still does not do, and they are the reason this entry is
worth reading rather than closing. The count lives in the process, so two
uvicorn workers each allow the full ten and a restart forgets everything —
run one worker for the alpha. Behind a proxy, `request.client.host` is the
proxy, so every caller shares one client bucket; `X-Forwarded-For` is
deliberately not trusted, because anyone can set it and trusting it would
let an attacker hand themselves a fresh allowance per request. And a
distributed attempt from many addresses still gets ten guesses each. The
shape of the fix for all three is the same code against Redis plus a
trusted-proxy setting, which is a change to ask about rather than to make
quietly.

scrypt's cost remains the floor underneath all of it: the same parameter
that protects a stolen password table also prices an online guess.

**Mitigation.** *7 December 2026, ON-73:* the per-address limit above was
itself the attack. A tight limit on an address means ten wrong guesses
from anybody at all keep that address's owner out for fifteen minutes, and
the HR administrator's address is the one an attacker can guess — so a
stranger could keep HR out of their own system with ten requests a quarter
of an hour, from one machine.

There are now three counters on each request and only one is tight: the
**pair** (one client guessing at one address, ten failures), and ceilings
ten times as loose on the **client** and on the **address** (a hundred
each, same window). Which counter is tight is decided by who a lockout
hurts: spending a pair's allowance refuses one machine at one address and
nobody else, while spending an aggregate's refuses people who did nothing.
A success clears the pair and the address ceiling and deliberately leaves
the client's standing.

The first attempt at this is worth recording, because it looked right and
was not. It deleted the pair counter, reasoning that a pair's failures can
never outnumber its client's — true only of counters nobody resets. A
success cleared the client's count, every employee has an account, and the
attacker picks when to succeed: nine wrong guesses at HR's address, one
real login to their own account to hand the counter back, eleven times
round, and the full hundred failures land on HR's address from a single
machine. The attack had become ten times more expensive rather than
impossible, and the shipped comment asserted it was impossible. The pair
counter is what caps one client's contribution to the address ceiling, and
it can only do that because clearing it needs a successful login at that
address — the password the attacker does not have.

Two limits remain, both now written out at `_client_key` in
`backend/app/api/auth.py` rather than only here. A client is identified by
the connection's peer address, so **behind a reverse proxy every client
collapses into one counter** and the headline defect returns with no
symptom until someone is locked out; closing that needs a trusted-hop
setting, which is a deployment decision. And `AttemptLimiter` is in
process with least-recently-used eviction at 4096 keys, so the cap on one
client's contribution is best-effort: a restart, a second worker, or
enough distinct keys forgets it. Cycling the table from one client would
take roughly twenty windows — about five hours — at the shipped numbers.

*Also closed by ON-73:* an oversized password used to be refused in about
0.1 ms when the address had no account and about 120 ms when it did, so
the timing said which of our employees have accounts. Both paths now cost
the same work.

---

### TD-21 — Auth Check guards routes, not rows

**Taken:** 14 November 2026, in ON-14 · **Status:** Open · **Ticket:** ON-16

**What.** Auth Check answers one question: may *this role* reach *this
endpoint*. It does not ask whether this particular person may see this
particular record. `GET /api/escalations` is open to both roles because the
contracts put both the HR Inbox Page and the Chat Page on it — so as things
stand, any employee's token reaches the endpoint that lists escalations,
and nothing at the door distinguishes their own from everybody else's.

**Why.** The architecture diagram puts Auth Check in front of the API, where
it sees a method and a path and no data. Deciding which rows come back means
reading them first, which happens inside the endpoint. Teaching the door to
reason about rows would mean either querying the database twice or moving
the endpoint's logic into the door, and both are worse than the gap.

**Impact.** Until the escalation endpoints filter, an employee who calls
`GET /api/escalations` directly — not through the Chat Page, which will ask
only for their own — would see other employees' questions to HR. Those are
exactly the questions somebody was uncomfortable enough about to escalate.
Nothing in the alpha surfaces this in the interface, which makes it the kind
of gap that is found by a reviewer with curl rather than by a user.

**Mitigation.** ON-16 builds `GET /api/escalations` and owns the filter: an
Employee's token gets their own escalations, an HR administrator's gets all
of them, decided from `claims.user_id` and `claims.role` which Auth Check
has already verified and left on the request. ON-21's HR Inbox reads the
same endpoint. Until that lands the endpoint does not exist at all, so the
gap is real but not yet reachable — which is the one good reason to write it
down now rather than discover it later.

---

### TD-22 — Nothing inspects what is inside an uploaded document

**Taken:** 14 November 2026, in ON-39 · **Status:** Mitigated · **Ticket:** ON-40

**What.** An upload is checked three ways — it begins `%PDF-` or contains no
NUL bytes, it is not empty, and it is under the size limit — and then it is
written to File Storage as it arrived. Nothing scans it for malware, and
nothing bounds what the file will cost to parse. ON-40 then hands it to a
PDF library.

**Why.** The magic-byte check is what stops the mistake this project will
actually make — somebody uploading a .docx renamed to .pdf, which would be
stored happily and then fail silently at extraction. Scanning is a different
problem, needs a scanner the team does not have, and is not something the
architecture names. The endpoint is HR-only, so the people who can reach it
are the two or three administrators the system is for.

**Impact.** A PDF crafted to be expensive to parse — deeply nested objects,
a compression bomb — is a 10 MB upload that could cost far more than 10 MB
of memory when ON-40 opens it, in-process, with no timeout. That is a denial
of service available to anybody holding an HR administrator token, which for
the alpha means anybody holding the seeded HR password.

**Mitigation.** *14 November 2026, ON-40:* the other half is in. Extraction
stops at three bounds and says which one it hit — `PDF_MAX_PAGES` (200),
`EXTRACTION_MAX_CHARACTERS` (one million) and `EXTRACTION_TIMEOUT_SECONDS`
(15), the last checked **per page** rather than once at the end, because the
point is to stop doing the work rather than to find out afterwards that it
was done. A page that will not parse is skipped with a log line instead of
failing the document; a PDF that will not open at all, or that has no text
layer, is a `422` and the upload is undone.

What is still true is the first sentence of **What**: nothing scans an
upload for malware, and nothing will before the alpha. The bound is on what
parsing may cost, not on what the file may contain. The endpoint remains
HR-only and the alpha is not on the public internet, which is what makes
that acceptable rather than merely convenient.

---

### TD-23 — The 20-second timeout stops the wait, not the call

**Taken:** 14 November 2026, in ON-45 · **Status:** Accepted · **Ticket:** ON-18

**What.** `LLMProvider.generate(prompt)` is an ordinary blocking call, and
Python gives no way to interrupt one from outside. The LLM Gateway runs it
on a daemon thread and stops waiting after twenty seconds — but the thread
carries on until the provider returns on its own. A provider that never
returns leaves a thread behind for the life of the process.

**Why.** The contracts fix the twenty seconds and fix `generate(prompt)` as
the whole interface, so the provider is not given a timeout to honour and
could not be trusted with one anyway: a provider that is not answering is
not going to enforce a limit on itself. Stopping the wait is the part that
matters to the employee, and it is the part that can be done from here.

**Impact.** Each timed-out request costs a thread until its provider
returns. Twenty of them against a wedged local model is twenty threads, and
if the model is wedged because it is out of VRAM they will not return.
Nothing bounds how many can accumulate. It is a slow leak rather than a
crash, and the thing it would eventually exhaust is memory. The daemon flag
at least means a hung provider cannot stop the backend exiting, which an
executor-managed thread would have done.

**Mitigation.** The real fix belongs to whoever writes the Real LLM Client
(ON-18): an HTTP client with its own socket and read timeouts, set below the
Gateway's twenty seconds, so the call *returns* rather than merely being
abandoned. Then the Gateway's limit becomes the backstop it should be
instead of the only line of defence. Until then the Mock LLM always
returns, so nothing in the alpha leaks a thread unless a real provider is
wired in.

A note on how this was found: the first version used
`with ThreadPoolExecutor(...)`, whose `__exit__` calls `shutdown(wait=True)`
— so the pool joined the very thread the timeout had just given up on, and
the Gateway returned only once the provider did. The limit was not a limit,
and it read as correct. Only a test that measured the wall clock noticed.

---

### TD-24 — The login token is readable by script on the page

**Taken:** 14 November 2026, in ON-38 · **Status:** Accepted · **Ticket:** none

**What.** The login token is kept in `sessionStorage` and attached to each
request as an `Authorization: Bearer` header. Anything running as script on
the page can read it — so a cross-site scripting hole anywhere in the
frontend is also a session theft, for as long as the token lasts.

**Why.** It was a choice between three imperfect options. In memory only is
what ON-65 shipped and TD-18 is the complaint about it: a refresh signs you
out, which during a demo means losing your place whenever somebody reloads.
`localStorage` fixes the refresh and also survives closing the browser, on a
shared machine, until the token expires. `sessionStorage` fixes the refresh
and dies with the tab, which is the narrowest window that addresses the
actual complaint.

The textbook answer is an `httpOnly` cookie the page's JavaScript cannot
read. That needs the backend to set and clear cookies, and it brings CSRF
protection into scope — a second mechanism, on a deadline, for a demo that
is not on the public internet. It is also a slightly different reading of
the contracts, which say the API Client "sends requests with the login
token": a header is the natural reading of that sentence and a cookie is
not.

**Impact.** One XSS anywhere in the React application — a dependency, a
rendered-as-HTML string, a future page that interpolates a document name —
gives up a working session. The token carries the holder's role, so an HR
administrator's stolen token is HR access to upload and delete documents and
to read every escalation. There is no revocation (TD-19), so the thief has
it until it expires.

**Mitigation.** The window is the mitigation, and it is a real one rather
than a comforting one: the token lasts one working day (TD-19) and the
storage dies with the tab, so a token cannot be picked up from a machine
somebody walked away from once the browser is closed. React escapes
interpolated text by default, and nothing in the frontend uses
`dangerouslySetInnerHTML` — worth keeping true, and worth a lint rule if it
ever stops being obvious. Nothing is stored except the token: a test asserts
the password appears in no storage, no URL and no rendered markup.

If this moves past an alpha, the cookie is the answer, and it should be
decided alongside TD-19's revocation rather than separately — the two are
the same conversation about what a session is.

---

### TD-25 — The Admin Upload Page uses one of its three endpoints

**Taken:** 14 November 2026, in ON-42 · **Status:** Open · **Ticket:** ON-16

**What.** The Interface Contracts give the Admin Upload Page three
endpoints: `POST /api/documents`, `GET /api/documents` and
`DELETE /api/documents/{id}`. The page built in ON-42 uses the first one.
There is no list of what has been uploaded and no way to remove anything,
because neither endpoint exists on the server yet — only POST is
implemented.

**Why.** Listing and deleting are ON-16, which is blocked behind ON-15.
Writing the client functions now would mean shipping two calls that return
404, which is worse than their absence: a function that exists looks
callable, and the next person to need a document list would find one and
wire a page to it. So `api/documents.ts` has one function and says in its
own header why.

**Impact.** An HR administrator can upload a document and is told what
happened to it, and then has no way to see it again. Uploading the same
file twice produces two documents with no indication that the first one is
already there, and nothing in the interface can undo either. For the alpha
the upload is the demonstrable half of U1 to U4; for anybody actually
curating a policy library it is half a feature.

**Mitigation.** None in the interface, deliberately — a list the page
assembled from its own successful uploads would be a list that empties on
refresh and disagrees with the database, which is a worse answer than no
list. The server is the only thing that knows what documents exist, and it
will say so when ON-16 lands. Until then `scripts/` and `psql` are how
somebody checks, which is acceptable for a development database and not
acceptable for a user.

---

### TD-26 — An upload cannot be cancelled

**Taken:** 14 November 2026, in ON-42 · **Status:** Open · **Ticket:** none

**What.** `uploadWithProgress` takes an `AbortSignal` and honours it: it
aborts the request, stops listening, and rejects with an `AbortError` the
same way `fetch` does. The page passes no signal and offers no Cancel
button. So a large upload runs to completion whether or not anybody still
wants it, and navigating away from the page mid-upload leaves the request
going and its answer discarded.

**Why.** The cancel path is the easy half; deciding what a cancelled
upload *means* is not. The server does U2 and U3 in one request — it saves
the file, extracts the text and writes the sections before it answers — so
aborting after the last byte has gone out does not stop any of that. It
only stops this page hearing the result. A Cancel button that leaves a
document saved and indexed, while telling the person their upload was
cancelled, is a worse lie than no button. Doing it properly needs either a
`DELETE` to undo it (TD-25, ON-16) or a server that treats a dropped
connection as a reason to discard the upload, and neither is in this
ticket.

**Impact.** Somebody who picks the wrong 40 MB file waits for it. On a slow
connection that is a real wait with no way out but a browser reload, which
has the same problem — the bytes already sent still arrive, and the
document may well be stored. The capability is tested and present in the
transport, so the gap is in the page, not in the plumbing.

**Mitigation.** The size limit is the practical bound: the server refuses
anything over `MAX_UPLOAD_BYTES` and the browser stops sending as soon as
it is told to, so the worst wait is bounded by that limit rather than by
the file somebody chose. The abort path is covered by tests
(`api/upload.test.ts`) rather than left to rot, so wiring a button is a
small change when the question above has an answer — which it will have
once `DELETE /api/documents/{id}` exists.

### TD-27 — The Mock Embedder is lexical, not semantic

**Taken:** 14 November 2026, in ON-41 · **Status:** Open · **Ticket:** none

**What.** `EMBEDDING_PROVIDER=mock` embeds with the hashing trick: each
word is hashed into one of `EMBEDDING_DIMENSIONS` buckets with a sign, and
the vector is scaled to unit length. Two texts that share words land near
each other; two that share none do not. That is a **lexical** similarity,
not a semantic one. "Annual leave" and "paid time off" mean the same thing
and share no words, so the mock treats them as unrelated — which is the
entire job a real embedding model does.

**Why.** ON-18 fixes the rule for the LLM: keep the Mock LLM selectable
by configuration so CI and teammates without the model can still run the
system. The Embedding API needs the same thing and needs it more.
The LLM is a local model somebody might happen to have; the Embedding API
is a paid hosted service with one key on one machine. Without a stand-in,
CI cannot exercise the upload flow at all, Brad and Muhammed cannot run the
application they are building, and every retrieval test would be a billable
round trip. A real local embedding model was the alternative and is not
one: it would make `nomic-embed-text` a dependency of CI, at a different
vector width, and ON-10 settled that the Embedding API is hosted.

**Impact.** Retrieval *mechanics* can be tested against the mock — the
top-5 cut, the relevance threshold, the fallback below it, the shape of a
citation. Retrieval *quality* cannot. A question whose wording differs from
the handbook's will score badly under the mock and may well score fine
under the real provider, so a threshold tuned against the mock would be
tuned against the wrong distribution. Anything that judges whether the
right section was found (ON-24's evaluation questions in particular) has to
run against `EMBEDDING_PROVIDER=openai` or it is measuring the mock.

**Mitigation.** It cannot be selected by accident: `EMBEDDING_PROVIDER`
defaults to `openai`, an unknown name is an error rather than a fall back,
and choosing `mock` logs a warning every time saying retrieval quality is
not representative. `.env.example` says the same. A collection built with
one provider must not be queried with the other, which is a real hazard
with no guard yet — the vector widths happen to differ (1536 against
whatever `EMBEDDING_DIMENSIONS` is set to for the mock), so ChromaDB
refuses the mismatch rather than returning nonsense, but that is luck
rather than design.

### TD-28 — Vectors are written outside the SQL transaction

**Taken:** 14 November 2026, in ON-41 · **Status:** Open · **Ticket:** none

**What.** An upload writes to two stores that know nothing about each
other: the sections go to the Main Database and commit (U3), then the
vectors go to the Vector Database (U4). There is no transaction spanning
the two. If the process dies between the commit and the last batch of
vectors, the document and its sections exist and some of its vectors do
not, and nothing afterwards notices.

**Why.** ChromaDB has no transactions and nothing to enlist in a
PostgreSQL one, so a genuine two-phase commit is not available at any
price. The alternatives were to write the vectors first — which trades
orphaned vectors for orphaned sections, the worse of the two, because
vectors are what retrieval searches — or to make U4 a background job with
a retry, which is a queue, a worker and a visible "indexing" state on the
Admin Upload Page, none of which the Interface Contracts define and all of
which the contracts' single U1-to-U4 flow argues against.

**Impact.** The failure that is handled: if U4 raises, the endpoint
discards the whole upload — row, file, sections and any vectors already
written — and answers 500, so an HR administrator is told it did not work.
That path is tested, including the half-written case. The failure that is
not handled: the process being killed mid-write, where the discard never
runs. The result is a document listed on the Admin Upload Page whose later
sections can never be retrieved, with nothing to distinguish it from one
that indexed cleanly. Nothing reconciles the two stores, and nothing counts
them.

**Mitigation.** The write is idempotent — `upsert` keyed by section id, so
re-running U4 for a document is always safe and never duplicates. That
makes the repair trivial once something asks for it; what is missing is the
asking. A reconciliation command (count sections against vectors per
document, re-embed the difference) is perhaps thirty lines on top of what
ON-41 already provides, and `DELETE /api/documents/{id}` in ON-16 has to
call `forget_document` anyway, so the same ground gets walked again there.

**Mitigation.** *7 December 2026, ON-16:* the delete walks that ground and
chooses its order deliberately rather than inheriting one. It removes the
vectors first, then the row (its sections cascade), then the stored file
best-effort. The other order strands vectors permanently: nothing lists
them, nothing can retry them, and the Retrieval Service goes on ranking
them into its top five, where each one costs a slot and is then discarded
for having no section row behind it. That cost was measured, not argued —
with the vector removal taken out, a question aimed at a deleted document
came back with **two** sections instead of five, three slots having gone
to stranded vectors.

So a Vector Database that is down costs a refused 500 and a document that
is still listed, which Delete can be pressed on again. The docstring says
that rather than claiming the two stores are atomic, because they are not
and this entry is still open: the reconciliation command described above
is still what would close it.

### TD-29 — An existing ChromaDB collection cannot be moved to cosine

**Taken:** 17 November 2026, in ON-43 · **Status:** Accepted · **Ticket:** none

**What.** The Retrieval Service scores a match as `1 - distance`, which is
only true if the collection measures distance by cosine. ChromaDB's
default is `l2` — squared Euclidean — so `app/vectorstore/chroma.py` now
asks for cosine explicitly. It cannot ask for an existing collection to
change: `get_or_create_collection` ignores the metadata when the
collection is already there, hands back the old one, and says nothing. So
a collection created by an earlier build is refused at the point of use,
with a message naming it and the command to delete it. Putting it right is
a manual delete and a re-upload of every document.

**Why.** ChromaDB has no "change the distance function" operation; the
index is built around the metric. A real migration would mean reading
every vector out, creating a second collection, writing them back and
swapping the name — a few dozen lines, plus a way to run it, plus a way to
know it is needed. Against that: the alpha has one deployment, that
deployment's collection was empty when this landed, and the documents can
be re-uploaded through the UI in a minute.

**Impact.** Anybody who had vectors in an `l2` collection — nobody, at the
time of writing — loses them and re-uploads. Everybody else sees nothing.
The failure, if it happens, is loud and names its own remedy: uploads and
retrieval both stop with a message saying which collection is wrong and
what to run. Both are refused, which is deliberate; the wrong half of this
to leave working would be the half that quietly produces plausible scores.

**Mitigation.** The check itself, which is the point. It reads the space
back from the collection ChromaDB actually returned rather than trusting
the request, because those differ in exactly the case that matters, and it
refuses an unknown space as well as a wrong one. Three tests cover it,
including a collection that declines to say. If a reconciliation command
ever gets written for TD-28, re-embedding into a fresh collection is the
same work and would close this with it.

### TD-30 — The relevance threshold is tuned against the wrong embedding model

**Taken:** 17 November 2026, in ON-46 · **Status:** Open · **Ticket:** none

**What.** `RELEVANCE_THRESHOLD` ships at **0.22**. That number was
measured, not guessed: it is the value that best separated the evaluation
question set's twenty answerable questions from its ten unanswerable ones,
swept in 0.005 steps over the real stack. It was measured against the
**mock** embedder, which is lexical rather than semantic (TD-27), so it is
a threshold for a scoring distribution the shipped system will not have.

The measurement also says something worse than "this is the wrong model":
the two distributions **overlap**. Answerable questions scored between
0.234 and 0.503, median 0.408. Unanswerable ones scored between 0.080 and
0.417, median 0.273 — so the best unanswerable question outscores the
median answerable one. No threshold separates them. The best available
value gets 24 of 30 right; at 0.22 it refuses none of the twenty
answerable questions and still lets six of the ten unanswerable ones
through to the model.

**Why.** The Embedding API account has no credit, so the hosted model has
never returned a vector and its score distribution has never been seen.
The alternative was to ship a guessed number that looked authoritative, or
to ship nothing and leave the QA Controller unable to make the decision
the contracts give it. A measured number against the only provider that
runs, clearly labelled as such, is the honest version of a provisional
threshold — which is what ON-46 asked for.

**Impact.** Two different risks depending on who runs it. On the mock —
CI, teammates without a key, the alpha demo if it runs that way — six in
ten questions the handbook does not answer reach the model. On the hosted
model, the number is simply unvalidated: a semantic embedder should
separate these cases better than a lexical one, so 0.22 is more likely to
be too permissive than too strict, but that is reasoning rather than
measurement.

**Mitigation.** The threshold is not the only defence, and that matters
more than the number. The LLM Gateway drops any citation naming a section
the model was not given and treats an answer with no surviving citation as
a fallback, so a question that clears the threshold still cannot produce
an answer unanchored to an approved document. That second check does not
engage under the Mock LLM, which cites whatever it is handed, so the six
above are a measurement of the first defence alone.

Paying it back is one command once there is credit: the sweep is a
scratch script that uploads the handbook, runs all thirty evaluation
questions and prints the separation table, and it belongs in the
evaluation story (ON-23 / ON-24) along with the tuning itself.

**Mitigation.** *7 December 2026, ON-24: paid back.* The threshold is now
measured against the real provider — OpenAI `text-embedding-3-small` at
1536 dimensions — over all thirty questions, and the sweep is a committed
script (`scripts/run_evaluation.py`) rather than a scratch one, with the
per-question scores and the reasoning in
`docs/evaluation/results-2026-12-07.md`. `RELEVANCE_THRESHOLD` is 0.42.

The measurement found something worse than a wrong-provider number. **At
0.22 the threshold refused nothing at all**: the lowest score any of the
thirty questions produced against the real embedder was 0.325, so every
one of the ten questions the handbook does not answer reached the model.
The setting the contracts rely on to skip the LLM below the threshold had
no effect whatever in the configuration this project actually ships. At
0.42 all twenty answerable questions still reach the model and five of
the ten unanswerable ones are refused.

This entry closes, and the overlap it predicted is confirmed rather than
removed — see TD-47, which is the part that survives.

### TD-31 — A chat log does not record why it fell back

**Taken:** 17 November 2026, in ON-47 · **Status:** Open · **Ticket:** none

**What.** `chat_logs` records that an answer was a fallback, and not
which of the five ways it became one: below the relevance threshold,
nothing retrieved, the Embedding API or Vector Database failing, the
model timing out, the provider erroring, or output that failed the JSON
check. The QA Controller produces that reason, and the best score with
it; the Chat API writes neither.

**Why.** The table's columns come from ON-11, which took them from the
Interface Contracts' data table — "the question, the answer, the
citations, whether it was a fallback". Adding `reason` and `best_score`
means a migration and two columns the contracts do not name, and
the team agreed that the contracts are the source of truth and that
inventing fields is not a decision this build gets to make on its own.
Both are in the application log already, so nothing is lost permanently —
only the ability to query it.

**Impact.** ON-24 measures the fallback rate, and the number it can
produce from this table is a single total. "One in five questions is
unanswered" reads as a content problem and sends somebody off to write
more handbook. If most of those were really the Embedding API timing out,
that is an operations problem and the handbook was never the issue. The
two are indistinguishable in the table, and only the second one is
urgent.

Worth saying plainly: this matters more than it looks, because TD-30
already means the threshold is the least trustworthy part of the system.
The one measurement that would show it misbehaving is the one this table
cannot produce.

**Mitigation.** Every reason is in the application log, with the score,
so an answer to "why did these fall back" exists today — it is a grep
rather than a query, and it is bounded by how long the logs are kept,
which is nothing in particular. Adding the two columns is a small
migration plus one line in the Chat API; the part that needs a decision
is whether the contracts' data table can gain a field, which is Jared's
call and not a refactor.

### TD-32 — The most expensive endpoint has no rate limit

**Taken:** 17 November 2026, in ON-47 · **Status:** Open · **Ticket:** none

**What.** `POST /api/auth/login` is throttled, because ON-37 asked for it.
`POST /api/chat/ask` is not, and it is by far the more expensive of the
two: every call embeds a question through a paid API, queries ChromaDB,
and may hold a connection open for the LLM Gateway's full twenty seconds.
Any signed-in employee can make them as fast as their browser allows.

**Why.** ON-47 does not ask for one, the contracts do not describe one,
and the throttle that exists was built for a different shape of problem —
`login_max_attempts` counts failures per address, where this would need to
count successes per user. Reusing it would have meant changing a component
the login tests depend on, in a ticket about a different endpoint.

**Impact.** Three things, in rising order of how much they would annoy
somebody. Every uvicorn worker is single-threaded for the duration of a
model call, so a handful of concurrent questions is enough to make the
assistant feel broken for everyone else. The Embedding API is billed per
request. And a loop in a browser console is a bill and a denial of
service at the same time, from an ordinary employee account, with nothing
in the way.

For the alpha this is bounded by the audience: two teammates and a
marker, on one machine, with the Mock LLM. It stops being bounded the
moment the system is deployed anywhere with real accounts.

**Mitigation.** None in place. The ingredients exist — `app/api/throttle.py`
already does fixed-window counting and returns a `429` with `Retry-After`
— so the work is a per-user key and a row in the settings, maybe thirty
lines. The same ticket should decide whether the limit is per user or per
worker, because TD-20 already records that the login throttle is in
process and therefore per worker, and a second throttle with the same
property should say so once rather than twice.

### TD-33 — A refresh loses the conversation

**Taken:** 17 November 2026, in ON-48 · **Status:** Open · **Ticket:** none

**What.** The chat transcript lives in the Chat Page's own state. Every
chat is saved server-side the moment it is answered (ON-47, step 9), but
reloading the page, following a link and coming back, or opening the app
on a second device all start from an empty transcript. The answers still
exist in `chat_logs`; nothing can read them back.

**Why.** The Interface Contracts define exactly nine endpoints and none
of them lists chat history. Inventing an endpoint is not a decision
this build makes on its own, so the choice
was between a tenth endpoint nobody agreed and a page that is honest
about starting empty. The page is honest about it, including in the
README.

**Impact.** An employee who refreshes, or who clicks a link in an answer
and comes back, loses what they asked and what they were told. They can
ask again — questions are cheap and the answer is deterministic for the
same documents — but the fallback case is worse: a fallback is the one
answer with a next step attached ("Send to HR"), and losing it before
that step is taken loses the only trace the person had of the question
they could not get answered.

**Mitigation.** Nothing on the page. Two routes out, and the first is
not obviously worse: keep the transcript in `sessionStorage`, which
survives a refresh, is already where the login token lives, and needs no
endpoint — bounded by it being per-tab and per-device, and by the same
script-can-read-it caveat as TD-24. The second is a `GET /api/chat`
reading the employee's own chat logs, which is the honest fix and needs
Jared to agree a tenth endpoint.

### TD-34 — The question length limit is written down twice

**Taken:** 17 November 2026, in ON-48 · **Status:** Open · **Ticket:** none

**What.** `MAX_QUESTION_CHARACTERS` is 2000 in the LLM Gateway
(`backend/app/services/llm/gateway.py`) and 2000 again in the frontend's
chat client (`frontend/src/api/chat.ts`). Nothing checks that the two
agree.

**Why.** The frontend needs it to stop somebody mid-sentence rather than
after a round trip, and there is no shared source for a Python constant
and a TypeScript one to read. The alternatives were to generate a
TypeScript file from the settings at build time — a build step and a
generated file committed or not committed, both of which are their own
argument — or to let the page send anything and show the 422, which
means an employee discovers the limit by hitting it.

**Impact.** Bounded, and in the safe direction. The backend is the
authority: a question that gets past the page's check is still refused
there, and the page shows that refusal. So the two drifting produces a
worse experience, never a wrong answer — if the backend's limit drops,
the page lets somebody type past it and they get a 422; if it rises, the
page is stricter than it needs to be. Neither is silent, because both
ends tell the person a number.

**Mitigation.** A test at each end pins the literal 2000 rather than
comparing the constant with itself, so moving one and not the other
fails a test rather than passing quietly — which is most of what a
shared source would have bought. What is missing is a test that reads
both, and the only place that could live is CI, where both languages are
already installed. A dozen lines in the Integration job.

### TD-35 — One escalation per question is a convention, not a constraint

**Taken:** 17 November 2026, in ON-20 · **Status:** Open · **Ticket:** none

**What.** Sending the same fallback to HR twice returns the escalation
that already exists rather than opening a second one, so a double click
does not put the same question in HR's inbox twice. That is done by
reading first and writing only if nothing came back. There is no unique
constraint behind it: `escalations` has an index on `chat_log_id` and
nothing that says one open escalation per chat log. Two requests that
arrive close enough together can both read nothing and both insert.

**Why.** The constraint that would actually enforce this is a *partial*
unique index — unique on `(chat_log_id)` only where `status = 'open'`,
because a resolved escalation and a new open one for the same question
is a legitimate pair. PostgreSQL supports that; the SQLite the unit
tests run against supports it too, but Alembic's autogenerate does not
produce it and ON-11's schema is deliberately the same on both backends.
Adding it means a hand-written migration and a schema the two databases
agree on, which is a bigger change than the double click it prevents.

**Impact.** Small, and bounded by how it can happen. Two tabs, or a very
fast double click where the first request has not answered yet. The
result is two rows in the HR Inbox with the same question, which an HR
administrator resolves twice and finds mildly annoying. Nothing is lost
and nothing is wrong; the inbox is just untidy. The employee sees one
confirmation either way.

**Mitigation.** The read-then-write closes the common case, which is a
second press after the first has answered — by then the row exists and
is found. The button also disables itself while sending, so the only
route to a race is two tabs or a client that is not this page. A partial
unique index, with the insert told to ignore a conflict rather than
raise, would close it properly,
and ON-21 touches this table anyway for the HR Inbox, so the same ground
gets walked again there.

### TD-36 — A cold model load outlasts the Gateway's timeout

**Taken:** 17 November 2026, in ON-18 · **Status:** Open · **Ticket:** none

**What.** The Real LLM Client asks Ollama to keep the model resident
between questions (`LLM_KEEP_ALIVE`, 30 minutes). While it is resident an
answer takes about four seconds. Loading it does not: `qwen3:8b` took
**56 seconds** to load on this hardware, measured from cold. The LLM
Gateway gives up at the contractual 20, so the first question asked after
the model has been unloaded gets the HR fallback — for a question the
handbook answers perfectly well — and the second one, a moment later,
gets a real answer.

**Why.** The fix that works is to load the model before anybody asks: a
warm-up call when the backend starts, and something keeping it warm
afterwards. Both were out of scope for ON-18, and the startup one is not
as simple as it sounds — the backend currently starts in under a second
and blocking it for a minute on a model load would make `docker compose
up`, the test suite and CI all wait for something only the real provider
needs. Doing it in the background instead means a half-started backend
that answers some questions and falls back on others, which is worse than
the honest version of the same problem.

**Impact.** Narrow but confusing, and it will happen during a demo if the
demo starts with a pause. The employee sees the HR fallback with no
indication that trying again would work, and "it worked the second time"
is the kind of symptom that gets written off as flakiness rather than
investigated. It does not affect the mock provider, so CI never sees it.

**Mitigation.** `LLM_KEEP_ALIVE` is 30 minutes rather than Ollama's
default of 5, so the window where this can happen is six times narrower.
The Gateway logs the timeout with its reason, so the cause is in the log
even though the employee cannot see it. For a demo, ask one throwaway
question first — the model stays loaded for the next half hour. A startup
warm-up belongs with ON-24, which has to run the whole question set
through the real model anyway and will hit this on its first question.

### TD-37 — The alpha smoke test is not run by CI

**Taken:** 17 November 2026, in ON-26 · **Status:** Open · **Ticket:** none

**What.** `scripts/alpha_smoke_test.py` runs the whole alpha path
through HTTP against a real stack, and nothing runs it automatically. It
is a command somebody types. CI runs the 1,287 unit and integration
tests and none of the forty-eight checks in that script.

**Why.** It needs four things CI does not have: PostgreSQL and ChromaDB
with data in them, an OpenAI key with credit on it, and a 5 GB local
model on a GPU. The first is reachable — the Integration job already
starts both databases. The other two are not: the key is Jared's
personal one and must not go into repository secrets for a student
project, and no GitHub runner is going to hold qwen3 in VRAM. A version
that ran against the mock providers would pass without proving the one
thing the script exists to prove, which is that the *real* providers
work together.

**Impact.** Real but narrow. Everything the script checks that can be
checked without a model is already covered by the suite — the Gateway's
fallbacks, Auth Check, the upload refusals, the escalation rules. What
only the script sees is the real embedding provider and the real model
answering together, end to end, and that is exactly the part that breaks
for environmental reasons rather than code reasons: an empty API
account, an unloaded model, a changed endpoint. Those break silently
between runs and nothing notices until somebody types the command.

**Mitigation.** The script exits non-zero on any failure, so it is ready
to be a CI job the day there is somewhere to run it. Until then it is
run by hand before anything that matters — ON-27 for the alpha, ON-32
for the code freeze — and its output is committed under `docs/alpha/`
so the run that was actually made is on the record rather than
remembered. A cheaper half-step would be a nightly job on Jared's
machine; that is a scheduling problem, not a code one.

---

### TD-38 — The 90-day chat retention is stated but not enforced

**Taken:** 7 December 2026, in ON-76 · **Status:** Open · **Ticket:** ON-76

**What.** The Chat Page tells employees their questions are saved for HR to
review and kept for 90 days. Nothing keeps that promise. There is no
retention job, no scheduled purge and no deletion anywhere: a search over
`backend/app` and `backend/alembic` for retention, purge or a day-based
delta finds nothing. Chat logs are kept until somebody removes them by
hand.

**Why.** The review found the page said nothing at all about storage, which
was the worse problem — people ask an HR assistant things they would not ask
a colleague, and every question is stored against their name. Saying so was
a one-line change. Jared chose 90 days on 7 December 2026 when asked.
Building the enforcement is a scheduled job, which this project has no home
for yet, and inventing one inside a wording ticket would have been scope
nobody asked for.

**Impact.** A reader can reasonably infer that questions stop being kept
after 90 days, and they do not. If anyone checks the database against the
notice, the notice is wrong. The exposure grows with use rather than
staying flat, because nothing ever removes a row.

**Mitigation.** The notice says only "kept for 90 days" and never claims
deletion happens, which is the difference between an incomplete statement
and a false one. A test fails if deletion wording ever appears in that
constant, so the claim cannot be quietly strengthened to match an
enforcement that still does not exist. Closing it properly needs a periodic
job and a decision about whether an escalated question is deleted with its
chat log or kept as HR's record.

---

### TD-39 — The refusal backstop is matched on wording

**Taken:** 7 December 2026, in ON-72 · **Status:** Accepted · **Ticket:** ON-72

**What.** The Gateway asks the model for an empty answer when the retrieved
sections do not cover the question, and `check_output` turns an empty answer
into the HR fallback. Behind that is a backstop for a model that explains
instead, and the backstop reads English: it matches an answer whose whole
text is a refusal about the excerpt set.

**Why.** ON-72's acceptance criteria require a non-empty "the sections do
not cover this" reply carrying a real citation to become a fallback, so the
instruction change alone does not satisfy them. Nothing in the JSON the
model returns distinguishes a refusal from an answer, and adding a field to
say so would be inventing a field the Interface Contracts do not define.

**Impact.** Incomplete in both directions, and the directions are not
symmetric. A refusal phrased in wording the pattern does not list — "I could
not find this in the sections", or one that trails into a semicolon clause —
reaches the employee as an answer with no Send to HR button, which is the
ON-72 defect in a narrower set of wordings. The seven known let-through
phrasings are listed and tested so the gap is visible rather than implied.

The other direction is the one that was expensive. A first version matched
on `policy`, `handbook`, `documents` and `information` and destroyed correct
answers: "The policy does not provide overtime pay for exempt employees", a
true one-sentence answer cited to 3.4 OVERTIME, came back as the HR fallback
with the citation discarded, logged as normal operation. Four more of that
shape did the same.

**Mitigation.** The subject is now restricted to the excerpt set itself —
`section`, `sections`, `excerpt`, `excerpts` — because a refusal talks about
the extracts the model was handed while a real answer talks about the policy.
The seven destroyed answers are regression tests asserted end to end through
`LLMGateway.answer`. Erring toward letting a refusal through is deliberate:
a missed refusal needs the model to disobey an explicit instruction, while a
false positive destroys answers the handbook really gives, every time. The
durable fix is ON-24 measuring what `qwen3:8b` actually writes, and widening
the pattern from that evidence rather than from guesses.

---

### TD-40 — A duplicate upload is caught by name and size rather than content

**Taken:** 7 December 2026, in ON-74 · **Status:** Open · **Ticket:** ON-74

**What.** Uploading a document whose filename and byte size both match an
existing one is refused. The same bytes under a different name are stored
twice, and the check is a read followed by a write inside the request with
no unique constraint behind it.

**Why.** Comparing content needs a digest recorded at upload time, which is
a column, which is a migration and a schema decision. The filename-and-size
pair closes the case the review actually found — HR uploading the same file
again — without one.

**Impact.** A renamed copy still has its sections competing with the
original's for the top five, which is the defect this ticket is about: the
answers get worse the more carefully HR tries. And two administrators
uploading the same document at the same instant can both receive 201,
because nothing in the database enforces what the request checked.

**Mitigation.** The boundary is pinned by a test that asserts the same bytes
under a different name are *not* caught, so the limit is written down as
behaviour rather than left to be discovered. Sequential uploads, which is
the real case, are refused. Closing it properly means a content digest
column plus a unique constraint, so the race maps to the same refusal
instead of being checked in application code.

---

### TD-41 — Retrying an embedding batch lengthens the worst upload wait

**Taken:** 7 December 2026, in ON-74 · **Status:** Accepted · **Ticket:** ON-74

**What.** A failed embedding batch is retried twice after short pauses, so a
provider outage can hold an upload request open for about 31.5 seconds — three
attempts at the ten-second embedding timeout plus about 1.5 seconds of waiting
— where it used to fail after about ten.

**Why.** The review's finding was that one transient error discarded a whole
upload and HR re-uploaded a document that was fine. Retrying is the fix, and
retrying inside the request is the only option while uploads are synchronous.

**Impact.** During an outage an HR administrator waits up to about half a
minute to be told the upload failed. The common permanent failures — a bad
key, an exhausted account — still fail on the first answer, because those
are recognised and not retried.

**Mitigation.** The retry is scoped to the upload path: a first version put
it in the shared embedding client, where it also ran for `embed_question` and
added its backoff to the ask path, which the Gateway gives 20 seconds in
total. A test now asserts a failing `embed_question` is attempted exactly
once. If the upload wait itself becomes a problem, the attempts should be
capped by a time budget rather than a count, or the embedding timeout
lowered — both are settings changes rather than redesigns.

---

### TD-42 — The content security policy cannot carry frame-ancestors or reporting

**Taken:** 7 December 2026, in ON-79 · **Status:** Open · **Ticket:** ON-79

**What.** The policy ships as a `meta` tag in the built page. Browsers ignore
`frame-ancestors` and `report-to` in a meta tag, so the deployed page has no
clickjacking protection and reports nothing when a directive blocks
something.

**Why.** A meta tag is the only mechanism available from inside the bundle.
The alternative is a response header, which needs whatever host serves
`dist/` to set it — and this project has no deployment yet, so there is no
host to configure. ON-79 asked for a policy served with the production
build, and that is what a meta tag gives.

**Impact.** The page can be framed by another site, and a violation in
production would be visible only in the affected person's own browser
console. Everything else in the policy — script, style, connect, image,
font, base URI, form action and object sources — is enforced normally.

**Mitigation.** Both limits are written in the comment above the tag in
`frontend/index.html`, so whoever first deploys the built output sees them
before they need them. Closing it is two directives in a response header at
the edge; no change inside the bundle can do it.

---

### TD-43 — The connection pool size is a starting point and not a measurement

**Taken:** 7 December 2026, in ON-77 · **Status:** Open · **Ticket:** ON-77

**What.** The pool is now set explicitly rather than left at the library
default, at ten connections with five more on demand. Those numbers were
chosen, not measured.

**Why.** ON-77's criterion was that the size be set deliberately rather than
inherited, and the reason was a review worry that slow questions could
starve logins. Choosing a number required for that criterion is cheap;
establishing the right number needs a load test against the real stack —
Postgres, ChromaDB, the embedding API and a local model — which this ticket
had no way to run.

**Impact.** Small, and worth stating precisely so it is not mistaken for a
performance improvement. The values happen to match what SQLAlchemy would
have done anyway, so throughput is unchanged. What the change buys is that
the numbers are now visible and adjustable instead of implicit.

**Mitigation.** Both the setting's comment and the commit message say it is a
starting point and that nothing was load tested, so nobody reads it as a
tuned figure. The review's "fifteen slow questions could block logins" is
deliberately not repeated anywhere as fact, because it was never measured.
A real number needs a load test, which belongs with ON-24's evaluation work
where the real providers are already in play.

---

### TD-44 — Releasing the retrieval connection leans on how the QA Controller calls the Gateway

**Taken:** 7 December 2026, in ON-77 · **Status:** Accepted · **Ticket:** ON-77

**What.** A question no longer holds a pooled database connection while the
model thinks. The way it is done is that the endpoint injects a Gateway
wrapper which hands the connection back before calling through, rather than
splitting the QA Controller into a retrieval phase and a generation phase.

**Why.** The clean split is a change to `QAController.ask`, which was
another agent's file during this epic and is a larger change than the
finding needed. The wrapper achieves the behaviour the criterion asks for
without touching the Controller.

**Impact.** The fix is correct but coupled to two things about the Controller
that are true today and written down nowhere as a contract: that it calls
the Gateway exactly once per question, and that it does no database work
after that call. A future change to either would reintroduce the held
connection, and the coupling is not visible from the Controller's side.

**Mitigation.** A test asserts directly that no connection is held while the
model is working, and it fails whatever the cause — so the regression is
caught by measurement rather than by anyone remembering this note. The
coupling is stated in the wrapper's docstring and at the call site. The
durable fix is to split retrieval from generation in the Controller, which
is worth doing when something else needs that file.

---

### TD-45 — The browser timeout releases the caller without aborting the request

**Taken:** 7 December 2026, in ON-75 · **Status:** Accepted · **Ticket:** ON-75

**What.** The API client bounds a request at 30 seconds and fails the turn
retryably. It does not abort the underlying request: the browser finishes it
and the result is discarded.

**Why.** Releasing the caller is what the finding was about — an employee
sitting in front of a page that waits for ever on a server that stopped
answering. Threading an abort signal through means widening the tests that
currently assert a particular object is passed, so it is about ten lines
across the client and its tests rather than a one-line change.

**Impact.** A timed-out request holds a connection until the browser gives
up on its own. One per timed-out question, so negligible in practice, but it
is not cleanup anybody should assume happened.

**Mitigation.** The bound covers the whole exchange including reading the
body, which a first version did not — it raced only the fetch promise, which
settles when the headers arrive, leaving a server that stalls mid-body
unbounded. The 30 seconds is deliberately longer than the Gateway's 20 so a
slow but valid answer is never cut off, with the reason written beside the
constant and pinned by a test on the literal so it cannot be tidied down to
match.

---

### TD-46 — Several API test modules no longer run the application lifespan

**Taken:** 7 December 2026, in ON-73 and ON-77 · **Status:** Accepted · **Ticket:** ON-77

**What.** `tests/test_chat_api.py` and `tests/test_login_api.py` construct
their test client without entering it, so the application's startup and
shutdown hooks do not run for those modules.

**Why.** The lifespan opens a TCP connection to the Vector Database to
report whether the stores are reachable. When the databases are down that
connect is not refused — it sits unanswered — so every test in those modules
appeared to hang in fixture setup rather than failing. Skipping the lifespan
made them testable without a database, which is what the rest of the unit
suite already assumes; the shared client fixture in `conftest.py` does the
same thing for the same reason.

**Impact.** A future change that breaks startup will not be caught by these
modules. Nothing is lost today, because neither ever asserted anything about
startup, and `tests/test_connections.py` covers reaching the stores.

**Mitigation.** The reason is written into each fixture's docstring so the
next reader does not restore the context manager and wonder why the suite
stopped finishing. The real fix is upstream of the tests: a bounded startup
check or a connect timeout on the store probe, so an unreachable database
fails fast instead of hanging. That is worth doing — a production start
against a missing ChromaDB has the same shape — and it needs its own ticket.

---

### TD-47 — No threshold separates the evaluation set

**Taken:** 7 December 2026, in ON-24 · **Status:** Open · **Ticket:** ON-24

**What.** The relevance threshold exists so the QA Controller can skip the
LLM when nothing retrieved is close enough to the question. Measured over
the thirty-question evaluation set against the real embedder, **no value
of it does that job cleanly.** The two score distributions overlap:
answerable questions score 0.425 to 0.771, the ten the handbook does not
answer score 0.325 to 0.580, and the highest unanswerable question
outscores five of the twenty answerable ones. At the shipped 0.42, all
twenty answerable questions reach the model and five of the ten
unanswerable ones reach it too.

**Why.** The overlap is a property of the corpus and the embedding model,
not of the number. An unanswerable question in this set is unanswerable
because the handbook has a deliberate gap *near* the subject — "can I take
a sabbatical after five years" against a handbook with an unpaid-leave
section — so the closest section really is topically close, and a cosine
similarity cannot tell "about this subject" from "answers this question".
The best routing any threshold achieves is 27 of 30, bought by refusing
two real questions, which is the wrong trade: a refused real question is a
visible failure to an employee, while an unanswerable one that gets
through still has the Gateway behind it.

**Impact.** The threshold is one of two defences and it is the weaker.
Measured at 0.42: of the five unanswerable questions that clear it, the
LLM Gateway's output check declined four — the model returned no usable
answer or no verifiable citation — and **one got through both**. EVAL-29,
"Can I take a sabbatical after five years of service?", came back as: *"Yes,
you may take unpaid leave of up to 30 days after five years of service…"*
citing 4.7 UNPAID LEAVE, a real section which says nothing about
sabbaticals or five years. Neither word appears anywhere in the corpus.
That is the invented policy this whole design exists to prevent, reached
through both defences, once in thirty questions.

Under the Mock LLM the second defence does not engage at all: it cites
whatever it is handed, so all five got through.

**Mitigation.** The number is chosen to refuse no real question, so the
failure mode is "answers something it should have declined" rather than
"declines something it should have answered" — and the second is worse for
an employee who then has no answer and no reason. The evidence is written
up per question in `docs/evaluation/results-2026-12-07.md`, EVAL-29 quoted
in full, so nobody has to rediscover it.

What would actually close it is not a better threshold. The candidates are
a check that the retrieved sections contain the question's key terms
before the model is asked, or asking the model to judge whether the
sections answer the question as a separate step from answering it — both
design changes that need agreement rather than tuning. ON-34 writes this
up; it is the most important single result of the evaluation.

---

### TD-48 — The evaluation cannot be re-run by CI

**Taken:** 7 December 2026, in ON-24 · **Status:** Accepted · **Ticket:** ON-24

**What.** `scripts/run_evaluation.py` needs the Embedding API key, both
databases, the indexed handbook and a local model holding `qwen3:8b` in
VRAM. No GitHub runner has any of those, so the measurement behind the
shipped threshold is evidence rather than a test, and nothing notices if
it goes stale.

**Why.** The same reason as TD-37 for the alpha smoke test: a version that
ran against the mock providers would pass without measuring the thing the
script exists to measure, since the whole point is the real embedder's
score distribution.

**Impact.** Change `EMBEDDING_MODEL` and the threshold silently becomes a
number for a distribution the system no longer has — which is exactly what
happened between ON-46 and ON-24, and cost a setting that refused nothing
for three weeks without a single test failing. The script's logic is
covered by 47 tests against fixed inputs, so a change that breaks the
sweep is caught; a change that invalidates the measurement is not.

**Mitigation.** `backend/tests/test_config.py` pins the threshold literal
and its docstring names the model and the date it was measured against, so
a reader who changes the embedding model has the question put in front of
them at the one place they would edit. The raw per-question records are
committed as `docs/evaluation/results-2026-12-07.json`, so `--replay` can
re-derive the sweep without the network. Re-running it properly is one
command on a machine with the stack up, and it belongs with any change to
`EMBEDDING_MODEL` or the handbook.

---

### TD-49 — The feedback upsert has only run against SQLite

**Taken:** 7 December 2026, in ON-19 · **Status:** Open · **Ticket:** ON-19

**What.** `POST /api/chat/feedback` relies on the `one_rating_per_user`
unique constraint on `(chat_log_id, user_id)`: a second rating from the
same person updates the first rather than being refused or duplicated.
Every test of that path runs against the suite's in-memory SQLite. The six
PostgreSQL integration tests are deselected as usual (TD-04), so the
behaviour has never been exercised against the database that ships.

**Why.** The unit suite runs without Docker by design, which is what keeps
it usable for a teammate without the stack and fast enough to run on every
change. Writing a Postgres-only test for this one endpoint would make it
the only endpoint with that requirement.

**Impact.** Narrow but real. SQLite and PostgreSQL differ in how a
conflicting insert reports itself and in what state the transaction is
left in afterwards, so an upsert that reads correctly on one can raise on
the other. The visible failure would be an employee pressing the other
thumb and getting an error instead of a changed verdict — not data loss,
and not on the answer path.

**Mitigation.** The write goes through the Logging Service rather than the
endpoint, so there is one implementation to check rather than one per
caller. Closing it is a case in the existing opt-in integration set, which
already has Postgres available when it runs — perhaps fifteen lines, and it
belongs with the next thing that touches `backend/tests/test_connections.py`.

---

### TD-50 — An escalation row is shape-checked in the page, not in the API client

**Taken:** 7 December 2026, in ON-66 · **Status:** Open · **Ticket:** ON-66

**What.** `frontend/src/api/documents.ts` validates every field of every
row it returns, so a 200 carrying something that is not a list of
documents becomes a readable failure rather than a crash. `listEscalations`
does no such check, and its declared return type makes every caller trust
it. The dashboard therefore validates escalation rows itself, in
`DashboardPage.tsx` — a second copy of a pattern that already exists one
layer down, protecting one page.

**Why.** `api/escalations.ts` was not in ON-66's lane, and the page needed
the guard immediately: the same class of defect — an unexpected shape
reaching `.map` and blanking a page that has no error boundary — had been
found on the Documents page the day before. Writing the check where it was
needed was the available move.

**Impact.** Narrow now, wider later. The dashboard and the HR Inbox both
read escalations, and only the dashboard is guarded, so the Inbox would
still throw on a malformed body. And a second caller of `listEscalations`
has no reason to suspect it needs its own check, because the type says it
does not.

**Mitigation.** Move the check into `api/escalations.ts` beside the one in
`api/documents.ts`, which also lets the page drop its copy and import
`UnreadableListError` from where that error is actually raised rather than
from the documents module (see the note in ON-66's own decisions). It is
the kind of change that is five minutes while somebody is in that file and
an afternoon once there are four callers.

---

### TD-51 — The row id bound sits in Auth Check rather than beside its columns

**Taken:** 7 December 2026, in ON-25 · **Status:** Accepted · **Ticket:** ON-25

**What.** `MAX_ROW_ID = 2**31 - 1` is declared in `backend/app/api/auth_check.py`
and imported by the chat, documents and escalations endpoints, which use it
to refuse an id that no four-byte `Integer` primary key could ever hold. It
is not an Auth Check rule and nothing in that module reads it. Its subject
is the `id` columns in `app/db/models.py`.

**Why.** ON-25 did not own `models.py`, and `auth_check.py` is the one
module under `app/api` that all three endpoint modules already import
from — so it was the only place the constant could be shared without
reaching outside the lane. The alternative was three copies.

**Impact.** Cosmetic, and misleading only by position: a reader asking why
an id is bounded looks at the model first and finds nothing. The constant
carries a comment that says where it belongs and why it is not there,
including the measurement behind the number — above a signed 64-bit integer
SQLite raises `OverflowError` from inside the driver, which reaches no
handler and becomes a 500 with a traceback, so the bound turns that into
the 422 that is true of a four-byte id on either database.

**Mitigation.** It is recorded rather than moved on purpose. Moving it
touches five files for no change in behaviour, and the comment already puts
the explanation in front of anybody who finds it. The occasion to move it
is the next change that opens `models.py` for its own reasons.

---

### TD-52 — One refused request draws an error in every tile it feeds

**Taken:** 7 December 2026, in ON-66 · **Status:** Accepted · **Ticket:** ON-66

**What.** On the dashboard each tile has its own loading, empty and error
state, which is what ON-66 asks for. One source feeds several tiles — the
escalation list feeds three of HR's — so a single refused request draws
three identical error cards with three "Try again" buttons.

**Why.** The ticket is explicit that "a tile whose data source fails shows
an error state without breaking the page", and tiles are what it names. One
error per *source* would have been fewer buttons but a different thing from
what was asked, and it would also mean a tile with no state of its own,
which is how a stale number gets shown next to a failed one.

**Impact.** Cosmetic and only on a failure. Three buttons that do the same
thing is noise at the moment somebody most wants a single clear action, and
pressing one re-reads the source behind all three, so the other two
resolve themselves.

**Mitigation.** Each error card sits in its own named region, so the page
is still navigable and a screen reader reads three distinct tiles rather
than one ambiguous blob. If it reads badly in front of a real person, the
fix is a per-source error that still leaves each tile in its own error
state — a layout change rather than a behaviour one. It is worth looking at
during ON-67, which is the pass that puts eyes on every page.

---

### TD-53 — The chat transcript is not its own scrollport

**Taken:** 7 December 2026, in ON-67 · **Status:** Open · **Ticket:** ON-67

**What.** ON-67 asks that "on phone the chat composer stays pinned to the
bottom and the message list scrolls on its own". The composer is pinned,
with `position: sticky`. The message list does not scroll on its own: the
scroll container is the shell's content area, `.shell__content`, which
carries the `overflow-y: auto`, so the transcript scrolls as part of that
and the composer is pulled to the bottom edge of the viewport rather than
of a list with its own bar.

**Why.** Giving the transcript its own scrollport means the shell stops
owning the page's scrolling, which changes every other page's layout at the
same time — the shell is one element and all five pages render inside it.
That is a shell change in a pass that was split into a shell lane and a
pages lane precisely so the two could run at once, and the composer being
pinned is the half that makes the page usable on a phone.

**Impact.** Small and only on a phone. What an employee gets is a composer
that stays put while the page scrolls under it, which is the behaviour the
requirement is about. What they do not get is a transcript that scrolls
independently of the rest of the page — in practice there is nothing else
on the page to scroll past, so the difference is almost invisible until a
page grows a header that should stay put too.

**Mitigation.** The stylesheet says exactly this rather than claiming the
requirement is met: the comment on `.chat__composer` names the scroll
container and spells out what `sticky` does and does not achieve. Closing
it is a nested scrollport on the transcript plus the shell giving up
`overflow-y`, and it belongs with whatever next changes the shell's layout.

---

### TD-54 — A recovered dashboard tile drops the keyboard

**Taken:** 7 December 2026, in ON-67 · **Status:** Open · **Ticket:** ON-67

**What.** A dashboard tile whose source failed shows an error card with a
"Try again" button. When the retry succeeds the card is replaced by the
count — and the button the keyboard was on goes with it. Nothing moves
focus, so the browser leaves it on `<body>` and the next Tab starts the
page again at the skip link.

**Why.** It is the same shape as the delete that *was* fixed on the
Documents page, where focus moves to a heading that survives the action.
Here there is no obvious survivor: what replaces the error card is the
number the person asked for, and a stat tile carries no control. Choosing a
target means deciding what a tile is made of, which is a change to the
dashboard rather than to how it reflows.

**Impact.** A keyboard or screen-reader user who retries a failed tile
loses their place and tabs from the top of the page. It needs a failure
first, so most people never meet it.

**Mitigation.** `DashboardPage.test.tsx` carries a test named "drops the
keyboard when a retried tile recovers, which is unfixed" that asserts the
behaviour as it is, with the reasoning above written into it. It is not a
test that something is correct — it is what stops the behaviour being
rediscovered from scratch, and it fails the day somebody fixes it, which is
the right moment to delete it. TD-52 already has the dashboard's error
layout down as the thing to look at; this belongs with it.

---

### TD-55 — The rail's identity block sits outside a landmark

**Taken:** 7 December 2026, in ON-67 · **Status:** Accepted · **Ticket:** ON-67

**What.** The one accessibility violation ON-67 does not fix, recorded here
because the ticket asks for exceptions to be recorded with a reason. axe's
`region` rule, impact moderate: all page content should be inside a
landmark. The signed-in person's name and role in the navigation rail
(`.rail__name`, `.rail__who`) are not.

**Why.** They are a label for the rail rather than content of it, and the
alternatives are each worse than the finding. Wrapping them in their own
landmark adds a region a screen-reader user has to skip on every page.
Moving them inside the `navigation` landmark makes them part of the list of
places to go, which they are not. Putting them in the top bar is a visual
change the ON-63 design does not call for.

**Impact.** A screen-reader user navigating by landmark does not reach the
name and role that way; they are still read in document order, still
labelled, and still announced. Nothing else on any of the five pages
reports a violation.

**Mitigation.** The exception is an allowlist of one entry in
`accessibility.test.tsx`, matched on **both** the rule id and the target
selector — `{ rule: 'region', target: '.rail__name' }`. Matching the rule
alone would excuse a `region` violation anywhere, including a new one on a
page added later, which is how a recorded exception becomes a blanket one.
Closing it properly is a design decision about where identity belongs in
the shell, not a markup fix.
