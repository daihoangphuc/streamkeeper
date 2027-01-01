"""GET /api/v1/sessions/{id}"""
from __future__ import annotations

from datetime import timedelta
from uuid import UUID

from fastapi import APIRouter, Depends, HTTPException, Query, Request
from sqlalchemy import exists, literal, or_, select
from sqlalchemy.ext.asyncio import AsyncSession

from apps.api.auth import get_current_user, is_admin_user, is_owner_privileged
from apps.api.schemas import SessionOut
from apps.api.target_service import owner_exclusive_target_clause
from packages.core.i18n import t
from packages.core.timeutil import as_utc
from packages.db.models import (
    RecordingFile,
    RecordingSession,
    Target,
    User,
    UserRecording,
    UserRecordingWindow,
    UserTarget,
)
from packages.db.session import get_session

router = APIRouter(prefix="/api/v1/sessions", tags=["sessions"])


async def _filter_shared_history(
    session: AsyncSession,
    user: User,
    rows: list[tuple[RecordingSession, UserTarget | None]],
) -> list[RecordingSession]:
    """Hide pre-join sessions on shared targets unless user has a window/file or joined before."""
    if not rows:
        return []
    candidate_ids = [s.id for s, ut in rows if ut is not None]
    if not candidate_ids:
        return [s for s, _ut in rows]

    target_ids = list({s.target_id for s, ut in rows if ut is not None})
    multi_watcher_targets = set(
        (
            await session.execute(
                select(UserTarget.target_id)
                .where(
                    UserTarget.target_id.in_(target_ids),
                    UserTarget.user_id != user.id,
                )
                .distinct()
            )
        )
        .scalars()
        .all()
    )
    if not multi_watcher_targets:
        return [s for s, _ut in rows]

    my_window_sids = set(
        (
            await session.execute(
                select(UserRecordingWindow.session_id)
                .where(
                    UserRecordingWindow.session_id.in_(candidate_ids),
                    UserRecordingWindow.user_id == user.id,
                    UserRecordingWindow.status != "empty",
                )
                .distinct()
            )
        )
        .scalars()
        .all()
    )
    my_file_sids = set(
        (
            await session.execute(
                select(RecordingFile.session_id)
                .join(UserRecording, UserRecording.recording_file_id == RecordingFile.id)
                .where(
                    RecordingFile.session_id.in_(candidate_ids),
                    UserRecording.user_id == user.id,
                )
                .distinct()
            )
        )
        .scalars()
        .all()
    )

    visible: list[RecordingSession] = []
    for sess, ut in rows:
        if ut is None or sess.target_id not in multi_watcher_targets:
            visible.append(sess)
            continue
        if sess.id in my_window_sids or sess.id in my_file_sids:
            visible.append(sess)
            continue
        if ut.status == "active" and ut.added_at is not None and sess.created_at is not None:
            if as_utc(sess.created_at) >= as_utc(ut.added_at) - timedelta(seconds=60):
                visible.append(sess)
    return visible


@router.get("", response_model=list[SessionOut])
async def list_sessions_batch(
    request: Request,
    ids: str | None = None,
    target_id: UUID | None = None,
    limit: int = 100,
    scope: str = Query("mine", pattern="^(mine|all)$"),
    session: AsyncSession = Depends(get_session),
    user: User = Depends(get_current_user),
):
    """Batch fetch sessions by comma-separated IDs or by target_id.

    Eliminates client-side N+1 roundtrips on Overview/Recordings pages.
    """
    scope_val = scope if isinstance(scope, str) else "mine"
    if scope_val == "all" and is_admin_user(user):
        stmt = (
            select(RecordingSession, literal(None).label("ut"))
            .join(Target, Target.id == RecordingSession.target_id)
        )
        if not is_owner_privileged(user):
            stmt = stmt.where(~owner_exclusive_target_clause(user))
    elif is_admin_user(user):
        has_any_watcher = exists(
            select(literal(1))
            .select_from(UserTarget)
            .where(UserTarget.target_id == Target.id)
            .correlate(Target)
        )
        stmt = (
            select(RecordingSession, UserTarget)
            .join(Target, Target.id == RecordingSession.target_id)
            .outerjoin(
                UserTarget,
                (UserTarget.target_id == Target.id) & (UserTarget.user_id == user.id),
            )
            .where(or_(UserTarget.user_id.isnot(None), ~has_any_watcher))
        )
    else:
        stmt = (
            select(RecordingSession, UserTarget)
            .join(Target, Target.id == RecordingSession.target_id)
            .join(UserTarget, UserTarget.target_id == Target.id)
            .where(UserTarget.user_id == user.id)
        )
    if ids:
        raw_ids = [s.strip() for s in ids.split(",") if s.strip()]
        valid_uuids = []
        for raw in raw_ids:
            try:
                valid_uuids.append(UUID(raw))
            except (ValueError, TypeError):
                continue
        if valid_uuids:
            stmt = stmt.where(RecordingSession.id.in_(valid_uuids))
        else:
            return []
    elif target_id:
        stmt = stmt.where(RecordingSession.target_id == target_id)

    # Clamp de chan gia tri am: SQLite coi LIMIT am la "khong gioi han", nen
    # limit=-1 truoc day tra toan bo session cua user thay vi bao loi.
    stmt = stmt.order_by(RecordingSession.created_at.desc()).limit(max(1, min(limit, 200)))
    raw_rows = (await session.execute(stmt)).all()
    if scope_val == "all" and is_admin_user(user):
        sessions_list = [r[0] for r in raw_rows]
    else:
        sessions_list = await _filter_shared_history(
            session, user, [(r[0], r[1]) for r in raw_rows]
        )
    include_internal = is_admin_user(user)
    return [SessionOut.from_model(r, include_internal=include_internal) for r in sessions_list]


@router.get("/{session_id}", response_model=SessionOut)
async def get_session_detail(
    session_id: UUID,
    request: Request,
    scope: str = Query("mine", pattern="^(mine|all)$"),
    session: AsyncSession = Depends(get_session),
    user: User = Depends(get_current_user),
):
    scope_val = scope if isinstance(scope, str) else "mine"
    if scope_val == "all" and is_admin_user(user):
        stmt = (
            select(RecordingSession)
            .join(Target, Target.id == RecordingSession.target_id)
            .where(RecordingSession.id == session_id)
        )
        if not is_owner_privileged(user):
            stmt = stmt.where(~owner_exclusive_target_clause(user))
        row = (await session.execute(stmt)).scalar_one_or_none()
        if row is None:
            raise HTTPException(status_code=404, detail=t("error.session_not_found", request.state.lang))
        return SessionOut.from_model(row, include_internal=is_admin_user(user))

    if is_owner_privileged(user):
        has_any_watcher = exists(
            select(literal(1))
            .select_from(UserTarget)
            .where(UserTarget.target_id == Target.id)
            .correlate(Target)
        )
        pair = (
            await session.execute(
                select(RecordingSession, UserTarget)
                .join(Target, Target.id == RecordingSession.target_id)
                .outerjoin(
                    UserTarget,
                    (UserTarget.target_id == Target.id) & (UserTarget.user_id == user.id),
                )
                .where(
                    RecordingSession.id == session_id,
                    or_(UserTarget.user_id.isnot(None), ~has_any_watcher),
                )
            )
        ).one_or_none()
    else:
        pair = (
            await session.execute(
                select(RecordingSession, UserTarget)
                .join(Target, Target.id == RecordingSession.target_id)
                .join(UserTarget, UserTarget.target_id == Target.id)
                .where(RecordingSession.id == session_id, UserTarget.user_id == user.id)
            )
        ).one_or_none()

    if pair is None:
        raise HTTPException(status_code=404, detail=t("error.session_not_found", request.state.lang))
    filtered = await _filter_shared_history(session, user, [(pair[0], pair[1])])
    if not filtered:
        raise HTTPException(status_code=404, detail=t("error.session_not_found", request.state.lang))
    return SessionOut.from_model(filtered[0], include_internal=is_admin_user(user))
