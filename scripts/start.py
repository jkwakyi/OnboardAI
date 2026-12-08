"""Start OnboardAI with one command: the easiest way to run it locally.

    python scripts/start.py

Or double-click `Start OnboardAI (Windows).bat` or
`Start OnboardAI (Mac).command` in the project folder, which run this.

It does every setup step from docs/INSTALL.md, skipping the ones already
done, then runs the backend and frontend together and opens the browser:

1. Checks Docker (running), Node.js 22.19+ and Python 3.12 or 3.13.
2. Creates `.env` from `.env.example` if there isn't one, filling in the
   demo passwords. A new `.env` uses the free mock embeddings unless an
   Embedding API key is already set. An existing `.env` is only touched to
   fill demo passwords that are blank.
3. Starts PostgreSQL and ChromaDB with `docker compose up -d`.
4. Creates `backend/.venv` with Python 3.12 or 3.13 and installs the
   backend (again only when `backend/pyproject.toml` has changed).
5. Applies the database migrations and seeds the two demo accounts.
6. Installs the frontend packages when `package-lock.json` has changed.
7. Runs the backend on :8000 and the frontend on :5173, waits until both
   answer, and opens http://localhost:5173.

Press Ctrl+C (or close the window) to stop the backend and frontend. The
databases keep running in Docker; `docker compose down` stops them.

Standard library only, and no newer syntax than Python 3.8, because the
interpreter that runs this may be any Python on the machine. The backend
itself always gets 3.12 or 3.13.
"""

from __future__ import annotations

import hashlib
import os
import re
import shutil
import signal
import socket
import subprocess
import sys
import time
import urllib.error
import urllib.request
import webbrowser
from pathlib import Path

REPO = Path(__file__).resolve().parents[1]
BACKEND = REPO / "backend"
FRONTEND = REPO / "frontend"

SUPPORTED_PYTHONS = ((3, 13), (3, 12))
MIN_NODE = (22, 19)

BACKEND_URL = "http://localhost:8000/docs"
FRONTEND_URL = "http://localhost:5173"

# The demo logins from the README. They guard nothing real: the app only
# runs on this computer, and the accounts use reserved .example addresses.
DEMO_PASSWORDS = {
    "SEED_EMPLOYEE_PASSWORD": "onboardai-employee",
    "SEED_HR_PASSWORD": "onboardai-hr",
}

WINDOWS = os.name == "nt"


class StartError(Exception):
    """A step failed; the message says what to do about it."""


def say(message: str) -> None:
    print(message, flush=True)


def step(message: str) -> None:
    say(f"\n== {message}")


# --- .env ---------------------------------------------------------------


def env_value(lines: list[str], key: str) -> str | None:
    """The value of an uncommented `KEY=value` line, or None if absent."""
    for line in lines:
        if line.startswith(f"{key}="):
            return line[len(key) + 1 :].strip()
    return None


def set_env_value(lines: list[str], key: str, value: str) -> list[str]:
    """Return the lines with `KEY=value` set, replacing the existing line if any."""
    updated = []
    found = False
    for line in lines:
        if line.startswith(f"{key}="):
            updated.append(f"{key}={value}")
            found = True
        else:
            updated.append(line)
    if not found:
        updated.append(f"{key}={value}")
    return updated


def prepare_env(repo: Path) -> list[str]:
    """Make sure `.env` exists and can seed the demo accounts.

    Returns notes for the person about anything that was decided for them.
    """
    env_path = repo / ".env"
    notes = []
    created = not env_path.exists()

    if created:
        example = repo / ".env.example"
        if not example.exists():
            raise StartError(".env.example is missing, so .env cannot be created.")
        lines = example.read_text(encoding="utf-8").splitlines()
        notes.append("Created .env from .env.example.")
    else:
        lines = env_path.read_text(encoding="utf-8").splitlines()

    for key, password in DEMO_PASSWORDS.items():
        if not env_value(lines, key):
            lines = set_env_value(lines, key, password)
            notes.append(f"Set {key} to the demo password from the README.")

    no_key = not env_value(lines, "EMBEDDING_API_KEY")
    provider = (env_value(lines, "EMBEDDING_PROVIDER") or "openai").lower()
    if provider == "openai" and no_key:
        if created:
            lines = set_env_value(lines, "EMBEDDING_PROVIDER", "mock")
            notes.append(
                "No Embedding API key is set, so EMBEDDING_PROVIDER is mock (free, but "
                "search matches words rather than meaning). Add a key and set it to "
                "openai for real answers."
            )
        else:
            notes.append(
                "WARNING: .env uses EMBEDDING_PROVIDER=openai with no EMBEDDING_API_KEY, so "
                "uploads will fail. Add a key, or set EMBEDDING_PROVIDER=mock."
            )

    env_path.write_text("\n".join(lines) + "\n", encoding="utf-8")
    return notes


# --- tools ----------------------------------------------------------------


def parse_version(text: str) -> tuple[int, ...]:
    """The first dotted version number in `text`, as a tuple of ints."""
    match = re.search(r"(\d+)\.(\d+)(?:\.(\d+))?", text)
    if not match:
        return ()
    return tuple(int(part) for part in match.groups() if part is not None)


def is_supported_python(version: tuple[int, ...]) -> bool:
    return tuple(version[:2]) in SUPPORTED_PYTHONS


def run(command: list[str], cwd: Path = REPO, quiet: bool = False) -> subprocess.CompletedProcess:
    return subprocess.run(
        command,
        cwd=str(cwd),
        check=False,
        text=True,
        stdout=subprocess.PIPE if quiet else None,
        stderr=subprocess.STDOUT if quiet else None,
    )


def require(tool: str, install_hint: str) -> str:
    path = shutil.which(tool)
    if path is None:
        raise StartError(f"{tool} was not found. {install_hint}")
    return path


def check_docker() -> str:
    docker = require(
        "docker", "Install Docker Desktop: https://www.docker.com/products/docker-desktop/"
    )
    if run([docker, "info"], quiet=True).returncode != 0:
        raise StartError(
            "Docker is installed but not running. Open Docker Desktop, wait until it "
            "says it is running, then start OnboardAI again."
        )
    return docker


def check_node() -> str:
    node = require("node", "Install Node.js 22.19 or newer: https://nodejs.org/")
    version = parse_version(run([node, "--version"], quiet=True).stdout or "")
    if version[:2] < MIN_NODE:
        found = ".".join(map(str, version)) or "unknown"
        raise StartError(f"Node.js {found} is too old. Install 22.19 or newer: https://nodejs.org/")
    return require("npm", "npm should come with Node.js; reinstall Node.js.")


def python_candidates() -> list[list[str]]:
    """Commands that might start Python 3.12 or 3.13, best first."""
    candidates = [[sys.executable]]
    if WINDOWS:
        candidates += [["py", "-3.13"], ["py", "-3.12"]]
    candidates += [["python3.13"], ["python3.12"], ["python3"], ["python"]]
    return candidates


def find_python() -> list[str]:
    for command in python_candidates():
        if shutil.which(command[0]) is None and command[0] != sys.executable:
            continue
        try:
            result = run([*command, "--version"], quiet=True)
        except OSError:
            continue
        if result.returncode == 0 and is_supported_python(parse_version(result.stdout or "")):
            return command
    raise StartError(
        "OnboardAI's backend needs Python 3.12 or 3.13, and neither was found. Install "
        "Python 3.12 from https://www.python.org/downloads/ (it can sit alongside a newer one)."
    )


# --- install steps ----------------------------------------------------------


def file_hash(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def needs_install(marker: Path, source: Path) -> bool:
    """True unless `marker` records the current hash of `source`."""
    try:
        return marker.read_text(encoding="utf-8").strip() != file_hash(source)
    except OSError:
        return True


def venv_python(venv: Path) -> Path:
    return venv / ("Scripts/python.exe" if WINDOWS else "bin/python")


def ensure_backend() -> Path:
    venv = BACKEND / ".venv"
    python = venv_python(venv)

    if python.exists():
        version = parse_version(run([str(python), "--version"], quiet=True).stdout or "")
        if not is_supported_python(version):
            found = ".".join(map(str, version)) or "an unknown version"
            say(f"backend/.venv uses Python {found}; rebuilding it with 3.12 or 3.13.")
            shutil.rmtree(venv)

    if not python.exists():
        base = find_python()
        say(f"Creating backend/.venv with {' '.join(base)}...")
        if run([*base, "-m", "venv", str(venv)]).returncode != 0:
            raise StartError("Could not create backend/.venv.")

    marker = venv / ".onboardai-installed"
    pyproject = BACKEND / "pyproject.toml"
    if needs_install(marker, pyproject):
        say("Installing the backend (a minute or two the first time)...")
        command = [
            str(python),
            "-m",
            "pip",
            "install",
            "--disable-pip-version-check",
            "-e",
            ".[dev]",
        ]
        if run(command, cwd=BACKEND).returncode != 0:
            raise StartError("Installing the backend failed; the messages above say why.")
        marker.write_text(file_hash(pyproject), encoding="utf-8")
    else:
        say("Backend already installed.")
    return python


def migrate_and_seed(python: Path) -> None:
    # PostgreSQL can take a few seconds to accept connections after the
    # container starts, so the first migration attempt is retried.
    deadline = time.monotonic() + 90
    while True:
        result = run([str(python), "-m", "alembic", "upgrade", "head"], cwd=BACKEND, quiet=True)
        if result.returncode == 0:
            break
        if time.monotonic() > deadline:
            say(result.stdout or "")
            raise StartError("The database migrations failed; the messages above say why.")
        time.sleep(3)
    say("Database tables are up to date.")

    seeded = run([str(python), "scripts/seed_accounts.py"], cwd=REPO, quiet=True)
    if seeded.returncode != 0:
        say(seeded.stdout or "")
        raise StartError("Creating the demo accounts failed; the messages above say why.")
    say("Demo accounts are ready.")


def ensure_frontend(npm: str) -> None:
    marker = FRONTEND / "node_modules" / ".onboardai-installed"
    lock = FRONTEND / "package-lock.json"
    if needs_install(marker, lock):
        say("Installing the frontend (a minute or two the first time)...")
        if run([npm, "install", "--no-audit", "--no-fund"], cwd=FRONTEND).returncode != 0:
            raise StartError("Installing the frontend failed; the messages above say why.")
        marker.write_text(file_hash(lock), encoding="utf-8")
    else:
        say("Frontend already installed.")


# --- running ----------------------------------------------------------------


def port_in_use(port: int) -> bool:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as probe:
        probe.settimeout(0.5)
        return probe.connect_ex(("127.0.0.1", port)) == 0


def wait_for(url: str, process: subprocess.Popen, seconds: int = 120) -> None:
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        if process.poll() is not None:
            raise StartError(f"The process serving {url} stopped; the messages above say why.")
        try:
            with urllib.request.urlopen(url, timeout=2):
                return
        except (urllib.error.URLError, OSError):
            time.sleep(1)
    raise StartError(f"{url} did not answer within {seconds} seconds.")


def start_process(command: list[str], cwd: Path) -> subprocess.Popen:
    if WINDOWS:
        return subprocess.Popen(
            command, cwd=str(cwd), creationflags=subprocess.CREATE_NEW_PROCESS_GROUP
        )
    return subprocess.Popen(command, cwd=str(cwd), start_new_session=True)


def stop_process(process: subprocess.Popen) -> None:
    if process.poll() is not None:
        return
    if WINDOWS:
        # npm starts node as a child; /T stops the whole tree.
        subprocess.run(
            ["taskkill", "/PID", str(process.pid), "/T", "/F"],
            check=False,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )
    else:
        try:
            os.killpg(process.pid, signal.SIGTERM)
        except ProcessLookupError:
            return
    try:
        process.wait(timeout=10)
    except subprocess.TimeoutExpired:
        process.kill()


def _hang_up(_signum, _frame) -> None:
    # Closing the terminal window sends SIGHUP. Treat it like Ctrl+C so the
    # `finally` below stops the backend and frontend instead of leaving
    # them running in the background.
    raise KeyboardInterrupt


def main() -> int:
    say("Starting OnboardAI. The first run takes a few minutes; later runs are quick.")
    if not WINDOWS:
        signal.signal(signal.SIGHUP, _hang_up)
    processes: list[subprocess.Popen] = []
    try:
        step("Checking the tools OnboardAI needs")
        docker = check_docker()
        npm = check_node()
        say("Docker, Node.js and npm are ready.")

        step("Preparing the settings file (.env)")
        for note in prepare_env(REPO):
            say(note)

        step("Starting the databases")
        if run([docker, "compose", "up", "-d"]).returncode != 0:
            raise StartError("docker compose up failed; the messages above say why.")

        step("Setting up the backend")
        python = ensure_backend()
        migrate_and_seed(python)

        step("Setting up the frontend")
        ensure_frontend(npm)

        step("Starting OnboardAI")
        for port in (8000, 5173):
            if port_in_use(port):
                raise StartError(
                    f"Port {port} is already in use. OnboardAI may already be running in "
                    "another window; close it and try again."
                )
        backend = start_process(
            [str(python), "-m", "uvicorn", "app.main:app", "--port", "8000"], BACKEND
        )
        processes.append(backend)
        frontend = start_process([npm, "run", "dev"], FRONTEND)
        processes.append(frontend)

        wait_for(BACKEND_URL, backend)
        wait_for(FRONTEND_URL, frontend)

        say("\nOnboardAI is running at http://localhost:5173")
        say("  HR administrator: hr@onboardai.example")
        say("  Employee:         employee@onboardai.example")
        say("  Passwords are SEED_HR_PASSWORD and SEED_EMPLOYEE_PASSWORD in .env.")
        say("\nKeep this window open. Press Ctrl+C or close it to stop OnboardAI.")
        webbrowser.open(FRONTEND_URL)

        while all(process.poll() is None for process in processes):
            time.sleep(1)
        say("\nThe backend or frontend stopped; the messages above say why.")
        return 1
    except StartError as problem:
        say(f"\nOnboardAI could not start: {problem}")
        return 1
    except KeyboardInterrupt:
        say("\nStopping OnboardAI...")
        return 0
    finally:
        for process in processes:
            stop_process(process)
        if processes:
            say(
                "Stopped. The databases are still running in Docker; "
                "`docker compose down` stops them."
            )


if __name__ == "__main__":
    sys.exit(main())
