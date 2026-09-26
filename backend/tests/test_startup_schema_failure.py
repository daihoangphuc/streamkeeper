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
