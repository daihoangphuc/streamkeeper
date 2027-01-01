"""Test bootstrap: importable project root, and a throwaway environment.

The app reads its configuration at *import* time (packages/db/session.py builds
the engine from DATABASE_URL as soon as it is imported), so every environment
variable has to be in place before the first test module is imported -- which is
exactly what a root conftest is for. Without this, `pytest -q` on a checkout
whose .env says ENV=production dies during collection with "SECRET_KEY must be
set to a strong random value in production".

Explicit environment variables still win (`setdefault`), so CI can point the
suite at its own database.
"""
import datetime
import os
import shutil
import sys
import tempfile
from datetime import timezone
from pathlib import Path

import pytest

# datetime.UTC only exists from Python 3.11. The Docker images run 3.11+, but a
# local venv may be older, so shim it rather than fail collection. If this ever
# fires in CI it means the runtime drifted away from the container.
if not hasattr(datetime, "UTC"):
    datetime.UTC = timezone.utc

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

os.environ.setdefault("ENV", "development")
os.environ.setdefault("SECRET_KEY", "test-only-not-a-secret")
# Geo blocking fails closed when there is no trustworthy country signal, and
# TestClient provides none -- leaving the production default ("VN") on would
# 451 nearly every API test. Tests that exercise geo blocking opt in by
# monkeypatching settings.blocked_countries themselves.
os.environ.setdefault("BLOCKED_COUNTRIES", "")

# A fresh database file per run. Tests share one module-level engine and call
# create_all(), so a reused file carries rows -- and unique constraints -- over
# from the previous run and fails tests that did nothing wrong. Kept out of the
# repo tree so a crashed run cannot leave test_*.db files behind to commit.
_TMP_DB_DIR: str | None = None
if not os.environ.get("DATABASE_URL"):
    _TMP_DB_DIR = tempfile.mkdtemp(prefix="streamkeeper-tests-")
    os.environ["DATABASE_URL"] = f"sqlite+aiosqlite:///{Path(_TMP_DB_DIR) / 'test.db'}"


@pytest.fixture(scope="session", autouse=True)
def _cleanup_temp_database():
    yield
    if _TMP_DB_DIR:
        shutil.rmtree(_TMP_DB_DIR, ignore_errors=True)


@pytest.fixture(autouse=True)
def _reset_api_rate_limiter():
    """Ensure rate-limit buckets start clean for every test case."""
    from apps.api.middleware import reset_rate_limit_state

    reset_rate_limit_state()
    yield
    reset_rate_limit_state()
