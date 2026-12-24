from __future__ import annotations

import sqlite3

from apps import migration_status


def _sqlite_url(path) -> str:
    return f"sqlite+aiosqlite:///{path.as_posix()}"


def test_sqlite_path_from_url_forms(tmp_path):
    abs_path = tmp_path / "abs.db"
    parsed = migration_status.sqlite_path_from_url(_sqlite_url(abs_path))
    assert parsed is not None and parsed.resolve() == abs_path.resolve()

    rel = migration_status.sqlite_path_from_url("sqlite:///relative.db")
    assert rel is not None and str(rel) == "relative.db"

    # Query parameters and percent-encoding are stripped/decoded.
    encoded = migration_status.sqlite_path_from_url(
        "sqlite+aiosqlite:////tmp/with%20space.db?mode=ro&timeout=5"
    )
    assert encoded is not None and encoded.as_posix() == "/tmp/with space.db"

    assert migration_status.sqlite_path_from_url("sqlite+aiosqlite:///:memory:") is None
    assert migration_status.sqlite_path_from_url("postgresql+asyncpg://u:p@h/db") is None
    assert migration_status.sqlite_path_from_url("") is None
    assert migration_status.sqlite_path_from_url(None) is None


def test_read_head_file_and_env_override(tmp_path, monkeypatch):
    head_file = tmp_path / "head"
    head_file.write_text("0035\n", encoding="utf-8")
    assert migration_status.read_head(head_file) == "0035"

    monkeypatch.setenv("ALEMBIC_HEAD_FILE", str(head_file))
    assert migration_status.read_head() == "0035"
    assert migration_status.read_head(tmp_path / "missing") == ""


def test_read_migration_status_missing_db_is_read_only_and_reports_counts(tmp_path):
    db_file = tmp_path / "missing.db"
    head_file = tmp_path / "head"
    head_file.write_text("0035\n", encoding="utf-8")

    status = migration_status.read_migration_status(
        _sqlite_url(db_file), head_file=head_file, counts=True
    )

    assert status == {
        "db_exists": False,
        "current": "",
        "head": "0035",
        "users": None,
        "files": None,
        "tg": None,
    }
    assert not db_file.exists()
    assert migration_status.format_status(status, counts=True).splitlines() == [
        "db_exists=no",
        "current=",
        "head=0035",
        "users=",
        "files=",
        "tg=",
    ]


def test_read_migration_status_current_and_counts(tmp_path):
    db_file = tmp_path / "existing.db"
    conn = sqlite3.connect(db_file)
    try:
        conn.execute("CREATE TABLE alembic_version (version_num VARCHAR(32) NOT NULL PRIMARY KEY)")
        conn.execute("INSERT INTO alembic_version (version_num) VALUES ('0035')")
        conn.execute("CREATE TABLE users (id INTEGER PRIMARY KEY)")
        conn.execute("CREATE TABLE recording_files (id INTEGER PRIMARY KEY)")
        conn.execute("CREATE TABLE telegram_objects (id INTEGER PRIMARY KEY)")
        conn.executemany("INSERT INTO users (id) VALUES (?)", [(1,), (2,)])
        conn.executemany("INSERT INTO recording_files (id) VALUES (?)", [(1,), (2,), (3,)])
        conn.executemany("INSERT INTO telegram_objects (id) VALUES (?)", [(1,), (2,), (3,), (4,)])
        conn.commit()
    finally:
        conn.close()

    status = migration_status.read_migration_status(
        _sqlite_url(db_file),
        head_file=tmp_path / "no-head",
        counts=True,
    )

    assert status == {
        "db_exists": True,
        "current": "0035",
        "head": "",
        "users": 2,
        "files": 3,
        "tg": 4,
    }


def test_read_migration_status_missing_tables_is_conservative(tmp_path):
    db_file = tmp_path / "legacy.db"
    conn = sqlite3.connect(db_file)
    try:
        conn.execute("CREATE TABLE users (id INTEGER PRIMARY KEY)")
        conn.execute("INSERT INTO users (id) VALUES (1)")
        conn.commit()
    finally:
        conn.close()

    status = migration_status.read_migration_status(
        _sqlite_url(db_file),
        head_file=tmp_path / "no-head",
        counts=True,
    )

    assert status["db_exists"] is True
    assert status["current"] == ""
    assert status["users"] == 1
    assert status["files"] is None
    assert status["tg"] is None
    assert migration_status.format_status(status, counts=True).splitlines() == [
        "db_exists=yes",
        "current=",
        "head=",
        "users=1",
        "files=",
        "tg=",
    ]


def test_cli_prints_status_and_counts(tmp_path, capsys):
    db_file = tmp_path / "cli.db"
    conn = sqlite3.connect(db_file)
    try:
        conn.execute("CREATE TABLE alembic_version (version_num VARCHAR(32) NOT NULL PRIMARY KEY)")
        conn.execute("INSERT INTO alembic_version (version_num) VALUES ('0099')")
        conn.execute("CREATE TABLE users (id INTEGER PRIMARY KEY)")
        conn.execute("CREATE TABLE recording_files (id INTEGER PRIMARY KEY)")
        conn.execute("CREATE TABLE telegram_objects (id INTEGER PRIMARY KEY)")
        conn.commit()
    finally:
        conn.close()
    head_file = tmp_path / "head"
    head_file.write_text("0099\n", encoding="utf-8")

    rc = migration_status.main(
        [
            "--counts",
            "--database-url",
            _sqlite_url(db_file),
            "--head-file",
            str(head_file),
        ]
    )

    assert rc == 0
    assert capsys.readouterr().out.splitlines() == [
        "db_exists=yes",
        "current=0099",
        "head=0099",
        "users=0",
        "files=0",
        "tg=0",
    ]
