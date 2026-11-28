"""Adapter registry: a dict keyed by platform_code, populated at startup from the
`platforms` table (the `adapter_class` column holds the dotted import path).

The poller, recorder worker, and API layer only ever call through this registry
-- never anything platform-specific directly.
"""
from __future__ import annotations

import importlib
from collections.abc import Iterable

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from packages.adapters.base import PlatformAdapter


class AdapterRegistry:
    def __init__(self) -> None:
        self._adapters: dict[str, PlatformAdapter] = {}

    def register(self, code: str, adapter: PlatformAdapter) -> None:
        self._adapters[code] = adapter

    def get(self, code: str) -> PlatformAdapter | None:
        return self._adapters.get(code)

    def codes(self) -> list[str]:
        return sorted(self._adapters)

    @classmethod
    def from_rows(cls, rows: Iterable[tuple[str, str]]) -> "AdapterRegistry":
        """Build from (platform_code, dotted_adapter_class) rows."""
        registry = cls()
        for code, dotted in rows:
            module_path, _, class_name = dotted.rpartition(".")
            module = importlib.import_module(module_path)
            adapter_cls = getattr(module, class_name)
            registry.register(code, adapter_cls())
        return registry

    @classmethod
    async def from_db(cls, session: AsyncSession) -> "AdapterRegistry":
        """Load enabled platform adapters directly from the `platforms` table."""
        from packages.db.models import Platform

        rows = (
            await session.execute(
                select(Platform.code, Platform.adapter_class).where(Platform.is_enabled.is_(True))
            )
        ).all()
        return cls.from_rows(rows)

    async def close(self) -> None:
        for adapter in list(self._adapters.values()):
            if hasattr(adapter, "close"):
                await adapter.close()
        self._adapters.clear()
