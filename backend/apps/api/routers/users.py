"""User management and personal storage settings endpoints."""
from __future__ import annotations

import uuid
from typing import Any

from fastapi import APIRouter, Depends, HTTPException, Query, Request, status
from pydantic import BaseModel
from sqlalchemy import and_, func, or_, select
from sqlalchemy.ext.asyncio import AsyncSession

from apps.api.auth import (
    ensure_writer,
    get_current_user,
    invalidate_api_key_cache,
    is_admin_user,
    is_configured_super_admin,
    is_owner_privileged,
    require_role,
)
from apps.api.schemas import UtcDatetime
from packages.core.logging import get_logger
from packages.core.plans import (
    ALLOWED_PLAN_TIERS,
    PLAN_FREE,
    PLAN_UNLIMITED,
    resolve_user_entitlements,
)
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
    is_admin: bool = False
    is_env_admin: bool = False
    auth_subject: str | None = None
    auth_type: str = "api_key"
    plan_tier: str = PLAN_FREE
    configured_plan_tier: str = PLAN_FREE
    is_plan_expired: bool = False
    plan_expires_at: UtcDatetime | None = None
    max_targets: int = 2
    targets_used: int = 0
    can_export_mp4: bool = False


class UserStorageSettingsOut(BaseModel):
    telegram_chat_id: str | None
    has_custom_bot_token: bool
    is_configured: bool
    bot_pool_size: int
    system_default_chat_id: str | None


def _build_storage_settings_out(u: User) -> UserStorageSettingsOut:
    settings = get_settings()
    admin = is_admin_user(u)
    return UserStorageSettingsOut(
        telegram_chat_id=u.telegram_chat_id,
        has_custom_bot_token=bool(u.telegram_bot_token and u.telegram_bot_token.strip()),
        is_configured=bool(u.telegram_chat_id and u.telegram_chat_id.strip()),
        bot_pool_size=len(settings.bot_tokens_pool) if admin else 0,
        system_default_chat_id=settings.telegram_chat_id if admin else None,
    )


@router.get("/me", response_model=UserProfileOut)
async def get_current_user_profile(
    request: Request,
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_session),
) -> UserProfileOut:
    auth_type = getattr(request.state, "auth_type", "api_key")
    entitlements = resolve_user_entitlements(user)
    targets_used = int(
        (
            await db.execute(
                select(func.count()).select_from(UserTarget).where(UserTarget.user_id == user.id)
            )
        ).scalar_one()
        or 0
    )
    return UserProfileOut(
        id=str(user.id),
        email=user.email,
        name=user.name,
        picture=user.picture,
        role=user.role,
        is_admin=is_admin_user(user),
        is_env_admin=is_configured_super_admin(user),
        auth_subject=user.auth_subject,
        auth_type=auth_type,
        plan_tier=entitlements.plan_tier,
        configured_plan_tier=entitlements.configured_plan_tier,
        is_plan_expired=entitlements.is_plan_expired,
        plan_expires_at=entitlements.plan_expires_at,
        max_targets=entitlements.max_targets,
        targets_used=targets_used,
        can_export_mp4=entitlements.can_export_mp4,
    )


class UserStorageUpdateIn(BaseModel):
    telegram_chat_id: str | None = None
    telegram_bot_token: str | None = None


TestStorageIn = UserStorageUpdateIn


@router.get("/me/storage", response_model=UserStorageSettingsOut)
async def get_storage_settings(
    user: User = Depends(get_current_user),
) -> UserStorageSettingsOut:
    return _build_storage_settings_out(user)


@router.put("/me/storage", response_model=UserStorageSettingsOut)
@router.patch("/me/storage", response_model=UserStorageSettingsOut)
@router.post("/me/storage", response_model=UserStorageSettingsOut)
async def update_storage_settings(
    payload: UserStorageUpdateIn,
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_session),
) -> UserStorageSettingsOut:
    ensure_writer(user)
    # get_current_user may return an immutable auth snapshot; mutate the session-bound row.
    db_user = await db.get(User, user.id)
    if db_user is None:
        raise HTTPException(status_code=404, detail="Người dùng không tồn tại.")
    db_user.telegram_chat_id = payload.telegram_chat_id.strip() if payload.telegram_chat_id else None
    if payload.telegram_bot_token is not None:
        token_clean = payload.telegram_bot_token.strip()
        db_user.telegram_bot_token = token_clean if token_clean else None

    await db.commit()
    await db.refresh(db_user)
    invalidate_api_key_cache(user.id)
    return _build_storage_settings_out(db_user)


@router.post("/me/storage/test", response_model=dict[str, Any])
async def test_storage_connection(
    payload: TestStorageIn | None = None,
    user: User = Depends(get_current_user),
) -> dict[str, Any]:
    ensure_writer(user)
    chat_id = payload.telegram_chat_id if payload and payload.telegram_chat_id else user.telegram_chat_id
    bot_token = payload.telegram_bot_token if payload and payload.telegram_bot_token else user.telegram_bot_token

    if not chat_id or not str(chat_id).strip():
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Vui lòng nhập Telegram Chat/Channel ID để kiểm tra.",
        )

    res = await verify_channel_access(chat_id=str(chat_id).strip(), bot_token=bot_token)
    if not res.get("ok"):
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=f"Kiểm tra kết nối thất bại: {res.get('error', 'Không thể gửi tin nhắn đến kênh')}",
        )
    return res


@router.post("/me/storage/auto-create", response_model=dict[str, Any])
async def auto_create_channel(
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_session),
) -> dict[str, Any]:
    ensure_writer(user)
    res = await auto_create_channel_for_user(user.email)
    if res.get("status") == "ok" and res.get("chat_id"):
        db_user = await db.get(User, user.id)
        if db_user is not None:
            db_user.telegram_chat_id = res["chat_id"]
            await db.commit()
            await db.refresh(db_user)
            invalidate_api_key_cache(user.id)

    return res


# =====================================================================
# Admin User Management Endpoints (Google OIDC / API Key RBAC)
# =====================================================================

ALLOWED_ROLES = {"owner", "admin", "member", "viewer"}


def _normalize_role_input(raw: str | None, default: str = "member") -> str:
    clean = (raw or "").strip().lower() or default
    if clean == "user":
        return "member"
    return clean


def _resolve_auth_provider(u: User) -> str:
    subject = (getattr(u, "auth_subject", None) or "").strip()
    if subject.startswith("google|"):
        return "google"
    if subject:
        return "auth0"
    if getattr(u, "api_key_hash", None):
        return "api_key"
    return "pending"


class UserAdminOut(BaseModel):
    id: str
    email: str
    name: str | None = None
    picture: str | None = None
    role: str
    is_admin: bool = False
    is_env_admin: bool = False
    auth_subject: str | None = None
    is_linked_auth0: bool = False
    has_api_key: bool = False
    auth_provider: str = "pending"
    telegram_chat_id: str | None = None
    created_at: UtcDatetime
    targets_count: int = 0
    recordings_count: int = 0
    plan_tier: str = PLAN_FREE
    configured_plan_tier: str = PLAN_FREE
    is_plan_expired: bool = False
    plan_expires_at: UtcDatetime | None = None
    max_targets: int = 2
    max_targets_override: int | None = None
    can_export_mp4: bool = False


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
    plan_tier: str | None = None
    max_targets_override: int | None = None
    plan_expires_at: UtcDatetime | None = None


class UserUpdateIn(BaseModel):
    name: str | None = None
    role: str | None = None
    telegram_chat_id: str | None = None
    plan_tier: str | None = None
    max_targets_override: int | None = None
    plan_expires_at: UtcDatetime | None = None


def _validate_plan_fields(
    plan_tier: str | None,
    max_targets_override: int | None,
) -> tuple[str | None, int | None]:
    """Validate optional plan_tier and max_targets_override inputs."""
    clean_plan: str | None = None
    if plan_tier is not None:
        clean_plan = plan_tier.strip().lower()
        if clean_plan not in ALLOWED_PLAN_TIERS:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail=(
                    f"Gói dịch vụ '{clean_plan}' không hợp lệ. "
                    f"Các gói cho phép: {', '.join(sorted(ALLOWED_PLAN_TIERS))}"
                ),
            )
    if max_targets_override is not None and not (0 <= max_targets_override <= 10000):
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Giới hạn target tùy chỉnh phải nằm trong khoảng 0–10000.",
        )
    return clean_plan, max_targets_override


def _user_counts_subqueries(user_ref: Any):
    targets_sub = (
        select(func.count(UserTarget.target_id))
        .where(UserTarget.user_id == user_ref)
        .scalar_subquery()
    )
    recs_sub = (
        select(func.count(RecordingSession.id))
        .join(UserTarget, UserTarget.target_id == RecordingSession.target_id)
        .where(UserTarget.user_id == user_ref)
        .scalar_subquery()
    )
    return targets_sub, recs_sub


def _to_user_admin_out(u: User, targets_count: int = 0, recordings_count: int = 0) -> UserAdminOut:
    entitlements = resolve_user_entitlements(u)
    return UserAdminOut(
        id=str(u.id),
        email=u.email,
        name=u.name,
        picture=u.picture,
        role=u.role,
        is_admin=is_admin_user(u),
        is_env_admin=is_configured_super_admin(u),
        auth_subject=u.auth_subject,
        is_linked_auth0=bool(u.auth_subject),
        has_api_key=bool(u.api_key_hash),
        auth_provider=_resolve_auth_provider(u),
        telegram_chat_id=u.telegram_chat_id,
        created_at=u.created_at,
        targets_count=int(targets_count or 0),
        recordings_count=int(recordings_count or 0),
        plan_tier=entitlements.plan_tier,
        configured_plan_tier=entitlements.configured_plan_tier,
        is_plan_expired=entitlements.is_plan_expired,
        plan_expires_at=entitlements.plan_expires_at,
        max_targets=entitlements.max_targets,
        max_targets_override=u.max_targets_override,
        can_export_mp4=entitlements.can_export_mp4,
    )


def _parse_user_uuid(user_id: str) -> uuid.UUID:
    try:
        return uuid.UUID(user_id)
    except ValueError:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Người dùng không tồn tại.")


@router.get("", response_model=UserListResponse)
async def list_users(
    page: int = Query(1, ge=1, description="Số trang (1-indexed)"),
    page_size: int = Query(20, ge=1, le=100, description="Kích thước trang"),
    q: str | None = Query(None, description="Tìm kiếm theo email hoặc tên"),
    role: str | None = Query(None, description="Lọc theo vai trò"),
    plan: str | None = Query(None, description="Lọc theo gói dịch vụ"),
    current_user: User = Depends(require_role(["admin", "owner"])),
    db: AsyncSession = Depends(get_session),
) -> UserListResponse:
    """Lấy danh sách người dùng dành cho Admin/Owner."""
    admin_emails = sorted(get_settings().admin_emails_set)
    is_admin_expr = (
        or_(func.lower(User.role).in_(["owner", "admin"]), func.lower(User.email).in_(admin_emails))
        if admin_emails
        else func.lower(User.role).in_(["owner", "admin"])
    )

    base_filter = []
    if q and q.strip():
        search_pattern = f"%{q.strip()}%"
        base_filter.append(or_(User.email.ilike(search_pattern), User.name.ilike(search_pattern)))
    if role and role.strip():
        clean_role = role.strip().lower()
        if clean_role == "admin":
            base_filter.append(is_admin_expr)
        elif clean_role == "user":
            base_filter.append(~is_admin_expr)
        else:
            base_filter.append(func.lower(User.role) == clean_role)
    if isinstance(plan, str) and plan.strip():
        clean_plan = plan.strip().lower()
        if clean_plan == PLAN_UNLIMITED:
            base_filter.append(
                or_(
                    User.plan_tier == PLAN_UNLIMITED,
                    and_(User.plan_tier.is_(None), is_admin_expr),
                )
            )
        elif clean_plan == PLAN_FREE:
            base_filter.append(
                or_(
                    User.plan_tier == PLAN_FREE,
                    and_(User.plan_tier.is_(None), ~is_admin_expr),
                )
            )
        else:
            base_filter.append(User.plan_tier == clean_plan)

    count_stmt = select(func.count(User.id))
    if base_filter:
        count_stmt = count_stmt.where(*base_filter)
    total = (await db.execute(count_stmt)).scalar() or 0

    targets_sub, recs_sub = _user_counts_subqueries(User.id)
    query = (
        select(User, targets_sub.label("targets_count"), recs_sub.label("recordings_count"))
        .order_by(User.created_at.desc())
        .offset((page - 1) * page_size)
        .limit(page_size)
    )
    if base_filter:
        query = query.where(*base_filter)

    rows = (await db.execute(query)).all()
    items = [_to_user_admin_out(u, t_cnt, r_cnt) for u, t_cnt, r_cnt in rows]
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
    clean_role = _normalize_role_input(payload.role)

    if clean_role not in ALLOWED_ROLES:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=f"Vai trò '{clean_role}' không hợp lệ. Các vai trò cho phép: {', '.join(sorted(ALLOWED_ROLES))}",
        )
    if clean_role == "owner" and not is_owner_privileged(current_user):
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Chỉ owner mới có quyền tạo tài khoản owner.",
        )

    existing = (
        await db.execute(select(User).where(func.lower(User.email) == clean_email))
    ).scalar_one_or_none()
    if existing:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="Email này đã được sử dụng bởi người dùng khác.",
        )

    clean_plan, clean_override = _validate_plan_fields(
        payload.plan_tier,
        payload.max_targets_override,
    )
    if clean_email in get_settings().admin_emails_set:
        clean_role = "owner"
        resolved_plan = PLAN_UNLIMITED
    else:
        resolved_plan = clean_plan or (PLAN_UNLIMITED if clean_role in ("owner", "admin") else PLAN_FREE)

    new_user = User(
        email=clean_email,
        name=payload.name.strip() if payload.name and payload.name.strip() else None,
        role=clean_role,
        plan_tier=resolved_plan,
        max_targets_override=clean_override,
        plan_expires_at=payload.plan_expires_at,
        telegram_chat_id=payload.telegram_chat_id.strip() if payload.telegram_chat_id and payload.telegram_chat_id.strip() else None,
        api_key_hash=None,
    )
    db.add(new_user)
    await db.commit()
    await db.refresh(new_user)

    log.info("admin.user_created", user_id=str(new_user.id), email=new_user.email, role=new_user.role, creator=current_user.email)
    return _to_user_admin_out(new_user)


@router.get("/{user_id}", response_model=UserAdminOut)
async def get_user_detail(
    user_id: str,
    current_user: User = Depends(require_role(["admin", "owner"])),
    db: AsyncSession = Depends(get_session),
) -> UserAdminOut:
    """Xem chi tiết một người dùng."""
    uid = _parse_user_uuid(user_id)
    targets_sub, recs_sub = _user_counts_subqueries(uid)
    row = (
        await db.execute(
            select(User, targets_sub.label("targets_count"), recs_sub.label("recordings_count")).where(User.id == uid)
        )
    ).first()
    if not row:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Người dùng không tồn tại.")
    return _to_user_admin_out(row[0], row[1], row[2])


@router.patch("/{user_id}", response_model=UserAdminOut)
async def update_user(
    user_id: str,
    payload: UserUpdateIn,
    current_user: User = Depends(require_role(["admin", "owner"])),
    db: AsyncSession = Depends(get_session),
) -> UserAdminOut:
    """Cập nhật thông tin/vai trò của người dùng."""
    uid = _parse_user_uuid(user_id)
    target_user = (await db.execute(select(User).where(User.id == uid))).scalar_one_or_none()
    if not target_user:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Người dùng không tồn tại.")
    if (target_user.role == "owner" or is_configured_super_admin(target_user)) and not is_owner_privileged(current_user):
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Chỉ owner mới có quyền chỉnh sửa tài khoản owner.",
        )

    if payload.role is not None:
        clean_role = _normalize_role_input(payload.role)
        if clean_role not in ALLOWED_ROLES:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail=f"Vai trò '{clean_role}' không hợp lệ. Các vai trò cho phép: {', '.join(sorted(ALLOWED_ROLES))}",
            )
        if clean_role == "owner" and not is_owner_privileged(current_user):
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN,
                detail="Chỉ owner mới có quyền gán vai trò owner.",
            )
        if is_configured_super_admin(target_user) and clean_role not in ("admin", "owner"):
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail="Tài khoản này nằm trong biến môi trường ADMIN_EMAILS nên không thể hạ quyền từ giao diện. Hãy gỡ email khỏi ADMIN_EMAILS trước.",
            )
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

    fields_set = payload.model_fields_set
    if "plan_tier" in fields_set and payload.plan_tier is not None:
        clean_plan, _ = _validate_plan_fields(payload.plan_tier, None)
        target_user.plan_tier = clean_plan
    if "max_targets_override" in fields_set:
        if payload.max_targets_override is not None:
            _validate_plan_fields(None, payload.max_targets_override)
        target_user.max_targets_override = payload.max_targets_override
    if "plan_expires_at" in fields_set:
        target_user.plan_expires_at = payload.plan_expires_at

    await db.commit()
    await db.refresh(target_user)
    invalidate_api_key_cache(target_user.id)

    targets_sub, recs_sub = _user_counts_subqueries(uid)
    t_cnt, r_cnt = (await db.execute(select(targets_sub, recs_sub))).one()
    return _to_user_admin_out(target_user, t_cnt, r_cnt)


@router.delete("/{user_id}", response_model=dict[str, Any])
async def delete_user(
    user_id: str,
    current_user: User = Depends(require_role(["admin", "owner"])),
    db: AsyncSession = Depends(get_session),
) -> dict[str, Any]:
    """Xóa một người dùng (không cho phép tự xóa chính mình)."""
    uid = _parse_user_uuid(user_id)
    if current_user.id == uid:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Không thể tự xóa tài khoản của chính bạn.",
        )

    target_user = (await db.execute(select(User).where(User.id == uid))).scalar_one_or_none()
    if not target_user:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Người dùng không tồn tại.")
    if is_configured_super_admin(target_user):
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Không thể xóa tài khoản đang được cấu hình trong biến môi trường ADMIN_EMAILS.",
        )
    if target_user.role == "owner" and not is_owner_privileged(current_user):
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

