"""Alembic async migration environment."""
from __future__ import annotations

import asyncio
from logging.config import fileConfig

from alembic import context
from sqlalchemy import create_engine
from sqlalchemy.ext.asyncio import create_async_engine

from packages.core.settings import get_settings
from packages.db.models import Base

config = context.config
if config.config_file_name is not None:
    fileConfig(config.config_file_name)

target_metadata = Base.metadata


def get_url() -> str:
    return config.get_main_option("sqlalchemy.url") or get_settings().database_url


def run_migrations_offline() -> None:
    context.configure(
        url=get_url(),
        target_metadata=target_metadata,
        literal_binds=True,
        dialect_opts={"paramstyle": "named"},
    )
    with context.begin_transaction():
        context.run_migrations()


def do_run_migrations(connection) -> None:  # noqa: ANN001
    context.configure(connection=connection, target_metadata=target_metadata)
    with context.begin_transaction():
        context.run_migrations()


def run_migrations_online_sync(url: str) -> None:
    engine = create_engine(url, future=True)
    with engine.connect() as connection:
        do_run_migrations(connection)
        connection.commit()
    engine.dispose()


async def run_migrations_online() -> None:
    engine = create_async_engine(get_url(), future=True)
    async with engine.connect() as connection:
        await connection.run_sync(do_run_migrations)
    await engine.dispose()


if context.is_offline_mode():
    run_migrations_offline()
else:
    url = get_url()
    if url and url.startswith("sqlite:") and "+aiosqlite" not in url:
        run_migrations_online_sync(url)
    else:
        asyncio.run(run_migrations_online())
