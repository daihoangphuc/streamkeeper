"""Tests for Admin User Management CRUD endpoints (Google OIDC / API Key)."""
import uuid
from datetime import datetime, timedelta, timezone

import pytest
from fastapi import HTTPException
from sqlalchemy import select

from apps import bootstrap
from apps.api.auth import (
    authenticate_credential,
    generate_api_key,
    hash_api_key,
    require_role,
)
from apps.api.routers import users
from packages.db.models import (
    AuditLog,
    Base,
    Organization,
    OrganizationMember,
    PaymentOrder,
    Platform,
    RecordingFile,
    RecordingSession,
    Target,
    User,
    UserRecording,
    UserTarget,
    Webhook,
)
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
        assert res.is_linked_oidc is False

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
        u1 = User(email=f"alpha_{prefix}@test.com", name="Alpha User", role="admin", auth_subject=f"google|{prefix}_1")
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
        assert res_search.items[0].is_linked_oidc is True

        # Filter by role
        res_role = await users.list_users(page=1, page_size=20, q=None, role="member", current_user=u1, db=session)
        assert all(item.role == "member" for item in res_role.items)


@pytest.mark.asyncio
async def test_update_and_delete_user():
    await _setup_db()
    async with session_scope() as session:
        admin = User(email=f"admin_{uuid.uuid4().hex[:6]}@ex.com", role="admin")
        owner = User(email=f"owner_{uuid.uuid4().hex[:6]}@ex.com", role="owner")
        member = User(email=f"member_{uuid.uuid4().hex[:6]}@ex.com", role="member")
        session.add_all([admin, owner, member])
        await session.commit()

        # Regular admin cannot grant admin role (owner-only).
        update_payload = users.UserUpdateIn(
            name="Updated Member Name",
            role="admin",
            telegram_chat_id="999888",
        )
        with pytest.raises(HTTPException) as exc_info:
            await users.update_user(
                user_id=str(member.id),
                payload=update_payload,
                current_user=admin,
                db=session,
            )
        assert exc_info.value.status_code == 403

        # Owner promotes member -> admin
        updated = await users.update_user(
            user_id=str(member.id),
            payload=update_payload,
            current_user=owner,
            db=session,
        )
        assert updated.name == "Updated Member Name"
        assert updated.role == "admin"
        assert updated.telegram_chat_id == "999888"

        # Regular admin cannot edit/delete a peer admin.
        with pytest.raises(HTTPException) as exc_info:
            await users.update_user(
                user_id=str(member.id),
                payload=users.UserUpdateIn(name="Peer Edit"),
                current_user=admin,
                db=session,
            )
        assert exc_info.value.status_code == 403
        with pytest.raises(HTTPException) as exc_info:
            await users.delete_user(
                user_id=str(member.id),
                current_user=admin,
                db=session,
            )
        assert exc_info.value.status_code == 403

        # Self delete guard: admin tries to delete their own account -> 400
        with pytest.raises(HTTPException) as exc_info:
            await users.delete_user(
                user_id=str(admin.id),
                current_user=admin,
                db=session,
            )
        assert exc_info.value.status_code == 400
        assert "chính bạn" in exc_info.value.detail

        # Delete (now-admin) member -> owner OK
        del_res = await users.delete_user(
            user_id=str(member.id),
            current_user=owner,
            db=session,
        )
        assert del_res["ok"] is True

        # Verify member deleted
        with pytest.raises(HTTPException) as exc_info:
            await users.get_user_detail(user_id=str(member.id), current_user=admin, db=session)
        assert exc_info.value.status_code == 404


@pytest.mark.asyncio
async def test_role_normalization_admin_emails_precedence_and_auth_provider(monkeypatch):
    from packages.core.settings import get_settings

    await _setup_db()
    prefix = uuid.uuid4().hex[:6]
    env_admin_email = f"env_admin_{prefix}@example.com"
    monkeypatch.setenv("ADMIN_EMAILS", env_admin_email)
    get_settings.cache_clear()

    try:
        async with session_scope() as session:
            # Simulates user listed in ADMIN_EMAILS whose DB row was set to "admin"
            env_admin = User(
                email=env_admin_email,
                role="admin",
                auth_subject=f"google|{prefix}_env",
            )
            legacy_owner = User(
                email=f"panda_{prefix}@streamkeeper.com",
                role="owner",
                api_key_hash=f"hash_{prefix}",
            )
            plain_admin = User(
                email=f"plain_admin_{prefix}@example.com",
                role="admin",
                api_key_hash=f"hash_adm_{prefix}",
            )
            pending_member = User(
                email=f"pending_{prefix}@example.com",
                role="member",
            )
            session.add_all([env_admin, legacy_owner, plain_admin, pending_member])
            await session.commit()

            # 1. Dead "operator" role must be rejected (400) on create and update
            with pytest.raises(HTTPException) as exc_op_create:
                await users.create_user(
                    payload=users.UserCreateIn(email=f"op_{prefix}@example.com", role="operator"),
                    current_user=env_admin,
                    db=session,
                )
            assert exc_op_create.value.status_code == 400

            with pytest.raises(HTTPException) as exc_op_update:
                await users.update_user(
                    user_id=str(pending_member.id),
                    payload=users.UserUpdateIn(role="operator"),
                    current_user=env_admin,
                    db=session,
                )
            assert exc_op_update.value.status_code == 400

            # 2. "user" role alias normalizes to "member"
            created_alias = await users.create_user(
                payload=users.UserCreateIn(email=f"alias_{prefix}@example.com", role="user"),
                current_user=env_admin,
                db=session,
            )
            assert created_alias.role == "member"
            assert created_alias.auth_provider == "pending"

            # 3. ADMIN_EMAILS user (even with DB role="admin") can edit legacy owner,
            # while non-ADMIN_EMAILS plain DB admin still receives 403
            edited_owner = await users.update_user(
                user_id=str(legacy_owner.id),
                payload=users.UserUpdateIn(name="Panda System"),
                current_user=env_admin,
                db=session,
            )
            assert edited_owner.name == "Panda System"
            assert edited_owner.role == "owner"
            assert edited_owner.has_api_key is True
            assert edited_owner.auth_provider == "api_key"

            with pytest.raises(HTTPException) as exc_plain:
                await users.update_user(
                    user_id=str(legacy_owner.id),
                    payload=users.UserUpdateIn(name="Blocked"),
                    current_user=plain_admin,
                    db=session,
                )
            assert exc_plain.value.status_code == 403

            # 4. ADMIN_EMAILS user cannot be demoted or deleted via API (400)
            with pytest.raises(HTTPException) as exc_demote_env:
                await users.update_user(
                    user_id=str(env_admin.id),
                    payload=users.UserUpdateIn(role="member"),
                    current_user=legacy_owner,
                    db=session,
                )
            assert exc_demote_env.value.status_code == 400

            with pytest.raises(HTTPException) as exc_del_env:
                await users.delete_user(
                    user_id=str(env_admin.id),
                    current_user=legacy_owner,
                    db=session,
                )
            assert exc_del_env.value.status_code == 400

            # 5. Filtered queries for "admin" and "user" + metadata fields
            admin_list = await users.list_users(
                page=1, page_size=100, q=prefix, role="admin", current_user=env_admin, db=session
            )
            admin_emails_found = {u.email for u in admin_list.items}
            assert env_admin_email in admin_emails_found
            assert legacy_owner.email in admin_emails_found
            assert plain_admin.email in admin_emails_found
            assert pending_member.email not in admin_emails_found

            env_out = next(u for u in admin_list.items if u.email == env_admin_email)
            assert env_out.is_env_admin is True
            assert env_out.auth_provider == "google"

            user_list = await users.list_users(
                page=1, page_size=100, q=prefix, role="user", current_user=env_admin, db=session
            )
            user_emails_found = {u.email for u in user_list.items}
            assert pending_member.email in user_emails_found
            assert created_alias.email in user_emails_found
            assert env_admin_email not in user_emails_found
            assert legacy_owner.email not in user_emails_found
    finally:
        get_settings.cache_clear()


async def _ensure_tiktok_platform(session) -> Platform:
    platform = (
        await session.execute(select(Platform).where(Platform.code == "tiktok"))
    ).scalar_one_or_none()
    if platform is None:
        platform = Platform(
            code="tiktok",
            display_name="TikTok",
            adapter_class="packages.adapters.tiktok.adapter.TikTokAdapter",
        )
        session.add(platform)
        await session.flush()
    return platform


@pytest.mark.asyncio
async def test_merge_user_transfers_all_assets_and_revokes_api_key(monkeypatch):
    from packages.core.settings import get_settings

    await _setup_db()
    prefix = uuid.uuid4().hex[:6]
    dest_email = f"dest_admin_{prefix}@example.com"
    monkeypatch.setenv("ADMIN_EMAILS", dest_email)
    get_settings.cache_clear()

    raw_panda_key = generate_api_key()
    try:
        async with session_scope() as session:
            platform = await _ensure_tiktok_platform(session)
            dest_admin = User(
                email=dest_email,
                role="admin",
                auth_subject=f"google|{prefix}_dest",
                plan_tier="unlimited",
            )
            panda = User(
                email=f"panda_{prefix}@streamkeeper.com",
                name="panda",
                role="owner",
                api_key_hash=hash_api_key(raw_panda_key),
                plan_tier="unlimited",
                telegram_chat_id="-100777888",
                telegram_bot_token="12345:bot_token_legacy",
            )
            plain_admin = User(
                email=f"plain_{prefix}@example.com",
                role="admin",
            )
            session.add_all([dest_admin, panda, plain_admin])
            await session.flush()

            # Targets: 1 shared + 1 unique to panda
            t_shared = Target(platform_id=platform.id, external_username=f"shared_{prefix}")
            t_unique = Target(platform_id=platform.id, external_username=f"unique_{prefix}")
            session.add_all([t_shared, t_unique])
            await session.flush()

            session.add_all(
                [
                    UserTarget(user_id=dest_admin.id, target_id=t_shared.id),
                    UserTarget(
                        user_id=panda.id,
                        target_id=t_shared.id,
                        status="paused",
                        quality_pref="720p",
                    ),
                    UserTarget(
                        user_id=panda.id,
                        target_id=t_unique.id,
                        status="active",
                        quality_pref="source",
                        check_interval_seconds=90,
                        is_favorite=True,
                    ),
                ]
            )

            # Recordings: 1 shared + 1 unique to panda
            s_shared = RecordingSession(target_id=t_shared.id, status="completed")
            s_unique = RecordingSession(target_id=t_unique.id, status="completed")
            session.add_all([s_shared, s_unique])
            await session.flush()

            rf_shared = RecordingFile(
                session_id=s_shared.id,
                storage_key=f"rec/{prefix}/shared/index.m3u8",
                format="hls",
            )
            rf_unique = RecordingFile(
                session_id=s_unique.id,
                storage_key=f"rec/{prefix}/unique/index.m3u8",
                format="hls",
            )
            session.add_all([rf_shared, rf_unique])
            await session.flush()

            session.add_all(
                [
                    UserRecording(user_id=dest_admin.id, recording_file_id=rf_shared.id),
                    UserRecording(user_id=panda.id, recording_file_id=rf_shared.id),
                    UserRecording(user_id=panda.id, recording_file_id=rf_unique.id),
                ]
            )

            wh = Webhook(
                user_id=panda.id,
                target_id=t_unique.id,
                url=f"https://example.com/hook/{prefix}",
                event_types=["recording.completed"],
                secret="secret123",
            )
            po = PaymentOrder(
                order_code=f"ORD-{prefix}",
                user_id=panda.id,
                plan_tier="pro",
                billing_cycle="monthly",
                amount_vnd=99000,
                status="paid",
                expires_at=datetime.now(timezone.utc) + timedelta(days=1),
            )
            org = Organization(name=f"Org {prefix}", slug=f"org-{prefix}")
            session.add_all([wh, po, org])
            await session.flush()

            session.add(OrganizationMember(organization_id=org.id, user_id=panda.id, role="owner"))
            audit = AuditLog(
                user_id=panda.id,
                action="target.created",
                resource_type="target",
                resource_id=str(t_unique.id),
            )
            session.add(audit)
            await session.commit()

            # Warm API-key cache for panda before merge
            authed_panda, auth_kind = await authenticate_credential(session, raw_panda_key)
            assert authed_panda.id == panda.id
            assert auth_kind == "api_key"

            # Guards:
            # 1. Self-merge (current_user == source) -> 400
            with pytest.raises(HTTPException) as exc_self:
                await users.merge_user(
                    user_id=str(dest_admin.id),
                    payload=users.UserMergeIn(target_user_id=str(plain_admin.id)),
                    current_user=dest_admin,
                    db=session,
                )
            assert exc_self.value.status_code == 400

            # 2. Source == target -> 400
            with pytest.raises(HTTPException) as exc_same:
                await users.merge_user(
                    user_id=str(panda.id),
                    payload=users.UserMergeIn(target_user_id=str(panda.id)),
                    current_user=dest_admin,
                    db=session,
                )
            assert exc_same.value.status_code == 400

            # 3. Merging an ADMIN_EMAILS source -> 400
            with pytest.raises(HTTPException) as exc_env_src:
                await users.merge_user(
                    user_id=str(dest_admin.id),
                    payload=users.UserMergeIn(target_user_id=str(panda.id)),
                    current_user=panda,
                    db=session,
                )
            assert exc_env_src.value.status_code == 400

            # 4. Plain non-env admin cannot merge an owner -> 403
            with pytest.raises(HTTPException) as exc_plain_403:
                await users.merge_user(
                    user_id=str(panda.id),
                    payload=users.UserMergeIn(target_user_id=str(dest_admin.id)),
                    current_user=plain_admin,
                    db=session,
                )
            assert exc_plain_403.value.status_code == 403

            # Execute merge as ADMIN_EMAILS dest_admin
            res = await users.merge_user(
                user_id=str(panda.id),
                payload=users.UserMergeIn(target_user_id=str(dest_admin.id)),
                current_user=dest_admin,
                db=session,
            )
            assert res.ok is True
            assert res.deleted_email == panda.email
            assert res.moved_targets == 1
            assert res.deduped_targets == 1
            assert res.moved_user_recordings == 1
            assert res.moved_webhooks == 1
            assert res.moved_orders == 1
            assert res.target_user.targets_count == 2
            assert res.target_user.recordings_count == 2
            assert res.target_user.telegram_chat_id == "-100777888"

            # Verify panda is gone
            with pytest.raises(HTTPException) as exc_gone:
                await users.get_user_detail(user_id=str(panda.id), current_user=dest_admin, db=session)
            assert exc_gone.value.status_code == 404

            # Verify transferred DB rows & telegram bot token preserved
            refreshed_dest = await session.get(User, dest_admin.id)
            assert refreshed_dest is not None
            assert refreshed_dest.telegram_bot_token == "12345:bot_token_legacy"

            dest_targets = (
                await session.execute(select(UserTarget).where(UserTarget.user_id == dest_admin.id))
            ).scalars().all()
            assert {ut.target_id for ut in dest_targets} == {t_shared.id, t_unique.id}
            assert {ut.target_id: ut.is_favorite for ut in dest_targets}[t_unique.id] is True

            dest_recs = (
                await session.execute(select(UserRecording).where(UserRecording.user_id == dest_admin.id))
            ).scalars().all()
            assert {ur.recording_file_id for ur in dest_recs} == {rf_shared.id, rf_unique.id}

            refreshed_po = await session.get(PaymentOrder, po.id)
            assert refreshed_po is not None
            assert refreshed_po.user_id == dest_admin.id

            refreshed_wh = await session.get(Webhook, wh.id)
            assert refreshed_wh is not None
            assert refreshed_wh.user_id == dest_admin.id

            org_members = (
                await session.execute(
                    select(OrganizationMember).where(OrganizationMember.organization_id == org.id)
                )
            ).scalars().all()
            assert len(org_members) == 1
            assert org_members[0].user_id == dest_admin.id

            merge_audit = (
                await session.execute(
                    select(AuditLog).where(
                        AuditLog.user_id == dest_admin.id,
                        AuditLog.action == "admin.user_merged",
                    )
                )
            ).scalars().all()
            assert len(merge_audit) == 1

            # Cached raw API key for panda must now fail authentication immediately
            with pytest.raises(HTTPException) as exc_revoked:
                await authenticate_credential(session, raw_panda_key)
            assert exc_revoked.value.status_code == 401
    finally:
        get_settings.cache_clear()


@pytest.mark.asyncio
async def test_delete_user_with_targets_and_webhooks_cleans_foreign_keys():
    await _setup_db()
    prefix = uuid.uuid4().hex[:6]
    async with session_scope() as session:
        platform = await _ensure_tiktok_platform(session)
        admin = User(email=f"adm_{prefix}@ex.com", role="admin")
        member = User(email=f"mem_{prefix}@ex.com", role="member")
        session.add_all([admin, member])
        await session.flush()

        tgt_orphan = Target(platform_id=platform.id, external_username=f"orphan_{prefix}")
        tgt_with_sess = Target(platform_id=platform.id, external_username=f"sess_{prefix}")
        session.add_all([tgt_orphan, tgt_with_sess])
        await session.flush()

        session.add_all(
            [
                UserTarget(user_id=member.id, target_id=tgt_orphan.id),
                UserTarget(user_id=member.id, target_id=tgt_with_sess.id),
            ]
        )
        sess = RecordingSession(target_id=tgt_with_sess.id, status="completed")
        session.add(sess)
        await session.flush()

        rf = RecordingFile(
            session_id=sess.id,
            storage_key=f"rec/{prefix}/del/index.m3u8",
            format="hls",
        )
        session.add(rf)
        await session.flush()
        session.add(UserRecording(user_id=member.id, recording_file_id=rf.id))
        session.add(
            Webhook(
                user_id=member.id,
                url=f"https://example.com/del/{prefix}",
                event_types=["recording.completed"],
                secret="sec",
            )
        )
        await session.commit()

        del_res = await users.delete_user(
            user_id=str(member.id),
            current_user=admin,
            db=session,
        )
        assert del_res["ok"] is True

        assert await session.get(User, member.id) is None
        assert await session.get(Target, tgt_orphan.id) is None
        archived_tgt = await session.get(Target, tgt_with_sess.id)
        assert archived_tgt is not None
        assert archived_tgt.status == "archived"


@pytest.mark.asyncio
async def test_bootstrap_merge_users_cli():
    await _setup_db()
    prefix = uuid.uuid4().hex[:6]
    src_email = f"cli_src_{prefix}@streamkeeper.com"
    dst_email = f"cli_dst_{prefix}@example.com"
    async with session_scope() as session:
        platform = await _ensure_tiktok_platform(session)
        src = User(email=src_email, role="owner", api_key_hash=f"cli_hash_{prefix}")
        dst = User(email=dst_email, role="admin", auth_subject=f"google|{prefix}_cli")
        tgt = Target(platform_id=platform.id, external_username=f"cli_tgt_{prefix}")
        session.add_all([src, dst, tgt])
        await session.flush()
        session.add(UserTarget(user_id=src.id, target_id=tgt.id))

    await bootstrap.merge_users_cli(src_email, dst_email)

    async with session_scope() as session:
        src_row = (
            await session.execute(select(User).where(User.email == src_email))
        ).scalar_one_or_none()
        dst_row = (
            await session.execute(select(User).where(User.email == dst_email))
        ).scalar_one_or_none()
        assert src_row is None
        assert dst_row is not None
        dst_targets = (
            await session.execute(select(UserTarget).where(UserTarget.user_id == dst_row.id))
        ).scalars().all()
        assert len(dst_targets) == 1
