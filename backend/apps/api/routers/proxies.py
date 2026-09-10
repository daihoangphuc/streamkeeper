"""API endpoints for Smart Proxy Pool & Captcha Solver management."""
from __future__ import annotations

from typing import Any

from fastapi import APIRouter, Depends, Query
from pydantic import BaseModel, Field

from apps.api.auth import get_current_user, require_role
from packages.core.captcha_solver import get_captcha_solver
from packages.core.logging import get_logger
from packages.core.proxy_manager import get_proxy_pool
from packages.db.models import User

log = get_logger("api.proxies")
router = APIRouter(prefix="/api/v1", tags=["proxies"])


class AddProxyRequest(BaseModel):
    proxies: list[str] = Field(..., description="List of proxy URLs (http://, socks5://, etc.)")
    region: str | None = None
    tags: list[str] = Field(default_factory=list)


class DeleteProxyRequest(BaseModel):
    url: str


class ProxyTestResponse(BaseModel):
    total: int
    healthy_count: int
    cooldown_count: int
    dead_count: int
    results: list[dict[str, Any]]


@router.get("/proxies", response_model=dict[str, Any])
async def list_proxies(
    _user: User = Depends(require_role(["admin", "owner"])),
) -> dict[str, Any]:
    """Lists all proxies in the Smart Proxy Pool with real-time health stats."""
    pool = get_proxy_pool()
    all_proxies = pool.get_all()
    return {
        "total_count": pool.total_count,
        "available_count": pool.available_count,
        "strategy": pool.strategy.value,
        "proxies": [p.to_dict() for p in all_proxies],
    }


@router.post("/proxies", response_model=dict[str, Any])
async def add_proxies(
    req: AddProxyRequest,
    _user: User = Depends(require_role(["admin", "owner"])),
) -> dict[str, Any]:
    """Adds one or multiple proxies to the pool."""
    pool = get_proxy_pool()
    added = 0
    for raw in req.proxies:
        entry = pool.add_proxy(raw, region=req.region, tags=req.tags)
        if entry:
            added += 1
    return {
        "status": "ok",
        "added_count": added,
        "total_count": pool.total_count,
    }


@router.delete("/proxies", response_model=dict[str, Any])
async def remove_proxy(
    req: DeleteProxyRequest,
    _user: User = Depends(require_role(["admin", "owner"])),
) -> dict[str, Any]:
    """Removes a proxy from the pool."""
    pool = get_proxy_pool()
    removed = pool.remove_proxy(req.url)
    return {
        "status": "ok",
        "removed": removed,
        "total_count": pool.total_count,
    }


@router.post("/proxies/test", response_model=ProxyTestResponse)
async def test_all_proxies(
    test_url: str = Query("https://httpbin.org/ip", description="Target test URL"),
    _user: User = Depends(require_role(["admin", "owner"])),
) -> ProxyTestResponse:
    """Asynchronously tests connectivity and measures ping latency for all proxies in the pool."""
    pool = get_proxy_pool()
    results = await pool.test_all_proxies(test_url=test_url)
    healthy = sum(1 for r in results if r.get("status") == "healthy")
    cooldown = sum(1 for r in results if r.get("status") == "cooldown")
    dead = sum(1 for r in results if r.get("status") == "dead")
    return ProxyTestResponse(
        total=len(results),
        healthy_count=healthy,
        cooldown_count=cooldown,
        dead_count=dead,
        results=results,
    )


@router.post("/captcha/test", response_model=dict[str, Any])
async def test_captcha_solver(
    _user: User = Depends(require_role(["admin", "owner"])),
) -> dict[str, Any]:
    """Tests the configured Captcha Solver provider and returns balance status."""
    solver = get_captcha_solver()
    if not solver:
        return {
            "status": "not_configured",
            "provider": "none",
            "message": "Captcha solver is not configured. Set CAPTCHA_SOLVER_PROVIDER and API Key in .env",
            "balance_usd": 0.0,
        }
    try:
        balance = await solver.get_balance()
        return {
            "status": "active",
            "provider": solver.__class__.__name__,
            "balance_usd": round(balance, 3),
            "message": "Captcha solver is online and ready",
        }
    except Exception as exc:
        return {
            "status": "error",
            "provider": solver.__class__.__name__,
            "message": str(exc),
            "balance_usd": 0.0,
        }
