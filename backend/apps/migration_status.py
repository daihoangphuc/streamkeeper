"""Lightweight, stdlib-only migration status + DB count probe.

Used by deploy/healthcheck one-off containers so they don't have to import
``apps.bootstrap`` (SQLAlchemy, FastAPI settings, models, ...) on the 1 GiB
VPS. The Alembic head comes from the marker baked into the image at build
time (``docker/backend.Dockerfile``) instead of being hardcoded here. If the
marker is missing (older image / local dev), ``head=`` is printed empty and
callers fall back to ``apps.bootstrap migration-status`` or Alembic CLI.
"""
from __future__ import annotations

import argparse
import os
import sqlite3
from pathlib import Path
from typing import Any
from urllib.parse import unquote

# parents[1] of /app/apps/migration_status.py is /app (the image WORKDIR).
DEFAULT_HEAD_FILE = Path(__file__).resolve().parents[1] / ".alembic_head"
HEAD_FILE_ENV = "ALEMBIC_HEAD_FILE"


def sqlite_path_from_url(database_url: str | None) -> Path | None:
    """Return the file path for a file-backed SQLite URL, or None otherwise.

    Mirrors SQLAlchemy's sqlite path convention without importing SQLAlchemy:
    ``sqlite:///relative.db`` (3 slashes) is relative, while
    ``sqlite:////absolute/path.db`` (4 slashes) is absolute.
    """
    if not database_url:
        return None
    raw = database_url.strip()
    if ":" not in raw:
        return None
    scheme, after_scheme = raw.split(":", 1)
    if scheme != "sqlite" and not scheme.startswith("sqlite+"):
        return None
    # Strip query/fragment before decoding the path itself.
    after_scheme = after_scheme.split("#", 1)[0].split("?", 1)[0]
    if after_scheme.startswith("//"):
        after_scheme = after_scheme[2:]
        if after_scheme.startswith("/"):
            after_scheme = after_scheme[1:]
    path = unquote(after_scheme)
    if not path or path == ":memory:" or ":memory:" in path:
        return None
    return Path(path)


def read_head(head_file: str | os.PathLike[str] | None = None) -> str:
    """Read the Alembic head revision baked into the image (empty if absent)."""
    if head_file is None:
        head_file = os.environ.get(HEAD_FILE_ENV) or DEFAULT_HEAD_FILE
    try:
        first_line = Path(head_file).read_text(encoding="utf-8").splitlines()[0]
    except (OSError, IndexError, UnicodeDecodeError):
        return ""
    return first_line.strip()


def _open_read_only(db_path: Path) -> sqlite3.Connection:
    uri = f"{db_path.resolve().as_uri()}?mode=ro"
    return sqlite3.connect(uri, uri=True, timeout=5)


def _read_current_revision(conn: sqlite3.Connection) -> str:
    try:
        row = conn.execute(
            "SELECT version_num FROM alembic_version "
            "ORDER BY version_num DESC LIMIT 1"
        ).fetchone()
    except sqlite3.Error:
        # Missing alembic_version or unreadable file: stay conservative
        # (deploy backs up + migrates instead of assuming at-head).
        return ""
    if row and row[0]:
        return str(row[0])
    return ""


def _read_count(conn: sqlite3.Connection, table: str) -> int | None:
    try:
        row = conn.execute(f"SELECT COUNT(*) FROM {table}").fetchone()
    except sqlite3.Error:
        return None
    if not row:
        return None
    try:
        return int(row[0])
    except (TypeError, ValueError):
        return None


def read_migration_status(
    database_url: str | None = None,
    *,
    head_file: str | os.PathLike[str] | None = None,
    counts: bool = False,
) -> dict[str, Any]:
    """Read the DB revision (and optional counts) without creating the DB file."""
    url = database_url if database_url is not None else os.environ.get("DATABASE_URL", "")
    head = read_head(head_file)
    db_path = sqlite_path_from_url(url)
    db_exists = bool(db_path is not None and db_path.is_file())
    current = ""
    count_values: dict[str, int | None] = {}
    if db_exists and db_path is not None:
        try:
            conn = _open_read_only(db_path)
        except sqlite3.Error:
            conn = None
        if conn is not None:
            try:
                current = _read_current_revision(conn)
                if counts:
                    count_values = {
                        "users": _read_count(conn, "users"),
                        "files": _read_count(conn, "recording_files"),
                        "tg": _read_count(conn, "telegram_objects"),
                    }
            finally:
                conn.close()
    result: dict[str, Any] = {
        "db_exists": db_exists,
        "current": current,
        "head": head,
    }
    if counts:
        for key in ("users", "files", "tg"):
            result[key] = count_values.get(key)
    return result


def format_status(status: dict[str, Any], *, counts: bool = False) -> str:
    lines = [
        f"db_exists={'yes' if status.get('db_exists') else 'no'}",
        f"current={status.get('current') or ''}",
        f"head={status.get('head') or ''}",
    ]
    if counts:
        for key in ("users", "files", "tg"):
            value = status.get(key)
            lines.append(f"{key}={'' if value is None else value}")
    return "\n".join(lines)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Read Alembic revision (+ optional SQLite counts)")
    parser.add_argument(
        "--counts",
        action="store_true",
        help="Also print users=/files=/tg= counts read-only from SQLite",
    )
    parser.add_argument(
        "--database-url",
        default=None,
        help="Override DATABASE_URL (defaults to env DATABASE_URL)",
    )
    parser.add_argument(
        "--head-file",
        default=None,
        help=f"Override Alembic head marker path (defaults to ${HEAD_FILE_ENV} or {DEFAULT_HEAD_FILE})",
    )
    args = parser.parse_args(argv)
    status = read_migration_status(
        args.database_url,
        head_file=args.head_file,
        counts=args.counts,
    )
    print(format_status(status, counts=args.counts))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
