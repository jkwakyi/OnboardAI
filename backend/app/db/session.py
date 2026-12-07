"""SQLAlchemy engine and session factory for the Main Database.

The tables themselves live in `app.db.models`; this module establishes the
connection and the declarative base they share.
"""

from collections.abc import Iterator
from typing import Any

from sqlalchemy import MetaData, create_engine, make_url, text
from sqlalchemy.orm import DeclarativeBase, Session, sessionmaker

from app.config import Settings, get_settings

# Alembic compares the database against these models to decide what a
# migration should do, and it can only match a constraint it can name. Left
# to the database, a check or a foreign key gets an arbitrary name that
# differs between PostgreSQL and the SQLite used in the unit tests, and the
# comparison then reports spurious changes.
NAMING_CONVENTION = {
    "ix": "ix_%(column_0_label)s",
    "uq": "uq_%(table_name)s_%(column_0_name)s",
    "ck": "ck_%(table_name)s_%(constraint_name)s",
    "fk": "fk_%(table_name)s_%(column_0_name)s_%(referred_table_name)s",
    "pk": "pk_%(table_name)s",
}


class Base(DeclarativeBase):
    """Declarative base for all Main Database models."""

    metadata = MetaData(naming_convention=NAMING_CONVENTION)


def engine_options(url: str, settings: Settings | None = None) -> dict[str, Any]:
    """How the Main Database engine is built, including its pool size.

    The pool is sized from configuration rather than left at
    SQLAlchemy's default, because the default is invisible: a deployment
    cannot raise a number it does not know exists, and every endpoint
    shares this pool, so the count is what decides whether a slow
    question can keep a login waiting. `DB_POOL_SIZE` and
    `DB_MAX_OVERFLOW` are the two knobs.

    SQLite gets neither. Its pool class is chosen by the URL - a file
    database gets a queue, `:memory:` one connection per thread - and the
    two do not take the same arguments: on SQLAlchemy 2.1.8,
    `create_engine("sqlite+pysqlite:///:memory:", max_overflow=5)` raises
    `TypeError`, so leaving these in would be a crash at import for
    anybody who pointed `DATABASE_URL` at an in-memory database. There is
    nothing to size anyway - a SQLite database is a file this process
    opens, not a server with a connection limit. `test_config.py` holds
    the measurement.
    """
    settings = settings or get_settings()
    options: dict[str, Any] = {"pool_pre_ping": True, "future": True}
    if make_url(url).get_backend_name() == "sqlite":
        return options
    options["pool_size"] = settings.db_pool_size
    options["max_overflow"] = settings.db_max_overflow
    return options


_settings = get_settings()

engine = create_engine(_settings.database_url, **engine_options(_settings.database_url, _settings))

SessionLocal = sessionmaker(bind=engine, autoflush=False, expire_on_commit=False)


def get_session() -> Iterator[Session]:
    """Yield a database session, closing it afterwards.

    Used as a FastAPI dependency.
    """
    session = SessionLocal()
    try:
        yield session
    finally:
        session.close()


def check_connection() -> bool:
    """Return True if the Main Database answers a trivial query."""
    with engine.connect() as connection:
        connection.execute(text("SELECT 1"))
    return True
