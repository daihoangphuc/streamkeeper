"""Bootstrap CLI: create a user and print its API key once.

Usage:
    python -m apps.bootstrap create-user you@example.com
"""
from __future__ import annotations

import argparse
import asyncio

from sqlalchemy import select

from apps.api.auth import generate_api_key, hash_api_key
from packages.db.models import User
from packages.db.session import session_scope


async def create_user(email: str) -> None:
    raw = generate_api_key()
    async with session_scope() as session:
        existing = (
            await session.execute(select(User).where(User.email == email))
        ).scalar_one_or_none()
        if existing is not None:
            existing.api_key_hash = hash_api_key(raw)
            action = "Rotated API key for"
        else:
            session.add(User(email=email, api_key_hash=hash_api_key(raw)))
            action = "Created user"
    print(f"{action} {email}")
    print("API key (shown once -- store it now):")
    print(raw)


def main() -> None:
    parser = argparse.ArgumentParser(description="StreamKeeper bootstrap")
    sub = parser.add_subparsers(dest="command", required=True)
    create = sub.add_parser("create-user", help="Create a user and print its API key")
    create.add_argument("email")
    args = parser.parse_args()
    if args.command == "create-user":
        asyncio.run(create_user(args.email))


if __name__ == "__main__":
    main()
