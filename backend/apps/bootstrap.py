"""Bootstrap CLI: create a user and print its API key once.

Usage:
    python -m apps.bootstrap create-user you@example.com
"""
from __future__ import annotations

import argparse
import asyncio
from pathlib import Path

import sqlalchemy
from alembic.config import Config
from alembic.script import ScriptDirectory
from sqlalchemy import select

from apps.api.auth import generate_api_key, hash_api_key
from packages.db.models import Base, Platform, User
from packages.db.session import engine, session_scope


def _alembic_head_revision() -> str:
    """Đọc revision head từ thư mục migrations. KHÔNG hardcode số revision."""
    root = Path(__file__).resolve().parents[1]
    cfg = Config(str(root / "alembic.ini"))
    cfg.set_main_option("script_location", str(root / "packages" / "db" / "migrations"))
    return ScriptDirectory.from_config(cfg).get_current_head()


def _stamp_alembic_head_if_empty(sync_conn) -> str | None:
    """Nếu alembic_version chưa có/rỗng thì ghi revision head vào. Trả về revision đã stamp, hoặc None nếu không làm gì."""
    inspector = sqlalchemy.inspect(sync_conn)
    if "alembic_version" not in inspector.get_table_names():
        sync_conn.execute(
            sqlalchemy.text(
                "CREATE TABLE alembic_version (version_num VARCHAR(32) NOT NULL, CONSTRAINT alembic_version_pkc PRIMARY KEY (version_num))"
            )
        )
    res = sync_conn.execute(sqlalchemy.text("SELECT COUNT(*) FROM alembic_version"))
    count = res.scalar()
    if count > 0:
        return None
    rev = _alembic_head_revision()
    sync_conn.execute(
        sqlalchemy.text("INSERT INTO alembic_version (version_num) VALUES (:rev)"),
        {"rev": rev}
    )
    return rev


async def bootstrap_sqlite() -> None:
    """Idempotently create the SQLite schema and seed the TikTok platform."""
    async with engine.begin() as connection:
        await connection.run_sync(Base.metadata.create_all)
        stamped = await connection.run_sync(_stamp_alembic_head_if_empty)
        if stamped is not None:
            print(f"Stamped alembic_version = {stamped}")
        else:
            print("alembic_version already set, skipping stamp")
    async with session_scope() as session:
        existing = (await session.execute(
            select(Platform).where(Platform.code == "tiktok")
        )).scalar_one_or_none()
        if existing is None:
            session.add(Platform(code="tiktok", display_name="TikTok",
                                 adapter_class="packages.adapters.tiktok.adapter.TikTokAdapter"))


async def create_user(email: str) -> None:
    async with session_scope() as session:
        existing = (
            await session.execute(select(User).where(User.email == email))
        ).scalar_one_or_none()
        if existing is not None:
            print(f"User {email} already exists. Keeping existing API key.")
            return

        raw = generate_api_key()
        session.add(User(email=email, api_key_hash=hash_api_key(raw)))
    print(f"Created user {email}")
    print("API key (shown once -- store it now):")
    print(raw)


async def purge_recordings() -> None:
    """Xóa sạch toàn bộ dữ liệu recordings cũ (sessions, files, telegram objects).
    Giữ nguyên users, platforms, targets."""
    async with engine.begin() as conn:
        await conn.execute(sqlalchemy.text("DELETE FROM recording_files;"))
        await conn.execute(sqlalchemy.text("DELETE FROM recording_sessions;"))
        await conn.execute(sqlalchemy.text("DELETE FROM telegram_objects;"))
        print("Successfully purged all recording_files, recording_sessions, and telegram_objects.")


async def reset_all() -> None:
    """Reset toàn bộ dữ liệu về như mới: xóa recordings, telegram objects, targets, nodes.
    Chỉ giữ lại users (API key) và platforms."""
    async with engine.begin() as conn:
        await conn.execute(sqlalchemy.text("DELETE FROM recording_files;"))
        await conn.execute(sqlalchemy.text("DELETE FROM recording_sessions;"))
        await conn.execute(sqlalchemy.text("DELETE FROM telegram_objects;"))
        await conn.execute(sqlalchemy.text("DELETE FROM user_targets;"))
        await conn.execute(sqlalchemy.text("DELETE FROM targets;"))
        await conn.execute(sqlalchemy.text("DELETE FROM webhooks;"))
        await conn.execute(sqlalchemy.text("DELETE FROM worker_nodes;"))
        print("Successfully reset all data (kept users & platforms).")


def main() -> None:
    parser = argparse.ArgumentParser(description="StreamKeeper bootstrap")
    sub = parser.add_subparsers(dest="command", required=True)
    sub.add_parser("init-sqlite", help="Idempotently create the SQLite schema")
    create = sub.add_parser("create-user", help="Create a user and print its API key")
    create.add_argument("email")
    sub.add_parser("purge-recordings", help="Purge all recording files and sessions (keeps targets & users)")
    sub.add_parser("reset-all", help="Reset all data back to clean state (keeps only users & platforms)")
    args = parser.parse_args()
    if args.command == "init-sqlite":
        asyncio.run(bootstrap_sqlite())
    elif args.command == "create-user":
        asyncio.run(create_user(args.email))
    elif args.command == "purge-recordings":
        asyncio.run(purge_recordings())
    elif args.command == "reset-all":
        asyncio.run(reset_all())


if __name__ == "__main__":
    main()
