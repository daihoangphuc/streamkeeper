"""User management and personal storage settings endpoints."""
from __future__ import annotations

import uuid
from datetime import datetime
from typing import Any

from fastapi import APIRouter, Depends, HTTPException, Query, Request, status
from pydantic import BaseModel
from sqlalchemy import func, or_, select
from sqlalchemy.ext.asyncio import AsyncSession

from apps.api.auth import get_current_user, invalidate_api_key_cache, require_role
from packages.core.logging import get_logger
from packages.core.settings import get_settings
from packages.db.models import RecordingSession, User, UserTarget
from packages.db.session import get_session
from packages.telegram.userbot import auto_create_channel_for_user, verify_channel_access

router = APIRouter(prefix="/api/v1/users", tags=["users"])
log = get_logger("api.users")


class UserProfileOut(BaseModel):
    id: str
    email: str
    name: str | None = None
    picture: str | None = None
    role: str
    auth_subject: str | None = None
    auth_type: str = "api_key"


class UserStorageSettingsOut(BaseModel):
    telegram_chat_id: str | None
    has_custom_bot_token: bool
    is_configured: bool
    bot_pool_size: int
    system_default_chat_id: str | None


@router.get("/me", response_model=UserProfileOut)
async def get_current_user_profile(
    request: Request,
    user: User = Depends(get_current_user),
) -> UserProfileOut:
    auth_type = getattr(request.state, "auth_type", "api_key")
    return UserProfileOut(
        id=str(user.id),
        email=user.email,
        name=user.name,
        picture=user.picture,
        role=user.role,
        auth_subject=user.auth_subject,
        auth_type=auth_type,
    )


class UserStorageUpdateIn(BaseModel):
    telegram_chat_id: str | None = None
    telegram_bot_token: str | None = None


class TestStorageIn(BaseModel):
    telegram_chat_id: str | None = None
    telegram_bot_token: str | None = None


@router.get("/me/storage", response_model=UserStorageSettingsOut)
async def get_storage_settings(
    user: User = Depends(get_current_user),
) -> UserStorageSettingsOut:
    settings = get_settings()
    pool_size = len(settings.bot_tokens_pool)
    return UserStorageSettingsOut(
        telegram_chat_id=user.telegram_chat_id,
        has_custom_bot_token=bool(user.telegram_bot_token and user.telegram_bot_token.strip()),
        is_configured=bool(user.telegram_chat_id and user.telegram_chat_id.strip()),
        bot_pool_size=pool_size,
        system_default_chat_id=settings.telegram_chat_id,
    )


@router.put("/me/storage", response_model=UserStorageSettingsOut)
@router.patch("/me/storage", response_model=UserStorageSettingsOut)
@router.post("/me/storage", response_model=UserStorageSettingsOut)
async def update_storage_settings(
    payload: UserStorageUpdateIn,
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_session),
) -> UserStorageSettingsOut:
    if (getattr(user, "role", None) or "").lower() == "viewer":
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="Read-only viewer role")
    # get_current_user may return an immutable auth snapshot; always mutate the
    # session-bound row so the write is actually persisted, then refresh the cache.
    db_user = await db.get(User, user.id)
    db_user.telegram_chat_id = payload.telegram_chat_id.strip() if payload.telegram_chat_id else None
    if payload.telegram_bot_token is not None:
        token_clean = payload.telegram_bot_token.strip()
        db_user.telegram_bot_token = token_clean if token_clean else None

    await db.commit()
    await db.refresh(db_user)
    invalidate_api_key_cache(user.id)

    settings = get_settings()
    pool_size = len(settings.bot_tokens_pool)
    return UserStorageSettingsOut(
        telegram_chat_id=db_user.telegram_chat_id,
        has_custom_bot_token=bool(db_user.telegram_bot_token and db_user.telegram_bot_token.strip()),
        is_configured=bool(db_user.telegram_chat_id and db_user.telegram_chat_id.strip()),
        bot_pool_size=pool_size,
        system_default_chat_id=settings.telegram_chat_id,
    )


@router.post("/me/storage/test", response_model=dict[str, Any])
async def test_storage_connection(
    payload: TestStorageIn | None = None,
    user: User = Depends(get_current_user),
) -> dict[str, Any]:
    chat_id = payload.telegram_chat_id if payload and payload.telegram_chat_id else user.telegram_chat_id
    bot_token = payload.telegram_bot_token if payload and payload.telegram_bot_token else user.telegram_bot_token

    if not chat_id or not str(chat_id).strip():
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Vui long nhap Telegram Chat/Channel ID de kiem tra.",
        )

    res = await verify_channel_access(chat_id=str(chat_id).strip(), bot_token=bot_token)
    if not res.get("ok"):
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=f"Kiem tra ket noi that bai: {res.get('error', 'Khong the gui tin nhan den kenh')}",
        )
    return res


@router.post("/me/storage/auto-create", response_model=dict[str, Any])
async def auto_create_channel(
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_session),
) -> dict[str, Any]:
    if (getattr(user, "role", None) or "").lower() == "viewer":
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="Read-only viewer role")
    res = await auto_create_channel_for_user(user.email)
    if res.get("status") == "ok" and res.get("chat_id"):
        db_user = await db.get(User, user.id)
        db_user.telegram_chat_id = res["chat_id"]
        await db.commit()
        await db.refresh(db_user)
        invalidate_api_key_cache(user.id)

    return res


# =====================================================================
# Admin User Management Endpoints (Auth0 OIDC Integration)
# =====================================================================

ALLOWED_ROLES = {"owner", "admin", "member", "operator", "viewer"}


class UserAdminOut(BaseModel):
    id: str
    email: str
    name: str | None = None
    picture: str | None = None
    role: str
    auth_subject: str | None = None
    is_linked_auth0: bool = False
    telegram_chat_id: str | None = None
    created_at: datetime
    targets_count: int = 0
    recordings_count: int = 0


class UserListResponse(BaseModel):
    items: list[UserAdminOut]
    total: int
    page: int
    page_size: int


class UserCreateIn(BaseModel):
    email: str
    name: str | None = None
    role: str = "member"
    telegram_chat_id: str | None = None


class UserUpdateIn(BaseModel):
    name: str | None = None
    role: str | None = None
    telegram_chat_id: str | None = None


@router.get("", response_model=UserListResponse)
async def list_users(
    page: int = Query(1, ge=1, description="Số trang (1-indexed)"),
    page_size: int = Query(20, ge=1, le=100, description="Kích thước trang"),
    q: str | None = Query(None, description="Tìm kiếm theo email hoặc tên"),
    role: str | None = Query(None, description="Lọc theo vai trò"),
    current_user: User = Depends(require_role(["admin", "owner"])),
    db: AsyncSession = Depends(get_session),
) -> UserListResponse:
    """Lấy danh sách người dùng dành cho Admin/Owner."""
    base_filter = []
    if q and q.strip():
        search_pattern = f"%{q.strip()}%"
        base_filter.append(or_(User.email.ilike(search_pattern), User.name.ilike(search_pattern)))
    if role and role.strip():
        base_filter.append(User.role == role.strip().lower())

    count_stmt = select(func.count(User.id))
    if base_filter:
        count_stmt = count_stmt.where(*base_filter)
    total = (await db.execute(count_stmt)).scalar() or 0

    targets_sub = (
        select(func.count(UserTarget.target_id))
        .where(UserTarget.user_id == User.id)
        .scalar_subquery()
    )
    recs_sub = (
        select(func.count(RecordingSession.id))
        .join(UserTarget, UserTarget.target_id == RecordingSession.target_id)
        .where(UserTarget.user_id == User.id)
        .scalar_subquery()
    )

    query = (
        select(User, targets_sub.label("targets_count"), recs_sub.label("recordings_count"))
        .order_by(User.created_at.desc())
        .offset((page - 1) * page_size)
        .limit(page_size)
    )
    if base_filter:
        query = query.where(*base_filter)

    rows = (await db.execute(query)).all()

    items = [
        UserAdminOut(
            id=str(u.id),
            email=u.email,
            name=u.name,
            picture=u.picture,
            role=u.role,
            auth_subject=u.auth_subject,
            is_linked_auth0=bool(u.auth_subject),
            telegram_chat_id=u.telegram_chat_id,
            created_at=u.created_at,
            targets_count=int(t_cnt or 0),
            recordings_count=int(r_cnt or 0),
        )
        for u, t_cnt, r_cnt in rows
    ]

    return UserListResponse(items=items, total=total, page=page, page_size=page_size)


@router.post("", response_model=UserAdminOut, status_code=status.HTTP_201_CREATED)
async def create_user(
    payload: UserCreateIn,
    current_user: User = Depends(require_role(["admin", "owner"])),
    db: AsyncSession = Depends(get_session),
) -> UserAdminOut:
    """Tạo mới một người dùng (hỗ trợ đăng nhập Auth0)."""
    clean_email = str(payload.email).strip().lower()
    if not clean_email or "@" not in clean_email or "." not in clean_email:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Định dạng email không hợp lệ.",
        )
    clean_role = payload.role.strip().lower() if payload.role else "member"

    if clean_role not in ALLOWED_ROLES:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=f"Vai trò '{clean_role}' không hợp lệ. Các vai trò cho phép: {', '.join(sorted(ALLOWED_ROLES))}",
        )
    if clean_role == "owner" and current_user.role != "owner":
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Chỉ owner mới có quyền tạo tài khoản owner.",
        )

    # Kiểm tra trùng email
    existing = (
        await db.execute(select(User).where(func.lower(User.email) == clean_email))
    ).scalar_one_or_none()
    if existing:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="Email này đã được sử dụng bởi người dùng khác.",
        )

    new_user = User(
        email=clean_email,
        name=payload.name.strip() if payload.name and payload.name.strip() else None,
        role=clean_role,
        telegram_chat_id=payload.telegram_chat_id.strip() if payload.telegram_chat_id and payload.telegram_chat_id.strip() else None,
        api_key_hash=None,
    )
    db.add(new_user)
    await db.commit()
    await db.refresh(new_user)

    log.info("admin.user_created", user_id=str(new_user.id), email=new_user.email, role=new_user.role, creator=current_user.email)

    return UserAdminOut(
        id=str(new_user.id),
        email=new_user.email,
        name=new_user.name,
        picture=new_user.picture,
        role=new_user.role,
        auth_subject=new_user.auth_subject,
        is_linked_auth0=bool(new_user.auth_subject),
        telegram_chat_id=new_user.telegram_chat_id,
        created_at=new_user.created_at,
        targets_count=0,
        recordings_count=0,
    )


@router.get("/{user_id}", response_model=UserAdminOut)
async def get_user_detail(
    user_id: str,
    current_user: User = Depends(require_role(["admin", "owner"])),
    db: AsyncSession = Depends(get_session),
) -> UserAdminOut:
    """Xem chi tiết một người dùng."""
    try:
        uid = uuid.UUID(user_id)
    except ValueError:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Người dùng không tồn tại.")

    targets_sub = (
        select(func.count(UserTarget.target_id))
        .where(UserTarget.user_id == uid)
        .scalar_subquery()
    )
    recs_sub = (
        select(func.count(RecordingSession.id))
        .join(UserTarget, UserTarget.target_id == RecordingSession.target_id)
        .where(UserTarget.user_id == uid)
        .scalar_subquery()
    )

    row = (
        await db.execute(
            select(User, targets_sub.label("targets_count"), recs_sub.label("recordings_count")).where(User.id == uid)
        )
    ).first()

    if not row:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Người dùng không tồn tại.")

    u, t_cnt, r_cnt = row
    return UserAdminOut(
        id=str(u.id),
        email=u.email,
        name=u.name,
        picture=u.picture,
        role=u.role,
        auth_subject=u.auth_subject,
        is_linked_auth0=bool(u.auth_subject),
        telegram_chat_id=u.telegram_chat_id,
        created_at=u.created_at,
        targets_count=int(t_cnt or 0),
        recordings_count=int(r_cnt or 0),
    )


@router.patch("/{user_id}", response_model=UserAdminOut)
async def update_user(
    user_id: str,
    payload: UserUpdateIn,
    current_user: User = Depends(require_role(["admin", "owner"])),
    db: AsyncSession = Depends(get_session),
) -> UserAdminOut:
    """Cập nhật thông tin/vai trò của người dùng."""
    try:
        uid = uuid.UUID(user_id)
    except ValueError:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Người dùng không tồn tại.")

    target_user = (await db.execute(select(User).where(User.id == uid))).scalar_one_or_none()
    if not target_user:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Người dùng không tồn tại.")
    if target_user.role == "owner" and current_user.role != "owner":
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Chỉ owner mới có quyền chỉnh sửa tài khoản owner.",
        )

    if payload.role is not None:
        clean_role = payload.role.strip().lower()
        if clean_role not in ALLOWED_ROLES:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail=f"Vai trò '{clean_role}' không hợp lệ. Các vai trò cho phép: {', '.join(sorted(ALLOWED_ROLES))}",
            )
        if clean_role == "owner" and current_user.role != "owner":
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN,
                detail="Chỉ owner mới có quyền gán vai trò owner.",
            )
        # Chặn tự hạ quyền nếu là admin/owner duy nhất
        if current_user.id == target_user.id and clean_role not in ("admin", "owner"):
            admin_count = (
                await db.execute(select(func.count(User.id)).where(User.role.in_(["admin", "owner"])))
            ).scalar() or 0
            if admin_count <= 1:
                raise HTTPException(
                    status_code=status.HTTP_400_BAD_REQUEST,
                    detail="Không thể tự hạ quyền của chính bạn vì bạn là quản trị viên duy nhất.",
                )
        target_user.role = clean_role

    if payload.name is not None:
        target_user.name = payload.name.strip() if payload.name.strip() else None

    if payload.telegram_chat_id is not None:
        target_user.telegram_chat_id = payload.telegram_chat_id.strip() if payload.telegram_chat_id.strip() else None

    await db.commit()
    await db.refresh(target_user)
    invalidate_api_key_cache(target_user.id)

    # Đếm số targets và recordings
    targets_cnt = (
        await db.execute(select(func.count(UserTarget.target_id)).where(UserTarget.user_id == uid))
    ).scalar() or 0
    recs_cnt = (
        await db.execute(
            select(func.count(RecordingSession.id))
            .join(UserTarget, UserTarget.target_id == RecordingSession.target_id)
            .where(UserTarget.user_id == uid)
        )
    ).scalar() or 0

    return UserAdminOut(
        id=str(target_user.id),
        email=target_user.email,
        name=target_user.name,
        picture=target_user.picture,
        role=target_user.role,
        auth_subject=target_user.auth_subject,
        is_linked_auth0=bool(target_user.auth_subject),
        telegram_chat_id=target_user.telegram_chat_id,
        created_at=target_user.created_at,
        targets_count=targets_cnt,
        recordings_count=recs_cnt,
    )


@router.delete("/{user_id}", response_model=dict[str, Any])
async def delete_user(
    user_id: str,
    current_user: User = Depends(require_role(["admin", "owner"])),
    db: AsyncSession = Depends(get_session),
) -> dict[str, Any]:
    """Xóa một người dùng (không cho phép tự xóa chính mình)."""
    try:
        uid = uuid.UUID(user_id)
    except ValueError:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Người dùng không tồn tại.")

    if current_user.id == uid:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Không thể tự xóa tài khoản của chính bạn.",
        )

    target_user = (await db.execute(select(User).where(User.id == uid))).scalar_one_or_none()
    if not target_user:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Người dùng không tồn tại.")
    if target_user.role == "owner" and current_user.role != "owner":
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Chỉ owner mới có quyền xóa tài khoản owner.",
        )

    user_email = target_user.email
    await db.delete(target_user)
    await db.commit()
    invalidate_api_key_cache(uid)

    log.info("admin.user_deleted", user_id=str(uid), email=user_email, operator=current_user.email)
    return {"ok": True, "message": f"Đã xóa người dùng {user_email} thành công."}
