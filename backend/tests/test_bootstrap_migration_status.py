import sqlite3

from apps import bootstrap


def _sqlite_url(path) -> str:
    return f"sqlite+aiosqlite:///{path.as_posix()}"


def test_read_migration_status_missing_db_is_read_only(tmp_path):
    db_file = tmp_path / "missing.db"

    status = bootstrap.read_migration_status(_sqlite_url(db_file))

    assert status["db_exists"] is False
    assert status["current"] == ""
    assert status["head"] == bootstrap._alembic_head_revision()
    assert not db_file.exists()


def test_read_migration_status_returns_current_and_head(tmp_path):
    db_file = tmp_path / "existing.db"
    conn = sqlite3.connect(db_file)
    try:
        conn.execute(
            "CREATE TABLE alembic_version (version_num VARCHAR(32) NOT NULL PRIMARY KEY)"
        )
        conn.execute("INSERT INTO alembic_version (version_num) VALUES ('rev_old')")
        conn.commit()
    finally:
        conn.close()

    status = bootstrap.read_migration_status(_sqlite_url(db_file))

    assert status == {
        "db_exists": True,
        "current": "rev_old",
        "head": bootstrap._alembic_head_revision(),
    }


def test_read_migration_status_without_alembic_version_is_conservative(tmp_path):
    db_file = tmp_path / "legacy.db"
    sqlite3.connect(db_file).close()

    status = bootstrap.read_migration_status(_sqlite_url(db_file))

    assert status["db_exists"] is True
    assert status["current"] == ""
    assert status["head"] == bootstrap._alembic_head_revision()


def test_read_migration_status_empty_alembic_version_stays_empty(tmp_path):
    db_file = tmp_path / "empty_rev.db"
    conn = sqlite3.connect(db_file)
    try:
        conn.execute(
            "CREATE TABLE alembic_version (version_num VARCHAR(32) NOT NULL PRIMARY KEY)"
        )
        conn.commit()
    finally:
        conn.close()

    status = bootstrap.read_migration_status(_sqlite_url(db_file))

    assert status["db_exists"] is True
    assert status["current"] == ""


def test_print_migration_status_output_format(capsys):
    bootstrap.print_migration_status({"db_exists": False, "current": "", "head": "abc123"})

    assert capsys.readouterr().out.splitlines() == [
        "db_exists=no",
        "current=",
        "head=abc123",
    ]
