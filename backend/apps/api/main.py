"""FastAPI application: stateless CRUD + auth, no platform-specific logic."""
from __future__ import annotations

import asyncio
import gc
import time
from contextlib import asynccontextmanager

from fastapi import FastAPI, Request
from fastapi.responses import JSONResponse
from sqlalchemy.exc import TimeoutError as _SATimeoutError
from starlette.middleware.trustedhost import TrustedHostMiddleware

from apps.api.middleware import (
    ContextMiddleware,
    GeoBlockMiddleware,
    NodeUploadLimitMiddleware,
    RateLimitMiddleware,
)
from apps.api.routers import (
    audit,
    billing,
    discovery,
    events,
    health,
    media,
    nodes,
    organizations,
    overview,
    platforms,
    proxies,
    recordings,
    sessions,
    system,
    targets,
    users,
    webhooks,
)
from packages.core.logging import configure_logging, get_logger
from packages.core.settings import get_settings

configure_logging()
log = get_logger(__name__)
settings = get_settings()

is_prod = settings.env == "production"


@asynccontextmanager
async def lifespan(_app: FastAPI):
    from packages.db.session import ensure_schema_compatibility

    startup_started = time.perf_counter()

    # Do not serve requests against a schema we failed to verify. The deploy
    # workflow applies Alembic first; this compatibility check is a final
    # fail-closed guard for older SQLite files.
    schema_started = time.perf_counter()
    await ensure_schema_compatibility()
    log.info(
        "api.startup.schema_ready",
        elapsed_ms=round((time.perf_counter() - schema_started) * 1000, 1),
    )

    try:
        from apps.api.export_jobs import cleanup_orphan_export_dirs

        cleanup_started = time.perf_counter()
        count = await asyncio.to_thread(cleanup_orphan_export_dirs)
        log.info(
            "export.orphan_cleanup",
            deleted_count=count,
            elapsed_ms=round((time.perf_counter() - cleanup_started) * 1000, 1),
        )
    except OSError as exc:
        log.error("export.orphan_cleanup_failed", error=str(exc))

    # Áp ngân sách cache NGAY khi đổi TELEGRAM_CACHE_MAX_GB / restart. Chạy NỀN:
    # baseline scan đi toàn bộ tg_cache (hàng trăm nghìn file) và không được
    # chặn readiness. cache_accounting merge race register/unregister trong lúc
    # walk; eviction pass chạy ngay khi scan xong.
    cache_task: asyncio.Task | None = None
    try:
        from apps.api.routers._telegram_media import _evict_cache_if_needed

        async def _warm_cache() -> None:
            started = time.perf_counter()
            try:
                await _evict_cache_if_needed(
                    settings.telegram_cache_dir, settings.telegram_cache_max_gb
                )
                log.info(
                    "cache.startup_eviction_done",
                    elapsed_ms=round((time.perf_counter() - started) * 1000, 1),
                )
            except Exception as exc:  # pragma: no cover - best effort, không chặn startup
                log.warning("cache.startup_eviction_failed", error=str(exc))

        cache_task = asyncio.create_task(_warm_cache())
    except Exception as exc:  # pragma: no cover - best effort, không chặn startup
        log.warning("cache.startup_eviction_failed", error=str(exc))

    # Don rac export job phai chay duoc ca khi KHONG co ai mo tab nao: truoc
    # day fail_stalled/purge_expired nam trong vong poll cua SSE broadcaster,
    # nen dong tab cuoi cung la moi job treo ngung duoc doi chet va thu muc
    # sk-export-* nam lai tren dia den khi co nguoi mo lai trang web.
    from apps.api.export_jobs import export_gc_loop

    gc_task = asyncio.create_task(export_gc_loop())

    # Meta/Instagram CoW & GC optimization: freeze imported/bootstrapped objects out of
    # Gen2 GC traversals in production to lower CPU pauses and keep memory pages clean.
    if is_prod:
        gc.collect()
    log.info(
        "api.startup.ready",
        elapsed_ms=round((time.perf_counter() - startup_started) * 1000, 1),
    )

    try:
        yield
    finally:
        background_tasks = [gc_task] + ([cache_task] if cache_task is not None else [])
        for task in background_tasks:
            task.cancel()
        await asyncio.gather(*background_tasks, return_exceptions=True)

        try:
            from packages.storage.r2_offload import close_shared_r2_http_client

            await close_shared_r2_http_client()
        except Exception as exc:  # pragma: no cover - best effort on shutdown
            log.warning("r2.client_close_failed", error=str(exc))

        # Close the adapter registry the discovery/typeahead route builds lazily,
        # so httpx pools (and their sockets) do not leak across a container restart.
        try:
            await discovery.close_registry()
        except Exception as exc:  # pragma: no cover - best effort on shutdown
            log.warning("discovery.registry_close_failed", error=str(exc))

        # Tắt êm: hủy background task SSE broadcaster khi app shutdown
        await events.broadcaster.shutdown()

        # Đóng pool httpx của Telegram nếu backend đang bật, tránh rò socket khi
        # container restart.
        try:
            from packages.core.settings import get_settings as _gs
            if (_gs().storage_backend or "").strip().lower() == "telegram":
                from packages.storage import get_storage as _get_storage
                _store = _get_storage()
                close = getattr(getattr(_store, "client", None), "close", None)
                if close is not None:
                    await close()
        except Exception as exc:  # pragma: no cover - best effort khi tắt máy
            log.warning("telegram.client_close_failed", error=str(exc))


app = FastAPI(
    title="StreamKeeper API",
    version="1.0.0",
    description="Multi-platform live-stream auto-recorder (TikTok-first). International 11-language API.",
    # Keep default JSONResponse so FastAPI uses Rust pydantic-core direct JSON-bytes
    # serialization on typed routes (faster than deprecated ORJSONResponse + jsonable_encoder).
    docs_url=None if is_prod else "/docs",
    redoc_url=None if is_prod else "/redoc",
    openapi_url=None if is_prod else "/openapi.json",
    lifespan=lifespan,
)
@app.exception_handler(_SATimeoutError)
async def _pool_timeout_handler(_request: Request, _exc: _SATimeoutError) -> JSONResponse:
    # Bounded SQLite pool exhausted: no statement ran, so this is transient
    # backpressure, not a server bug. 503 + Retry-After lets clients/nodes
    # retry instead of surfacing a 500 (prod 2027-01-02 QueuePool incident).
    log.warning("api.pool_timeout")
    return JSONResponse(
        status_code=503,
        content={"detail": "Database busy, retry shortly"},
        headers={"Retry-After": "2"},
    )


app.add_middleware(RateLimitMiddleware)
app.add_middleware(GeoBlockMiddleware)
app.add_middleware(ContextMiddleware)
app.add_middleware(NodeUploadLimitMiddleware)
_trusted_hosts = [host.strip() for host in settings.trusted_hosts.split(",") if host.strip()]
if not is_prod:
    _trusted_hosts.extend(("testserver", "test"))
app.add_middleware(
    TrustedHostMiddleware,
    allowed_hosts=_trusted_hosts,
)
app.include_router(health.router)
app.include_router(platforms.router)
app.include_router(discovery.router)
app.include_router(targets.router)
app.include_router(sessions.router)
app.include_router(recordings.router)
app.include_router(webhooks.router)
app.include_router(media.router)
app.include_router(media.router, prefix="/api/v1")
app.include_router(media.router, prefix="/api")
app.include_router(events.router)
app.include_router(nodes.router)
app.include_router(overview.router)
app.include_router(proxies.router)
app.include_router(users.router)
app.include_router(audit.router)
app.include_router(organizations.router)
app.include_router(system.router)
app.include_router(billing.router)
