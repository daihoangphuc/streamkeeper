"""Unit tests for target avatar and display name persistence & enrichment.

Verifies:
1. Adding a target with avatar_url & display_name (Discovery flow) directly persists them.
2. Adding a target with only username (Add Target modal) triggers _enrich_profile to fetch avatar from adapter.
3. TikTokProfileSearch.profile prioritizes Cloudflare Worker Edge Resolver to retrieve avatar and nickname.
"""
from unittest.mock import AsyncMock, MagicMock, patch
from uuid import uuid4

import pytest
from sqlalchemy import select

from apps.api.routers import discovery
from apps.api.routers.targets import create_target
from apps.api.schemas import TargetCreate
from packages.adapters.base import ProfileSuggestion
from packages.adapters.tiktok.search import TikTokProfileSearch
from packages.db.models import Base, Platform, Target, User
from packages.db.session import engine, session_scope


class DummyRequest:
    def __init__(self):
        self.state = MagicMock()
        self.state.lang = 'en'


async def _setup_db():
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)
    await discovery.close_registry()
    discovery.reset_cache()


async def _seed(adapter_class: str = 'packages.adapters.dummy.adapter.DummyAdapter'):
    async with session_scope() as session:
        platform = Platform(
            code=f'p_{uuid4().hex[:6]}',
            display_name='TestPlatform',
            adapter_class=adapter_class,
            is_enabled=True,
        )
        user = User(email=f'u_{uuid4().hex[:6]}@ex.com', api_key_hash=uuid4().hex, role='user')
        session.add_all([platform, user])
        await session.commit()
        return platform.code, user.id


async def _user(session, user_id):
    return (await session.execute(select(User).where(User.id == user_id))).scalar_one()


@pytest.mark.asyncio
async def test_create_target_with_avatar_and_display_name_persists() -> None:
    """Discovery flow: frontend passes avatar_url & display_name directly."""
    await _setup_db()
    platform_code, user_id = await _seed()

    avatar = 'https://p16-sign.tiktokcdn.com/tos-maliva-avt-0068/test_avatar.jpeg'
    display = 'Alice Creator'
    username = f'creator_{uuid4().hex[:6]}'

    async with session_scope() as session:
        user = await _user(session, user_id)
        body = TargetCreate(
            platform=platform_code,
            username=username,
            avatar_url=avatar,
            display_name=display,
        )
        res = await create_target(body, DummyRequest(), session, user)

    assert res.username == username
    assert res.avatar_url == avatar
    assert res.display_name == display

    # Verify directly from database
    async with session_scope() as session:
        row = (
            await session.execute(
                select(Target).where(Target.external_username == username)
            )
        ).scalar_one()
        assert row.avatar_url == avatar
        assert row.display_name == display


@pytest.mark.asyncio
async def test_create_target_enriches_profile_from_adapter() -> None:
    """Add Target modal flow: frontend provides only username, backend enriches avatar."""
    await _setup_db()
    platform_code, user_id = await _seed()
    username = f'bob_{uuid4().hex[:6]}'

    mock_profile = ProfileSuggestion(
        platform_code=platform_code,
        username=username,
        display_name='Bob The Streamer',
        avatar_url='https://example.com/bob_avatar.jpg',
    )

    async with session_scope() as session:
        user = await _user(session, user_id)
        body = TargetCreate(
            platform=platform_code,
            username=username,
        )
        with patch('apps.api.routers.targets._enrich_profile') as mock_enrich:
            async def _fake_enrich(sess, target, plat):
                target.avatar_url = mock_profile.avatar_url
                target.display_name = mock_profile.display_name
                return True
            mock_enrich.side_effect = _fake_enrich

            res = await create_target(body, DummyRequest(), session, user)

    assert res.username == username
    assert res.avatar_url == 'https://example.com/bob_avatar.jpg'
    assert res.display_name == 'Bob The Streamer'


@pytest.mark.asyncio
async def test_tiktok_profile_search_uses_worker_resolver() -> None:
    """TikTokProfileSearch.profile resolves avatar via Cloudflare Worker edge resolver."""
    mock_client = MagicMock()
    mock_client.resolve_via_worker = AsyncMock(
        return_value={
            'success': True,
            'nickname': 'TikTok Super Star',
            'avatar_url': 'https://p16-sign.tiktokcdn.com/avatar_test.jpg',
            'room_id': '7123456789012345678',
            'is_live': True,
        }
    )

    search = TikTokProfileSearch(mock_client)
    res = await search.profile('superstar')

    assert res is not None
    assert res.username == 'superstar'
    assert res.display_name == 'TikTok Super Star'
    assert res.avatar_url == 'https://p16-sign.tiktokcdn.com/avatar_test.jpg'
    assert res.is_live is True
    assert res.room_id == '7123456789012345678'
    mock_client.resolve_via_worker.assert_awaited_once_with('superstar', timeout=3.0)


@pytest.mark.asyncio
async def test_tiktok_profile_search_falls_back_when_worker_has_no_avatar() -> None:
    """A live-only Worker (success=True, no avatar) must not suppress HTML backfill."""
    mock_client = MagicMock()
    mock_client.resolve_via_worker = AsyncMock(
        return_value={
            'success': True,
            'is_live': False,
            'room_id': None,
            'nickname': '',
            'avatar_url': None,
        }
    )
    mock_client.get_text_once = AsyncMock(return_value='<html></html>')
    html_sug = ProfileSuggestion(
        platform_code='tiktok',
        username='liveonly',
        display_name='Real Name',
        avatar_url='https://p16-sign.tiktokcdn.com/real_avatar.jpg',
    )

    with patch('packages.adapters.tiktok.search._parse_profile_html', return_value=html_sug):
        res = await TikTokProfileSearch(mock_client).profile('liveonly')

    assert res is not None
    assert res.avatar_url == 'https://p16-sign.tiktokcdn.com/real_avatar.jpg'
    assert res.display_name == 'Real Name'
    mock_client.get_text_once.assert_awaited_once()


@pytest.mark.asyncio
async def test_poller_flush_checks_persists_avatar_and_display_name() -> None:
    """Poller loop automatically persists avatar_url & display_name into DB for existing targets."""
    from apps.poller.main import _flush_checks
    await _setup_db()
    platform_code, _ = await _seed()

    username = f"creator_{uuid4().hex[:6]}"
    async with session_scope() as session:
        plat = (await session.execute(select(Platform).where(Platform.code == platform_code))).scalar_one()
        target = Target(
            platform_id=plat.id,
            external_username=username,
            status="active",
            avatar_url=None,  # Previously missing avatar
            display_name=None,
        )
        session.add(target)
        await session.commit()
        target_id = target.id

    # Simulate poller check returning avatar & display name
    avatar = "https://cdn.example.com/poller_avatar.jpg"
    display = "Poller Discovered Name"
    await _flush_checks([(target_id, True, avatar, display)])

    # Verify DB now has updated avatar and display name
    async with session_scope() as session:
        updated = await session.get(Target, target_id)
        assert updated is not None
        assert updated.is_live is True
        assert updated.avatar_url == avatar
        assert updated.display_name == display


@pytest.mark.asyncio
async def test_discovery_search_syncs_avatar_to_existing_target() -> None:
    """Discovery search results merge adapter avatar and automatically sync it to DB for target with missing avatar."""
    await _setup_db()
    platform_code, user_id = await _seed()
    username = f"charlie_{uuid4().hex[:6]}"

    # Seed an existing target with NO avatar in DB
    async with session_scope() as session:
        plat = (await session.execute(select(Platform).where(Platform.code == platform_code))).scalar_one()
        target = Target(
            platform_id=plat.id,
            external_username=username,
            status="active",
            avatar_url=None,
            display_name=None,
        )
        session.add(target)
        await session.commit()
        target_id = target.id

    avatar = "https://cdn.example.com/charlie_avatar.jpg"
    display = "Charlie In Discovery"

    # Search via discovery router
    async with session_scope() as session:
        user = await _user(session, user_id)
        # Mock adapter to return adapter result with avatar
        with patch("apps.api.routers.discovery.get_adapter") as mock_get_adapter:
            mock_adapter = MagicMock()
            mock_adapter.search_profiles = AsyncMock(
                return_value=[
                    ProfileSuggestion(
                        platform_code=platform_code,
                        username=username,
                        display_name=display,
                        avatar_url=avatar,
                        is_live=True,
                    )
                ]
            )
            mock_get_adapter.return_value = mock_adapter

            res = await discovery.search_profiles(
                DummyRequest(), username, platform_code, 10, session, user
            )

    # Result should include avatar
    assert len(res.results) > 0
    matched = next((r for r in res.results if r.username == username), None)
    assert matched is not None
    assert matched.avatar_url == avatar

    # And DB row should now be automatically updated with the avatar
    async with session_scope() as session:
        updated = await session.get(Target, target_id)
        assert updated is not None
        assert updated.avatar_url == avatar
        assert updated.display_name == display


@pytest.mark.asyncio
async def test_tiktok_client_close_tolerates_closed_event_loop() -> None:
    """Closing a TikTokClient cached across test event loops must not raise RuntimeError."""
    from packages.adapters.tiktok.client import TikTokClient

    tc = TikTokClient()
    stale_client = MagicMock()
    stale_client.is_closed = False
    stale_client.aclose = AsyncMock(side_effect=RuntimeError("Event loop is closed"))
    tc._clients[(None, False)] = stale_client
    tc._resolver_client_instance = stale_client

    await tc.close()
    assert tc._clients == {}
    assert tc._resolver_client_instance is None


