"""Tests for Admin User Management CRUD endpoints (Auth0 OIDC)."""
import uuid

import pytest
from fastapi import HTTPException

from apps.api.auth import require_role
from apps.api.routers import users
from packages.db.models import Base, User
from packages.db.session import engine, session_scope


async def _setup_db():
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)


@pytest.mark.asyncio
async def test_require_role_guard():
    await _setup_db()
    async with session_scope() as session:
        viewer = User(email=f"v_{uuid.uuid4().hex[:6]}@ex.com", role="viewer")
        admin = User(email=f"a_{uuid.uuid4().hex[:6]}@ex.com", role="admin")
        owner = User(email=f"o_{uuid.uuid4().hex[:6]}@ex.com", role="owner")
        session.add_all([viewer, admin, owner])
        await session.commit()

        checker = require_role(["admin", "owner"])
        # Viewer -> 403 Forbidden
        with pytest.raises(HTTPException) as exc_info:
            await checker(user=viewer)
        assert exc_info.value.status_code == 403

        # Admin & Owner -> pass
        assert (await checker(user=admin)).id == admin.id
        assert (await checker(user=owner)).id == owner.id


@pytest.mark.asyncio
async def test_create_and_get_user():
    await _setup_db()
    async with session_scope() as session:
        admin = User(email=f"admin_{uuid.uuid4().hex[:6]}@ex.com", role="admin")
        session.add(admin)
        await session.commit()

        new_email = f"newuser_{uuid.uuid4().hex[:6]}@example.com"
        create_payload = users.UserCreateIn(
            email=new_email,
            name="New Test User",
            role="member",
            telegram_chat_id="12345678",
        )

        res = await users.create_user(payload=create_payload, current_user=admin, db=session)
        assert res.email == new_email
        assert res.name == "New Test User"
        assert res.role == "member"
        assert res.telegram_chat_id == "12345678"
        assert res.is_linked_auth0 is False

        # Test duplicate email conflict -> 409
        with pytest.raises(HTTPException) as exc_info:
            await users.create_user(payload=create_payload, current_user=admin, db=session)
        assert exc_info.value.status_code == 409

        # Test invalid role -> 400
        invalid_payload = users.UserCreateIn(
            email=f"inv_{uuid.uuid4().hex[:6]}@ex.com",
            role="super_hacker",
        )
        with pytest.raises(HTTPException) as exc_info:
            await users.create_user(payload=invalid_payload, current_user=admin, db=session)
        assert exc_info.value.status_code == 400

        # Test get_user_detail
        detail = await users.get_user_detail(user_id=res.id, current_user=admin, db=session)
        assert detail.id == res.id
        assert detail.email == new_email


@pytest.mark.asyncio
async def test_list_users_with_filter_and_search():
    await _setup_db()
    async with session_scope() as session:
        prefix = uuid.uuid4().hex[:6]
        u1 = User(email=f"alpha_{prefix}@test.com", name="Alpha User", role="admin", auth_subject=f"auth0|{prefix}_1")
        u2 = User(email=f"beta_{prefix}@test.com", name="Beta User", role="member")
        session.add_all([u1, u2])
        await session.commit()

        # List all
        all_users = await users.list_users(page=1, page_size=50, q=None, role=None, current_user=u1, db=session)
        assert all_users.total >= 2

        # Search query by name
        res_search = await users.list_users(page=1, page_size=20, q=f"alpha_{prefix}", role=None, current_user=u1, db=session)
        assert len(res_search.items) == 1
        assert res_search.items[0].email == u1.email
        assert res_search.items[0].is_linked_auth0 is True

        # Filter by role
        res_role = await users.list_users(page=1, page_size=20, q=None, role="member", current_user=u1, db=session)
        assert all(item.role == "member" for item in res_role.items)


@pytest.mark.asyncio
async def test_update_and_delete_user():
    await _setup_db()
    async with session_scope() as session:
        admin = User(email=f"admin_{uuid.uuid4().hex[:6]}@ex.com", role="admin")
        member = User(email=f"member_{uuid.uuid4().hex[:6]}@ex.com", role="member")
        session.add_all([admin, member])
        await session.commit()

        # Update member info
        update_payload = users.UserUpdateIn(
            name="Updated Member Name",
            role="operator",
            telegram_chat_id="999888",
        )
        updated = await users.update_user(
            user_id=str(member.id),
            payload=update_payload,
            current_user=admin,
            db=session,
        )
        assert updated.name == "Updated Member Name"
        assert updated.role == "operator"
        assert updated.telegram_chat_id == "999888"

        # Self delete guard: admin tries to delete their own account -> 400
        with pytest.raises(HTTPException) as exc_info:
            await users.delete_user(
                user_id=str(admin.id),
                current_user=admin,
                db=session,
            )
        assert exc_info.value.status_code == 400
        assert "chính bạn" in exc_info.value.detail

        # Delete member -> OK
        del_res = await users.delete_user(
            user_id=str(member.id),
            current_user=admin,
            db=session,
        )
        assert del_res["ok"] is True

        # Verify member deleted
        with pytest.raises(HTTPException) as exc_info:
            await users.get_user_detail(user_id=str(member.id), current_user=admin, db=session)
        assert exc_info.value.status_code == 404
