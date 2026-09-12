"""Audit log query endpoints protected by RBAC."""
from __future__ import annotations

from datetime import datetime
from typing import Any
import uuid
from fastapi import APIRouter, Depends, Query
from pydantic import BaseModel, ConfigDict
from sqlalchemy import desc, func, select
from sqlalchemy.ext.asyncio import AsyncSession

from apps.api.auth import get_current_user, require_role
from packages.db.models import AuditLog, User
from packages.db.session import get_session

router = APIRouter(prefix="/api/v1/audit-logs", tags=["audit"])


class AuditLogOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: str
    user_id: str | None = None
    action: str
    resource_type: str | None = None
    resource_id: str | None = None
    ip_address: str | None = None
    details: dict[str, Any] | None = None
    created_at: datetime


class AuditLogListOut(BaseModel):
    items: list[AuditLogOut]
    total: int


@router.get("", response_model=AuditLogListOut)
async def list_audit_logs(
    limit: int = Query(50, ge=1, le=100),
    offset: int = Query(0, ge=0),
    action: str | None = Query(None),
    user_id: str | None = Query(None),
    _user: User = Depends(require_role(["admin", "owner"])),
    db: AsyncSession = Depends(get_session),
) -> AuditLogListOut:
    int_limit = limit if isinstance(limit, int) else 50
    int_offset = offset if isinstance(offset, int) else 0

    stmt = select(AuditLog)
    if action and isinstance(action, str):
        stmt = stmt.where(AuditLog.action == action)
    if user_id:
        try:
            stmt = stmt.where(AuditLog.user_id == uuid.UUID(user_id))
        except ValueError:
            stmt = stmt.where(AuditLog.user_id == None)  # noqa: E711

    # Count total matching records before offset/limit
    count_stmt = select(func.count()).select_from(stmt.subquery())
    total_count = (await db.scalar(count_stmt)) or 0

    stmt = stmt.order_by(desc(AuditLog.created_at)).offset(int_offset).limit(int_limit)

    # Fetch logs
    res = await db.execute(stmt)
    rows = list(res.scalars().all())

    return AuditLogListOut(
        items=[
            AuditLogOut(
                id=str(r.id),
                user_id=str(r.user_id) if r.user_id else None,
                action=r.action,
                resource_type=r.resource_type,
                resource_id=r.resource_id,
                ip_address=r.ip_address,
                details=r.payload_json,
                created_at=r.created_at,
            )
            for r in rows
        ],
        total=int(total_count),
    )
