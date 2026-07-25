import asyncio
from sqlalchemy import select, func
from packages.db.session import SessionFactory
from packages.db.models import TelegramObject


async def main():
    async with SessionFactory() as s:
        rows = (
            await s.execute(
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
        for state, n, total, biggest in rows:
            total = total or 0
            biggest = biggest or 0
            print(
                f"{state:<10} so_luong={n:<5} "
                f"tong={total / 1024 / 1024:.1f} MB  "
                f"lon_nhat={biggest / 1024 / 1024:.2f} MB"
            )


asyncio.run(main())