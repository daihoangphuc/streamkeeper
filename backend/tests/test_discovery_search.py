"""Typeahead account search used by the Add-a-target form.

Driven through DummyAdapter so nothing touches a real platform: it returns
"<q>_live", "<q>" and "<q>_official", and its check_live reports the "_live"
handle as live -- which is what the endpoint uses to confirm the live ring.
"""
from unittest.mock import MagicMock
from uuid import uuid4

import pytest
from fastapi import HTTPException
from sqlalchemy import select

from apps.api.routers import discovery
from packages.db.models import Base, Platform, User
from packages.db.session import engine, session_scope


class DummyRequest:
    def __init__(self):
        self.state = MagicMock()
        self.state.lang = "en"


async def _setup_db():
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)
    # Registry and cache are process-wide singletons; reset them so each test
    # builds its own adapters and never reads another test's answers.
    await discovery.close_registry()
    discovery.reset_cache()


async def _seed():
    async with session_scope() as session:
        platform = Platform(
            code=f"dummy_{uuid4().hex[:6]}",
            display_name="Dummy",
            adapter_class="packages.adapters.dummy.adapter.DummyAdapter",
            is_enabled=True,
        )
        user = User(email=f"u_{uuid4().hex[:6]}@ex.com", api_key_hash=uuid4().hex)
        session.add_all([platform, user])
        await session.commit()
        return platform.code, user.id


async def _user(session, user_id):
    return (await session.execute(select(User).where(User.id == user_id))).scalar_one()


@pytest.mark.asyncio
async def test_search_returns_suggestions_with_live_flag() -> None:
    await _setup_db()
    code, user_id = await _seed()

    async with session_scope() as session:
        res = await discovery.search_profiles(
            DummyRequest(), "alice", code, None, session, await _user(session, user_id)
        )

    assert res.supported is True
    usernames = [r.username for r in res.results]
    assert "alice_live" in usernames and "alice" in usernames
    # Live accounts are surfaced first, and only the live one carries the flag.
    assert res.results[0].username == "alice_live"
    assert res.results[0].is_live is True
    assert all(r.is_live is False for r in res.results[1:])
    assert all(r.platform == "dummy" for r in res.results)


@pytest.mark.asyncio
async def test_short_query_is_not_sent_to_the_platform() -> None:
    await _setup_db()
    code, user_id = await _seed()

    async with session_scope() as session:
        res = await discovery.search_profiles(
            DummyRequest(), "a", code, None, session, await _user(session, user_id)
        )

    assert res.results == []
    assert res.supported is True


@pytest.mark.asyncio
async def test_repeated_query_is_served_from_cache() -> None:
    await _setup_db()
    code, user_id = await _seed()

    async with session_scope() as session:
        user = await _user(session, user_id)
        first = await discovery.search_profiles(DummyRequest(), "bobby", code, None, session, user)
        second = await discovery.search_profiles(DummyRequest(), "bobby", code, None, session, user)

    assert first.cached is False
    assert second.cached is True
    assert [r.username for r in second.results] == [r.username for r in first.results]


@pytest.mark.asyncio
async def test_limit_is_respected() -> None:
    await _setup_db()
    code, user_id = await _seed()

    async with session_scope() as session:
        res = await discovery.search_profiles(
            DummyRequest(), "carol", code, 1, session, await _user(session, user_id)
        )

    assert len(res.results) == 1


@pytest.mark.asyncio
async def test_unknown_platform_is_404() -> None:
    await _setup_db()
    _, user_id = await _seed()

    async with session_scope() as session:
        with pytest.raises(HTTPException) as excinfo:
            await discovery.search_profiles(
                DummyRequest(), "dave", "nope", None, session, await _user(session, user_id)
            )
    assert excinfo.value.status_code == 404


@pytest.mark.asyncio
async def test_adapter_failure_degrades_to_empty_list(monkeypatch) -> None:
    """A broken platform search must never break the Add-a-target form."""
    await _setup_db()
    code, user_id = await _seed()

    from packages.adapters.dummy.adapter import DummyAdapter

    async def boom(self, query, limit=8):
        raise RuntimeError("platform on fire")

    monkeypatch.setattr(DummyAdapter, "search_profiles", boom)

    async with session_scope() as session:
        res = await discovery.search_profiles(
            DummyRequest(), "erin", code, None, session, await _user(session, user_id)
        )

    assert res.results == []
    assert res.supported is True
    # The UI must be able to tell "search failed" apart from "no such user".
    assert res.degraded is True


@pytest.mark.asyncio
async def test_adapter_failure_is_not_cached(monkeypatch) -> None:
    """A failed search must not poison the cache: the same query immediately
    after must reach the adapter again (cached=False), never the stored empty
    answer — otherwise one transient failure reads as "user does not exist"
    for the whole TTL."""
    await _setup_db()
    code, user_id = await _seed()

    from packages.adapters.dummy.adapter import DummyAdapter

    async def boom(self, query, limit=8):
        raise RuntimeError("platform on fire")

    monkeypatch.setattr(DummyAdapter, "search_profiles", boom)

    async with session_scope() as session:
        user = await _user(session, user_id)
        first = await discovery.search_profiles(DummyRequest(), "erin", code, None, session, user)
        second = await discovery.search_profiles(DummyRequest(), "erin", code, None, session, user)

    assert first.cached is False and first.degraded is True
    assert second.cached is False and second.degraded is True


@pytest.mark.asyncio
async def test_empty_successful_search_is_not_cached(monkeypatch) -> None:
    """An upstream that answers 200 with an empty payload (soft-block) looks
    like a successful search returning []; that must not be cached either, or
    the query stays pinned empty for the whole TTL."""
    await _setup_db()
    code, user_id = await _seed()

    from packages.adapters.dummy.adapter import DummyAdapter

    async def empty(self, query, limit=8):
        return []

    monkeypatch.setattr(DummyAdapter, "search_profiles", empty)

    async with session_scope() as session:
        user = await _user(session, user_id)
        first = await discovery.search_profiles(
            DummyRequest(), "norris", code, None, session, user
        )
        second = await discovery.search_profiles(
            DummyRequest(), "norris", code, None, session, user
        )

    assert first.results == [] and first.degraded is False
    assert second.cached is False


# --- HTML search-page parsing (fallback that restores substring search) ------

_SEARCH_PAGE_HTML = """
<html><body>
<script id="__UNIVERSAL_DATA_FOR_REHYDRATION__" type="application/json">
{"__DEFAULT_SCOPE__": {"webapp.search": {"user_list": [
  {"user_info": {"user": {"uniqueId": "thucvenum1605", "nickname": "Thuc Venum"},
                 "stats": {"followerCount": 1234}}},
  {"user_info": {"user": {"uniqueId": "thucvenum.official", "nickname": "Venum"},
                 "stats": {"followerCount": 55}}}
]}}}
</script>
</body></html>
"""


def test_parse_search_html_finds_substring_matches() -> None:
    """Typing a prefix ("thucvenum") must list matching handles, not require the
    exact username — this is the behaviour the JSON search endpoint used to
    provide before TikTok started signature-gating it."""
    from packages.adapters.tiktok.search import _parse_search_html

    results = _parse_search_html(_SEARCH_PAGE_HTML, limit=8)

    usernames = [r.username for r in results]
    assert "thucvenum1605" in usernames
    assert "thucvenum.official" in usernames
    first = results[0]
    assert first.platform_code == "tiktok"
    assert first.follower_count == 1234
    assert first.display_name == "Thuc Venum"
    assert first.profile_url == "https://www.tiktok.com/@thucvenum1605"


def test_parse_search_html_tolerates_garbage() -> None:
    from packages.adapters.tiktok.search import _parse_search_html

    assert _parse_search_html("", limit=8) == []
    assert _parse_search_html("<html>no script here</html>", limit=8) == []
    assert (
        _parse_search_html(
            '<script id="__UNIVERSAL_DATA_FOR_REHYDRATION__">{not valid json</script>',
            limit=8,
        )
        == []
    )


def test_parse_search_html_reads_legacy_sigi_state() -> None:
    from packages.adapters.tiktok.search import _parse_search_html

    html = (
        '<script id="SIGI_STATE" type="application/json">'
        '{"SearchPage": {"list": [{"user": {"uniqueId": "abc.live", "nickname": "ABC"}, '
        '"stats": {"followerCount": 9}}]}}'
        "</script>"
    )
    results = _parse_search_html(html, limit=8)
    assert [r.username for r in results] == ["abc.live"]
