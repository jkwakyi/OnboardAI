"""Application configuration, read from the environment.

Every value here comes from the environment or a local .env file. Nothing
secret is ever hard-coded or committed; .env.example documents the shape.
"""

import ipaddress
from functools import lru_cache
from pathlib import Path
from urllib.parse import urlsplit

from pydantic import SecretStr, field_validator
from pydantic_settings import BaseSettings, SettingsConfigDict

# Repository root, two levels above this file (backend/app/config.py).
REPO_ROOT = Path(__file__).resolve().parents[2]

# The LLM Gateway's contractual 20 seconds, copied rather than imported:
# the LLM package reads this module, so importing it back would close the
# loop. `test_config.py` asserts this copy still matches the Gateway's.
GATEWAY_TIMEOUT_SECONDS = 20.0


def is_loopback(host: str) -> bool:
    """True if `host` names this machine's loopback interface.

    The numeric cases go to `ipaddress`, which covers the whole of
    127.0.0.0/8 and `::1` rather than only the two spellings people
    write by hand. The one name is RFC 6761's: it reserves `localhost`,
    and every name under it, for the loopback interface.

    A name that is not `localhost` is not resolved to find out where it
    points. Resolution depends on whatever DNS answers at the time, so a
    check that trusted it would pass on the machine that configured a
    name to 127.0.0.1 and refuse everywhere else - and the thing being
    decided here is whether a prompt may travel in clear text.
    """
    name = host.strip().strip("[]").rstrip(".").lower()
    if not name:
        return False
    if name == "localhost" or name.endswith(".localhost"):
        return True
    try:
        return ipaddress.ip_address(name).is_loopback
    except ValueError:
        return False


class Settings(BaseSettings):
    """Settings for the backend API."""

    model_config = SettingsConfigDict(
        env_file=(REPO_ROOT / ".env", REPO_ROOT / "backend" / ".env"),
        env_file_encoding="utf-8",
        extra="ignore",
    )

    onboardai_env: str = "development"
    onboardai_log_level: str = "INFO"

    # Main Database (PostgreSQL): users, documents, sections, chat logs,
    # feedback, escalations.
    database_url: str = "postgresql+psycopg://onboardai:onboardai@localhost:5432/onboardai"

    # The Main Database connection pool, sized here rather than left to
    # SQLAlchemy's default, so the number is written next to the thing it
    # bounds. Every endpoint shares this pool: a request that holds a
    # connection while it waits on something slow is holding it against
    # every other request, logins included, so how many there are and how
    # long each is held are the same question. ON-77 is the other half -
    # the ask endpoint gives its connection back before the model is asked.
    #
    # Ten plus five, matching SQLAlchemy's own ten under load, is a
    # starting point rather than a measurement: nothing here has been load
    # tested. It is an explicit starting point, which is the difference
    # that matters - a default nobody chose cannot be tuned, because
    # nobody knows it is there.
    db_pool_size: int = 10
    db_max_overflow: int = 5

    # Vector Database (ChromaDB): section embeddings.
    chroma_host: str = "localhost"
    chroma_port: int = 8001
    chroma_collection: str = "onboardai_sections"

    # File Storage: the original uploaded PDF/TXT files (U2).
    file_storage_dir: Path = Path("backend/storage/documents")

    # Embedding API (ON-10): an external service the Embedding Client calls
    # over HTTPS. The key lives on the server only - never in the React app,
    # never in the repository. It is a SecretStr so that printing the
    # settings, or logging them in a traceback, shows a mask instead.
    embedding_provider: str = "openai"
    embedding_api_url: str = "https://api.openai.com/v1/embeddings"
    embedding_model: str = "text-embedding-3-small"
    embedding_dimensions: int = 1536
    # A client-side guard so a hanging provider cannot hold a request open.
    # The 20-second timeout the contracts fix belongs to the LLM Gateway.
    embedding_timeout_seconds: float = 10.0
    embedding_api_key: SecretStr | None = None
    # How many sections go in one request to the Embedding API (ON-41). A
    # long handbook splits into hundreds of sections and the endpoint takes
    # a list, so this is the difference between a handful of round trips
    # and one per section. Larger batches share the one timeout above, so
    # this trades round trips against how much is lost when one fails.
    embedding_batch_size: int = 64

    # LLM provider selection. "mock" keeps CI and teammates without the
    # model running; see the LLMProvider interface (ON-44) and ON-18.
    llm_provider: str = "mock"

    # Where the local model is served, and which one (ON-18). Ollama on
    # the loopback address: no key, and the handbook text in the prompt
    # never leaves the machine.
    #
    # `qwen3:8b` was selected against the ticket's criteria over
    # `mistral:7b` and `llama3.2:latest`, measured on the real prompts the
    # Gateway builds. It answered all five test questions inside the
    # Gateway's 20 seconds (slowest 4.3s) with a verified citation each
    # time. `llama3.2` managed one of five - it cites the handbook's own
    # numbering ("4.1") rather than the section id the prompt gave it, and
    # the Gateway drops a citation it cannot match. `deepseek-r1:14b` is
    # not a candidate: its thinking traces fight the JSON check.
    llm_api_url: str = "http://127.0.0.1:11434/api/generate"
    llm_model: str = "qwen3:8b"
    # How long the model stays resident between questions. A cold load
    # measured 56 seconds, which is past the Gateway's limit, so an idle
    # deployment answers its first question with the HR fallback (TD-36).
    llm_keep_alive: str = "30m"
    # Not the contractual timeout - that is the LLM Gateway's 20 seconds,
    # enforced there. This only bounds how long a call the Gateway has
    # already given up on can sit holding a socket, so it is deliberately
    # the longer of the two.
    llm_timeout_seconds: float = 30.0

    # How good the best retrieved section has to be before the QA
    # Controller will ask the LLM anything at all (ON-46). Below this, the
    # contracts say to skip the LLM and return the HR fallback.
    #
    # A setting rather than a constant, unlike the top-5 cut and the
    # Gateway's 20 seconds: ON-46 says to start with a provisional value
    # and tune it in the evaluation story, and the right value depends on
    # the embedding model rather than on the design.
    #
    # The score is a cosine similarity, so it runs from 1.0 (the section
    # says the same thing as the question) down through 0.0 (nothing in
    # common) to -1.0.
    #
    # 0.42 is measured, not guessed.
    #
    # **Measured on 7 December 2026 (ON-24), against OpenAI
    # `text-embedding-3-small` at 1536 dimensions**, over the 8-document,
    # 62-section synthetic handbook and the thirty-question evaluation set
    # at revision 4.2. A threshold is only ever valid for the embedding
    # model that produced the scores - the numbers are cosine
    # similarities, and two models put the same pair of texts at quite
    # different angles - so **changing EMBEDDING_MODEL makes this value
    # stale and it has to be measured again**:
    #
    #     python scripts/run_evaluation.py
    #
    # The evidence, per question, is in docs/evaluation/results-2026-12-07.md.
    # It replaces a value of 0.22 measured against the *mock* embedder,
    # which is lexical rather than semantic (TD-30), when the Embedding
    # API account had no credit.
    #
    # What it buys, and what it does not. At 0.42 all twenty answerable
    # questions reach the model and five of the ten unanswerable ones are
    # refused here. The other five get through, because the two score
    # distributions overlap badly: five unanswerable questions score at or
    # above the *lowest* answerable one (0.425), and the highest reaches
    # 0.580 against an answerable median of 0.634. **No threshold
    # separates these two sets**, and the sweep's best is 27 of 30 at
    # 0.470-0.480 - which refuses two real questions to get there. This
    # value is the largest that refuses none, with the nearest scores
    # 0.409 below it and 0.425 above.
    #
    # So the threshold is the first of two defences and not the whole of
    # one. The second is the LLM Gateway refusing an answer it cannot
    # anchor to a section it supplied. On this run that second check
    # declined four of the five unanswerable questions that got past here
    # - and answered the fifth, EVAL-29, with a condition the handbook
    # does not state. That is a generation defect rather than a reason to
    # raise this number; the results document says why.
    relevance_threshold: float = 0.42

    # Which origins the browser may call this API from (ON-38).
    #
    # Comma-separated, because a .env file holding JSON is a .env file
    # people get wrong. Both Vite ports by default: it moves to 5174 when
    # 5173 is taken, which happens whenever a second dev server is already
    # running, and a CORS failure looks exactly like the backend being down.
    #
    # Never "*". The browser will not send an Authorization header to a
    # wildcard origin with credentials, and more to the point a wildcard
    # says any site may call this API with whatever token the person
    # holding it has.
    cors_allowed_origins: str = "http://localhost:5173,http://localhost:5174"

    # Auth Service (ON-36): the key login tokens are signed with. Secret,
    # server-side only, never in the React app. Unset is allowed outside
    # production, where the Auth Service signs with a random per-process key
    # instead and says so in the log.
    auth_secret_key: SecretStr | None = None
    # One working day. A stateless token cannot be withdrawn, so its life is
    # the only limit on a leaked one (TD-19).
    auth_token_ttl_minutes: int = 720
    # The `iss` claim. A token issued by something else, or for a different
    # deployment, is refused even when the signature checks out.
    auth_token_issuer: str = "onboardai"

    # scrypt cost. The defaults are 16 MiB and roughly a quarter of a second
    # per hash; the test suite turns them down, which is safe because every
    # stored hash records the parameters it was made with. See
    # app/services/auth/passwords.py for why this row of OWASP's table.
    password_scrypt_n: int = 16384
    password_scrypt_r: int = 8
    password_scrypt_p: int = 5

    # Document upload (ON-39). Applied while writing rather than read off
    # the Content-Length header, which the client also sets. 10 MB is far
    # past any HR policy document and well short of anything that would
    # fill a disk by accident.
    max_upload_bytes: int = 10 * 1024 * 1024

    # Reading an uploaded document (ON-40). ON-39 bounds what arrives;
    # these bound what it costs to read, which was the other half TD-22
    # was waiting on. A PDF is a program of sorts and a small one can ask
    # for a great deal of work, so extraction stops at a page count, a
    # character count and a wall clock, whichever comes first.
    pdf_max_pages: int = 200
    extraction_max_characters: int = 1_000_000
    # Its own number, not the LLM Gateway's 20 seconds - the two limits
    # bound different things and should be able to move apart.
    extraction_timeout_seconds: float = 15.0

    # How big a section is. A section is what gets a vector, what retrieval
    # returns five of, and what a citation points at, so the size is a
    # retrieval decision rather than a storage one: large enough to carry
    # an answer, small enough that five of them are about one subject.
    section_max_characters: int = 1500
    section_min_characters: int = 200

    # Login API (ON-37, ON-73): how many failures one client may make at
    # one email address before that pair is refused for the rest of the
    # window. It is the tight limit because of what spending it costs -
    # that one machine at that one address, and nobody else.
    #
    # The Login API derives its two aggregate ceilings from this number
    # rather than giving them settings of their own: ten times it, so 100
    # failures a window at the shipped values, counted once per client
    # across every address it tries and once per address across every
    # client that tries it. Those are ceilings rather than limits because
    # a stranger who spent one would refuse people who did nothing - the
    # lockout this limit originally had. `app/api/auth.py` has which
    # counter is which, and why a successful login forgives the pair and
    # the address but never the client.
    #
    # Checked before any password hashing, so it limits both guessing and
    # the CPU a caller can make the server spend. In process, so per
    # worker (TD-20), and keyed on the peer address of the connection,
    # which behind a reverse proxy cannot tell two clients apart at all:
    # these slow guessing down rather than making it impossible.
    login_max_attempts: int = 10
    login_attempt_window_seconds: int = 900

    # The two synthetic accounts the seed script creates (ON-36). Addresses
    # and names are not secret and have defaults; the passwords have none,
    # so the only copy of a development password is in somebody's own .env.
    seed_employee_email: str = "employee@onboardai.example"
    seed_employee_name: str = "Alex Rivera"
    seed_employee_password: SecretStr | None = None
    seed_hr_email: str = "hr@onboardai.example"
    seed_hr_name: str = "Jordan Blake"
    seed_hr_password: SecretStr | None = None

    @field_validator("embedding_api_url")
    @classmethod
    def _embedding_api_url_must_be_https(cls, value: str) -> str:
        """The Interface Contracts say the Embedding API is called over HTTPS."""
        if not value.startswith("https://"):
            raise ValueError(
                "EMBEDDING_API_URL must be an https:// URL; the Interface "
                "Contracts say the Embedding Client calls the Embedding API "
                "over HTTPS"
            )
        return value

    @field_validator("embedding_batch_size")
    @classmethod
    def _embedding_batch_size_must_be_positive(cls, value: int) -> int:
        """A batch of nothing would send no sections and report success."""
        if value < 1:
            raise ValueError("EMBEDDING_BATCH_SIZE must be at least 1")
        return value

    @field_validator("llm_api_url")
    @classmethod
    def _llm_api_url_must_not_send_the_prompt_in_clear_text(cls, value: str) -> str:
        """Off this machine, the prompt needs HTTPS.

        The Real LLM Client has no HTTPS requirement of its own and that
        is deliberate: the shipped default is Ollama on the loopback
        address, where there is no network to encrypt and the prompt
        never leaves the machine. Point the same setting at another host
        and the prompt goes with it - and the prompt is not the
        employee's question, it is up to five whole approved handbook
        sections, which is to say HR's documents, readable by anything
        between here and there.

        So the rule is about the destination rather than the scheme.
        Loopback over plain http is the shipped default and stays
        allowed; anywhere else over plain http is refused here, at
        startup, rather than found out afterwards. A scheme that is
        neither http nor https is left alone: the client raises on one
        and there is nothing to decide about a prompt that is never sent.
        """
        parts = urlsplit(value.strip())
        if not parts.scheme or not parts.hostname:
            raise ValueError(
                f"LLM_API_URL is {value!r}, which is not a URL that can be "
                f"dialled: it needs a scheme and a host, as in the shipped "
                f"default http://127.0.0.1:11434/api/generate"
            )
        if parts.scheme == "http" and not is_loopback(parts.hostname):
            raise ValueError(
                f"LLM_API_URL is {value!r}, which would send the prompt - the "
                f"retrieved handbook sections, not just the question - to "
                f"{parts.hostname} in clear text. Either use https:// for a "
                f"model on another host, or leave LLM_API_URL at the shipped "
                f"default http://127.0.0.1:11434/api/generate, where the "
                f"prompt never leaves this machine."
            )
        return value

    @field_validator("llm_timeout_seconds")
    @classmethod
    def _llm_timeout_must_outlast_the_gateway(cls, value: float) -> float:
        """Shorter than the Gateway's limit and this becomes the timeout.

        The contracts fix the wait at 20 seconds and put it in the
        Gateway. A socket timeout below that would cut the provider off
        first, so every slow answer would be reported as a provider error
        rather than a timeout - the employee sees the same fallback either
        way, but ON-24's measurements and the log would both be wrong
        about which of the two happened.

        `GATEWAY_TIMEOUT_SECONDS` is a copy of the Gateway's constant
        rather than an import, because importing the LLM package from
        configuration would make the two import each other. A test
        asserts the copy still matches.
        """
        if value <= GATEWAY_TIMEOUT_SECONDS:
            raise ValueError(
                f"LLM_TIMEOUT_SECONDS is {value}, which is not longer than the "
                f"LLM Gateway's contractual {GATEWAY_TIMEOUT_SECONDS} seconds; "
                f"the Gateway is what gives up on a slow model, and this only "
                f"bounds the call it has abandoned"
            )
        return value

    @field_validator("relevance_threshold")
    @classmethod
    def _relevance_threshold_must_be_reachable(cls, value: float) -> float:
        """A cosine similarity cannot leave [-1, 1], so a threshold outside
        it is a typo rather than a strict policy - and the symptom of one
        above 1.0 is every employee getting the HR fallback forever, with
        nothing anywhere saying why.
        """
        if not -1.0 <= value <= 1.0:
            raise ValueError(
                f"RELEVANCE_THRESHOLD is {value}, which no cosine similarity can "
                f"reach; it must be between -1.0 and 1.0"
            )
        return value

    @property
    def allowed_origins(self) -> list[str]:
        """The CORS origins, as a list, with blanks dropped."""
        return [origin.strip() for origin in self.cors_allowed_origins.split(",") if origin.strip()]

    @property
    def storage_path(self) -> Path:
        """File storage directory as an absolute path."""
        if self.file_storage_dir.is_absolute():
            return self.file_storage_dir
        return REPO_ROOT / self.file_storage_dir

    def require_embedding_api_key(self) -> str:
        """The Embedding API key, or an error that says how to supply it.

        Callers get the plain value only here, at the point of use, so the
        secret is never carried around in ordinary application state.
        """
        if self.embedding_api_key is None or not self.embedding_api_key.get_secret_value():
            raise RuntimeError(
                "EMBEDDING_API_KEY is not set. Put it in your own .env at the "
                "repository root (see .env.example). .env is ignored by Git "
                "and must never be committed."
            )
        return self.embedding_api_key.get_secret_value()


@lru_cache
def get_settings() -> Settings:
    """Return the settings singleton."""
    return Settings()
