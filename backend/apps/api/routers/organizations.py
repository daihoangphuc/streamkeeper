"""Multi-tenancy Organization management endpoints."""
from __future__ import annotations

import re
import uuid

from fastapi import APIRouter, Depends, HTTPException, Request, status
from pydantic import BaseModel, Field
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from apps.api.auth import ensure_writer, is_admin_user, require_role
from apps.api.middleware import extract_client_ip
from apps.api.oidc import record_audit_log
from apps.api.schemas import UtcDatetime
from packages.db.models import Organization, OrganizationMember, User
from packages.db.session import get_session

router = APIRouter(prefix="/api/v1/organizations", tags=["organizations"])


class OrgCreateIn(BaseModel):
    name: str = Field(..., min_length=2, max_length=100)
    slug: str | None = Field(None, max_length=100)


class OrgMemberOut(BaseModel):
    user_id: str
    email: str
    name: str | None = None
    role: str
    joined_at: UtcDatetime


class OrgOut(BaseModel):
    id: str
    name: str
    slug: str
    created_at: UtcDatetime
    role: str | None = None


def _slugify(text: str) -> str:
    s = text.lower().strip()
    s = re.sub(r"[^\w\s-]", "", s)
    s = re.sub(r"[\s_-]+", "-", s)
    return s.strip("-") or "org"


@router.get("", response_model=list[OrgOut])
async def list_user_organizations(
    user: User = Depends(require_role(["admin", "owner"])),
    db: AsyncSession = Depends(get_session),
) -> list[OrgOut]:
    stmt = (
        select(Organization, OrganizationMember.role)
        .join(OrganizationMember, Organization.id == OrganizationMember.organization_id)
        .where(OrganizationMember.user_id == user.id)
        .order_by(Organization.created_at.desc())
    )
    res = await db.execute(stmt)
    rows = res.all()
    return [
        OrgOut(
            id=str(org.id),
            name=org.name,
            slug=org.slug,
            created_at=org.created_at,
            role=role,
        )
        for org, role in rows
    ]


@router.post("", response_model=OrgOut, status_code=status.HTTP_201_CREATED)
async def create_organization(
    payload: OrgCreateIn,
    request: Request,
    user: User = Depends(require_role(["admin", "owner"])),
    db: AsyncSession = Depends(get_session),
) -> OrgOut:
    ensure_writer(user)
    slug = _slugify(payload.slug or payload.name)

    # Check slug duplicate
    existing = await db.execute(select(Organization).where(Organization.slug == slug))
    if existing.scalar_one_or_none():
        slug = f"{slug}-{uuid.uuid4().hex[:6]}"

    org = Organization(
        name=payload.name.strip(),
        slug=slug,
    )
    db.add(org)
    await db.flush()

    member = OrganizationMember(
        organization_id=org.id,
        user_id=user.id,
        role="owner",
    )
    db.add(member)

    await record_audit_log(
        session=db,
        user_id=user.id,
        action="organization:create",
        resource_type="organization",
        resource_id=str(org.id),
        ip_address=extract_client_ip(request),
        payload_json={"name": org.name, "slug": org.slug},
    )

    await db.commit()
    await db.refresh(org)

    return OrgOut(
        id=str(org.id),
        name=org.name,
        slug=org.slug,
        created_at=org.created_at,
        role="owner",
    )


@router.get("/{org_id}/members", response_model=list[OrgMemberOut])
async def list_org_members(
    org_id: uuid.UUID,
    user: User = Depends(require_role(["admin", "owner"])),
    db: AsyncSession = Depends(get_session),
) -> list[OrgMemberOut]:
    org_uuid = org_id
    # Ensure current user is in this org (or platform owner/admin)
    if not is_admin_user(user):
        check_stmt = select(OrganizationMember).where(
            OrganizationMember.organization_id == org_uuid,
            OrganizationMember.user_id == user.id,
        )
        check_res = await db.execute(check_stmt)
        if not check_res.scalar_one_or_none():
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN,
                detail="You are not a member of this organization",
            )

    stmt = (
        select(OrganizationMember, User)
        .join(User, OrganizationMember.user_id == User.id)
        .where(OrganizationMember.organization_id == org_uuid)
        .order_by(OrganizationMember.joined_at.asc())
    )
    res = await db.execute(stmt)
    rows = res.all()

    return [
        OrgMemberOut(
            user_id=str(member.user_id),
            email=u.email,
            name=u.name,
            role=member.role,
            joined_at=member.joined_at,
        )
        for member, u in rows
    ]
