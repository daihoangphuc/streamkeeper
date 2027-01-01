"""Bootstrap CLI: create a user and print its API key once.

Usage:
    python -m apps.bootstrap create-user you@example.com
"""
from __future__ import annotations

import argparse
import asyncio
import gzip
import json
import os
import shutil
import sqlite3
from pathlib import Path
from typing import Any

import sqlalchemy
from alembic.config import Config
from alembic.script import ScriptDirectory
from sqlalchemy import select
from sqlalchemy.engine import make_url

from apps.api.auth import generate_api_key, hash_api_key
from packages.db.models import Base, Platform, User
from packages.db.session import engine, session_scope

RUNTIME_DATA_ROOTS = ("/data/streamkeeper", "/data/tmp", "/data/tg-cache")


def _alembic_head_revision() -> str:
    """Đọc revision head từ thư mục migrations. KHÔNG hardcode số revision."""
    root = Path(__file__).resolve().parents[1]
    cfg = Config(str(root / "alembic.ini"))
    cfg.set_main_option("script_location", str(root / "packages" / "db" / "migrations"))
    return ScriptDirectory.from_config(cfg).get_current_head()


def _sqlite_path_from_url(database_url: str | None) -> Path | None:
    """Return the file path for a file-backed SQLite URL, or None otherwise."""
    if not database_url:
        return None
    if not (database_url.startswith("sqlite:") or database_url.startswith("sqlite+")):
        return None
    if ":memory:" in database_url:
        return None
    try:
        database = make_url(database_url).database
    except Exception:  # noqa: BLE001
        return None
    if not database:
        return None
    return Path(database)


def read_migration_status(database_url: str | None = None) -> dict[str, Any]:
    """Read the DB Alembic revision without creating or modifying the DB file.

    Returns ``db_exists``, ``current`` (empty when missing/unset) and ``head``
    (the revision shipped by this image). Called by `deploy.yml` in a one-off
    container so the live API cgroup never spawns alembic/python.
    """
    from packages.core.settings import get_settings

    url = database_url if database_url is not None else get_settings().database_url
    head = _alembic_head_revision()
    db_path = _sqlite_path_from_url(url)
    db_exists = bool(db_path is not None and db_path.is_file())
    current = ""
    if db_exists and db_path is not None:
        try:
            uri = f"{db_path.resolve().as_uri()}?mode=ro"
            conn = sqlite3.connect(uri, uri=True, timeout=5)
            try:
                row = conn.execute(
                    "SELECT version_num FROM alembic_version "
                    "ORDER BY version_num DESC LIMIT 1"
                ).fetchone()
                if row and row[0]:
                    current = str(row[0])
            finally:
                conn.close()
        except sqlite3.Error:
            # Database may be mid-recovery or missing alembic_version. Keep
            # current empty so the deploy stays conservative (backup + migrate).
            current = ""
    return {"db_exists": db_exists, "current": current, "head": head}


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


def prepare_runtime_permissions() -> None:
    """Give the unprivileged app user ownership of its writable data volumes.

    Compose runs this once from the root-only sqlite-bootstrap service before
    starting the API/worker. Only application-owned mutable data is included;
    the Telegram archive volume is read-only to StreamKeeper and is not walked.
    """
    if os.name != "posix" or os.geteuid() != 0:
        raise RuntimeError("runtime volume permissions must be prepared by root on Linux")

    uid = gid = 10001
    for root in RUNTIME_DATA_ROOTS:
        if not os.path.isdir(root):
            os.makedirs(root, exist_ok=True)
        for current, dirs, files in os.walk(root, followlinks=False):
            for name in (*dirs, *files):
                path = os.path.join(current, name)
                if not os.path.islink(path):
                    os.chown(path, uid, gid, follow_symlinks=False)
            os.chown(current, uid, gid, follow_symlinks=False)


async def create_user(email: str) -> None:
    async with session_scope() as session:
        existing = (
            await session.execute(select(User).where(User.email == email))
        ).scalar_one_or_none()
        if existing is not None:
            print(f"User {email} already exists. Keeping existing API key.")
            return

        raw = generate_api_key()
        user = User(email=email, api_key_hash=hash_api_key(raw), plan_tier="unlimited", role="owner")
        session.add(user)
        await session.flush()

        try:
            from packages.telegram.userbot import auto_create_channel_for_user
            chan_res = await auto_create_channel_for_user(email)
            if chan_res.get("status") == "ok" and chan_res.get("chat_id"):
                user.telegram_chat_id = chan_res["chat_id"]
                print(f"[Telegram Auto-Storage] Successfully created channel: {chan_res.get('title')} (ID: {chan_res['chat_id']})")
            elif chan_res.get("mode") == "manual_link":
                print("[Telegram Auto-Storage] Userbot not configured or failed. Fallback deeplink generated.")
        except Exception as exc:
            print(f"[Telegram Auto-Storage] Warning: Failed to auto-create channel: {exc}")
    print(f"Created user {email}")
    print("API key (shown once -- store it now):")
    print(raw)


async def list_users() -> None:
    """Liet ke danh sach nguoi dung va kenh luu tru Telegram cua ho."""
    async with session_scope() as session:
        users = (await session.execute(select(User).order_by(User.created_at.asc()))).scalars().all()
        if not users:
            print("Khong tim thay nguoi dung nao trong co so du lieu.")
            return

        print(f"\n{'EMAIL':<35} | {'TELEGRAM STORAGE CHAT ID':<25} | {'CREATED AT'}")
        print("-" * 80)
        for u in users:
            tg_id = u.telegram_chat_id or "(Chua co kenh)"
            created = u.created_at.strftime("%Y-%m-%d %H:%M:%S") if u.created_at else "N/A"
            print(f"{u.email:<35} | {tg_id:<25} | {created}")
        print(f"\nTong cong: {len(users)} nguoi dung.\n")


async def purge_recordings() -> None:
    """Xóa toàn bộ dữ liệu recordings (sessions, files, telegram objects).
    Giữ nguyên users, platforms, targets.

    Không DELETE thẳng recording_files: row DB xóa xong thì các object thật
    (segment .ts, manifest, thumbnail trên Telegram/S3/local) không còn ai
    trỏ tới nữa và rò rỉ vĩnh viễn trên storage. Thay vào đó, flip state sang
    "deleting" -- đúng contract mà DELETE /recordings/{id} và delete sweeper
    của unified worker đang dùng -- nên object trên storage cũng được dọn.
    Cần unified worker đang chạy để hoàn tất việc dọn (nếu chưa có worker,
    các row ở lại state=deleting và sweeper sẽ xử lý ở lần chạy sau).
    """
    async with engine.begin() as conn:
        await conn.execute(sqlalchemy.text(
            "UPDATE recording_files SET state = 'deleting', delete_progress_done = 0, delete_error = NULL "
            "WHERE state != 'deleted'"
        ))
        await conn.execute(sqlalchemy.text(
            "UPDATE recording_sessions SET status = 'failed', phase = 'failed', "
            "error_message = 'purged by operator', ended_at = CURRENT_TIMESTAMP "
            "WHERE status IN ('pending', 'claimed', 'recording', 'finalizing')"
        ))
        print("Marked all recording files for deletion (worker sweeper will purge storage objects).")


async def reset_all() -> None:
    """Reset toàn bộ dữ liệu về như mới: xóa recordings, telegram objects, targets, nodes, webhooks, audit logs, orgs.
    Chỉ giữ lại users (API key) và platforms."""
    async with engine.begin() as conn:
        for table in (
            "user_recordings",
            "recording_files",
            "recording_sessions",
            "telegram_objects",
            "user_targets",
            "targets",
            "webhooks",
            "edge_node_tokens",
            "worker_nodes",
            "audit_logs",
            "organization_members",
            "organizations",
        ):
            await conn.execute(sqlalchemy.text(f"DELETE FROM {table};"))
        print("Successfully reset all data (kept users & platforms).")


TIKTOK_SEEDS: list[str] = []


async def seed_targets(handles: list[str] | None = None) -> None:
    """Thêm các target TikTok (từ --handles hoặc SEED_TIKTOK_HANDLES) vào database và tự động lấy Avatar."""
    from apps.api.routers.targets import _enrich_profile
    from packages.db.models import Target, UserTarget

    raw_handles = handles if handles is not None else [
        h.strip().lstrip("@")
        for h in os.environ.get("SEED_TIKTOK_HANDLES", "").split(",")
        if h.strip()
    ]
    if not raw_handles:
        raw_handles = list(TIKTOK_SEEDS)
    if not raw_handles:
        print("No handles provided (pass --handles or set SEED_TIKTOK_HANDLES).")
        return

    async with session_scope() as session:
        platform = (
            await session.execute(select(Platform).where(Platform.code == "tiktok"))
        ).scalar_one_or_none()
        if not platform:
            print("Platform tiktok not found!")
            return

        user = (
            await session.execute(select(User).order_by(User.created_at.asc()).limit(1))
        ).scalar_one_or_none()
        if not user:
            print("No user found in database! Please create a user first.")
            return

        added_count = 0
        for handle in raw_handles:
            stmt = select(Target).where(
                Target.platform_id == platform.id, Target.external_username == handle
            )
            target = (await session.execute(stmt)).scalar_one_or_none()
            if target is None:
                target = Target(
                    platform_id=platform.id,
                    external_username=handle,
                    status="active",
                    quality_pref="source",
                    check_interval_seconds=60,
                )
                session.add(target)
                await session.flush()
                added_count += 1

            if not target.avatar_url or not target.display_name:
                try:
                    await _enrich_profile(session, target, platform)
                except Exception:
                    pass

            user_target_stmt = select(UserTarget).where(
                UserTarget.user_id == user.id,
                UserTarget.target_id == target.id,
            )
            ut = (await session.execute(user_target_stmt)).scalar_one_or_none()
            if ut is None:
                session.add(UserTarget(user_id=user.id, target_id=target.id))

        print(f"Successfully seeded {len(raw_handles)} targets ({added_count} new) for user {user.email} with real avatars.")


async def enrich_all_targets() -> None:
    """Tự động cào Avatar và Display Name cho toàn bộ Target từ TikTok."""
    from apps.api.routers.targets import _enrich_profile
    from packages.db.models import Target

    async with session_scope() as session:
        platform = (
            await session.execute(select(Platform).where(Platform.code == "tiktok"))
        ).scalar_one_or_none()
        if not platform:
            print("Platform tiktok not found!")
            return

        targets = (
            await session.execute(select(Target).where(Target.platform_id == platform.id))
        ).scalars().all()

        print(f"Bắt đầu tải Avatar cho {len(targets)} targets...")
        updated = 0
        for t in targets:
            try:
                changed = await _enrich_profile(session, t, platform)
                if changed:
                    updated += 1
                    print(f"  ✓ Đã cập nhật Avatar cho @{t.external_username} ({t.display_name or ''})")
                else:
                    print(f"  - @{t.external_username}: Không có thay đổi")
            except Exception as e:
                print(f"  ✗ Lỗi khi lấy avatar cho @{t.external_username}: {e}")
        print(f"Hoàn tất! Đã cập nhật {updated}/{len(targets)} targets.")


async def reset_api_key(email: str) -> None:
    """Tạo mới hoặc cấp lại API Key cho người dùng."""
    async with session_scope() as session:
        user = (await session.execute(select(User).where(User.email == email))).scalar_one_or_none()
        raw = generate_api_key()
        if user:
            user.api_key_hash = hash_api_key(raw)
            print(f"Successfully reset API key for {email}")
        else:
            session.add(User(email=email, api_key_hash=hash_api_key(raw), role="owner"))
            print(f"Created user {email}")
    print("\n🔑 NEW API KEY (Store it safely):")
    print(raw)
    print("")


async def merge_users_cli(source_email: str, target_email: str) -> None:
    """Gộp toàn bộ dữ liệu từ source_email sang target_email và xóa source_email."""
    from sqlalchemy import func

    from apps.api.routers.users import merge_user_into

    src_clean = source_email.strip().lower()
    dst_clean = target_email.strip().lower()
    async with session_scope() as session:
        source_user = (
            await session.execute(select(User).where(func.lower(User.email) == src_clean))
        ).scalar_one_or_none()
        if source_user is None:
            raise SystemExit(f"Source user not found: {source_email}")

        target_user = (
            await session.execute(select(User).where(func.lower(User.email) == dst_clean))
        ).scalar_one_or_none()
        if target_user is None:
            raise SystemExit(f"Target user not found: {target_email}")

        res = await merge_user_into(
            session,
            source_user,
            target_user,
            operator_email="cli:bootstrap",
        )
        print(
            f"Merged {res.deleted_email} -> {res.target_user.email}: "
            f"moved_targets={res.moved_targets}, deduped_targets={res.deduped_targets}, "
            f"moved_user_recordings={res.moved_user_recordings}, "
            f"moved_webhooks={res.moved_webhooks}, moved_orders={res.moved_orders}, "
            f"total_targets={res.target_user.targets_count}, "
            f"total_recordings={res.target_user.recordings_count}"
        )


def restore_sqlite_backup(backup_path: str, target_db_path: str | None = None) -> dict[str, Any]:
    """Verify and atomically restore a SQLite snapshot (.db or .db.gz), removing stale WAL/SHM."""
    from apps.postprocess_worker.maintenance import sqlite_path_from_url
    from packages.core.settings import get_settings

    src = Path(backup_path)
    if not src.is_file():
        raise FileNotFoundError(f"Backup file not found: {src}")

    if target_db_path is None:
        resolved = sqlite_path_from_url(get_settings().database_url or "")
        if not resolved:
            raise ValueError("DATABASE_URL is not SQLite and --target was not provided")
        dst = Path(resolved)
    else:
        dst = Path(target_db_path)

    dst.parent.mkdir(parents=True, exist_ok=True)
    tmp_restore = dst.with_name(dst.name + ".restore_tmp")

    try:
        max_bytes = 2 * 1024 * 1024 * 1024  # 2 GiB safety decompression cap
        if src.name.endswith(".gz") or src.suffix == ".gz":
            written = 0
            with gzip.open(src, "rb") as gz_in, open(tmp_restore, "wb") as out_f:
                while chunk := gz_in.read(1024 * 1024):
                    written += len(chunk)
                    if written > max_bytes:
                        raise ValueError("Decompressed backup exceeds 2 GiB limit")
                    out_f.write(chunk)
        else:
            shutil.copyfile(src, tmp_restore)

        conn = sqlite3.connect(tmp_restore)
        try:
            row = conn.execute("PRAGMA integrity_check").fetchone()
            integrity = str(row[0]) if row else "unknown"
            if integrity.lower() != "ok":
                raise RuntimeError(f"Backup failed PRAGMA integrity_check: {integrity}")
            tables = {
                r[0]
                for r in conn.execute("SELECT name FROM sqlite_master WHERE type='table'").fetchall()
            }
            required = {"users", "targets", "recording_sessions", "recording_files"}
            missing = sorted(required - tables)
            if missing:
                raise RuntimeError(f"Backup missing core tables: {missing}")

            alembic_ver: str | None = None
            if "alembic_version" in tables:
                ver_row = conn.execute("SELECT version_num FROM alembic_version LIMIT 1").fetchone()
                alembic_ver = str(ver_row[0]) if ver_row else None

            counts = {
                tbl: int(conn.execute(f"SELECT COUNT(*) FROM {tbl}").fetchone()[0])
                for tbl in ("users", "targets", "recording_sessions", "recording_files")
            }
        finally:
            conn.close()

        if dst.exists():
            shutil.copy2(dst, dst.with_name(dst.name + ".pre_restore.bak"))

        for sidecar_suffix in ("-wal", "-shm"):
            sidecar = Path(str(dst) + sidecar_suffix)
            if sidecar.exists():
                sidecar.unlink()

        os.replace(tmp_restore, dst)
        if os.name == "posix" and os.geteuid() == 0:
            os.chown(dst, 10001, 10001)

        return {
            "status": "ok",
            "restored_to": str(dst),
            "integrity": integrity,
            "alembic_version": alembic_ver,
            "counts": counts,
        }
    except Exception:
        if tmp_restore.exists():
            try:
                tmp_restore.unlink()
            except OSError:
                pass
        raise


def print_migration_status(status: dict[str, Any]) -> None:
    print(f"db_exists={'yes' if status.get('db_exists') else 'no'}")
    print(f"current={status.get('current') or ''}")
    print(f"head={status.get('head') or ''}")


def main() -> None:
    parser = argparse.ArgumentParser(description="StreamKeeper bootstrap")
    sub = parser.add_subparsers(dest="command", required=True)
    sub.add_parser("init-sqlite", help="Idempotently create the SQLite schema")
    sub.add_parser("migration-status", help="Print DB current revision and image head without modifying the DB")
    sub.add_parser("prepare-runtime-permissions", help="Set app ownership on writable runtime volumes")
    sub.add_parser("list-users", help="List all users and their configured Telegram storage channel")
    create = sub.add_parser("create-user", help="Create a user and print its API key")
    create.add_argument("email")
    reset_k = sub.add_parser("reset-key", help="Reset and print a new API key for user")
    reset_k.add_argument("email", nargs="?", default="admin@example.com")
    merge_p = sub.add_parser("merge-user", help="Merge all data from source user into target user and delete source user")
    merge_p.add_argument("source_email")
    merge_p.add_argument("target_email")
    sub.add_parser("purge-recordings", help="Purge all recording files and sessions (keeps targets & users)")
    sub.add_parser("reset-all", help="Reset all data back to clean state (keeps only users & platforms)")
    seed_p = sub.add_parser("seed-targets", help="Seed TikTok targets from --handles or SEED_TIKTOK_HANDLES")
    seed_p.add_argument("--handles", nargs="*", default=None, help="TikTok handles to seed")
    sub.add_parser("enrich-targets", help="Enrich avatar and display name for all targets from TikTok")
    restore_p = sub.add_parser("restore-backup", help="Verify and atomically restore a .db or .db.gz SQLite backup")
    restore_p.add_argument("backup_path")
    restore_p.add_argument("--target", dest="target", default=None, help="Override destination SQLite file path")
    args = parser.parse_args()
    if args.command == "init-sqlite":
        asyncio.run(bootstrap_sqlite())
    elif args.command == "migration-status":
        print_migration_status(read_migration_status())
    elif args.command == "prepare-runtime-permissions":
        prepare_runtime_permissions()
    elif args.command == "list-users":
        asyncio.run(list_users())
    elif args.command == "create-user":
        asyncio.run(create_user(args.email))
    elif args.command == "reset-key":
        asyncio.run(reset_api_key(args.email))
    elif args.command == "merge-user":
        asyncio.run(merge_users_cli(args.source_email, args.target_email))
    elif args.command == "purge-recordings":
        asyncio.run(purge_recordings())
    elif args.command == "reset-all":
        asyncio.run(reset_all())
    elif args.command == "seed-targets":
        asyncio.run(seed_targets(args.handles))
    elif args.command == "enrich-targets":
        asyncio.run(enrich_all_targets())
    elif args.command == "restore-backup":
        summary = restore_sqlite_backup(args.backup_path, args.target)
        print(json.dumps(summary, indent=2))


if __name__ == "__main__":
    main()
