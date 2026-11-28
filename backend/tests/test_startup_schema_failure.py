from unittest.mock import AsyncMock

import pytest


@pytest.mark.asyncio
async def test_api_startup_fails_when_schema_check_fails(monkeypatch):
    from apps.api import main
    from packages.db import session

    check = AsyncMock(side_effect=RuntimeError("schema unavailable"))
    monkeypatch.setattr(session, "ensure_schema_compatibility", check)

    with pytest.raises(RuntimeError, match="schema unavailable"):
        async with main.lifespan(main.app):
            pytest.fail("API lifespan must not start with an unverified schema")

    check.assert_awaited_once_with()


def _latest_revision_from_versions_dir() -> str:
    from pathlib import Path

    versions_dir = Path(__file__).resolve().parents[1] / "packages" / "db" / "migrations" / "versions"
    return max(p.name.split("_", 1)[0] for p in versions_dir.glob("0*.py"))


def test_alembic_head_revision_matches_versions_dir() -> None:
    from apps.bootstrap import _alembic_head_revision

    head = _alembic_head_revision()
    assert isinstance(head, str) and len(head) > 0
    assert head == _latest_revision_from_versions_dir()


def test_stamp_alembic_head_if_empty_inserts_head(tmp_path) -> None:
    import sqlalchemy

    from apps.bootstrap import _stamp_alembic_head_if_empty

    db_file = tmp_path / "t.db"
    sync_engine = sqlalchemy.create_engine(f"sqlite:///{db_file}")
    with sync_engine.begin() as conn:
        res = _stamp_alembic_head_if_empty(conn)
        assert res == _latest_revision_from_versions_dir()
        rows = conn.execute(sqlalchemy.text("SELECT version_num FROM alembic_version")).fetchall()
        assert len(rows) == 1
        assert rows[0][0] == _latest_revision_from_versions_dir()


def test_stamp_alembic_head_if_empty_is_idempotent(tmp_path) -> None:
    import sqlalchemy

    from apps.bootstrap import _stamp_alembic_head_if_empty

    db_file = tmp_path / "t.db"
    sync_engine = sqlalchemy.create_engine(f"sqlite:///{db_file}")
    with sync_engine.begin() as conn:
        conn.execute(
            sqlalchemy.text(
                "CREATE TABLE alembic_version (version_num VARCHAR(32) NOT NULL, CONSTRAINT alembic_version_pkc PRIMARY KEY (version_num))"
            )
        )
        conn.execute(
            sqlalchemy.text("INSERT INTO alembic_version (version_num) VALUES (:rev)"),
            {"rev": "0008"},
        )
        assert _stamp_alembic_head_if_empty(conn) is None
        rows = conn.execute(sqlalchemy.text("SELECT version_num FROM alembic_version")).fetchall()
        assert len(rows) == 1
        assert rows[0][0] == "0008"


@pytest.mark.asyncio
async def test_healthz_ok_with_zero_users_and_with_user() -> None:
    import json

    from sqlalchemy import delete

    from apps.api.routers.health import healthz
    from packages.db.models import (
        AuditLog,
        Base,
        OrganizationMember,
        User,
        UserRecording,
        UserTarget,
    )
    from packages.db.session import engine, session_scope

    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)

    async with session_scope() as session:
        for model in (UserTarget, UserRecording, OrganizationMember, AuditLog, User):
            await session.execute(delete(model))
        await session.commit()

    resp = await healthz()
    data = resp if isinstance(resp, dict) else json.loads(resp.body.decode())
    assert data["status"] == "ok"
    assert data["users"] == 0
    assert data["warning"] == "no users provisioned"

    async with session_scope() as session:
        session.add(User(email="test_healthz@example.com", api_key_hash="hash123", role="owner"))
        await session.commit()

    resp2 = await healthz()
    data2 = resp2 if isinstance(resp2, dict) else json.loads(resp2.body.decode())
    assert data2["status"] == "ok"
    assert data2["users"] == 1


@pytest.mark.asyncio
async def test_healthz_returns_503_when_table_missing(monkeypatch) -> None:
    import json

    from apps.api.routers.health import healthz

    class FakeConn:
        async def execute(self, *args, **kwargs):
            raise RuntimeError("no such table: users")

        async def __aenter__(self):
            return self

        async def __aexit__(self, exc_type, exc_val, exc_tb):
            pass

    monkeypatch.setattr("sqlalchemy.ext.asyncio.AsyncEngine.connect", lambda self: FakeConn())

    resp = await healthz()
    assert resp.status_code == 503
    data = json.loads(resp.body.decode())
    assert data["status"] == "degraded"
    assert "no such table: users" in data["reason"]
