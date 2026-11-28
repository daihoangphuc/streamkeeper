"""Print TelegramObject counts and byte sizes grouped by state."""
from __future__ import annotations

import asyncio

from sqlalchemy import func, select

from packages.db.models import TelegramObject
from packages.db.session import session_scope


async def main() -> None:
    async with session_scope() as session:
        rows = (
            await session.execute(
                select(
                    TelegramObject.state,
                    func.count(),
                    func.sum(TelegramObject.size_bytes),
                    func.max(TelegramObject.size_bytes),
                ).group_by(TelegramObject.state)
            )
        ).all()
        if not rows:
            print("KHONG CO OBJECT NAO")
            return
        for state, count, total, biggest in rows:
            total_bytes = total or 0
            biggest_bytes = biggest or 0
            print(
                f"{state:<10} so_luong={count:<5} "
                f"tong={total_bytes / 1024 / 1024:.1f} MB  "
                f"lon_nhat={biggest_bytes / 1024 / 1024:.2f} MB"
            )


if __name__ == "__main__":
    asyncio.run(main())
