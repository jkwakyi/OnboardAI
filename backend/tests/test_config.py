"""Configuration comes from the environment, with safe local defaults."""

import re

import pytest
from pydantic import ValidationError
from sqlalchemy import create_engine

import app.db.session as main_database
from app.config import REPO_ROOT, Settings
from app.db.session import engine_options


def test_defaults_point_at_local_services():
    settings = Settings()
    assert settings.database_url.startswith("postgresql+psycopg://")
    assert settings.chroma_port == 8001
    assert settings.chroma_collection == "onboardai_sections"


def test_mock_llm_is_the_default_provider():
    """CI and teammates without the model must be able to run the system."""
    assert Settings().llm_provider == "mock"


def test_environment_overrides_defaults(monkeypatch):
    monkeypatch.setenv("CHROMA_HOST", "chroma.internal")
    monkeypatch.setenv("LLM_PROVIDER", "real")
    settings = Settings()
    assert settings.chroma_host == "chroma.internal"
    assert settings.llm_provider == "real"


def test_storage_path_is_absolute():
    assert Settings().storage_path.is_absolute()


# --- Embedding API (ON-10) ---------------------------------------------


def test_the_embedding_provider_is_chosen_and_hosted():
    """ON-10's decision, recorded where the code can see it."""
    settings = Settings()
    assert settings.embedding_provider == "openai"
    assert settings.embedding_model == "text-embedding-3-small"
    assert settings.embedding_dimensions == 1536


def test_the_embedding_api_is_called_over_https():
    """The Interface Contracts fix this, so the setting enforces it."""
    assert Settings().embedding_api_url.startswith("https://")

    with pytest.raises(ValidationError):
        Settings(embedding_api_url="http://api.openai.com/v1/embeddings")


def test_no_embedding_key_by_default():
    """A checkout with no .env must not carry a key from anywhere."""
    assert Settings(_env_file=None).embedding_api_key is None


def test_a_missing_key_says_how_to_supply_it(monkeypatch):
    monkeypatch.delenv("EMBEDDING_API_KEY", raising=False)
    settings = Settings(_env_file=None)
    with pytest.raises(RuntimeError, match="EMBEDDING_API_KEY"):
        settings.require_embedding_api_key()


def test_an_empty_key_counts_as_missing(monkeypatch):
    """`EMBEDDING_API_KEY=` left blank in .env is not a key."""
    monkeypatch.setenv("EMBEDDING_API_KEY", "")
    with pytest.raises(RuntimeError, match="EMBEDDING_API_KEY"):
        Settings().require_embedding_api_key()


def test_the_key_is_readable_at_the_point_of_use(monkeypatch):
    monkeypatch.setenv("EMBEDDING_API_KEY", "sk-test-not-a-real-key")
    assert Settings().require_embedding_api_key() == "sk-test-not-a-real-key"


def test_printing_the_settings_does_not_print_the_key(monkeypatch):
    """A traceback or a debug print must not leak the key."""
    monkeypatch.setenv("EMBEDDING_API_KEY", "sk-test-not-a-real-key")
    settings = Settings()
    for rendering in (str(settings), repr(settings), str(settings.model_dump())):
        assert "sk-test-not-a-real-key" not in rendering


# --- the local model (ON-18, ON-77) ------------------------------------
#
# The prompt is not the employee's question: it is the retrieved handbook
# sections, which is to say HR's documents. Plain http is right for the
# shipped default and only for it, because there the model is on this
# machine and there is no network to read.


def test_the_shipped_model_url_is_local_and_needs_no_encryption():
    assert Settings().llm_api_url == "http://127.0.0.1:11434/api/generate"


@pytest.mark.parametrize(
    "url",
    [
        "http://127.0.0.1:11434/api/generate",
        # The whole of 127.0.0.0/8, not just the one spelling everybody writes.
        "http://127.0.0.2:11434/api/generate",
        "http://localhost:11434/api/generate",
        "http://[::1]:11434/api/generate",
        # RFC 6761 reserves every name under .localhost for the loopback too.
        "http://ollama.localhost:11434/api/generate",
    ],
)
def test_plain_http_to_this_machine_is_allowed(url):
    """The shipped arrangement must keep working without a certificate."""
    assert Settings(llm_api_url=url).llm_api_url == url


@pytest.mark.parametrize(
    "url",
    [
        "http://gpu.example:11434/api/generate",
        "http://192.168.1.40:11434/api/generate",
        "http://10.0.0.5/api/generate",
        # Not loopback: it is every interface, which includes the ones
        # other machines can reach.
        "http://0.0.0.0:11434/api/generate",
    ],
)
def test_plain_http_to_anywhere_else_is_refused(url):
    with pytest.raises(ValidationError, match="clear text"):
        Settings(llm_api_url=url)


def test_the_refusal_says_what_to_do_about_it():
    """A refusal at startup that does not say the fix is just an outage."""
    with pytest.raises(ValidationError) as refused:
        Settings(llm_api_url="http://gpu.example:11434/api/generate")

    message = str(refused.value)
    assert "https://" in message
    assert "http://127.0.0.1:11434/api/generate" in message


def test_https_to_another_host_is_allowed():
    """Encrypted is the condition, not local."""
    url = "https://gpu.example/api/generate"
    assert Settings(llm_api_url=url).llm_api_url == url


def test_a_url_that_cannot_be_dialled_is_refused():
    """No scheme means no host either, so the https question cannot be asked."""
    with pytest.raises(ValidationError, match="scheme and a host"):
        Settings(llm_api_url="127.0.0.1:11434/api/generate")


# --- the relevance threshold (ON-24, ON-46) ----------------------------


def test_the_shipped_threshold_is_the_one_on_7_december_2026_was_measured():
    """The literal, so the number cannot drift without somebody deciding to.

    0.42 was measured against OpenAI `text-embedding-3-small` on
    7 December 2026 over the thirty-question evaluation set; the evidence
    is in `docs/evaluation/results-2026-12-07.md`. It replaced 0.22,
    which had been measured against the mock embedder (TD-30).

    A threshold is only valid for the embedding model that produced the
    scores, so this assertion is half of the guard: this one catches the
    value moving, and `test_a_threshold_measured_for_another_embedding_model`
    below says what else has to move with it.
    """
    assert Settings().relevance_threshold == 0.42


def test_a_threshold_measured_for_another_embedding_model_is_stale():
    """The threshold and the embedding model are one decision, not two.

    Cosine similarities are not comparable across embedding models, so
    the shipped threshold means nothing paired with a different model.
    Nothing in the code can detect that, which is exactly why it is
    written down here: if this assertion fails, somebody changed the model
    and the threshold above now describes a distribution that no longer
    exists. Re-run `scripts/run_evaluation.py` and change both.
    """
    settings = Settings()
    assert settings.embedding_model == "text-embedding-3-small"
    assert settings.embedding_dimensions == 1536


def test_the_threshold_can_be_changed_from_the_environment(monkeypatch):
    """A deployment with its own corpus will have its own distribution."""
    monkeypatch.setenv("RELEVANCE_THRESHOLD", "0.55")
    assert Settings().relevance_threshold == 0.55


@pytest.mark.parametrize("unreachable", ["1.5", "-2", "42"])
def test_a_threshold_no_cosine_similarity_could_reach_is_refused(monkeypatch, unreachable):
    """Above 1.0 every employee gets the fallback forever and nothing says why."""
    monkeypatch.setenv("RELEVANCE_THRESHOLD", unreachable)
    with pytest.raises(ValidationError, match="no cosine similarity can reach"):
        Settings()


@pytest.mark.parametrize("reachable", ["1.0", "-1.0", "0.0"])
def test_the_ends_of_the_cosine_range_are_allowed(monkeypatch, reachable):
    """A score can be exactly 1.0 or -1.0, so a threshold there is reachable."""
    monkeypatch.setenv("RELEVANCE_THRESHOLD", reachable)
    assert Settings().relevance_threshold == float(reachable)


# --- the Main Database connection pool (ON-77) -------------------------


def test_the_pool_is_sized_here_rather_than_by_the_library():
    """A default nobody chose cannot be tuned, because nobody knows it is there."""
    settings = Settings()
    assert settings.db_pool_size == 10
    assert settings.db_max_overflow == 5


def test_the_pool_size_can_be_changed_from_the_environment(monkeypatch):
    monkeypatch.setenv("DB_POOL_SIZE", "25")
    monkeypatch.setenv("DB_MAX_OVERFLOW", "0")

    settings = Settings()

    assert settings.db_pool_size == 25
    assert settings.db_max_overflow == 0


# How each option `engine_options` returns is read back off the pool of an
# engine built with it. Two of the three are private attributes because
# SQLAlchemy publishes no accessor for them; a release that renames one
# fails these loudly, which is the right way round for tests whose whole
# point is that the dictionary is not the engine.
#
# `future` is absent because there is nothing to read it back from: it is
# not a pool option, and SQLAlchemy 2.1 ignores it - `Engine._is_future`
# is False whether or not it was passed - because 2.x has no other
# behaviour to ask for.
POOL_READERS = {
    "pool_pre_ping": lambda pool: pool._pre_ping,
    "pool_size": lambda pool: pool.size(),
    "max_overflow": lambda pool: pool._max_overflow,
}


def test_the_configured_pool_size_reaches_the_engine():
    """The setting is only worth having if `create_engine` is given it.

    Read off the pool of an engine actually built with these options
    rather than off the dictionary they arrived in: the dictionary says
    what was intended and the pool is the only thing that says what the
    engine will do. SQLAlchemy's own defaults are a pool of five and an
    overflow of ten, so neither number here can pass by coincidence.
    """
    url = "postgresql+psycopg://onboardai:onboardai@localhost:5432/onboardai"
    settings = Settings(db_pool_size=3, db_max_overflow=1)

    pool = create_engine(url, **engine_options(url, settings)).pool

    assert pool.size() == 3
    assert pool._max_overflow == 1
    assert pool._pre_ping is True


def test_the_main_database_engine_is_built_with_those_options():
    """The call site, which the test above does not reach.

    `app/db/session.py` builds one engine at import and that engine is
    the Main Database for the whole application, so what decides whether
    any of this is real is whether `create_engine` is given the options
    *there*. Delete the arguments at that call site and every assertion
    above stays green.

    Compared against the settings the engine was actually built from
    rather than a fresh `Settings()`: conftest makes `Settings()` ignore
    the `.env` file that import time read, so the two can disagree on a
    machine that configures either of these.

    `pool_pre_ping` is in `engine_options` for every backend and
    SQLAlchemy's default for it is False, so a dropped argument is red
    here whatever DATABASE_URL points at. The two pool sizes are checked
    only when the URL is one that has a pool to size - a SQLite
    DATABASE_URL is given neither, for the reasons below.
    """
    expected = {
        name: value
        for name, value in engine_options(
            main_database._settings.database_url, main_database._settings
        ).items()
        if name in POOL_READERS
    }
    pool = main_database.engine.pool

    assert expected["pool_pre_ping"] is True
    assert {name: POOL_READERS[name](pool) for name in expected} == expected


def test_sqlite_is_not_given_a_pool_size():
    """Its pool classes do not take the same arguments, and there is no server.

    The second half is the reason, and it is measured here rather than
    asserted in a comment: an in-memory SQLite engine refuses
    `max_overflow` outright, so leaving the pool arguments in would be a
    crash at import for anybody who pointed DATABASE_URL at one. An
    assertion about dictionary keys alone would not show that.
    """
    url = "sqlite+pysqlite:///:memory:"
    options = engine_options(url, Settings())

    assert "pool_size" not in options
    assert "max_overflow" not in options
    assert create_engine(url, **options) is not None

    with pytest.raises(TypeError, match="max_overflow"):
        create_engine(url, max_overflow=5, **options)


# --- the key stays out of the repository -------------------------------


SECRET_SUFFIXES = ("_KEY", "_TOKEN", "_SECRET", "_PASSWORD")


def test_env_example_carries_no_key_value():
    """.env.example documents the shape; a value in it would be committed.

    _PASSWORD is in the list because of ON-36: the development accounts are
    synthetic, but a password written into a tracked file is a password
    every checkout of this repository shares, and the habit of putting one
    there is the thing worth refusing.
    """
    for line in (REPO_ROOT / ".env.example").read_text(encoding="utf-8").splitlines():
        stripped = line.strip()
        if stripped.startswith("#"):
            continue
        name, _, value = stripped.partition("=")
        assert not (name.strip().endswith(SECRET_SUFFIXES) and value.strip()), (
            f".env.example holds a value for {name.strip()}"
        )


def test_dotenv_is_ignored_but_the_example_is_not():
    ignore = (REPO_ROOT / ".gitignore").read_text(encoding="utf-8").splitlines()
    assert ".env" in [line.strip() for line in ignore]
    assert "!.env.example" in [line.strip() for line in ignore]


def test_no_secret_is_named_so_that_vite_would_ship_it():
    """Vite copies every VITE_-prefixed variable into the browser bundle.

    A key named VITE_EMBEDDING_API_KEY would be published to every employee
    who loads the chat page, which is exactly what ON-10 forbids.
    """
    text = (REPO_ROOT / ".env.example").read_text(encoding="utf-8")
    for name in re.findall(r"^#?\s*(VITE_\w+)=", text, re.MULTILINE):
        assert not name.endswith(SECRET_SUFFIXES), f"{name} would be shipped to the browser"


# --- Auth Service (ON-36) ----------------------------------------------


def test_no_signing_key_by_default():
    """Same rule as the embedding key: a checkout carries no secret."""
    assert Settings(_env_file=None).auth_secret_key is None


def test_printing_the_settings_does_not_print_the_signing_key(monkeypatch):
    monkeypatch.setenv("AUTH_SECRET_KEY", "not-a-real-signing-key-but-long-enough")
    settings = Settings()
    for rendering in (str(settings), repr(settings), str(settings.model_dump())):
        assert "not-a-real-signing-key-but-long-enough" not in rendering


def test_a_token_lasts_one_working_day():
    """A stateless token cannot be withdrawn, so its life is the only limit
    on a leaked one (TD-19)."""
    assert Settings().auth_token_ttl_minutes == 720


def test_tokens_are_issued_in_this_deployments_name():
    assert Settings().auth_token_issuer == "onboardai"


def test_the_seed_accounts_use_addresses_that_cannot_be_delivered():
    """RFC 2606 reserves .example, so no demo account can mail a stranger."""
    settings = Settings()
    assert settings.seed_employee_email.endswith(".example")
    assert settings.seed_hr_email.endswith(".example")


def test_no_seed_password_by_default():
    """The only copy of a development password is in somebody's own .env."""
    settings = Settings(_env_file=None)
    assert settings.seed_employee_password is None
    assert settings.seed_hr_password is None


def test_printing_the_settings_does_not_print_a_seed_password(monkeypatch):
    monkeypatch.setenv("SEED_HR_PASSWORD", "a-development-password")
    settings = Settings()
    for rendering in (str(settings), repr(settings), str(settings.model_dump())):
        assert "a-development-password" not in rendering


def test_the_suite_does_not_read_the_developers_env_file():
    """Guards `ignore_the_developers_env_file` in conftest.

    Without that fixture a test cannot make a setting absent: clearing the
    environment variable leaves pydantic-settings reading the value
    straight out of `.env`. Two seeding tests passed for months on that
    basis and failed the moment somebody configured the project the way the
    README tells them to, so the isolation is worth a test of its own
    rather than an autouse fixture nobody notices is gone.
    """
    assert Settings.model_config["env_file"] == ()


def test_a_cleared_variable_is_actually_absent(monkeypatch):
    """The point of the isolation, stated as behaviour.

    `Settings()` here, not `Settings(_env_file=None)`: a test that opts out
    by hand proves nothing about the tests that do not.
    """
    monkeypatch.delenv("SEED_HR_PASSWORD", raising=False)

    assert Settings().seed_hr_password is None
