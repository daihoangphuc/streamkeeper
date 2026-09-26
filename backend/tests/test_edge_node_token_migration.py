from __future__ import annotations

import importlib.util
from pathlib import Path

import sqlalchemy as sa
from alembic.migration import MigrationContext
from alembic.operations import Operations


def test_edge_node_token_migration_handles_table_created_by_orm_bootstrap() -> None:
    from packages.db.models import Base

    migration_path = (
        Path(__file__).resolve().parents[1]
        / "packages"
        / "db"
        / "migrations"
        / "versions"
        / "0020_edge_node_tokens.py"
    )
    spec = importlib.util.spec_from_file_location("migration_0020", migration_path)
    assert spec and spec.loader
    migration = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(migration)

    engine = sa.create_engine("sqlite:///:memory:")
    try:
        with engine.begin() as connection:
            # This reproduces production: bootstrap/compatibility creates all
            # ORM tables before Alembic tries to apply revision 0020.
            Base.metadata.create_all(connection)
            context = MigrationContext.configure(connection)
            with Operations.context(context):
                migration.upgrade()
                migration.upgrade()

            indexes = {index["name"] for index in sa.inspect(connection).get_indexes("edge_node_tokens")}
            assert "ix_edge_node_tokens_node_id" in indexes
    finally:
        engine.dispose()
