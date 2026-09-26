import pytest


@pytest.mark.asyncio
async def test_worker_does_not_start_jobs_when_schema_check_fails(monkeypatch):
    from apps.worker import main as worker_main
    from packages.db import session as db_session

    async def fail_schema_check():
        raise RuntimeError("schema unavailable")

    monkeypatch.setattr(db_session, "ensure_schema_compatibility", fail_schema_check)

    with pytest.raises(RuntimeError, match="schema unavailable"):
        await worker_main.main()
