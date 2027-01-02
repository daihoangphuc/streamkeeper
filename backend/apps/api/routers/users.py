"""User management and personal storage settings endpoints."""
from __future__ import annotations

import hashlib
import re
import uuid
from datetime import timedelta
from typing import Any

from fastapi import APIRouter, Depends, HTTPException, Query, Request, status
from pydantic import BaseModel, Field, field_validator
from sqlalchemy import and_, case, delete, distinct, exists, func, literal, or_, select, update
from sqlalchemy.ext.asyncio import AsyncSession

from apps.api.auth import (
    ensure_writer,
    get_current_user_allow_suspended,
    invalidate_api_key_cache,
    is_admin_user,
    is_configured_super_admin,
    is_owner_privileged,
    require_role,
)
from apps.api.middleware import extract_client_ip
from apps.api.oidc import record_audit_log, record_identity_revocation
from apps.api.schemas import UtcDatetime
from apps.api.target_service import (
    detach_target,
    enforce_user_target_cap,
    mark_unreferenced_recordings_deleting,
    purge_recordings_for_targets,
    request_stop,
    resume_user_paused_targets,
)
from apps.postprocess_worker.deletion import signal_delete_worker
from packages.core.logging import get_logger
from packages.core.plans import (
    ALLOWED_PLAN_TIERS,
    PLAN_EXPIRED,
    PLAN_FREE,
    PLAN_UNLIMITED,
    default_trial_expires_at,
    is_billing_enabled_for_user,
    resolve_user_entitlements,
)
from packages.core.security import decrypt_db_secret, encrypt_db_secret
from packages.core.settings import get_settings
from packages.core.timeutil import as_utc, utc_now
from packages.db.models import (
    AuditLog,
    OrganizationMember,
    PaymentOrder,
    Platform,
    RecordingFile,
    RecordingSession,
    Target,
    User,
    UserRecording,
    UserRecordingWindow,
    UserTarget,
    Webhook,
)
from packages.db.session import get_session
from packages.storage.s3_byos import (
    UserS3Config,
    mask_access_key_id,
    normalize_s3_prefix,
    resolve_user_s3_config,
    test_user_s3_connection,
    validate_s3_bucket,
    validate_s3_endpoint_url,
    validate_s3_region,
)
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
    is_trial: bool = False
    is_unlimited: bool = False
    can_record: bool = True
    trial_days_remaining: int | None = None
    plan_expires_at: UtcDatetime | None = None
    max_targets: int = 2
    targets_used: int = 0
    can_export_mp4: bool = False
    billing_enabled: bool = False
    billing_mode: str = "hidden"
    free_trial_enforced: bool = True
    free_checkin_enabled: bool = False
    can_renew_free: bool = False
    free_checkin_days: int = 7
    free_checkin_window_days: int = 3
    next_free_checkin_at: UtcDatetime | None = None
    is_suspended: bool = False
    suspended_reason: str | None = None
    privacy_consent_at: UtcDatetime | None = None
    privacy_policy_version: str | None = None
    current_privacy_policy_version: str = "2026-12-12"
    requires_privacy_consent: bool = False


class FreeCheckinRenewOut(BaseModel):
    ok: bool = True
    renewed_days: int
    resumed_targets: int = 0
    plan_expires_at: UtcDatetime
    profile: UserProfileOut


class PrivacyConsentIn(BaseModel):
    accepted: bool
    policy_version: str | None = Field(default=None, max_length=64)
    purposes: list[str] | None = Field(default=None, max_length=12)


class SelfProfileUpdateIn(BaseModel):
    name: str | None = Field(default=None, max_length=120)


class SelfDeleteAccountIn(BaseModel):
    confirm: bool = False
    withdraw_consent: bool = True


class UserDataExportOut(BaseModel):
    exported_at: UtcDatetime
    data_controller: str = "StreamKeeper"
    data_classification: str = "basic_personal_data_only"
    profile: dict[str, Any]
    watched_channels: list[dict[str, Any]]
    recordings: list[dict[str, Any]]
    consent_history: list[dict[str, Any]]


def _build_user_profile_out(
    user: User,
    *,
    auth_type: str,
    targets_used: int,
) -> UserProfileOut:
    settings = get_settings()
    entitlements = resolve_user_entitlements(user, settings)
    caller_is_admin = is_admin_user(user)
    billing_enabled = is_billing_enabled_for_user(user, settings)
    effective_billing_mode = (
        settings.normalized_billing_mode
        if caller_is_admin
        else ("enabled" if billing_enabled else "hidden")
    )
    current_policy_version = settings.privacy_policy_version
    consent_at = as_utc(getattr(user, "privacy_consent_at", None))
    consent_version = (getattr(user, "privacy_policy_version", None) or "").strip() or None
    requires_consent = (
        not caller_is_admin
        and (consent_at is None or consent_version != current_policy_version)
    )
    return UserProfileOut(
        id=str(user.id),
        email=user.email,
        name=user.name,
        picture=user.picture,
        role=user.role,
        is_admin=caller_is_admin,
        is_env_admin=is_configured_super_admin(user) if caller_is_admin else False,
        auth_subject=user.auth_subject if caller_is_admin else None,
        auth_type=auth_type,
        plan_tier=entitlements.plan_tier,
        configured_plan_tier=entitlements.configured_plan_tier,
        is_plan_expired=entitlements.is_plan_expired,
        is_trial=entitlements.is_trial,
        is_unlimited=entitlements.is_unlimited,
        can_record=entitlements.can_record,
        trial_days_remaining=entitlements.trial_days_remaining,
        plan_expires_at=entitlements.plan_expires_at,
        max_targets=entitlements.max_targets,
        targets_used=targets_used,
        can_export_mp4=entitlements.can_export_mp4,
        billing_enabled=billing_enabled,
        billing_mode=effective_billing_mode,
        free_trial_enforced=bool(getattr(settings, "free_trial_enforced", True)),
        free_checkin_enabled=entitlements.free_checkin_enabled,
        can_renew_free=entitlements.can_renew_free,
        free_checkin_days=entitlements.free_checkin_days,
        free_checkin_window_days=entitlements.free_checkin_window_days,
        next_free_checkin_at=entitlements.next_free_checkin_at,
        is_suspended=bool(getattr(user, "is_suspended", False)) and not is_configured_super_admin(user),
        suspended_reason=getattr(user, "suspended_reason", None),
        privacy_consent_at=consent_at,
        privacy_policy_version=consent_version,
        current_privacy_policy_version=current_policy_version,
        requires_privacy_consent=requires_consent,
    )


async def erase_user_personal_data(
    db: AsyncSession,
    target_user: User,
    *,
    action: str,
    consent_withdrawn: bool = True,
) -> dict[str, int]:
    """Permanently delete a user's account, personal data, owned links, and scrub PII from logs.

    Satisfies Vietnam Personal Data Protection Law (Law 91/2025/QH15 Art. 10 & Decree 356/2025/ND-CP Art. 5)
    for immediate self-service erasure and automated expired-trial data minimization.
    """
    uid = target_user.id
    watched_target_ids = list(
        (await db.execute(select(UserTarget.target_id).where(UserTarget.user_id == uid)))
        .scalars()
        .all()
    )
    linked_rec_ids = list(
        (await db.execute(select(UserRecording.recording_file_id).where(UserRecording.user_id == uid)))
        .scalars()
        .all()
    )

    await db.execute(delete(UserTarget).where(UserTarget.user_id == uid))
    await db.execute(delete(UserRecording).where(UserRecording.user_id == uid))
    await db.execute(delete(UserRecordingWindow).where(UserRecordingWindow.user_id == uid))
    await db.execute(delete(Webhook).where(Webhook.user_id == uid))
    await db.execute(delete(OrganizationMember).where(OrganizationMember.user_id == uid))
    await db.execute(delete(PaymentOrder).where(PaymentOrder.user_id == uid))
    await db.execute(
        update(RecordingFile).where(RecordingFile.owner_user_id == uid).values(owner_user_id=None)
    )
    # Scrub personal data (email/IP/metadata) from user's historical audit trail.
    await db.execute(
        update(AuditLog)
        .where(AuditLog.user_id == uid)
        .values(
            user_id=None,
            ip_address=None,
            payload_json={"redacted": "user_erased"},
        )
    )
    await db.flush()

    for tid in watched_target_ids:
        tgt = await db.get(Target, tid)
        if tgt is not None:
            await detach_target(db, tgt)

    orphaned_recordings_queued = 0
    if linked_rec_ids:
        still_held = exists(
            select(literal(1))
            .select_from(UserRecording)
            .where(UserRecording.recording_file_id == RecordingFile.id)
        )
        res_orphan = await db.execute(
            update(RecordingFile)
            .where(
                RecordingFile.id.in_(linked_rec_ids),
                RecordingFile.state != "deleted",
                ~still_held,
            )
            .values(state="deleting", delete_progress_done=0, delete_error=None)
        )
        orphaned_recordings_queued = int(res_orphan.rowcount or 0)

    await record_identity_revocation(
        db,
        auth_subject=target_user.auth_subject,
        email=target_user.email,
        reason=action,
    )
    await db.delete(target_user)
    # Record a zero-PII compliance receipt proving erasure occurred without retaining personal data.
    anon_digest = hashlib.sha256(str(uid).encode("utf-8")).hexdigest()[:16]
    db.add(
        AuditLog(
            user_id=None,
            action=action,
            resource_type="user_erasure",
            resource_id=anon_digest,
            ip_address=None,
            payload_json={
                "consent_withdrawn": bool(consent_withdrawn),
                "targets_detached": len(watched_target_ids),
                "recordings_unlinked": len(linked_rec_ids),
                "orphaned_recordings_queued": orphaned_recordings_queued,
            },
        )
    )
    return {
        "targets_detached": len(watched_target_ids),
        "recordings_unlinked": len(linked_rec_ids),
        "orphaned_recordings_queued": orphaned_recordings_queued,
    }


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
    user: User = Depends(get_current_user_allow_suspended),
    db: AsyncSession = Depends(get_session),
) -> UserProfileOut:
    auth_type = getattr(request.state, "auth_type", "api_key")
    targets_used = int(
        (
            await db.execute(
                select(func.count()).select_from(UserTarget).where(UserTarget.user_id == user.id)
            )
        ).scalar_one()
        or 0
    )
    return _build_user_profile_out(user, auth_type=auth_type, targets_used=targets_used)


@router.post("/me/renew-free", response_model=FreeCheckinRenewOut)
async def renew_my_free_access(
    request: Request,
    user: User = Depends(get_current_user_allow_suspended),
    db: AsyncSession = Depends(get_session),
) -> FreeCheckinRenewOut:
    """Self-serve ad-supported free check-in renewal (+7 days, no stacking)."""
    if bool(getattr(user, "is_suspended", False)) and not is_configured_super_admin(user):
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Account is suspended and cannot be renewed.",
        )

    db_user = await db.get(User, user.id)
    if db_user is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="User not found.")

    settings = get_settings()
    ent = resolve_user_entitlements(db_user, settings)
    if is_admin_user(db_user) or ent.is_unlimited:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Unlimited accounts do not require free renewal.",
        )
    if not ent.free_checkin_enabled:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Self-serve free renewal is not available for this account.",
        )
    if not ent.can_renew_free:
        next_at = ent.next_free_checkin_at.isoformat() if ent.next_free_checkin_at else None
        detail = (
            f"Your free access is still active. Renewal opens within the final "
            f"{ent.free_checkin_window_days} days before expiry"
            + (f" ({next_at})." if next_at else ".")
        )
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail=detail)

    now = utc_now()
    was_expired = ent.is_plan_expired or not ent.can_record
    previous_exp = as_utc(db_user.plan_expires_at)
    new_exp = now + timedelta(days=ent.free_checkin_days)

    db_user.plan_tier = PLAN_FREE
    db_user.plan_expires_at = new_exp
    await db.flush()

    updated_ent = resolve_user_entitlements(db_user, settings)
    resumed_targets = (
        await resume_user_paused_targets(db, db_user, updated_ent.max_targets)
        if was_expired
        else 0
    )

    await record_audit_log(
        session=db,
        user_id=db_user.id,
        action="subscription.free_checkin_renewed",
        resource_type="user",
        resource_id=str(db_user.id),
        ip_address=extract_client_ip(request),
        payload_json={
            "previous_expires_at": previous_exp.isoformat() if previous_exp else None,
            "new_expires_at": new_exp.isoformat(),
            "renewed_days": ent.free_checkin_days,
            "was_expired": was_expired,
            "resumed_targets": resumed_targets,
        },
    )
    await db.commit()
    await db.refresh(db_user)
    invalidate_api_key_cache(db_user.id)

    targets_used = int(
        (
            await db.execute(
                select(func.count()).select_from(UserTarget).where(UserTarget.user_id == db_user.id)
            )
        ).scalar_one()
        or 0
    )
    auth_type = getattr(request.state, "auth_type", "api_key")
    profile = _build_user_profile_out(db_user, auth_type=auth_type, targets_used=targets_used)
    return FreeCheckinRenewOut(
        ok=True,
        renewed_days=ent.free_checkin_days,
        resumed_targets=resumed_targets,
        plan_expires_at=new_exp,
        profile=profile,
    )


@router.post("/me/consent", response_model=UserProfileOut)
async def record_my_privacy_consent(
    payload: PrivacyConsentIn,
    request: Request,
    user: User = Depends(get_current_user_allow_suspended),
    db: AsyncSession = Depends(get_session),
) -> UserProfileOut:
    """Record verifiable, explicit opt-in consent for basic personal data processing (Law 91/2025/QH15 Art. 9)."""
    if not payload.accepted:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Explicit opt-in consent is required.",
        )
    db_user = await db.get(User, user.id)
    if db_user is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="User not found.")

    settings = get_settings()
    policy_version = settings.privacy_policy_version
    now = utc_now()
    purposes = [
        str(p).strip()[:64]
        for p in (payload.purposes or ["account_authentication", "service_operation"])
        if str(p).strip()
    ] or ["account_authentication", "service_operation"]

    db_user.privacy_consent_at = now
    db_user.privacy_policy_version = policy_version
    await record_audit_log(
        session=db,
        user_id=db_user.id,
        action="user.privacy_consent_recorded",
        resource_type="user",
        resource_id=str(db_user.id),
        ip_address=extract_client_ip(request),
        payload_json={
            "policy_version": policy_version,
            "requested_version": (payload.policy_version or "").strip()[:64] or None,
            "purposes": purposes,
            "method": "explicit_checkbox",
        },
    )
    await db.commit()
    await db.refresh(db_user)
    invalidate_api_key_cache(db_user.id)

    targets_used = int(
        (
            await db.execute(
                select(func.count()).select_from(UserTarget).where(UserTarget.user_id == db_user.id)
            )
        ).scalar_one()
        or 0
    )
    auth_type = getattr(request.state, "auth_type", "api_key")
    return _build_user_profile_out(db_user, auth_type=auth_type, targets_used=targets_used)


@router.patch("/me", response_model=UserProfileOut)
async def update_my_profile(
    payload: SelfProfileUpdateIn,
    request: Request,
    user: User = Depends(get_current_user_allow_suspended),
    db: AsyncSession = Depends(get_session),
) -> UserProfileOut:
    """Right to rectification: allow the user to update their own display name."""
    db_user = await db.get(User, user.id)
    if db_user is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="User not found.")

    if "name" in payload.model_fields_set:
        clean_name = (payload.name or "").strip()
        db_user.name = clean_name[:120] if clean_name else None
        await db.commit()
        await db.refresh(db_user)
        invalidate_api_key_cache(db_user.id)

    targets_used = int(
        (
            await db.execute(
                select(func.count()).select_from(UserTarget).where(UserTarget.user_id == db_user.id)
            )
        ).scalar_one()
        or 0
    )
    auth_type = getattr(request.state, "auth_type", "api_key")
    return _build_user_profile_out(db_user, auth_type=auth_type, targets_used=targets_used)


@router.get("/me/data-export", response_model=UserDataExportOut)
async def export_my_personal_data(
    user: User = Depends(get_current_user_allow_suspended),
    db: AsyncSession = Depends(get_session),
) -> UserDataExportOut:
    """Right to access & portability: export all personal data held for the authenticated user."""
    db_user = await db.get(User, user.id)
    if db_user is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="User not found.")

    settings = get_settings()
    ent = resolve_user_entitlements(db_user, settings)

    target_rows = (
        await db.execute(
            select(UserTarget, Target, Platform)
            .join(Target, Target.id == UserTarget.target_id)
            .join(Platform, Platform.id == Target.platform_id)
            .where(UserTarget.user_id == db_user.id)
            .order_by(UserTarget.added_at.desc())
        )
    ).all()
    watched_channels = [
        {
            "platform": plat.code,
            "username": tgt.external_username,
            "display_name": tgt.display_name,
            "status": ut.status,
            "added_at": as_utc(ut.added_at).isoformat() if ut.added_at else None,
        }
        for ut, tgt, plat in target_rows
    ]

    rec_rows = (
        await db.execute(
            select(UserRecording, RecordingFile)
            .join(RecordingFile, RecordingFile.id == UserRecording.recording_file_id)
            .where(UserRecording.user_id == db_user.id, RecordingFile.state != "deleted")
            .order_by(UserRecording.created_at.desc())
            .limit(500)
        )
    ).all()
    recordings_list = [
        {
            "recording_id": str(rf.id),
            "format": rf.format,
            "duration_seconds": rf.duration_seconds,
            "file_size_bytes": rf.file_size_bytes,
            "state": rf.state,
            "created_at": as_utc(rf.created_at).isoformat() if rf.created_at else None,
        }
        for _ur, rf in rec_rows
    ]

    consent_logs = (
        await db.execute(
            select(AuditLog)
            .where(
                AuditLog.user_id == db_user.id,
                AuditLog.action == "user.privacy_consent_recorded",
            )
            .order_by(AuditLog.created_at.desc())
            .limit(20)
        )
    ).scalars().all()
    consent_history = [
        {
            "recorded_at": as_utc(entry.created_at).isoformat() if entry.created_at else None,
            "policy_version": (entry.payload_json or {}).get("policy_version"),
            "purposes": (entry.payload_json or {}).get("purposes", []),
            "method": (entry.payload_json or {}).get("method"),
        }
        for entry in consent_logs
    ]

    return UserDataExportOut(
        exported_at=utc_now(),
        profile={
            "id": str(db_user.id),
            "email": db_user.email,
            "name": db_user.name,
            "picture": db_user.picture,
            "role": db_user.role,
            "plan_tier": ent.plan_tier,
            "is_trial": ent.is_trial,
            "plan_expires_at": as_utc(db_user.plan_expires_at).isoformat() if db_user.plan_expires_at else None,
            "privacy_consent_at": (
                as_utc(db_user.privacy_consent_at).isoformat() if db_user.privacy_consent_at else None
            ),
            "privacy_policy_version": db_user.privacy_policy_version,
            "created_at": as_utc(db_user.created_at).isoformat() if db_user.created_at else None,
        },
        watched_channels=watched_channels,
        recordings=recordings_list,
        consent_history=consent_history,
    )


@router.delete("/me", response_model=dict[str, Any])
async def delete_my_account(
    payload: SelfDeleteAccountIn,
    user: User = Depends(get_current_user_allow_suspended),
    db: AsyncSession = Depends(get_session),
) -> dict[str, Any]:
    """Right to withdraw consent & immediate self-service account/personal data erasure."""
    if not payload.confirm:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Explicit confirmation is required to permanently delete your account.",
        )
    db_user = await db.get(User, user.id)
    if db_user is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="User not found.")
    if is_configured_super_admin(db_user):
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Super-admin accounts configured in ADMIN_EMAILS cannot self-delete.",
        )
    if db_user.role == "owner":
        owner_count = int(
            (await db.execute(select(func.count(User.id)).where(User.role == "owner"))).scalar()
            or 0
        )
        if owner_count <= 1:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail="Cannot delete the sole owner account.",
            )

    uid = db_user.id
    user_auth_subject = db_user.auth_subject
    user_email = db_user.email
    summary = await erase_user_personal_data(
        db,
        db_user,
        action="user.self_deleted_erasure",
        consent_withdrawn=payload.withdraw_consent,
    )
    await db.commit()
    invalidate_api_key_cache(uid, auth_subject=user_auth_subject, email=user_email)
    log.info("user.self_deleted_erasure", **summary)
    return {
        "ok": True,
        "deleted": True,
        **summary,
    }


_TG_CHAT_ID_RE = re.compile(r"^(?:-?\d{3,20}|@[A-Za-z0-9_]{4,64})$")
_TG_BOT_TOKEN_RE = re.compile(r"^\d{3,20}:[A-Za-z0-9_-]{6,128}$")


class UserStorageUpdateIn(BaseModel):
    telegram_chat_id: str | None = None
    telegram_bot_token: str | None = None

    @field_validator("telegram_chat_id")
    @classmethod
    def _validate_chat_id(cls, v: str | None) -> str | None:
        if v is None:
            return None
        clean = v.strip()
        if not clean:
            return ""
        if not _TG_CHAT_ID_RE.fullmatch(clean):
            raise ValueError("Invalid storage channel ID format")
        return clean

    @field_validator("telegram_bot_token")
    @classmethod
    def _validate_bot_token(cls, v: str | None) -> str | None:
        if v is None:
            return None
        clean = v.strip()
        if not clean:
            return ""
        if not _TG_BOT_TOKEN_RE.fullmatch(clean):
            raise ValueError("Invalid storage bot token format")
        return clean


TestStorageIn = UserStorageUpdateIn


@router.get("/me/storage", response_model=UserStorageSettingsOut)
async def get_storage_settings(
    user: User = Depends(require_role(["admin", "owner"])),
) -> UserStorageSettingsOut:
    return _build_storage_settings_out(user)


@router.put("/me/storage", response_model=UserStorageSettingsOut)
@router.patch("/me/storage", response_model=UserStorageSettingsOut)
@router.post("/me/storage", response_model=UserStorageSettingsOut)
async def update_storage_settings(
    payload: UserStorageUpdateIn,
    user: User = Depends(require_role(["admin", "owner"])),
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
        db_user.telegram_bot_token = encrypt_db_secret(token_clean) if token_clean else None

    await db.commit()
    await db.refresh(db_user)
    invalidate_api_key_cache(user.id)
    return _build_storage_settings_out(db_user)


@router.post("/me/storage/test", response_model=dict[str, Any])
async def test_storage_connection(
    payload: TestStorageIn | None = None,
    user: User = Depends(require_role(["admin", "owner"])),
) -> dict[str, Any]:
    ensure_writer(user)
    chat_id = payload.telegram_chat_id if payload and payload.telegram_chat_id else user.telegram_chat_id
    if payload and payload.telegram_bot_token:
        bot_token: str | None = payload.telegram_bot_token
    else:
        try:
            bot_token = decrypt_db_secret(user.telegram_bot_token)
        except ValueError:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail="Token bot đã lưu không thể giải mã (có thể SECRET_KEY đã thay đổi). Vui lòng nhập lại bot token.",
            )

    if not chat_id or not str(chat_id).strip():
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Vui lòng nhập Storage Channel ID để kiểm tra.",
        )

    res = await verify_channel_access(chat_id=str(chat_id).strip(), bot_token=bot_token)
    if not res.get("ok"):
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=f"Kiểm tra kết nối thất bại: {res.get('error', 'Không thể kết nối kênh lưu trữ')}",
        )
    return res


class UserS3StorageOut(BaseModel):
    configured: bool
    endpoint_url: str | None = None
    region: str | None = None
    bucket: str | None = None
    prefix: str = ""
    access_key_id_masked: str | None = None
    has_secret_key: bool = False


class UserS3StorageUpdateIn(BaseModel):
    endpoint_url: str | None = None
    region: str | None = None
    bucket: str | None = None
    access_key_id: str | None = None
    secret_access_key: str | None = None
    prefix: str | None = None
    clear: bool = False


def _build_s3_storage_out(u: User) -> UserS3StorageOut:
    raw_ak = getattr(u, "s3_access_key_id", None)
    raw_sk = getattr(u, "s3_secret_access_key", None)
    masked_ak: str | None = None
    if raw_ak:
        try:
            masked_ak = mask_access_key_id(decrypt_db_secret(raw_ak))
        except ValueError:
            masked_ak = "********"
    endpoint = (getattr(u, "s3_endpoint_url", None) or "").strip() or None
    bucket = (getattr(u, "s3_bucket", None) or "").strip() or None
    has_secret = bool(raw_sk and str(raw_sk).strip())
    configured = bool(endpoint and bucket and masked_ak and has_secret)
    return UserS3StorageOut(
        configured=configured,
        endpoint_url=endpoint,
        region=(getattr(u, "s3_region", None) or "").strip() or None,
        bucket=bucket,
        prefix=(getattr(u, "s3_prefix", None) or "").strip(),
        access_key_id_masked=masked_ak,
        has_secret_key=has_secret,
    )


@router.get("/me/storage/s3", response_model=UserS3StorageOut)
async def get_s3_storage_settings(
    user: User = Depends(require_role(["admin", "owner"])),
    db: AsyncSession = Depends(get_session),
) -> UserS3StorageOut:
    db_user = await db.get(User, user.id)
    if db_user is None:
        raise HTTPException(status_code=404, detail="Người dùng không tồn tại.")
    return _build_s3_storage_out(db_user)


@router.put("/me/storage/s3", response_model=UserS3StorageOut)
async def update_s3_storage_settings(
    payload: UserS3StorageUpdateIn,
    user: User = Depends(require_role(["admin", "owner"])),
    db: AsyncSession = Depends(get_session),
) -> UserS3StorageOut:
    ensure_writer(user)
    db_user = await db.get(User, user.id)
    if db_user is None:
        raise HTTPException(status_code=404, detail="Người dùng không tồn tại.")

    endpoint_in = (payload.endpoint_url or "").strip()
    bucket_in = (payload.bucket or "").strip()
    if payload.clear or (not endpoint_in and not bucket_in):
        db_user.s3_endpoint_url = None
        db_user.s3_region = None
        db_user.s3_bucket = None
        db_user.s3_access_key_id = None
        db_user.s3_secret_access_key = None
        db_user.s3_prefix = None
        await db.commit()
        await db.refresh(db_user)
        invalidate_api_key_cache(user.id)
        return _build_s3_storage_out(db_user)

    try:
        clean_endpoint = validate_s3_endpoint_url(endpoint_in)
        clean_bucket = validate_s3_bucket(bucket_in)
        clean_region = validate_s3_region(payload.region, clean_endpoint)
        clean_prefix = normalize_s3_prefix(payload.prefix)
    except ValueError as exc:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(exc)) from exc

    ak_in = (payload.access_key_id or "").strip()
    sk_in = (payload.secret_access_key or "").strip()
    if ak_in:
        db_user.s3_access_key_id = encrypt_db_secret(ak_in)
    elif not db_user.s3_access_key_id:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Access Key ID is required for S3-compatible storage.",
        )

    if sk_in:
        db_user.s3_secret_access_key = encrypt_db_secret(sk_in)
    elif not db_user.s3_secret_access_key:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Secret Access Key is required for S3-compatible storage.",
        )

    db_user.s3_endpoint_url = clean_endpoint
    db_user.s3_bucket = clean_bucket
    db_user.s3_region = clean_region
    db_user.s3_prefix = clean_prefix

    await db.commit()
    await db.refresh(db_user)
    invalidate_api_key_cache(user.id)
    return _build_s3_storage_out(db_user)


@router.post("/me/storage/s3/test", response_model=dict[str, Any])
async def test_s3_storage_connection_endpoint(
    payload: UserS3StorageUpdateIn | None = None,
    user: User = Depends(require_role(["admin", "owner"])),
    db: AsyncSession = Depends(get_session),
) -> dict[str, Any]:
    ensure_writer(user)
    db_user = await db.get(User, user.id)
    if db_user is None:
        raise HTTPException(status_code=404, detail="Người dùng không tồn tại.")

    try:
        if payload and (payload.endpoint_url or payload.bucket):
            endpoint = validate_s3_endpoint_url(
                (payload.endpoint_url or db_user.s3_endpoint_url or "").strip()
            )
            bucket = validate_s3_bucket((payload.bucket or db_user.s3_bucket or "").strip())
            region = validate_s3_region(payload.region or db_user.s3_region, endpoint)
            prefix = normalize_s3_prefix(
                payload.prefix if payload.prefix is not None else db_user.s3_prefix
            )
            ak = (payload.access_key_id or "").strip() or (
                decrypt_db_secret(db_user.s3_access_key_id) or ""
            ).strip()
            sk = (payload.secret_access_key or "").strip() or (
                decrypt_db_secret(db_user.s3_secret_access_key) or ""
            ).strip()
            if not ak or not sk:
                raise ValueError("Access Key ID and Secret Access Key are required.")
            cfg: UserS3Config | None = UserS3Config(
                endpoint_url=endpoint,
                region=region,
                bucket=bucket,
                access_key_id=ak,
                secret_access_key=sk,
                prefix=prefix,
            )
        else:
            cfg = resolve_user_s3_config(db_user, validate_ssrf=True)
    except ValueError as exc:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(exc)) from exc

    if cfg is None:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="S3-compatible storage is not configured yet.",
        )

    await db.commit()  # release pool slot before S3 network IO
    res = await test_user_s3_connection(cfg)
    if not res.get("ok"):
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=f"S3 connection test failed: {res.get('error', 'unknown error')}",
        )
    return res


@router.post("/me/storage/auto-create", response_model=dict[str, Any])
async def auto_create_channel(
    user: User = Depends(require_role(["admin", "owner"])),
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
        return "oidc"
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
    is_suspended: bool = False
    suspended_reason: str | None = None
    auth_subject: str | None = None
    is_linked_oidc: bool = False
    has_api_key: bool = False
    auth_provider: str = "pending"
    telegram_chat_id: str | None = None
    storage_channel_id: str | None = None
    created_at: UtcDatetime
    targets_count: int = 0
    recordings_count: int = 0
    paid_orders_count: int = 0
    refunded_orders_count: int = 0
    risk_flags: list[str] = Field(default_factory=list)
    plan_tier: str = PLAN_FREE
    configured_plan_tier: str = PLAN_FREE
    is_plan_expired: bool = False
    is_trial: bool = False
    is_unlimited: bool = False
    can_record: bool = True
    trial_days_remaining: int | None = None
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
    storage_channel_id: str | None = None
    plan_tier: str | None = None
    max_targets_override: int | None = None
    plan_expires_at: UtcDatetime | None = None


class UserUpdateIn(BaseModel):
    name: str | None = None
    role: str | None = None
    telegram_chat_id: str | None = None
    storage_channel_id: str | None = None
    plan_tier: str | None = None
    max_targets_override: int | None = None
    plan_expires_at: UtcDatetime | None = None
    is_suspended: bool | None = None
    suspended_reason: str | None = None


class UserWorkspaceInspectOut(BaseModel):
    """Read-only workspace summary for Admin support & compliance inspection."""

    user: UserAdminOut
    live_targets_count: int = 0
    active_targets_count: int = 0
    paused_targets_count: int = 0
    total_recording_bytes: int = 0
    total_recording_seconds: int = 0


class UserMergeIn(BaseModel):
    target_user_id: str


class UserMergeOut(BaseModel):
    ok: bool = True
    message: str
    deleted_user_id: str
    deleted_email: str
    target_user: UserAdminOut
    moved_targets: int = 0
    deduped_targets: int = 0
    moved_user_recordings: int = 0
    moved_webhooks: int = 0
    moved_orders: int = 0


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
    has_user_rec = (
        select(literal(1))
        .select_from(UserRecording)
        .where(UserRecording.recording_file_id == RecordingFile.id)
        .correlate(RecordingFile)
        .exists()
    )
    recs_sub = (
        select(func.count(distinct(RecordingFile.id)))
        .select_from(RecordingFile)
        .join(RecordingSession, RecordingSession.id == RecordingFile.session_id)
        .join(UserTarget, UserTarget.target_id == RecordingSession.target_id)
        .outerjoin(
            UserRecording,
            (UserRecording.recording_file_id == RecordingFile.id)
            & (UserRecording.user_id == user_ref),
        )
        .where(
            UserTarget.user_id == user_ref,
            RecordingFile.state != "deleted",
            or_(RecordingFile.file_size_bytes.is_(None), RecordingFile.file_size_bytes > 0),
            or_(UserRecording.user_id.isnot(None), ~has_user_rec),
        )
        .scalar_subquery()
    )
    return targets_sub, recs_sub


async def _load_user_counts(
    db: AsyncSession,
    user_ids: list[uuid.UUID],
) -> tuple[dict[uuid.UUID, int], dict[uuid.UUID, int]]:
    """Batch-load (targets_count, recordings_count) for a page of users in 2 GROUP BY queries."""
    if not user_ids:
        return {}, {}
    target_rows = (
        await db.execute(
            select(UserTarget.user_id, func.count(UserTarget.target_id))
            .where(UserTarget.user_id.in_(user_ids))
            .group_by(UserTarget.user_id)
        )
    ).all()
    targets_map = {uid: int(cnt or 0) for uid, cnt in target_rows}

    has_user_rec = (
        select(literal(1))
        .select_from(UserRecording)
        .where(UserRecording.recording_file_id == RecordingFile.id)
        .correlate(RecordingFile)
        .exists()
    )
    rec_rows = (
        await db.execute(
            select(UserTarget.user_id, func.count(distinct(RecordingFile.id)))
            .select_from(UserTarget)
            .join(RecordingSession, RecordingSession.target_id == UserTarget.target_id)
            .join(RecordingFile, RecordingFile.session_id == RecordingSession.id)
            .outerjoin(
                UserRecording,
                (UserRecording.recording_file_id == RecordingFile.id)
                & (UserRecording.user_id == UserTarget.user_id),
            )
            .where(
                UserTarget.user_id.in_(user_ids),
                RecordingFile.state != "deleted",
                or_(RecordingFile.file_size_bytes.is_(None), RecordingFile.file_size_bytes > 0),
                or_(UserRecording.user_id.isnot(None), ~has_user_rec),
            )
            .group_by(UserTarget.user_id)
        )
    ).all()
    recs_map = {uid: int(cnt or 0) for uid, cnt in rec_rows}
    return targets_map, recs_map


async def _load_user_order_stats(
    db: AsyncSession,
    user_ids: list[uuid.UUID],
) -> dict[uuid.UUID, tuple[int, int, int]]:
    """Return {user_id: (paid_count, refunded_count, abandoned_24h_count)} in 1 query."""
    if not user_ids:
        return {}
    now = utc_now()
    cutoff_24h = now - timedelta(hours=24)
    abandoned = or_(
        (PaymentOrder.status.in_(("cancelled", "expired")) & (PaymentOrder.created_at >= cutoff_24h)),
        (
            (PaymentOrder.status == "pending")
            & PaymentOrder.expires_at.is_not(None)
            & (PaymentOrder.expires_at <= now)
            & (PaymentOrder.created_at >= cutoff_24h)
        ),
    )
    rows = (
        await db.execute(
            select(
                PaymentOrder.user_id,
                func.sum(case((PaymentOrder.status == "paid", 1), else_=0)),
                func.sum(case((PaymentOrder.status == "refunded", 1), else_=0)),
                func.sum(case((abandoned, 1), else_=0)),
            )
            .where(
                PaymentOrder.user_id.in_(user_ids),
                or_(
                    PaymentOrder.status.in_(("paid", "refunded")),
                    abandoned,
                ),
            )
            .group_by(PaymentOrder.user_id)
        )
    ).all()
    return {
        uid: (int(paid or 0), int(refunded or 0), int(abandoned_count or 0))
        for uid, paid, refunded, abandoned_count in rows
    } | {uid: (0, 0, 0) for uid in user_ids if uid not in {row[0] for row in rows}}


def _to_user_admin_out(
    u: User,
    targets_count: int = 0,
    recordings_count: int = 0,
    *,
    paid_orders_count: int = 0,
    refunded_orders_count: int = 0,
    abandoned_24h_count: int = 0,
) -> UserAdminOut:
    entitlements = resolve_user_entitlements(u)
    is_susp = bool(getattr(u, "is_suspended", False)) and not is_configured_super_admin(u)
    risk_flags: list[str] = []
    if is_susp:
        risk_flags.append("suspended")
    if refunded_orders_count >= 2:
        risk_flags.append("multiple_refunds")
    if abandoned_24h_count >= 4:
        risk_flags.append("checkout_spam")
    return UserAdminOut(
        id=str(u.id),
        email=u.email,
        name=u.name,
        picture=u.picture,
        role=u.role,
        is_admin=is_admin_user(u),
        is_env_admin=is_configured_super_admin(u),
        is_suspended=is_susp,
        suspended_reason=getattr(u, "suspended_reason", None),
        auth_subject=u.auth_subject,
        is_linked_oidc=bool(u.auth_subject),
        has_api_key=bool(u.api_key_hash),
        auth_provider=_resolve_auth_provider(u),
        telegram_chat_id=u.telegram_chat_id,
        storage_channel_id=u.telegram_chat_id,
        created_at=u.created_at,
        targets_count=int(targets_count or 0),
        recordings_count=int(recordings_count or 0),
        paid_orders_count=int(paid_orders_count or 0),
        refunded_orders_count=int(refunded_orders_count or 0),
        risk_flags=risk_flags,
        plan_tier=entitlements.plan_tier,
        configured_plan_tier=entitlements.configured_plan_tier,
        is_plan_expired=entitlements.is_plan_expired,
        is_trial=entitlements.is_trial,
        is_unlimited=entitlements.is_unlimited,
        can_record=entitlements.can_record,
        trial_days_remaining=entitlements.trial_days_remaining,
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
        elif clean_plan == PLAN_EXPIRED:
            base_filter.append(
                and_(
                    ~is_admin_expr,
                    or_(User.plan_tier.is_(None), User.plan_tier != PLAN_UNLIMITED),
                    User.plan_expires_at.is_not(None),
                    User.plan_expires_at <= utc_now(),
                )
            )
        else:
            base_filter.append(User.plan_tier == clean_plan)

    count_stmt = select(func.count(User.id))
    if base_filter:
        count_stmt = count_stmt.where(*base_filter)
    total = (await db.execute(count_stmt)).scalar() or 0

    query = (
        select(User)
        .order_by(User.created_at.desc())
        .offset((page - 1) * page_size)
        .limit(page_size)
    )
    if base_filter:
        query = query.where(*base_filter)

    users_page = list((await db.execute(query)).scalars().all())
    page_ids = [u.id for u in users_page]
    targets_map, recs_map = await _load_user_counts(db, page_ids)
    order_stats = await _load_user_order_stats(db, page_ids)
    items = [
        _to_user_admin_out(
            u,
            targets_map.get(u.id, 0),
            recs_map.get(u.id, 0),
            paid_orders_count=order_stats.get(u.id, (0, 0, 0))[0],
            refunded_orders_count=order_stats.get(u.id, (0, 0, 0))[1],
            abandoned_24h_count=order_stats.get(u.id, (0, 0, 0))[2],
        )
        for u in users_page
    ]
    return UserListResponse(items=items, total=total, page=page, page_size=page_size)


@router.post("", response_model=UserAdminOut, status_code=status.HTTP_201_CREATED)
async def create_user(
    payload: UserCreateIn,
    current_user: User = Depends(require_role(["admin", "owner"])),
    db: AsyncSession = Depends(get_session),
) -> UserAdminOut:
    """Tạo mới một người dùng (hỗ trợ đăng nhập Google OIDC / API key)."""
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
    if (
        clean_role in ("admin", "owner")
        or clean_email in get_settings().admin_emails_set
    ) and not is_owner_privileged(current_user):
        # Regular admins must not mint peer admins (persistence) or accounts
        # that ADMIN_EMAILS would silently promote to owner.
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Chỉ owner mới có quyền tạo tài khoản admin/owner.",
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

    raw_storage_chan = (
        payload.storage_channel_id
        if payload.storage_channel_id is not None
        else payload.telegram_chat_id
    )
    resolved_expires_at = payload.plan_expires_at
    if (
        resolved_plan == PLAN_FREE
        and clean_role not in ("owner", "admin")
        and resolved_expires_at is None
        and "plan_expires_at" not in payload.model_fields_set
        and bool(getattr(get_settings(), "free_trial_enforced", True))
    ):
        resolved_expires_at = default_trial_expires_at()

    new_user = User(
        email=clean_email,
        name=payload.name.strip() if payload.name and payload.name.strip() else None,
        role=clean_role,
        plan_tier=resolved_plan,
        max_targets_override=clean_override,
        plan_expires_at=resolved_expires_at,
        telegram_chat_id=raw_storage_chan.strip() if raw_storage_chan and raw_storage_chan.strip() else None,
        api_key_hash=None,
    )
    db.add(new_user)
    await db.commit()
    await db.refresh(new_user)

    log.info("admin.user_created", user_id=str(new_user.id), email=new_user.email, role=new_user.role, creator=current_user.email)
    return _to_user_admin_out(new_user)


@router.get("/{user_id}/workspace", response_model=UserWorkspaceInspectOut)
async def inspect_user_workspace(
    user_id: str,
    request: Request,
    current_user: User = Depends(require_role(["admin", "owner"])),
    db: AsyncSession = Depends(get_session),
) -> UserWorkspaceInspectOut:
    """Xem tổng quan không gian (kênh, bản ghi, dung lượng) của một người dùng ở chế độ chỉ đọc + ghi AuditLog."""
    uid = _parse_user_uuid(user_id)
    targets_sub, recs_sub = _user_counts_subqueries(uid)
    row = (
        await db.execute(
            select(User, targets_sub.label("targets_count"), recs_sub.label("recordings_count")).where(
                User.id == uid
            )
        )
    ).first()
    if not row:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Người dùng không tồn tại.")
    target_user: User = row[0]
    if (
        (target_user.role in ("admin", "owner") or is_configured_super_admin(target_user))
        and target_user.id != current_user.id
        and not is_owner_privileged(current_user)
    ):
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Chỉ owner mới có quyền xem không gian của tài khoản admin/owner khác.",
        )

    target_rows = (
        await db.execute(
            select(UserTarget.status, Target.is_live)
            .join(Target, Target.id == UserTarget.target_id)
            .where(UserTarget.user_id == uid, Target.status != "archived")
        )
    ).all()
    active_targets_count = sum(1 for st, _live in target_rows if st == "active")
    paused_targets_count = sum(1 for st, _live in target_rows if st == "paused")
    live_targets_count = sum(1 for _st, live in target_rows if bool(live))

    has_user_rec = (
        select(literal(1))
        .select_from(UserRecording)
        .where(UserRecording.recording_file_id == RecordingFile.id)
        .correlate(RecordingFile)
        .exists()
    )
    user_watches_target = (
        select(literal(1))
        .select_from(UserTarget)
        .where(UserTarget.target_id == Target.id, UserTarget.user_id == uid)
        .correlate(Target)
        .exists()
    )
    rec_ids_sub = (
        select(RecordingFile.id)
        .join(RecordingSession, RecordingSession.id == RecordingFile.session_id)
        .join(Target, Target.id == RecordingSession.target_id)
        .outerjoin(
            UserRecording,
            (UserRecording.recording_file_id == RecordingFile.id) & (UserRecording.user_id == uid),
        )
        .where(
            RecordingFile.state != "deleted",
            RecordingFile.file_size_bytes > 0,
            or_(
                UserRecording.user_id.isnot(None),
                RecordingFile.owner_user_id == uid,
                (RecordingFile.owner_user_id.is_(None) & ~has_user_rec & user_watches_target),
            ),
        )
        .distinct()
        .subquery()
    )
    rec_agg = (
        await db.execute(
            select(
                func.coalesce(func.sum(RecordingFile.file_size_bytes), 0),
                func.coalesce(func.sum(RecordingFile.duration_seconds), 0),
            ).where(RecordingFile.id.in_(select(rec_ids_sub.c.id)))
        )
    ).one()
    total_bytes = int(rec_agg[0] or 0)
    total_seconds = int(rec_agg[1] or 0)

    order_stats = await _load_user_order_stats(db, [uid])
    paid_c, ref_c, ab_c = order_stats.get(uid, (0, 0, 0))
    user_out = _to_user_admin_out(
        target_user,
        row[1],
        row[2],
        paid_orders_count=paid_c,
        refunded_orders_count=ref_c,
        abandoned_24h_count=ab_c,
    )

    if target_user.id != current_user.id:
        await record_audit_log(
            session=db,
            user_id=current_user.id,
            action="admin.inspect_user_workspace",
            resource_type="user",
            resource_id=str(target_user.id),
            ip_address=extract_client_ip(request),
            payload_json={
                "target_email": target_user.email,
                "operator_email": current_user.email,
                "targets_count": user_out.targets_count,
                "recordings_count": user_out.recordings_count,
            },
        )
        await db.commit()

    return UserWorkspaceInspectOut(
        user=user_out,
        live_targets_count=live_targets_count,
        active_targets_count=active_targets_count,
        paused_targets_count=paused_targets_count,
        total_recording_bytes=total_bytes,
        total_recording_seconds=total_seconds,
    )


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
    order_stats = await _load_user_order_stats(db, [uid])
    paid_c, ref_c, ab_c = order_stats.get(uid, (0, 0, 0))
    return _to_user_admin_out(
        row[0],
        row[1],
        row[2],
        paid_orders_count=paid_c,
        refunded_orders_count=ref_c,
        abandoned_24h_count=ab_c,
    )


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
    if (
        (target_user.role in ("admin", "owner") or is_configured_super_admin(target_user))
        and target_user.id != current_user.id
        and not is_owner_privileged(current_user)
    ):
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Chỉ owner mới có quyền chỉnh sửa tài khoản admin/owner khác.",
        )

    if payload.role is not None:
        clean_role = _normalize_role_input(payload.role)
        if clean_role not in ALLOWED_ROLES:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail=f"Vai trò '{clean_role}' không hợp lệ. Các vai trò cho phép: {', '.join(sorted(ALLOWED_ROLES))}",
            )
        if (
            clean_role in ("admin", "owner")
            or target_user.role in ("admin", "owner")
        ) and not is_owner_privileged(current_user):
            # Granting or revoking admin/owner is owner-only, including
            # self-demotion, so a compromised admin cannot reshape peers.
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN,
                detail="Chỉ owner mới có quyền gán hoặc thu hồi vai trò admin/owner.",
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

    fields_set = payload.model_fields_set
    if "storage_channel_id" in fields_set:
        val = payload.storage_channel_id
        target_user.telegram_chat_id = val.strip() if val and val.strip() else None
    elif payload.telegram_chat_id is not None:
        target_user.telegram_chat_id = payload.telegram_chat_id.strip() if payload.telegram_chat_id.strip() else None

    cap_changed = False
    if "plan_tier" in fields_set and payload.plan_tier is not None:
        clean_plan, _ = _validate_plan_fields(payload.plan_tier, None)
        target_user.plan_tier = clean_plan
        cap_changed = True
    if "max_targets_override" in fields_set:
        if payload.max_targets_override is not None:
            _validate_plan_fields(None, payload.max_targets_override)
        target_user.max_targets_override = payload.max_targets_override
        cap_changed = True
    if "plan_expires_at" in fields_set:
        target_user.plan_expires_at = payload.plan_expires_at
        cap_changed = True
    if "is_suspended" in fields_set and payload.is_suspended is not None:
        if payload.is_suspended and (
            is_configured_super_admin(target_user)
            or target_user.id == current_user.id
            or (is_admin_user(target_user) and not is_owner_privileged(current_user))
        ):
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail="Không thể tạm khóa tài khoản quản trị viên này.",
            )
        target_user.is_suspended = bool(payload.is_suspended)
        if not target_user.is_suspended:
            target_user.suspended_reason = None
        cap_changed = True
    if "suspended_reason" in fields_set:
        reason_val = payload.suspended_reason
        target_user.suspended_reason = reason_val.strip()[:255] if reason_val and reason_val.strip() else None

    if cap_changed:
        await enforce_user_target_cap(db, target_user)

    await db.commit()
    await db.refresh(target_user)
    invalidate_api_key_cache(target_user.id)

    targets_sub, recs_sub = _user_counts_subqueries(uid)
    t_cnt, r_cnt = (await db.execute(select(targets_sub, recs_sub))).one()
    order_stats = await _load_user_order_stats(db, [uid])
    paid_c, ref_c, ab_c = order_stats.get(uid, (0, 0, 0))
    return _to_user_admin_out(
        target_user,
        t_cnt,
        r_cnt,
        paid_orders_count=paid_c,
        refunded_orders_count=ref_c,
        abandoned_24h_count=ab_c,
    )


async def merge_user_into(
    db: AsyncSession,
    source_user: User,
    target_user: User,
    *,
    operator_email: str | None = None,
) -> UserMergeOut:
    """Atomically transfer all owned resources from source_user to target_user and delete source_user."""
    if source_user.id == target_user.id:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Không thể gộp tài khoản vào chính nó.",
        )
    if is_configured_super_admin(source_user):
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Không thể gộp và xóa tài khoản đang được cấu hình trong biến môi trường ADMIN_EMAILS.",
        )

    source_id = source_user.id
    source_auth_subject = source_user.auth_subject
    source_email = source_user.email
    target_id = target_user.id

    existing_target_ids = set(
        (
            await db.execute(
                select(UserTarget.target_id).where(UserTarget.user_id == target_id)
            )
        )
        .scalars()
        .all()
    )
    source_targets = (
        await db.execute(select(UserTarget).where(UserTarget.user_id == source_id))
    ).scalars().all()
    moved_targets = 0
    deduped_targets = 0
    for ut in source_targets:
        if ut.target_id not in existing_target_ids:
            existing_target_ids.add(ut.target_id)
            db.add(
                UserTarget(
                    user_id=target_id,
                    target_id=ut.target_id,
                    status=ut.status,
                    quality_pref=ut.quality_pref,
                    check_interval_seconds=ut.check_interval_seconds,
                    is_favorite=ut.is_favorite,
                    added_at=ut.added_at,
                )
            )
            moved_targets += 1
        else:
            deduped_targets += 1
    await db.execute(delete(UserTarget).where(UserTarget.user_id == source_id))

    existing_rec_ids = set(
        (
            await db.execute(
                select(UserRecording.recording_file_id).where(UserRecording.user_id == target_id)
            )
        )
        .scalars()
        .all()
    )
    source_recs = (
        await db.execute(select(UserRecording).where(UserRecording.user_id == source_id))
    ).scalars().all()
    moved_user_recordings = 0
    for ur in source_recs:
        if ur.recording_file_id not in existing_rec_ids:
            existing_rec_ids.add(ur.recording_file_id)
            db.add(
                UserRecording(
                    user_id=target_id,
                    recording_file_id=ur.recording_file_id,
                    created_at=ur.created_at,
                )
            )
            moved_user_recordings += 1
    await db.execute(delete(UserRecording).where(UserRecording.user_id == source_id))

    wh_res = await db.execute(
        update(Webhook).where(Webhook.user_id == source_id).values(user_id=target_id)
    )
    moved_webhooks = int(wh_res.rowcount or 0)

    po_res = await db.execute(
        update(PaymentOrder).where(PaymentOrder.user_id == source_id).values(user_id=target_id)
    )
    moved_orders = int(po_res.rowcount or 0)

    existing_org_ids = set(
        (
            await db.execute(
                select(OrganizationMember.organization_id).where(
                    OrganizationMember.user_id == target_id
                )
            )
        )
        .scalars()
        .all()
    )
    source_orgs = (
        await db.execute(select(OrganizationMember).where(OrganizationMember.user_id == source_id))
    ).scalars().all()
    for om in source_orgs:
        if om.organization_id not in existing_org_ids:
            existing_org_ids.add(om.organization_id)
            db.add(
                OrganizationMember(
                    organization_id=om.organization_id,
                    user_id=target_id,
                    role=om.role,
                    joined_at=om.joined_at,
                )
            )
    await db.execute(delete(OrganizationMember).where(OrganizationMember.user_id == source_id))

    await db.execute(
        update(AuditLog).where(AuditLog.user_id == source_id).values(user_id=target_id)
    )
    db.add(
        AuditLog(
            user_id=target_id,
            action="admin.user_merged",
            resource_type="user",
            resource_id=str(source_id),
            payload_json={
                "source_email": source_email,
                "target_email": target_user.email,
                "moved_targets": moved_targets,
                "deduped_targets": deduped_targets,
                "moved_user_recordings": moved_user_recordings,
                "moved_webhooks": moved_webhooks,
                "moved_orders": moved_orders,
                "operator": operator_email or target_user.email,
            },
        )
    )

    if not (target_user.telegram_chat_id or "").strip() and (source_user.telegram_chat_id or "").strip():
        target_user.telegram_chat_id = source_user.telegram_chat_id.strip()
    if not (target_user.telegram_bot_token or "").strip() and (source_user.telegram_bot_token or "").strip():
        target_user.telegram_bot_token = source_user.telegram_bot_token.strip()

    # Flush child transfers/deletes before deleting source_user so ON DELETE CASCADE never hits moved rows.
    await db.flush()
    await record_identity_revocation(
        db,
        auth_subject=source_auth_subject,
        email=source_email,
        reason="merged",
    )
    await db.delete(source_user)
    await db.commit()
    await db.refresh(target_user)

    invalidate_api_key_cache(source_id, auth_subject=source_auth_subject, email=source_email)
    invalidate_api_key_cache(target_id)

    targets_sub, recs_sub = _user_counts_subqueries(target_id)
    t_cnt, r_cnt = (await db.execute(select(targets_sub, recs_sub))).one()
    target_out = _to_user_admin_out(target_user, t_cnt, r_cnt)

    log.info(
        "admin.user_merged",
        source_id=str(source_id),
        source_email=source_email,
        target_id=str(target_id),
        target_email=target_user.email,
        moved_targets=moved_targets,
        operator=operator_email or target_user.email,
    )
    return UserMergeOut(
        ok=True,
        message=(
            f"Đã gộp {moved_targets} targets và {moved_user_recordings} bản ghi từ "
            f"{source_email} vào {target_user.email} và xóa tài khoản cũ."
        ),
        deleted_user_id=str(source_id),
        deleted_email=source_email,
        target_user=target_out,
        moved_targets=moved_targets,
        deduped_targets=deduped_targets,
        moved_user_recordings=moved_user_recordings,
        moved_webhooks=moved_webhooks,
        moved_orders=moved_orders,
    )


@router.post("/{user_id}/merge", response_model=UserMergeOut)
async def merge_user(
    user_id: str,
    payload: UserMergeIn,
    current_user: User = Depends(require_role(["admin", "owner"])),
    db: AsyncSession = Depends(get_session),
) -> UserMergeOut:
    """Gộp toàn bộ dữ liệu từ user_id sang target_user_id và xóa tài khoản nguồn."""
    source_uid = _parse_user_uuid(user_id)
    target_uid = _parse_user_uuid(payload.target_user_id)
    if current_user.id == source_uid:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Không thể gộp và xóa tài khoản bạn đang dùng để đăng nhập. Hãy đăng nhập bằng tài khoản đích rồi thực hiện.",
        )
    if source_uid == target_uid:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Không thể gộp tài khoản vào chính nó.",
        )

    source_user = (await db.execute(select(User).where(User.id == source_uid))).scalar_one_or_none()
    if not source_user:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Người dùng nguồn không tồn tại.")

    target_user = (await db.execute(select(User).where(User.id == target_uid))).scalar_one_or_none()
    if not target_user:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Người dùng đích không tồn tại.")

    if is_configured_super_admin(source_user):
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Không thể gộp và xóa tài khoản đang được cấu hình trong biến môi trường ADMIN_EMAILS.",
        )
    if (
        source_user.role in ("admin", "owner")
        or (
            (target_user.role in ("admin", "owner") or is_configured_super_admin(target_user))
            and target_user.id != current_user.id
        )
    ) and not is_owner_privileged(current_user):
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Chỉ owner mới có quyền gộp tài khoản admin/owner.",
        )

    return await merge_user_into(db, source_user, target_user, operator_email=current_user.email)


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
    if target_user.role in ("admin", "owner") and not is_owner_privileged(current_user):
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Chỉ owner mới có quyền xóa tài khoản admin/owner.",
        )

    user_email = target_user.email
    user_auth_subject = target_user.auth_subject
    watched_target_ids = list(
        (await db.execute(select(UserTarget.target_id).where(UserTarget.user_id == uid)))
        .scalars()
        .all()
    )
    user_rec_ids = list(
        (await db.execute(select(UserRecording.recording_file_id).where(UserRecording.user_id == uid)))
        .scalars()
        .all()
    )
    owned_clip_ids = list(
        (
            await db.execute(
                select(RecordingFile.id).where(
                    RecordingFile.owner_user_id == uid,
                    RecordingFile.state != "deleted",
                )
            )
        )
        .scalars()
        .all()
    )
    await db.execute(delete(UserTarget).where(UserTarget.user_id == uid))
    await db.execute(delete(UserRecording).where(UserRecording.user_id == uid))
    await db.execute(delete(Webhook).where(Webhook.user_id == uid))
    await db.execute(delete(OrganizationMember).where(OrganizationMember.user_id == uid))
    await db.flush()

    from packages.db.recording_windows import close_user_window_for_target

    detached_target_ids: list[uuid.UUID] = []
    all_stopped: list[uuid.UUID] = []
    for tid in watched_target_ids:
        tgt = await db.get(Target, tid)
        if tgt is None:
            continue
        purged, archived = await detach_target(db, tgt)
        stopped_this: list[uuid.UUID] = []
        if purged or archived:
            stopped_this = await request_stop(db, tid)
            detached_target_ids.append(tid)
        else:
            active_count = (
                await db.execute(
                    select(func.count())
                    .select_from(UserTarget)
                    .where(UserTarget.target_id == tid, UserTarget.status == "active")
                )
            ).scalar_one()
            if active_count == 0:
                tgt.status = "paused"
                stopped_this = await request_stop(db, tid)
        all_stopped.extend(stopped_this)
        await close_user_window_for_target(
            db,
            uid,
            tid,
            stop_session_too=bool(stopped_this),
            cancel_without_clip=True,
        )

    # Remove any leftover open windows owned by this user before deleting the user row.
    await db.execute(delete(UserRecordingWindow).where(UserRecordingWindow.user_id == uid))

    deleting_ids: list[str] = []
    if detached_target_ids:
        deleting_ids.extend(await purge_recordings_for_targets(db, detached_target_ids))
    candidate_file_ids = list(dict.fromkeys([*user_rec_ids, *owned_clip_ids]))
    if candidate_file_ids:
        extra_ids, _ = await mark_unreferenced_recordings_deleting(db, candidate_file_ids)
        deleting_ids.extend(extra_ids)
    deleting_ids = list(dict.fromkeys(deleting_ids))

    await record_identity_revocation(
        db,
        auth_subject=user_auth_subject,
        email=user_email,
        reason="admin_deleted",
    )
    await db.delete(target_user)
    await db.commit()
    invalidate_api_key_cache(uid, auth_subject=user_auth_subject, email=user_email)

    if deleting_ids:
        signal_delete_worker()

    log.info(
        "admin.user_deleted",
        user_id=str(uid),
        email=user_email,
        operator=current_user.email,
        stopped_sessions=len(all_stopped),
        deleting_recordings=len(deleting_ids),
    )
    return {
        "ok": True,
        "message": f"Đã xóa người dùng {user_email} thành công.",
        "stopped_sessions": len(all_stopped),
        "deleting_recordings": len(deleting_ids),
    }

