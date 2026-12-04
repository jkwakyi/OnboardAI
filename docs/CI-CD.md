# Continuous integration and delivery

OnboardAI uses **GitHub Actions**. One workflow,
[`.github/workflows/ci.yml`](../.github/workflows/ci.yml), runs the whole
test suite, lint and a production build on every push and every pull
request. Its current status is the badge at the top of the
[README](../README.md).

## When it runs

| Trigger | What happens |
| --- | --- |
| A push to any branch | The full workflow runs on that commit. |
| A pull request | The full workflow runs on the pull request, and its result shows on the pull request page. |
| A second push to the same branch | The earlier, still-running run is cancelled, except on `main`, where every commit's result is kept. |

## The three jobs

They run in parallel, so a failure names the part of the system that
broke.

### Backend

1. Set up Python 3.13 (pinned in the workflow, cached by
   `backend/pyproject.toml`).
2. `pip install -e ".[dev]"`
3. **Lint:** `ruff check .`
4. **Format check:** `ruff format --check .`
5. **Unit tests with coverage:** `pytest --cov`. These run on a bare
   machine with no database or `.env`; anything that needs services belongs
   in the Integration job.
6. **Coverage summary** written to the run's summary page.
7. **`backend-coverage` artifact:** the HTML report and `coverage.xml`, kept
   30 days.

### Frontend

1. Set up Node 24 (cached by `frontend/package-lock.json`).
2. `npm ci`
3. **Lint:** `npm run lint` (oxlint).
4. **Unit tests with coverage:** `npm test -- --coverage` (Vitest, v8
   provider). The coverage provider is installed in CI at exactly the
   installed Vitest version.
5. **Coverage summary** written to the run's summary page.
6. **`frontend-coverage` artifact:** the HTML report, kept 30 days.
7. **Build:** `npm run build`, which type-checks all three TypeScript
   projects and produces the production bundle.
8. **Development-only code check:** fails the build if the development
   token gallery leaked into `dist/`
   ([TD-14](../TECHNICAL-DEBT.md#td-14--the-token-gallery-is-kept-out-of-the-build-by-convention)).
9. **`frontend-dist` artifact:** the deployable production build, kept 7
   days.

### Integration

1. Starts **PostgreSQL 16** and **ChromaDB 1.5.9** as service containers, the
   same versions `docker-compose.yml` pins.
2. Waits for ChromaDB's heartbeat (fails after 60 seconds with a clear
   message rather than hanging).
3. **`alembic upgrade head`:** proves the database migrations apply to an
   empty database.
4. **`pytest -m integration`:** the tests that need real databases.

## Finding the evidence for a run

1. Open the repository's **Actions** tab, and choose **CI** and then a run.
   Pull requests also link to their run from the **Checks** section.
2. The run page shows each job's result. Open a job to see every step's
   log.
3. Scroll down the run's **Summary** page for the **Backend test coverage**
   and **Frontend test coverage** tables.
4. The **Artifacts** section at the bottom has `backend-coverage`,
   `frontend-coverage` and `frontend-dist` to download. Open
   `htmlcov/index.html` or `coverage/index.html` from the coverage
   downloads for line-by-line reports.

On 5 December 2026, the run for the pull request that added coverage
reported **1,302 backend tests passing with 98.5% coverage** and **468
frontend tests passing with 96.1% line coverage**. Numbers on later runs
will differ as code changes; the run summary always has the current ones.

## Running the same checks locally

| Check | Command |
| --- | --- |
| Backend lint and format | `ruff check .` and `ruff format --check .` (from `backend/`) |
| Backend unit tests | `pytest`, or `pytest --cov` for coverage |
| Backend integration tests | `docker compose up -d`, `alembic upgrade head`, then `pytest -m integration` |
| Frontend lint | `npm run lint` (from `frontend/`) |
| Frontend tests | `npm test` |
| Frontend coverage | `npm install --no-save @vitest/coverage-v8@<your vitest version>`, then `npm test -- --coverage` |
| Frontend build | `npm run build` |

## How changes reach `main`

From [CONTRIBUTING.md](../CONTRIBUTING.md):

1. Branch from an up-to-date `main`.
2. Commit in small, meaningful steps with imperative messages.
3. Open a pull request describing what changed, why, and how it was tested.
4. Wait for CI to pass, and ask a teammate for review.
5. Merge, and never force-push a shared branch.

## Deployment

**There is no automatic deployment.** The pipeline stops at a deployable
artifact: `frontend-dist`, the production frontend build, attached to every
run
([TD-15](../TECHNICAL-DEBT.md#td-15--the-pipeline-has-no-deployment-stage)).

TD-15 records why: no hosting has been chosen or paid for, and a deploy
step pointing at nothing would be a green check that means nothing. A real
deployment would also need a hosted PostgreSQL and ChromaDB, an Embedding
API key stored in the host's secrets rather than a personal one, and, for
the real local LLM, a GPU that free hosting doesn't provide.

What delivery looks like today:

- **Every commit** produces a tested, downloadable frontend build.
- **Running the full system** follows the [installation guide](INSTALL.md),
  using the same database versions CI tests against.

A deployment stage would be added after `frontend` passes on `main`: for
example, publishing `frontend-dist` to a static host, and running the
backend in a container with the mock providers.

## What the pipeline doesn't cover

- **The alpha smoke test** (`scripts/alpha_smoke_test.py`) isn't run in CI.
  It exists to prove the real embedding provider and the real local model
  work together, and CI can run neither
  ([TD-37](../TECHNICAL-DEBT.md#td-37--the-alpha-smoke-test-is-not-run-by-ci)).
- **The Embedding API itself:** nothing automated checks that the hosted
  service still answers
  ([TD-13](../TECHNICAL-DEBT.md#td-13--nothing-automated-proves-the-embedding-api-still-answers)).
  `python scripts/check_embedding_api.py` checks it by hand.
