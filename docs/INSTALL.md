# Installing OnboardAI

This guide sets up OnboardAI on your own computer: the two databases, the
backend API and the frontend. The [README](../README.md#getting-it-running)
has the same steps in short form; this version adds the settings that
matter, how to check each step worked, and fixes for the problems people
actually run into.

Plan on 30 to 45 minutes the first time, mostly downloads.

## The quickest way: the one-click launcher

Install the prerequisites in step 1, get the code (step 2's `git clone`,
or **Code → Download ZIP** on GitHub and unzip it), then double-click
**`Start OnboardAI (Windows).bat`** or **`Start OnboardAI (Mac).command`** in
the project folder. You can also run it from a terminal with
`python scripts/start.py`.

The launcher ([`scripts/start.py`](../scripts/start.py)) does steps 2 to 7
for you and skips anything already done:

1. Checks that Docker is running, Node.js is 22.19 or newer, and Python
   3.12 or 3.13 is installed (it finds 3.12 or 3.13 even if your default
   Python is newer).
2. Creates `.env` from `.env.example` if you don't have one, with the demo
   passwords filled in. A new `.env` uses the free mock embeddings unless
   an Embedding API key is already set. An existing `.env` is only changed
   to fill in blank demo passwords.
3. Starts the databases with `docker compose up -d`.
4. Creates `backend/.venv` and installs the backend, and reinstalls only
   when `backend/pyproject.toml` changes.
5. Applies the database migrations and creates the demo accounts.
6. Installs the frontend, and reinstalls only when `package-lock.json`
   changes.
7. Starts the backend and frontend, waits until both answer, and opens
   <http://localhost:5173>.

Keep the window open while you use OnboardAI. Press **Ctrl+C** or close the
window to stop it; the databases keep running until `docker compose down`.

**Mac:** the first time, macOS may refuse to open the `.command` file
because it was downloaded. Right-click it and choose **Open**, then
**Open** again. If it says you don't have permission, run
`chmod +x "Start OnboardAI (Mac).command"` in the project folder once.

**Windows:** if a blue "Windows protected your PC" box appears, click
**More info**, then **Run anyway**.

The rest of this guide is the same setup done by hand, which is useful if
the launcher stops on a step and you want to see exactly what it runs.

## 1. Install the prerequisites

| Tool | Version | Why |
| --- | --- | --- |
| [Python](https://www.python.org/downloads/) | **3.12 or 3.13** | The backend. 3.14 and newer are not supported yet ([TD-07](../TECHNICAL-DEBT.md#td-07--python-314-is-not-supported)). |
| [Node.js](https://nodejs.org/) | **22.19 or newer** (CI uses 24) | The frontend and its tests. |
| [Docker Desktop](https://www.docker.com/products/docker-desktop/) | Any recent version | Runs PostgreSQL and ChromaDB. |
| [Git](https://git-scm.com/) | Any | To clone the repository. |

**Windows:** when installing Python, tick **Add python.exe to PATH**.
Docker Desktop may ask to install WSL and restart; let it.

Check what you have:

```bash
python --version      # Mac: python3 --version
node --version
docker --version
```

If `python --version` shows 3.14 or newer, install 3.12 alongside it and
use it explicitly in step 4 (see [Troubleshooting](#troubleshooting)).

## 2. Get the code and create your settings file

```bash
git clone https://github.com/jkwakyi/OnboardAI.git
cd OnboardAI
```

Copy the example settings. **Windows:** `copy .env.example .env` · **Mac:**
`cp .env.example .env`

Open `.env` in a text editor and fill in the two demo passwords, which are
blank in the example on purpose:

```
SEED_EMPLOYEE_PASSWORD=onboardai-employee
SEED_HR_PASSWORD=onboardai-hr
```

Then decide how the AI parts should run. Both have a free stand-in, so you
can run everything without paying, but the stand-ins give visibly wrong
answers:

| Setting | Free stand-in | Real version |
| --- | --- | --- |
| `EMBEDDING_PROVIDER` (search by meaning) | `mock`: matches words, not meaning | `openai` plus `EMBEDDING_API_KEY`. Costs a fraction of a cent for the whole handbook, but OpenAI's minimum top-up is $5. See the [README](../README.md#about-the-api-key). |
| `LLM_PROVIDER` (writes the answer) | `mock` (the default): answers say they came from the Mock LLM | `real`, which needs [Ollama](https://ollama.com) with `qwen3:8b` pulled and a capable graphics card. Free, and runs entirely on your machine. |

> **Important:** the example file sets `EMBEDDING_PROVIDER=openai`. If you
> don't have a key, change it to `mock`, or every upload will fail with
> "The document could not be prepared for search".

`.env` is ignored by Git, so your passwords and any key never leave your
computer.

## 3. Start the databases

Open Docker Desktop and wait until it says it is running, then:

```bash
docker compose up -d
```

This starts **PostgreSQL** on port 5432 and **ChromaDB** on port 8001. The
first run downloads both images.

**Check:** `docker compose ps` shows both containers as running (the
database also reports `healthy`).

## 4. Set up the backend

**Windows (PowerShell):**

```powershell
cd backend
python -m venv .venv
.venv\Scripts\Activate.ps1
pip install -e ".[dev]"
```

**Windows (Command Prompt):** the same, but activate with
`.venv\Scripts\activate.bat`.

**Mac:**

```bash
cd backend
python3 -m venv .venv
source .venv/bin/activate
pip install -e ".[dev]"
```

**Check:** your prompt starts with `(.venv)`, and `python --version` inside
it shows 3.12 or 3.13.

## 5. Create the tables and the demo accounts

With the environment still active, from `backend/`:

```bash
alembic upgrade head
```

Then from the project's main folder:

```bash
cd ..
python scripts/seed_accounts.py
```

That creates two accounts using the passwords from your `.env`:

| Who | Email | Role |
| --- | --- | --- |
| Alex Rivera | `employee@onboardai.example` | Employee |
| Jordan Blake | `hr@onboardai.example` | HR administrator |

Running the script again resets both accounts.

## 6. Start the backend

From `backend/`, with the environment active:

```bash
uvicorn app.main:app --reload
```

Leave it running. **Check:** <http://localhost:8000/docs> shows the
interactive API documentation.

## 7. Start the frontend

In a **second** terminal, from the project's main folder:

```bash
cd frontend
npm install
npm run dev
```

Leave it running. **Check:** <http://localhost:5173> shows the sign-in page.

## 8. First use

1. Sign in as `hr@onboardai.example`.
2. On **Documents**, upload the eight files in `data/handbook/pdf/` (the
   sample handbook of a fictional company).
3. Sign out, sign in as `employee@onboardai.example`, and ask a question in
   **Chat**, such as "How much paid time off do I get?"

The [user manual](USER-MANUAL.md) explains everything you can do from
there.

## Starting it again later

Double-click the launcher again; it skips the setup it already did. Or by
hand:

```bash
docker compose up -d
```

Then in one terminal: `cd backend`, activate the environment, and run
`uvicorn app.main:app --reload`. In another: `cd frontend` and
`npm run dev`.

To stop: press **Ctrl+C** in both terminals, then `docker compose down`.
Your accounts and documents are still there next time: the databases live
in Docker volumes, and uploaded files in `backend/storage/documents/`.

## Running the tests

| What | Command | Needs |
| --- | --- | --- |
| Backend unit tests | `pytest` (from `backend/`) | Nothing running |
| Backend coverage | `pytest --cov` | Nothing running |
| Backend integration tests | `pytest -m integration` | `docker compose up -d` and `alembic upgrade head` |
| Frontend unit tests | `npm test` (from `frontend/`) | Nothing running |
| Lint | `ruff check .` (backend), `npm run lint` (frontend) | Nothing running |

[CI-CD.md](CI-CD.md) describes how GitHub Actions runs all of these on every
push and pull request.

## Troubleshooting

**The launcher says "Port 8000 is already in use" (or 5173).** OnboardAI is
probably already running in another window. Close that window first.

**The launcher says Python 3.12 or 3.13 wasn't found.** Install Python 3.12
from python.org; it can sit alongside a newer version, and the launcher
will find it.

**`requires a different Python: 3.15.x not in '<3.14,>=3.12'`** (or any
version outside 3.12 to 3.13). Your default Python is too new. Install
Python 3.12 alongside it, then rebuild the environment with it. On Windows:

```powershell
deactivate
Remove-Item -Recurse -Force .venv
py -3.12 -m venv .venv
.venv\Scripts\Activate.ps1
python --version
```

On Mac, use `python3.12 -m venv .venv`. `py -0` (Windows) lists the
versions you have installed.

**`running scripts is disabled on this system`** when activating in
PowerShell. Either use Command Prompt and `.venv\Scripts\activate.bat`, or
allow local scripts for your user once:
`Set-ExecutionPolicy -Scope CurrentUser RemoteSigned`.

**`docker` is not recognized, or "cannot connect to the Docker daemon".**
Docker Desktop isn't running yet. Open it and wait for it to finish
starting.

**`Address already in use` or a port conflict on 5432, 8001, 8000 or 5173.**
Something else is using that port, often another PostgreSQL install or a
second copy of the app. Stop it, or close the other terminal running
`uvicorn` or `npm run dev`.

**Every upload fails with "could not be prepared for search".** The
Embedding API can't be reached: `EMBEDDING_PROVIDER=openai` with no key, an
invalid key, or an account with no credit. Set `EMBEDDING_PROVIDER=mock`, or
fix the key and check it with `python scripts/check_embedding_api.py`.

**Every question gets the HR fallback.** Either nothing is uploaded yet, or
the Embedding API is failing (the backend log shows a `429` for an empty
account). With `LLM_PROVIDER=real`, the first question after a long pause
also falls back while the model loads (about a minute); ask again.

**`The ChromaDB collection ... is using 'l2'`.** The collection was created
by an older build. Delete it as the error message describes, then upload
the documents again.

**The frontend tests won't start on Node 20.** Upgrade Node to 22.19 or
newer.

**You forgot the demo passwords.** Set them in `.env` and run
`python scripts/seed_accounts.py` again.
