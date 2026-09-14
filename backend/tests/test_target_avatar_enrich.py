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
